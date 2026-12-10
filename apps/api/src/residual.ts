import { registerAgentReleaseGrantRoutes } from './agent-release-grants.js';
import { registerWorkflowCatalogRoutes, type WorkflowCatalogOptions } from './workflow-catalog.js';
import { OrgSyncError, type OrgSyncService, type OrgSyncInput } from '@keeco/identity';
import {
  SkillError,
  type SkillImportService,
  type SkillImportRequest
} from '@keeco/plugins/skills';
import { GatewaySecurityPolicyService } from '@keeco/model-gateway';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService, MonthlyBudgetError } from '@keeco/usage';
import { z } from 'zod';
import { REPLY_FEEDBACK_SOURCE } from './session-feedback.js';
import { feedbackTable } from './feedback-store.js';
import { postgresEngine } from '@keeco/storage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, QueryResultRow } from 'pg';
import { CHANNEL_BINDING_CODE_TTL_MS, ChannelBindingError } from '@keeco/identity';

/**
 * Remaining compatibility routes. A registered handler does not establish
 * business completion: placeholder resource/Matter reads remain migration gaps.
 * Real activity and usage projections are registered by collaboration-observations.
 */

export interface ResidualRouteOptions {
  pool: Pool;
  skillImports?: SkillImportService;
  workflowCatalog?: Pick<WorkflowCatalogOptions, 'service' | 'lifecycle'>;
  orgSync?: OrgSyncService;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  /**
   * P01 channel binding plane (batch 42): issues single-use binding codes
   * for the channel-only providers. Null keeps the legacy bounded 503 —
   * the gap is reported, never faked.
   */
  channelBindingIssuer?: {
    issue(actor: { tenantId: string; userId: string }, provider: string): Promise<string>;
  } | null;
  /**
   * Production runtime-session launcher (legacy agent-center launch). Null
   * keeps the bounded 503 until the execution plane is composed.
   */
  agentLauncher?: {
    launch(
      actor: { tenantId: string; userId: string },
      agentId: string
    ): Promise<
      | { ok: true; view: Record<string, unknown> }
      | { ok: false; status: number; code: string; message: string }
    >;
  } | null;
}

