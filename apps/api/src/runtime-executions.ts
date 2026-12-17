import {
  registerAgentExecutionRoutes,
  type AgentExecutionRoutesOptions
} from './native-agent-executions.js';
import {
  registerWorkflowExecutionRoutes,
  type WorkflowExecutionRouteOptions
} from './workflow-executions.js';
import { SqlWorkflowExecutionStore } from '@keeco/execution-plane';
import { postgresEngine } from '@keeco/storage';
import { SqlAgentPlatformStore } from '@keeco/plugins/agents';
import type { FastifyInstance } from 'fastify';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  readResourceIdentity
} from '@keeco/identity';
import { createWorkflowInstallationHost } from './workflow-installation-host.js';
import { registerWorkflowInstallationRoutes } from './workflow-installations.js';

export interface RuntimeExecRouteOptions extends AgentExecutionRoutesOptions {
  workflowRuntime?: NonNullable<WorkflowExecutionRouteOptions['workflowRuntime']> | null;
  wakeWorkflow?: () => void;
  receiptMetadata?: NonNullable<WorkflowExecutionRouteOptions['receiptMetadata']>;
  authorize: WorkflowExecutionRouteOptions['authorize'];
}

/** Online host composition; workflow HTTP behavior is shared with other storage hosts. */
export function registerRuntimeExecRoutes(
  app: FastifyInstance,
  options: RuntimeExecRouteOptions
): void {
  registerAgentExecutionRoutes(app, options);
  const platform = new SqlAgentPlatformStore(postgresEngine(options.pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const installations = createWorkflowInstallationHost({
    readIdentity: (source) => readResourceIdentity(options.pool, source),
    platform,
    authorize: options.authorize
  });
  registerWorkflowInstallationRoutes(app, installations);
  registerWorkflowExecutionRoutes(app, {
    ...options,
    executions: new SqlWorkflowExecutionStore(postgresEngine(options.pool, { detached: true })),
    platform,
    resolveInstallation: installations.resolveInstallation,
    async canRunWorkflow(actor, workflowId, createdBy) {
      const identity = await readResourceIdentity(options.pool, {
        user: { id: actor.userId, tenantId: actor.tenantId }
      });
      const member = identity?.members.find(
        (m) => m.tenant_id === actor.tenantId && m.id === actor.userId
      );
      if (!member || !identity?.accountId) return false;
      if (member.kind === 'personal') return createdBy === actor.userId;
      const workflow = { kind: 'Workflow', id: workflowId } as const;
      const allowed = await allowedEnterpriseResources(
        options.pool,
        identity.accountId,
        actor.tenantId,
        [workflow]
      );
      return allowed.has(enterpriseResourceKey(workflow));
    },
    async pendingAttestations(actor, ids) {
      if (!ids.length) return new Map();
      const { rows } = await options.pool.query<{ id: string; count: number }>(
        `SELECT e.id,count(*)::int AS count FROM workflow_executions e
        JOIN agent_runs r ON r.id=e.agent_run_id AND r.tenant_id=e.tenant_id
        JOIN agent_calls c ON c.run_id=r.id AND c.generation=r.lease_generation
        WHERE e.tenant_id=$1 AND e.created_by=$2 AND e.id=ANY($3::text[]) AND c.status='unknown'
        AND c.side_effect<>'none' AND r.status IN ('running','failed','canceled')
        AND EXISTS (SELECT 1 FROM agent_attempts a WHERE a.call_id=c.id AND a.target_id<>'')
        AND NOT EXISTS(SELECT 1 FROM workflow_effect_attestations v WHERE v.call_id=c.id AND v.generation=c.generation)
        AND NOT EXISTS(SELECT 1 FROM workflow_effect_resolutions v WHERE v.call_id=c.id AND v.generation=c.generation)
        GROUP BY e.id`,
        [actor.tenantId, actor.userId, ids]
      );
      return new Map(rows.map((row) => [row.id, row.count]));
    },
    async sessionId(actor, execution) {
      if (!execution.agentRunId) return null;
      const result = await options.pool.query<{ id: string }>(
        `SELECT s.id FROM agent_runs r
         JOIN sessions s ON s.id=r.session_id AND s.tenant_id=r.tenant_id
         WHERE r.id=$1 AND r.tenant_id=$2 AND s.lifecycle<>'tombstoned'
           AND EXISTS (SELECT 1 FROM session_memberships m
             WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
               AND m.principal_type='human' AND m.principal_id=$3 AND m.status='active')`,
        [execution.agentRunId, actor.tenantId, actor.userId]
      );
      return result.rows[0]?.id ?? null;
    }
  });
}
