import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import type { AgentRunService, RunStore } from '@keeco/agent-runtime';
import type { ModelCatalogStore } from '@keeco/model-gateway';
import {
  AgentPlatformError,
  type AgentPlatformStore,
  type WorkflowInstallationService
} from '@keeco/agent-platform';
import type { SessionStore, SessionAdmissionStore } from '@keeco/session/portable';
import {
  WorkflowRuntime,
  WorkflowAgentPinAuthority,
  openSqliteWorkflowExecutionStore,
  SessionWorkflowProjection,
  graphRuntimeRequirements,
  type SandboxLaneResolver
} from '@keeco/execution-plane';
import { createLocalGraphPort } from './local-graph.js';
import { registerWorkflowExecutionRoutes } from './workflow-executions.js';
import type { WorkflowRouteOptions } from './workflows.js';

type Actor = { tenantId: string; userId: string; ownerId?: string };

/** The desktop host supplies its existing Run service, targets, identity and session owner. */
export async function openLocalWorkflowExecution(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  platform: AgentPlatformStore;
  installations: WorkflowInstallationService;
  models: ModelCatalogStore;
  runs: RunStore;
  sessions: SessionStore;
  admission: SessionAdmissionStore;
  workspaceId: string;
  workerId: string;
  sandbox: SandboxLaneResolver;
  graph: Omit<Parameters<typeof createLocalGraphPort>[0], 'db' | 'platform' | 'executions'>;
  currentActor(): Promise<Actor | null>;
  service(): Promise<AgentRunService | null>;
  wake(): void;
}) {
  const executions = await openSqliteWorkflowExecutionStore(options.db);
  const graph = createLocalGraphPort({
    ...options.graph,
    db: options.db,
    platform: options.platform,
    executions
  });
  const runtime = new WorkflowRuntime({
    platform: options.platform,
    models: options.models,
    executions,
    runs: options.runs,
    graph,
    workspaceId: options.workspaceId,
    workerId: options.workerId,
    sandbox: options.sandbox,
    assertPlan: (plan) => {
      graphRuntimeRequirements(plan.definition.executionRequirements, options.sandbox);
    },
    sessionProjection: new SessionWorkflowProjection({
      store: options.sessions,
      admission: options.admission,
      workflows: options.platform
    })
  });
  const pins = new WorkflowAgentPinAuthority({
    store: options.platform,
    models: options.models,
    sandbox: options.sandbox,
    installedAgents: options.graph.pins
  });
  const debugExecutions: NonNullable<WorkflowRouteOptions['executions']> = {
    async create({ actor, revision, trigger, payload, deliveryKey }) {
      await runtime.admitDebug(actor.tenantId, revision.id, { input: payload });
      const result = await executions.create({
        tenantId: actor.tenantId,
        createdBy: actor.userId,
        workflowId: revision.workflowId,
        runtimeAuthority: 'debug',
        runtimeRevisionId: revision.id,
        runtimeRevisionDigest: revision.revisionDigest,
        workflowPlanDigest: revision.planDigest,
        triggerId: trigger.triggerId,
        triggerKind: trigger.kind,
        input: payload,
        ...(deliveryKey !== undefined ? { deliveryKey } : {})
      });
      options.wake();
      return { executionId: result.execution.id, created: result.created };
    }
  };
  registerWorkflowExecutionRoutes(options.app, {
    platform: options.platform,
    executions,
    workflowRuntime: runtime,
    wakeWorkflow: options.wake,
    async resolveInstallation(request, id, version) {
      const current = await options.currentActor();
      const actor = request.localActor;
      if (
        !actor?.ownerId ||
        actor.ownerId !== current?.ownerId ||
        actor.tenantId !== current.tenantId ||
        actor.userId !== current.userId
      )
        throw new AgentPlatformError(
          'workflow_installation_not_authorized',
          'Verified account required'
        );
      const { runtime } = await options.installations.resolve(
        {
          ownerId: actor.ownerId,
          tenantId: actor.tenantId,
          subjectId: actor.userId
        },
        id,
        version
      );
      return { workflowId: runtime.workflowId, runtimeRevisionId: runtime.id };
    },
    async resolveActor(request) {
      const current = await options.currentActor();
      const actor = request.localActor;
      return actor && current?.tenantId === actor.tenantId && current.userId === actor.userId
        ? { tenantId: actor.tenantId, userId: actor.userId }
        : null;
    },
    async authorize(actor, permission) {
      const current = await options.currentActor();
      return (
        current?.tenantId === actor.tenantId &&
        current.userId === actor.userId &&
        (permission === 'workspace.access' || permission === 'agent.manage')
      );
    },
    async sessionId(actor, execution) {
      if (!execution.agentRunId) return null;
      const result = await options.db.query(
        `SELECT s.id FROM agent_runs r JOIN sessions s ON s.id=r.session_id AND s.tenant_id=r.tenant_id
         WHERE r.id=? AND r.tenant_id=? AND s.lifecycle<>'tombstoned'
         AND EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
           AND m.principal_type='human' AND m.principal_id=? AND m.status='active')`,
        [execution.agentRunId, actor.tenantId, actor.userId]
      );
      return result.rows[0] ? String(result.rows[0].id) : null;
    }
  });
  return {
    graph,
    pins,
    runtime,
    executions,
    debugExecutions,
    async pump() {
      const service = await options.service();
      if (!service) return;
      runtime.bindService(service);
      await runtime.pump((issue) => options.app.log.warn(issue, 'workflow recovery deferred'));
    }
  };
}
