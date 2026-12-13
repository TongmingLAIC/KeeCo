import type { RunStore } from '@keeco/agent-runtime';
import {
  AutomationError,
  SqlAutomationStore,
  type AutomationActor,
  type AutomationCreationSession,
  type AutomationRunProjection
} from '@keeco/automation';
import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import type { AutomationRouteOptions } from '@keeco/automation/server';
import {
  contentVisible,
  ProjectError,
  SessionPolicy,
  type ProjectRepository,
  type SessionStore
} from '@keeco/plugins/sessions';
import { z } from 'zod';
import {
  sessionApplicationFailureOf,
  sessionApplicationFor,
  type SessionHttpApplication
} from './session-application-policy.js';
export { registerAutomationRoutes, type AutomationRouteOptions } from '@keeco/automation/server';

/**
 * The session an occurrence delivered into: the targeted session its native
 * run entered while the owner is still an active member, else its own.
 */
export function pgAutomationRunProjection(pool: Pool): AutomationRunProjection {
  return async (run) => {
    const row = (
      await pool.query<{ session_id: string | null; pending_interaction: boolean | null }>(
        `SELECT COALESCE(target.session_id,a.session_id) AS session_id,
          (r.status IN ('pending','running') AND (EXISTS (SELECT 1 FROM session_questions q WHERE q.tenant_id=r.tenant_id AND q.session_id=COALESCE(target.session_id,a.session_id) AND q.status='asked')
           OR EXISTS (SELECT 1 FROM agent_run_tool_approvals p JOIN agent_runs n ON n.id=p.run_id
             WHERE n.tenant_id=r.tenant_id AND n.session_id=COALESCE(target.session_id,a.session_id) AND p.status='pending' AND p.expires_at>$4)
           OR EXISTS (SELECT 1 FROM agent_calls c JOIN agent_runs n ON n.id=c.run_id
             WHERE n.tenant_id=r.tenant_id AND n.session_id=COALESCE(target.session_id,a.session_id) AND c.approval->>'status'='pending'))) AS pending_interaction
          FROM automation_runs r LEFT JOIN session_aliases a ON a.tenant_id=r.tenant_id
            AND a.source_kind='agent-execution' AND a.source_id=r.id
          LEFT JOIN agent_executions x ON x.automation_run_id=r.id AND x.tenant_id=r.tenant_id AND x.created_by=r.owner_user_id
          LEFT JOIN agent_runs target ON target.id=x.native_run_id AND target.tenant_id=x.tenant_id
            AND target.session_id=r.input->>'targetSessionId'
            AND EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=target.session_id
              AND m.tenant_id=target.tenant_id AND m.principal_type='human' AND m.principal_id=r.owner_user_id AND m.status='active')
          WHERE r.id=$1 AND r.tenant_id=$2 AND r.owner_user_id=$3`,
        [run.id, run.tenantId, run.ownerUserId, new Date()]
      )
    ).rows[0];
    return row?.session_id
      ? { sessionId: row.session_id, pendingInteraction: row.pending_interaction === true }
      : {};
  };
}

/** The Web host's automation store: it joins the request's transaction, as project-guarded writes need. */
export function pgAutomationStore(pool: Pool): SqlAutomationStore {
  return new SqlAutomationStore(postgresEngine(pool), { project: pgAutomationRunProjection(pool) });
}

const creationReceipt = z.object({ saved: z.literal(true), task: z.object({ id: z.string() }) });

function recordedCreation(content: string) {
  try {
    return creationReceipt.safeParse(JSON.parse(content)).data?.task.id;
  } catch {
    return undefined;
  }
}

export function automationCreationSessions(
  options: SessionHttpApplication & {
    sessions: SessionStore;
    runs: Pick<RunStore, 'getHistorySource' | 'readToolEvidence'>;
    readKeys(
      actor: AutomationActor,
      taskIds: readonly string[]
    ): Promise<readonly { taskId: string; writeKey: string }[]>;
  }
): NonNullable<AutomationRouteOptions['creationSessions']> {
  const policy = new SessionPolicy({ store: options.sessions });
  return async (request, actor, taskIds) => {
    try {
      return await sessionApplicationFor(options, request).withPermissions(
        actor,
        ['sessions.read'],
        async () => {
          const matches = new Map<string, AutomationCreationSession>();
          for (const { taskId, writeKey } of await options.readKeys(actor, taskIds)) {
            // A caller-chosen write key confers no authority over a run or session.
            const split = writeKey.indexOf(':');
            if (split < 1 || matches.has(taskId)) continue;
            const run = await options.runs.getHistorySource?.(writeKey.slice(0, split));
            const principal = run?.input.principal;
            const context = run?.input.sessionContext;
            if (
              !run ||
              run.tenantId !== actor.tenantId ||
              principal?.tenantId !== actor.tenantId ||
              principal.subject?.kind !== 'user' ||
              principal.subject.id !== actor.userId ||
              !context?.sessionId
            )
              continue;
            const evidence = await options.runs
              .readToolEvidence?.(run.id, writeKey.slice(split + 1))
              .catch((error: unknown) => {
                if (error instanceof Error && error.message === 'tool_result_ambiguous')
                  return null;
                throw error;
              });
            if (
              evidence?.tool !== 'automation.create' ||
              recordedCreation(evidence.result.content) !== taskId
            )
              continue;
            const access = await policy.readingPosition(actor, context.sessionId, {
              type: 'human',
              id: actor.userId
            });
            if (
              access &&
              contentVisible(access.position, 'members', context.sourceInputSeq ?? null)
            )
              matches.set(taskId, { id: access.session.id, title: access.session.title });
          }
          return matches;
        }
      );
    } catch (error) {
      if (sessionApplicationFailureOf(error)) return new Map();
      throw error;
    }
  };
}

export function automationProjectGuard(
  projects: Pick<ProjectRepository, 'withActiveProject'>
): NonNullable<AutomationRouteOptions['withActiveProject']> {
  return async (actor, projectId, commit) => {
    try {
      return await projects.withActiveProject(actor, projectId, commit);
    } catch (error) {
      if (
        error instanceof ProjectError &&
        (error.code === 'project_denied' || error.code === 'project_archived')
      )
        throw new AutomationError(
          'project_not_accessible',
          403,
          '所属项目不可用，请检查项目状态与访问权限。'
        );
      if (error instanceof ProjectError && error.code === 'project_conflict')
        throw new AutomationError(error.code, 409, error.message);
      throw error;
    }
  };
}
