import { SqlWorkflowExecutionStore } from '@keeco/execution-plane';
import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import type { PgWorkflowRuntime } from '@keeco/execution-plane';
import type { WorkflowRouteOptions } from './workflows.js';

/** Database and runtime composition stay outside the shared authoring routes. */
export function pgWorkflowHost(options: {
  pool: Pool;
  runtime?: Pick<PgWorkflowRuntime, 'admitDebug'> | null;
  wake?: () => void;
}): Pick<WorkflowRouteOptions, 'listApprovers' | 'executions'> {
  const runtime = options.runtime;
  const executions = new SqlWorkflowExecutionStore(
    postgresEngine(options.pool, { detached: true })
  );
  return {
    async listApprovers(actor) {
      const result = await options.pool.query<{ id: string; email: string; display_name: string }>(
        `SELECT u.id, u.email, u.display_name FROM identity_users u
         JOIN identity_account_memberships m ON m.user_id=u.id AND m.tenant_id=u.tenant_id AND m.status='linked'
         JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
         WHERE u.tenant_id=$1 AND u.status='active' ORDER BY u.display_name, u.id`,
        [actor.tenantId]
      );
      return result.rows.map((row) => ({
        id: row.id,
        email: row.email,
        displayName: row.display_name
      }));
    },
    ...(runtime
      ? {
          executions: {
            async create({ actor, revision, trigger, payload, deliveryKey }) {
              await runtime.admitDebug(actor.tenantId, revision.id, { input: payload });
              const result = await executions.create({
                tenantId: actor.tenantId,
                workflowId: revision.workflowId,
                runtimeAuthority: 'debug',
                runtimeRevisionId: revision.id,
                runtimeRevisionDigest: revision.revisionDigest,
                workflowPlanDigest: revision.planDigest,
                triggerId: trigger.triggerId,
                triggerKind: trigger.kind,
                createdBy: actor.userId,
                input: payload,
                ...(deliveryKey !== undefined ? { deliveryKey } : {})
              });
              options.wake?.();
              return { executionId: result.execution.id, created: result.created };
            }
          }
        }
      : {})
  };
}
