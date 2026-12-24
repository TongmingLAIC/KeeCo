import { createHash } from 'node:crypto';
import {
  sameLocalOwnerExecutionAuthority,
  type SessionGoalCalendarWatch,
  type LocalOwnerExecutionProof
} from '@keeco/contracts';
import { executionValueDigest, type RunRecord } from '@keeco/agent-runtime';
import type { AgendaAccess as AgendaService } from '@keeco/plugins/composition/libraries/calendar/agenda';
import { scheduleProvider } from './meeting-agenda.js';
import type { PersonalTasks as PersonalTodos } from '@keeco/plugins/composition/libraries/tasks';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import {
  selectedGoalOperation,
  type SessionGoalRecord,
  type GoalCalendarObservation,
  type SessionGoalStore
} from '@keeco/session';

type LocalCalendarObserver = <T>(
  goal: SessionGoalRecord,
  bindings: SessionGoalCalendarWatch,
  record: (observation: GoalCalendarObservation) => Promise<T>,
  mutatingEventId?: string
) => Promise<T>;

export function createLocalGoalCalendarObserver(deps: {
  database: SqliteDatabase;
  principal(actor: {
    tenantId: string;
    userId: string;
  }): Promise<{ localOwnerAuthentication: LocalOwnerExecutionProof }>;
  todos(): PersonalTodos | undefined;
  agenda(): AgendaService | undefined;
}): LocalCalendarObserver {
  return async (goal, bindings, record, mutatingEventId) => {
    const grant = goal.authorization;
    if (!grant?.localOwnerAuthentication) return record({ kind: 'unavailable' });
    let publishing = false;
    try {
      return await deps.database.consumeGuardedReads(
        async (): Promise<GoalCalendarObservation> => {
          const guards: SqliteStatement[] = [];
          const scope = { tenantId: goal.tenantId, userId: grant.principalId };
          const { localOwnerAuthentication: proof } = await deps.principal(scope);
          if (!sameLocalOwnerExecutionAuthority(grant.localOwnerAuthentication, proof))
            return { kind: 'unavailable' };
          const invocation = { kind: 'background' as const, principal: { ...proof, scope } };
          const todos = deps.todos()?.forInvocation(invocation);
          if (!todos) return { kind: 'unavailable' };
          for (const { todoId, eventId } of bindings) {
            const todo = await todos.get(proof.ownerId, todoId);
            guards.push({
              sql: 'SELECT id FROM personal_todos WHERE owner_id=? AND id=? AND revision=? AND deleted=0',
              params: [proof.ownerId, todoId, todo.revision],
              expectRows: 1
            });
            if (
              !todo.meetingAction ||
              todo.completed ||
              todo.details?.status === 'cancelled' ||
              !todo.details?.links.some(
                (link) => link.kind === 'calendar' && link.target === eventId
              )
            )
              return { kind: 'unavailable' };
          }
          const ids: [string, string] = [bindings[0].eventId, bindings[1].eventId];
          const agenda = deps.agenda();
          const schedule = scheduleProvider();
          if (!agenda || !schedule) return { kind: 'unavailable' };
          const { events, sources } = await agenda
            .forInvocation(invocation)
            .personalEventPair(proof.ownerId, ids);
          const { matchedIds, overlaps } = schedule.overlaps({ events, sources }, ids);
          if (matchedIds.length !== 2) return { kind: 'unavailable' };
          for (const event of events) {
            // The selected event's mutation CAS owns its old revision. Post-write
            // authorization checks may already see the new revision in this scope.
            if (event.id === mutatingEventId) continue;
            guards.push({
              sql: `SELECT e.id FROM meeting_agenda_events e JOIN meeting_agenda_sources s ON s.owner_id=e.owner_id AND s.id=e.source_id
          WHERE e.owner_id=? AND e.id=? AND e.source_id=? AND json_extract(e.body,'$.revisionAt')=?
          AND json_extract(s.body,'$.provider')='keeco' AND json_extract(s.body,'$.enabled')=1 AND json_extract(s.body,'$.connection')='manual'`,
              params: [proof.ownerId, event.id, event.sourceId, event.revisionAt],
              expectRows: 1
            });
          }
          await deps.database.withCommitGuard(guards, () => deps.database.query('SELECT 1'));
          if (!overlaps.length) return { kind: 'clear' };
          const slots = bindings.map(({ eventId }) => {
            const event = events.find((event) => event.id === eventId)!;
            return [event.id, Date.parse(event.startsAt!), Date.parse(event.endsAt!)];
          });
          return {
            kind: 'conflict',
            slots: events.map((event) => ({
              eventId: event.id,
              sourceId: event.sourceId,
              startsAt: event.startsAt!,
              endsAt: event.endsAt!,
              revisionAt: event.revisionAt
            })),
            digest: createHash('sha256').update(JSON.stringify(slots)).digest('hex')
          };
        },
        (observation) => {
          publishing = true;
          return record(observation);
        }
      );
    } catch (error) {
      if (publishing) throw error;
      // An unreadable binding or a withdrawn host service cannot certify a clear calendar.
      return record({ kind: 'unavailable' });
    }
  };
}

/** Carry both original domain read grants and revisions into the selected native write. */
export function calendarDecisionGuard(goals: SessionGoalStore, observe: LocalCalendarObserver) {
  return async <T>(run: RunRecord, write: () => Promise<T>): Promise<T> => {
    const pin = run.binding?.goalOperation;
    const sessionId = run.input.sessionContext?.sessionId;
    if (!pin || !sessionId) throw new Error('goal_operation_not_authorized');
    const goal = await goals.getGoal({ tenantId: run.tenantId }, sessionId, pin.goalId);
    const grant = goal?.authorization,
      decision = grant?.calendarDecision;
    if (
      !goal ||
      !grant?.calendarWatch ||
      !decision ||
      decision.revision !== pin.decisionRevision ||
      selectedGoalOperation(goal)?.capability !== pin.capability ||
      executionValueDigest(decision.arguments) !== pin.argumentsDigest
    )
      throw new Error('goal_operation_not_authorized');
    return observe(
      goal,
      grant.calendarWatch,
      async (observation) => {
        if (
          observation.kind !== 'conflict' ||
          observation.digest !== grant.calendarConflictDigest ||
          !observation.slots.some(
            (s) =>
              s.eventId === decision.arguments.eventId &&
              s.sourceId === decision.arguments.sourceId &&
              s.revisionAt === decision.arguments.expectedRevisionAt
          ) ||
          !observation.slots.some(
            (s) =>
              s.eventId === decision.peer.eventId &&
              s.sourceId === decision.peer.sourceId &&
              s.revisionAt === decision.peer.revisionAt
          )
        )
          throw new Error('goal_operation_not_authorized');
        return write();
      },
      decision.arguments.eventId
    );
  };
}
