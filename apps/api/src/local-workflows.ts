import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowDebugService,
  WorkflowAuthorizationModeController,
  type AgentPlatformStore
} from '@keeco/plugins/agents';
import { type WorkflowRouteOptions } from './workflows.js';
import type { ProductDomains } from './shared-domains.js';

type Actor = { tenantId: string; userId: string };

function refuse(statusCode: number, code: string): never {
  throw Object.assign(new Error(code), { statusCode, code });
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) refuse(400, 'agent_invalid');
  return value.trim();
}

/** Every authoring resource is scoped to the authenticated local owner. */
export function registerLocalWorkflowRoutes(
  app: FastifyInstance,
  options: {
    routes: ProductDomains['workflows'];
    db: SqliteDatabase;
    store: AgentPlatformStore;
    service: WorkflowAuthoringService;
    lifecycle: WorkflowLifecycleService;
    modelPins?: WorkflowRouteOptions['modelPins'];
    resolveActor(request: FastifyRequest): Promise<Actor>;
    currentActor(): Promise<Actor | null>;
    executions?: WorkflowRouteOptions['executions'];
    usage?: WorkflowRouteOptions['usage'];
  }
): void {
  const { store } = options;
  const assertOwner = async (actor: Actor, workflowId: string) => {
    const workflow = await store.getWorkflow(actor.tenantId, workflowId);
    if (!workflow || workflow.createdBy !== actor.userId) refuse(404, 'workflow_not_found');
  };
  options.routes({
    ...(options.modelPins ? { modelPins: options.modelPins } : {}),
    service: options.service,
    lifecycle: options.lifecycle,
    debug: new WorkflowDebugService(store),
    authorizationMode: new WorkflowAuthorizationModeController('enforce'),
    ownerOnly: true,
    ...(options.executions ? { executions: options.executions } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
    async resolveActor(request) {
      const actor = await options.resolveActor(request);
      const path = request.routeOptions.url;
      const query = request.query as Record<string, unknown>;
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (path === '/api/v1/workflows/revisions/detail') {
        const revision = await store.getWorkflowRevision(
          actor.tenantId,
          requiredId(query.revisionId)
        );
        if (!revision) refuse(404, 'workflow_revision_not_found');
        await assertOwner(actor, revision.workflowId);
      } else if (path === '/api/v1/workflows/runtime-revisions/detail') {
        const revision = await store.getWorkflowRuntimeRevision(
          actor.tenantId,
          requiredId(query.workflowRuntimeRevisionId)
        );
        if (!revision) refuse(404, 'workflow_runtime_revision_not_found');
        await assertOwner(actor, revision.workflowId);
      } else if (
        path === '/api/v1/agents/bound-workflow/upsert' ||
        path === '/api/v1/agents/bound-workflow/delete'
      ) {
        const agent = await store.getAgent(actor.tenantId, requiredId(query.agentId));
        if (!agent || agent.createdBy !== actor.userId) refuse(404, 'agent_not_found');
        if (path.endsWith('/upsert')) await assertOwner(actor, requiredId(body.workflowId));
      } else if (
        ![
          '/api/v1/workflows',
          '/api/v1/workflows/imports',
          '/api/v1/workflows/approvers',
          '/api/v1/workflows/authorization-mode'
        ].includes(path ?? '')
      ) {
        // New resource routes default to requiring a workflow, never unrestricted access.
        await assertOwner(actor, requiredId(query.workflowId));
      }
      return { ...actor, admin: false };
    },
    async authorize(actor, permission) {
      const current = await options.currentActor();
      return (
        current?.tenantId === actor.tenantId &&
        current.userId === actor.userId &&
        (permission === 'agent.manage' || permission === 'workspace.access')
      );
    },
    async listApprovers(actor) {
      const result = await options.db.query(
        `SELECT u.id,u.email,u.display_name FROM host_owners h
         JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
         JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
         WHERE u.id=? AND u.tenant_id=?`,
        [actor.userId, actor.tenantId]
      );
      return result.rows.map((row) => ({
        id: String(row.id),
        email: String(row.email),
        displayName: String(row.display_name)
      }));
    }
  });
}
