import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { readResourceIdentity, type IdentityService } from '@keeco/identity';
import { agentManagementOperation, workflowManagementOperation } from '@keeco/contracts';
import { managementRequestContext } from './management-credentials.js';

export type ResourceActor = { tenantId: string; userId: string };
declare module 'fastify' {
  interface FastifyRequest {
    /** Server-resolved, live membership subjects; never accepted from the client. */
    resourceActors: ResourceActor[] | null;
  }
}

/** Resolve an operation's subject from its target, while retaining account
 * authentication. Domain owners still check grants, audience and operation.
 * A resource reference is not a grant, and no caller-selected context is used. */
export async function resolveRequestResourceActor(
  pool: Pool,
  identity: IdentityService,
  request: FastifyRequest
): Promise<boolean> {
  const principal = request.sessionPrincipal;
  if (!principal) return true;
  const source = principal.accountAuthentication
    ? { account: principal.accountAuthentication }
    : { user: { id: principal.user.id, tenantId: principal.user.tenantId } };
  const account = await readResourceIdentity(pool, source);
  const actors = account?.members.map((m) => ({ tenantId: m.tenant_id, userId: m.id })) ?? [];
  request.resourceActors = actors;
  if (!actors.length) return false;
  const path = request.url.split('?')[0]!.replace(/^\/api\/v1\/genui(?=\/)/, '/api/v1');
  // Management tenant filters are explicit targets, not login identities.
  // This adapter covers application resource operations only.
  const targets: readonly [RegExp, string][] = [
    [/^\/api\/v1\/surfaces\/([^/]+)(?:\/|$)/, 'session_surfaces'],
    [/^\/api\/v1\/sessions\/([^/]+)(?:\/|$)/, 'sessions'],
    [/^\/api\/v1\/office\/writes\/([^/]+)\/?$/, 'sessions'],
    // The human text tool resolves the installation's membership. The invoker still
    // verifies its exact sealed bytes, workspace permission and active generation.
    [/^\/api\/(?:self\/)?v1\/plugins\/([^/]+)\/tools\/text\.normalize$/, 'plugin_installations'],
    [/^\/api\/v1\/projects\/([^/]+)(?:\/|$)/, 'projects'],
    [/^\/api\/v1\/highlights\/([^/]+)(?:\/|$)/, 'highlights'],
    [/^\/api\/v1\/runs\/([^/]+)(?:\/|$)/, 'agent_runs'],
    [/^\/api\/v1\/agents\/([^/]+)(?:\/|$)/, 'agents'],
    [/^\/api\/v1\/skill\/revisions\/([^/]+)\/publication-revisions$/, 'skill_revisions'],
    [/^\/api\/v1\/skills\/([^/]+)(?:\/|$)/, 'skills'],
    [/^\/api\/v1\/models\/([^/]+)(?:\/|$)/, 'models']
  ];
  let target: { table: string; id: string } | null = null;
  for (const [pattern, table] of targets) {
    const match = pattern.exec(path);
    if (match) {
      target = { table, id: decodeURIComponent(match[1]!) };
      break;
    }
  }
  // Agent authoring uses static operation names plus an actual resource locator.
  // The locator selects an existing row; the membership lookup below grants no new rights.
  const agentId = (request.query as { agentId?: unknown }).agentId;
  if (agentManagementOperation(path) && typeof agentId === 'string')
    target = { table: 'agents', id: agentId };
  // Debug history and draft capture use the caller's membership in the
  // referenced agent's tenant. Capture still verifies the actual creator.
  if (path === '/api/v1/agents/session-debug-sessions' && typeof agentId === 'string')
    target = { table: 'agents', id: agentId };
  if (path === '/api/v1/agents/session-debug-snapshots') {
    const capturedId = (request.body as { agentId?: unknown } | null)?.agentId;
    if (typeof capturedId === 'string') target = { table: 'agents', id: capturedId };
  }
  // A recovery token may have been issued under an enterprise membership.
  // Only resolve tokens owned by a live subject of this authenticated account.
  if (request.method === 'GET' && path.startsWith('/api/v1/session-submissions/')) {
    const { token } = request.params as { token: string };
    const draft = (
      await pool.query<{ id: string }>(
        'SELECT id FROM session_drafts WHERE submission_token=$1 AND actor_id=ANY($2::text[])',
        [token, actors.map(({ userId }) => userId)]
      )
    ).rows[0];
    if (draft) target = { table: 'session_drafts', id: draft.id };
  }
  // New inputs attached to an existing project/session retain that resource's
  // ownership. Other body fields never influence the actor.
  if (
    !target &&
    ['/api/v1/session-inputs', '/api/v1/session-drafts'].includes(path) &&
    request.body &&
    typeof request.body === 'object'
  ) {
    const body = request.body as {
      sessionId?: unknown;
      projectId?: unknown;
      debugAgentId?: unknown;
      agentDebug?: unknown;
    };
    const debugAgentId =
      path === '/api/v1/session-drafts'
        ? body.debugAgentId
        : (body.agentDebug as { agentId?: unknown } | undefined)?.agentId;
    if (typeof body.sessionId !== 'string' && typeof debugAgentId === 'string')
      target = { table: 'agents', id: debugAgentId };
    else if (typeof body.sessionId === 'string') target = { table: 'sessions', id: body.sessionId };
    else if (typeof body.projectId === 'string') target = { table: 'projects', id: body.projectId };
  }
  const catalogOperation =
    /^\/api\/(?:v1|self\/v1)\/(?:model-providers|models|model-routes|model-grants)(?:\/|$)/.test(
      path
    );
  const query = request.query as { id?: unknown; resourceTenantId?: unknown; scope?: unknown };
  const body =
    request.body && typeof request.body === 'object'
      ? (request.body as Record<string, unknown>)
      : {};
  if (!target && path === '/api/v1/highlights' && request.method === 'POST') {
    const scope = body.scope as
      { kind?: unknown; sessionId?: unknown; projectId?: unknown } | undefined;
    if (scope?.kind === 'session' && typeof scope.sessionId === 'string')
      target = { table: 'sessions', id: scope.sessionId };
    else if (scope?.kind === 'project' && typeof scope.projectId === 'string')
      target = { table: 'projects', id: scope.projectId };
  }
  // Workflow and installation operations follow the actual resource, without
  // asking the account to switch contexts. Account-level reads/removal remain
  // available after membership loss; installation references are owner-scoped.
  if (!target) {
    const parameters = request.query as Record<string, unknown>;
    // A catalog or approver directory has no workflow locator. An extra query
    // parameter must never select its list or creation subject.
    const workflowRoute =
      path.startsWith('/api/v1/workflows/') &&
      ![
        '/api/v1/workflows/approvers',
        '/api/v1/workflows/imports',
        '/api/v1/workflows/authorization-mode'
      ].includes(path);
    const installationRoute = /^\/api\/self\/v1\/workflow-installations(?:\/|$)/.test(path);
    const executionRoute = /^\/api\/runtime\/v1\/executions(?:\/|$)/.test(path);
    const updateId =
      /^\/api\/self\/v1\/workflow-installations\/([^/]+)\/(?:update|run-contract)$/.exec(path)?.[1];
    const installationId = updateId ?? (executionRoute ? body.installationId : undefined);
    if (typeof installationId === 'string' && account?.accountId) {
      const installed = (
        await pool.query<{ tenant_id: string }>(
          'SELECT tenant_id FROM workflow_account_installations WHERE id=$1 AND account_id=$2',
          [installationId, account.accountId]
        )
      ).rows[0];
      if (installed) {
        const member = actors.find((candidate) => candidate.tenantId === installed.tenant_id);
        if (!member) return false;
        const user = await identity.userById(member.userId);
        if (!user || user.status !== 'active') return false;
        request.sessionPrincipal = {
          ...principal,
          user,
          authenticatedUserId: principal.authenticatedUserId ?? principal.user.id
        };
        return true;
      }
    }
    const workflowId = parameters.workflowId ?? body.workflowId ?? body.workflow_id;
    if (
      (workflowRoute ||
        executionRoute ||
        (installationRoute && request.method === 'POST' && !updateId)) &&
      typeof workflowId === 'string'
    )
      target = { table: 'workflows', id: workflowId.trim() };
    else if (
      executionRoute &&
      typeof (body.runtimeRevisionId ?? parameters.runtimeRevisionId) === 'string'
    )
      target = {
        table: 'workflow_runtime_revisions',
        id: String(body.runtimeRevisionId ?? parameters.runtimeRevisionId)
      };
    else if (executionRoute && typeof (parameters.executionID ?? body.executionID) === 'string')
      target = {
        table: 'workflow_executions',
        id: String(parameters.executionID ?? body.executionID)
      };
    else if (
      path === '/api/runtime/v1/human-tasks/decisions' &&
      typeof parameters.humanTaskID === 'string'
    )
      target = { table: 'workflow_runtime_waits', id: parameters.humanTaskID };
  }
  if (!target && /^\/api\/(?:self\/)?v1\/knowledge(?:\/|$)/.test(path)) {
    const parameters = request.query as Record<string, unknown>;
    const baseId = parameters.knowledgeBaseId ?? body.knowledgeBaseId;
    if (typeof baseId === 'string') target = { table: 'knowledge_bases', id: baseId };
    else if (typeof query.id === 'string') {
      target = {
        table: path.includes('/documents/') ? 'knowledge_documents' : 'knowledge_bases',
        id: query.id
      };
    }
  }
  if (!target && /^\/api\/v1\/automation-(?:tasks|runs)(?:\/|$)/.test(path)) {
    const parameters = request.query as Record<string, unknown>;
    const taskId = query.id ?? parameters.taskId ?? body.id;
    if (typeof taskId === 'string') target = { table: 'automation_tasks', id: taskId };
  }
  if (!target && catalogOperation && typeof query.id === 'string') {
    const table = path.includes('/model-providers')
      ? 'model_providers'
      : path.includes('/model-routes')
        ? 'model_routes'
        : path.includes('/model-grants')
          ? 'model_grants'
          : 'models';
    target = { table, id: query.id };
  }
  // Shared catalog creation/listing names the catalog being managed. It does
  // not select the user's identity for other requests, memory or sessions.
  if (!target && catalogOperation && typeof query.resourceTenantId === 'string') {
    if (query.scope === 'own') return false;
    const actor = actors.find((candidate) => candidate.tenantId === query.resourceTenantId);
    if (!actor) return false;
    const user = await identity.userById(actor.userId);
    if (!user || user.status !== 'active') return false;
    request.sessionPrincipal = {
      ...principal,
      user,
      authenticatedUserId: principal.authenticatedUserId ?? principal.user.id
    };
    return true;
  }
  if (!target) return true;
  // Static table allowlist above; only the ID is request data.
  const draftAccess =
    target.table === 'workflows' &&
    (workflowManagementOperation(path) || path.startsWith('/api/v1/workflows/debug-'));
  const row = (
    await pool.query<{ tenant_id: string; created_by?: string }>(
      `SELECT tenant_id${draftAccess ? ', created_by' : ''} FROM ${target.table} WHERE ${target.table === 'session_surfaces' ? 'surface_id' : 'id'}=$1`,
      [target.id]
    )
  ).rows[0];
  if (!row) return true; // Preserve domain-specific validation and not-found replies.
  const actor = actors.find((candidate) => candidate.tenantId === row.tenant_id);
  if (!actor) return false;
  if (draftAccess && row.created_by !== actor.userId) {
    // A live enterprise editor may edit this enterprise's drafts. Execution
    // and personal authoring have no management credential on this path.
    const scope = managementRequestContext.getStore()?.scope;
    if (
      !workflowManagementOperation(path) ||
      scope?.tenantId !== actor.tenantId ||
      scope.userId !== actor.userId
    )
      return false;
  }
  const user = await identity.userById(actor.userId);
  if (!user || user.status !== 'active' || user.tenantId !== actor.tenantId) return false;
  request.sessionPrincipal = {
    ...principal,
    user,
    authenticatedUserId: principal.authenticatedUserId ?? principal.user.id
  };
  return true;
}
