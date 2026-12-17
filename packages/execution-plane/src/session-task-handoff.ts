import type {
  SessionAdmissionStore,
  SessionInputRecord,
  SessionService,
  SessionStore
} from '@keeco/plugins/sessions';
import type { RunFacts } from './session-advance.js';
import {
  askedBlockingQuestion,
  collectRunTools,
  taskHandoffOfRun
} from './session-goal-completion.js';

/** Carries a plan proposal on the person's behalf, under the binding the person
 * sealed. The proposal itself grants no capability, permission or resource. */
export const TASK_HANDOFF_ACTOR = { type: 'service', id: 'task-handoff' } as const;

/** `queued`: the plan turn was admitted. `proposed`: only a card was left. */
export type TaskHandoffOutcome = 'none' | 'queued' | 'proposed';

function handoffSourceMode(input: SessionInputRecord) {
  return (input.authorityCeiling as { executionOptions?: { taskMode?: unknown } } | null)
    ?.executionOptions?.taskMode;
}

export function canProposeTaskHandoff(input: SessionInputRecord) {
  return (
    input.actorType === 'human' &&
    (input.kind === 'advance' || input.kind === 'queue') &&
    handoffSourceMode(input) !== 'plan'
  );
}

export class SessionTaskHandoff {
  /** Runs whose proposal this process already settled, per session (bounded). */
  private readonly decided = new Map<string, Set<string>>();

  constructor(
    private readonly options: {
      store: SessionStore;
      admission: SessionAdmissionStore;
      service: Pick<SessionService, 'submit'>;
    }
  ) {}

  /**
   * Settle the mode change a finished turn declared for the person's own task.
   * Only a plan starts on its own: it changes nothing and goes to review. Any
   * other mode waits for the person, and a proposal the person has already
   * moved past is dropped.
   */
  async reconcile(
    scope: { tenantId: string },
    sessionId: string,
    run: RunFacts,
    now: Date
  ): Promise<TaskHandoffOutcome> {
    if (run.status !== 'succeeded' || run.runRole === 'child') return 'none';
    const key = `${scope.tenantId}\u0000${sessionId}`;
    if (this.decided.get(key)?.has(run.runId)) return 'none';
    const settled = (outcome: TaskHandoffOutcome): TaskHandoffOutcome => {
      this.markDecided(key, run.runId);
      return outcome;
    };
    const tools = collectRunTools(run);
    const handoff = taskHandoffOfRun(tools);
    const inputSeq = run.answeringInputSeq;
    if (!handoff || inputSeq === undefined) return settled('none');
    const { store, admission, service } = this.options;
    const [input] = await admission.listInputs(scope, sessionId, {
      afterSeq: inputSeq - 1,
      limit: 1,
      withAuthorityCeiling: true
    });
    if (
      !input ||
      input.inputSeq !== inputSeq ||
      !canProposeTaskHandoff(input) ||
      input.status !== 'processed'
    )
      return settled('none');
    const session = await store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open') return settled('none');
    const submissionToken = `handoff:${sessionId}:${run.runId}:plan`;
    // Read before any check that may leave a card: after a restart the plan
    // turn this run proposed may itself be the live run.
    const prior = await admission.getSubmission(
      scope.tenantId,
      TASK_HANDOFF_ACTOR.id,
      submissionToken
    );
    if (prior?.status === 'accepted') return settled('none');
    const later = await admission.listInputs(scope, sessionId, { afterSeq: inputSeq, limit: 1000 });
    const adopted = run.adoptedSteerInputIds ?? [];
    if (
      later.some(
        (entry) =>
          entry.actorType === 'human' && entry.kind !== 'context' && !adopted.includes(entry.id)
      )
    )
      return settled('none');
    const propose = async (): Promise<TaskHandoffOutcome> => {
      const eventId = `task-handoff:${run.runId}`;
      await store.appendEvents(scope, sessionId, [
        {
          eventId,
          type: 'task.handoff',
          source: { kind: 'session', id: sessionId, eventId },
          actor: TASK_HANDOFF_ACTOR,
          itemId: eventId,
          payload: {
            kind: 'task-handoff',
            runId: run.runId,
            inputSeq,
            mode: handoff.mode,
            task: handoff.task,
            ...(handoff.reason ? { reason: handoff.reason } : {})
          },
          occurredAt: now
        }
      ]);
      return settled('proposed');
    };
    // A question the person must answer first outranks any plan.
    if (handoffSourceMode(input) === 'ask' || askedBlockingQuestion(tools.tools)) return propose();
    if (session.dispatchPaused || (await admission.liveRootRun(scope, sessionId))) return propose();
    if (handoff.mode !== 'plan' || run.principalUserId !== input.actorId) return propose();
    let admitted = false;
    try {
      admitted = (
        await service.submit(
          { tenantId: scope.tenantId, workspaceId: session.workspaceId },
          {
            ...TASK_HANDOFF_ACTOR,
            authorityCeiling: {
              tenantId: scope.tenantId,
              workspaceId: session.workspaceId,
              onBehalfOf: { userId: run.principalUserId, source: 'automation' },
              continuationRunId: run.runId,
              taskHandoff: { sourceInputSeq: inputSeq, mode: 'plan' }
            }
          },
          {
            submissionToken,
            sessionId,
            kind: 'advance',
            executionOptions: { taskMode: 'plan' },
            content: {
              text: handoff.task,
              handoff: {
                runId: run.runId,
                inputSeq,
                mode: 'plan',
                ...(handoff.reason ? { reason: handoff.reason } : {})
              }
            }
          }
        )
      ).ok;
    } catch {
      // The card keeps the proposal reachable whatever refused the plan turn.
    }
    return admitted ? settled('queued') : propose();
  }

  private markDecided(key: string, runId: string): void {
    if (this.decided.size > 1024) this.decided.clear();
    const runs = this.decided.get(key);
    if (!runs || runs.size > 256) this.decided.set(key, new Set([runId]));
    else runs.add(runId);
  }
}