export function registerResidualRoutes(app: FastifyInstance, options: ResidualRouteOptions): void {
  const { pool, resolveActor } = options;

  const auth = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const unavailable = (reply: FastifyReply) =>
    reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: 'This business operation is not implemented.'
      }
    });
  const policies = new GatewaySecurityPolicyService(pool);
  const permitted = async (request: FastifyRequest, reply: FastifyReply, permission: string) => {
    const actor = await auth(request, reply);
    if (!actor) return null;
    if (!(await options.authorize(actor, permission))) {
      await reply.code(403).send({ error: { code: 'forbidden', message: 'Permission denied.' } });
      return null;
    }
    return actor;
  };

  // (The API-key gateway surface /api/gateway/v1/* and /api/gateway/anthropic*
  // lives in gateway.ts — registering it here too made Fastify abort boot
  // with "Method 'GET' already declared".)

  // ==================== gateway security policy ====================
  app.get('/api/v1/gateway/security-policy', async (request, reply) => {
    const actor = await permitted(request, reply, 'api.manage');
    if (!actor) return reply;
    return policies.get(actor.tenantId);
  });
  app.post('/api/v1/gateway/security-policy/upsert', async (request, reply) => {
    const actor = await permitted(request, reply, 'api.manage');
    if (!actor) return reply;
    try {
      return await policies.update(actor.tenantId, actor.userId, request.body);
    } catch (error) {
      if (error instanceof Error && error.name === 'ZodError')
        return reply.code(400).send({
          error: {
            code: 'invalid_security_policy',
            message: 'Invalid policy or unsupported rule kind.'
          }
        });
      throw error;
    }
  });

  // ==================== entry surface ====================
  app.get('/api/self/v1/entry-capabilities', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({ capabilities: [] });
  });

  app.get('/api/self/v1/entry-context', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({ context: null });
  });

  const resolveEntry = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: 'Invalid entry.' } });
    const input = body as Record<string, unknown>;
    if (
      typeof input['goal'] !== 'string' ||
      !input['goal'].trim() ||
      typeof input['requestKey'] !== 'string' ||
      !input['requestKey'].trim() ||
      typeof input['modelPreference'] !== 'string'
    )
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: 'Invalid entry.' } });
    // Related-Matter ranking has not migrated. Return the frontend's valid
    // no-target decision, explicitly marked as independent, instead of the
    // old placeholder shape that forces an avoidable "invalid result" modal.
    // No existing Matter or collaboration is falsely claimed as a match.
    return reply.send({
      context: [],
      scene: 'general',
      reason: '暂不支持自动关联事项，将在新会话中处理本次需求。'
    });
  };
  app.post('/api/v1/entry/resolve', resolveEntry);
  app.post('/api/self/v1/entry/resolve', resolveEntry);

  // ==================== prometheus proxy ====================
  // The admin ops pages poll a Prometheus sidecar through this gateway. No
  // Prometheus adapter is composed in this profile, so both query routes
  // answer an honest Prometheus-shaped error envelope (the hooks treat any
  // non-2xx as "no data").
  app.get('/prometheus/api/v1/query', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      status: 'error',
      errorType: 'unavailable',
      error: 'Prometheus query requires the Prometheus sidecar adapter, which is not composed.'
    });
  });
  app.get('/prometheus/api/v1/query_range', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.code(503).send({
      status: 'error',
      errorType: 'unavailable',
      error:
        'Prometheus query_range requires the Prometheus sidecar adapter, which is not composed.'
    });
  });

  // ==================== misc self surface ====================
  // Product feedback record: durable product-feedback / agent-request record. The
  // row is the request itself; no execution authority is implied.
  const feedbackBodySchema = z.strictObject({
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(10000),
    category: z.string().min(1).max(120).optional(),
    source: z
      .string()
      .min(1)
      .max(120)
      .refine((value) => value !== REPLY_FEEDBACK_SOURCE)
      .optional(),
    contactEmail: z.string().email().max(320).optional()
  });
  const submitFeedback = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const body = feedbackBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.code(400).send({
        error: { code: 'invalid_request', message: 'A title and description are required.' }
      });
    }
    const id = newEntityId();
    const table = await feedbackTable(postgresEngine(pool));
    const row = (
      await pool.query<QueryResultRow>(
        `INSERT INTO ${table}
           (id, tenant_id, user_id, title, description, category, source, contact_email)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          id,
          actor.tenantId,
          actor.userId,
          body.data.title,
          body.data.description,
          body.data.category ?? '',
          body.data.source ?? '',
          body.data.contactEmail ?? ''
        ]
      )
    ).rows[0]!;
    return reply.code(201).send({
      id: String(row['id']),
      tenantId: String(row['tenant_id']),
      userId: String(row['user_id']),
      title: String(row['title']),
      description: String(row['description']),
      category: String(row['category']),
      status: String(row['status']),
      createdAt: new Date(String(row['created_at'])).toISOString(),
      updatedAt: new Date(String(row['updated_at'])).toISOString()
    });
  };
  app.post('/api/self/v1/feedback', submitFeedback);
  // Existing bookmarked clients keep working; current clients use /feedback.
  app.post('/api/self/v1/aaas/requests', async (request, reply) => {
    reply.header('Deprecation', 'true');
    reply.header('Link', '</api/self/v1/feedback>; rel="successor-version"');
    return submitFeedback(request, reply);
  });

  app.post('/api/self/v1/agent-center/agents/launch', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const launcher = options.agentLauncher ?? null;
    if (!launcher)
      return reply.code(503).send({
        error: {
          code: 'agent_launch_unavailable',
          message: 'Agent launch requires the execution plane.'
        }
      });
    const id = String((request.query as { id?: unknown }).id ?? '').trim();
    if (id === '' || id.length > 120)
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: 'Agent id is required.' } });
    const result = await launcher.launch(actor, id);
    if (!result.ok)
      return reply
        .code(result.status)
        .send({ error: { code: result.code, message: result.message } });
    return reply.send(result.view);
  });

  app.post('/api/self/v1/channel-bindings/issue', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    // Legacy IssueChannelBinding: nil plane → bounded 503; missing/unsupported
    // provider → 400 channel_binding_invalid; success → the wire contract
    // { provider, code, expiresInSeconds: 600 }.
    const issuer = options.channelBindingIssuer ?? null;
    if (issuer === null)
      return reply.code(503).send({
        error: {
          code: 'channel_binding_unavailable',
          message: 'Channel binding requires the channel plane.'
        }
      });
    const body = (request.body ?? {}) as { provider?: unknown };
    const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : '';
    if (!provider || !/^[a-z][a-z0-9-]{0,63}$/.test(provider))
      return reply.code(400).send({
        error: { code: 'channel_binding_invalid', message: 'Provider is required.' }
      });
    let code: string;
    try {
      code = await issuer.issue(actor, provider);
    } catch (error) {
      if (error instanceof ChannelBindingError)
        return reply.code(400).send({
          error: { code: 'channel_binding_invalid', message: 'Provider is required.' }
        });
      return reply.code(503).send({
        error: { code: 'channel_binding_unavailable', message: 'Channel binding is unavailable.' }
      });
    }
    return reply.send({ provider, code, expiresInSeconds: CHANNEL_BINDING_CODE_TTL_MS / 1000 });
  });

  // self external-identities
  app.get('/api/self/v1/external-identities', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const rows = await pool
      .query<QueryResultRow>(
        `SELECT * FROM identity_external_identities WHERE identity_user_id = $2 AND EXISTS (SELECT 1 FROM identity_users u WHERE u.id=identity_user_id AND u.tenant_id=$1) LIMIT 50`,
        [actor.tenantId, actor.userId]
      )
      .catch(() => ({ rows: [] as QueryResultRow[] }));
    return reply.send({
      data: rows.rows.map((r) => ({ id: r['id'], provider: r['provider'], openId: r['open_id'] }))
    });
  });

  app.post('/api/self/v1/external-identities/delete', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as { id?: string };
    const id = String(body['id'] ?? '');
    const deleted = await pool.query(
      'DELETE FROM identity_external_identities WHERE id = $1 AND identity_user_id = $3 AND EXISTS (SELECT 1 FROM identity_users u WHERE u.id=identity_user_id AND u.tenant_id=$2) RETURNING id',
      [id, actor.tenantId, actor.userId]
    );
    if (!deleted.rowCount)
      return reply.code(404).send({ error: { code: 'not_found', message: 'Identity not found.' } });
    return reply.send({ id, status: 'deleted' });
  });

  // matter misc — literal registrations (loop-registered routes are
  // invisible to static discovery). The impact projection engine and the
  // message-assignment store are not composed in this profile, so reads
  // explicitly report unavailable. GET /api/self/v1/matter/update lives in matter.ts as an
  // explicit 405 — the update contract speaks POST only.
  app.get('/api/self/v1/matter-impact', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  app.get('/api/self/v1/matter-message-assignments', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/self/v1/matter-message-assignments', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/self/v1/matter-relations', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  app.get('/api/self/v1/models/revisions', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  // misc
  app.get('/api/self/v1/quota', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const query = request.query as { month?: unknown; period?: unknown };
    if (query.month !== undefined && typeof query.month !== 'string')
      return reply
        .code(400)
        .send({ error: { code: 'invalid_billing_month', message: 'Invalid month' } });
    try {
      return reply.send(
        await new MonthlyBudgetService(pool).userView(
          actor.tenantId,
          actor.userId,
          query.period === 'billing' ? undefined : (query.month as string | undefined)
        )
      );
    } catch (error) {
      if (error instanceof MonthlyBudgetError)
        return reply
          .code(error.httpStatus)
          .send({ error: { code: error.code, message: 'Quota is unavailable' } });
      throw error;
    }
  });

  registerWorkflowCatalogRoutes(app, {
    ...options.workflowCatalog,
    resolveActor,
    resolveActors: async (request) => {
      const current = resolveActor(request);
      return request.resourceActors ?? (current ? [current] : []);
    },
    canManage: (actor) => options.authorize(actor, 'agent.manage'),
    canUse: (actor) => options.authorize(actor, 'workspace.access')
  });

  app.get('/api/self/v1/workspace/sandbox', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({ sandbox: null, available: false });
  });

  // Sandbox service workspace launch target: both workspace panels build
  // `/api/self/v1/workspace/sandboxes/{id}/services/{name}/{?tid=…}` and
  // open it as an embedded surface. No sandbox fleet adapter is composed in
  // this profile, so every variant answers an honest 503 — the workspace
  // page cannot be faked.
  const sandboxServiceUnavailable = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply.code(503).send({
      error: {
        code: 'sandbox_service_unavailable',
        message: 'Sandbox service workspaces require the sandbox fleet adapter, not composed.'
      }
    });
  app.get(
    '/api/self/v1/workspace/sandboxes/:sandboxId/services/:serviceName/:scope',
    sandboxServiceUnavailable
  );
  app.get(
    '/api/self/v1/workspace/sandboxes/:sandboxId/services/:serviceName/',
    sandboxServiceUnavailable
  );
  app.get(
    '/api/self/v1/workspace/sandboxes/:sandboxId/services/:serviceName',
    sandboxServiceUnavailable
  );

  // ==================== agent center ====================
  app.get('/api/v1/agent-center/agents', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  registerAgentReleaseGrantRoutes(app, pool, permitted);

  // ==================== identity governance ====================
  app.get('/api/v1/identity/sso-governance', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({ overview: [] });
  });

  const syncOrganization = async (
    request: FastifyRequest,
    reply: FastifyReply,
    mode: 'preview' | 'apply'
  ) => {
    const actor = await permitted(request, reply, 'team.manage');
    if (!actor) return reply;
    if (!(await options.authorize(actor, 'user.create')))
      return reply
        .code(403)
        .send({ error: { code: 'forbidden', message: 'User creation permission required.' } });
    if (!options.orgSync) return unavailable(reply);
    const provider = (request.query as { provider?: string }).provider;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (
      !['feishu', 'dingtalk'].includes(provider ?? '') ||
      (body['strategy'] !== 'merge' && body['strategy'] !== 'replace')
    )
      return reply.code(400).send({
        error: { code: 'invalid_sync_request', message: 'Provider and strategy are required.' }
      });
    const input: OrgSyncInput = {
      ...actor,
      actorId: actor.userId,
      loginHostname: request.hostname.toLowerCase(),
      provider: provider as 'feishu' | 'dingtalk',
      strategy: body['strategy'],
      targetTeamId: typeof body['targetTeamId'] === 'string' ? body['targetTeamId'] : '',
      idempotencyKey: String(request.headers['idempotency-key'] ?? ''),
      confirmReplace: body['confirmReplace'] === true,
      ...(typeof body['snapshotDigest'] === 'string'
        ? { snapshotDigest: body['snapshotDigest'] }
        : {})
    };
    try {
      return await options.orgSync[mode](input);
    } catch (error) {
      if (error instanceof OrgSyncError)
        return reply
          .code(error.status)
          .send({ error: { code: error.code, message: error.message } });
      return reply.code(503).send({
        error: { code: 'org_sync_unavailable', message: 'Organization sync could not complete.' }
      });
    }
  };
  // ==================== org sync ====================
  app.post('/api/v1/org/sync/preview', async (request, reply) =>
    syncOrganization(request, reply, 'preview')
  );
  app.post('/api/v1/org/sync/apply', async (request, reply) =>
    syncOrganization(request, reply, 'apply')
  );

  // ==================== settings ====================
  app.get('/api/v1/settings/default-initial-password', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/v1/settings/default-initial-password/upsert', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.get('/api/v1/settings/email-domains', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/v1/settings/email-domains/upsert', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  // ==================== skill imports ====================
  app.post('/api/v1/skill-imports', async (request, reply) => {
    const actor = await permitted(request, reply, 'tenant.skill-imports.create');
    if (!actor) return reply;
    if (!options.skillImports) return unavailable(reply);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body))
      return reply
        .code(400)
        .send({ error: { code: 'invalid_skill', message: 'A skill source is required.' } });
    try {
      return await options.skillImports.import(
        actor.tenantId,
        actor.userId,
        request.body as SkillImportRequest
      );
    } catch (error) {
      if (error instanceof SkillError)
        return reply
          .code(error.code === 'skill_conflict' ? 409 : 400)
          .send({ error: { code: error.code, message: error.message } });
      return reply.code(503).send({
        error: {
          code: 'skill_source_unavailable',
          message: 'Skill source could not be imported.'
        }
      });
    }
  });
  app.get('/api/v1/skill-imports/markets', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({
      data: [
        {
          id: 'github',
          displayName: 'GitHub SKILL.md',
          supportsSearch: false,
          homepage: 'https://github.com'
        }
      ]
    });
  });
  app.post('/api/v1/skill-imports/preview', async (request, reply) => {
    const actor = await permitted(request, reply, 'tenant.skill-imports.preview');
    if (!actor) return reply;
    if (!options.skillImports) return unavailable(reply);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body))
      return reply
        .code(400)
        .send({ error: { code: 'invalid_skill', message: 'A skill source is required.' } });
    try {
      return await options.skillImports.preview(actor.tenantId, request.body as SkillImportRequest);
    } catch (error) {
      if (error instanceof SkillError)
        return reply.code(400).send({ error: { code: error.code, message: error.message } });
      return reply.code(503).send({
        error: {
          code: 'skill_source_unavailable',
          message: 'Skill source could not be imported.'
        }
      });
    }
  });
  app.post('/api/v1/skill-imports/search', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  // ==================== usage ====================
  app.post('/api/v1/usage/exports', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.get('/api/v1/usage/exports/detail', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return reply.send({ export: null });
  });
  app.get('/api/v1/usage/health', async (request, reply) => {
    const actor = await auth(request, reply);
    if (!actor) return reply;
    const state = await pool.query<{ lag: number }>(
      "SELECT count(*)::int AS lag FROM usage_outbox WHERE event->>'tenantId'=$1",
      [actor.tenantId]
    );
    const lag = state.rows[0]!.lag;
    return reply.send({ healthy: lag === 0, lag });
  });
  app.post('/api/v1/usage/recalculations', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  // ==================== workflow materials ====================
  app.get('/api/v1/workflow-materials/security', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  // ==================== center misc ====================
  app.get('/api/center/v1/integrations/feishu/events', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });

  app.get('/api/center/v1/observability/summary', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/center/v1/observability/alerts/actions', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
  app.post('/api/center/v1/observability/notification-channels/upsert', async (request, reply) => {
    await auth(request, reply);
    if (reply.sent) return reply;
    return unavailable(reply);
  });
}
