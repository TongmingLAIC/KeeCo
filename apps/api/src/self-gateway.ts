import { z } from 'zod';
import { readResourceIdentity } from '@keeco/identity';
import { gatewayKeyTransferSchema } from '@keeco/contracts';
import {
  keyModelIds,
  keyExpiration,
  auditKeyCopy,
  validKeyModelScope,
  type KeyCatalog
} from './gateway-key-models.js';
import {
  nativeGatewayInference,
  registerNativeMediaRoutes,
  type NativeGatewayOptions,
  type NativeGatewayActor
} from './gateway-native.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import {
  DEFAULT_GATEWAY_MAX_BODY_BYTES,
  GatewayKeyError,
  securityPolicyRefusal,
  type GatewaySecurityPolicyService,
  type GatewayKeyService
} from '@keeco/model-gateway';
import { TLSSocket } from 'node:tls';

/**
 * Self-service MaaS gateway — the session-authenticated inference surface
 * the frontend calls with the browser cookie. Three groups:
 *
 * - API key management: the user's own gateway keys (list, create, delete)
 *   through the existing GatewayKeyService.
 * - Model listing: the OpenAI-compatible model list from the database model
 *   catalog the tenant is authorized to use.
 * - Inference endpoints: chat/completions proxies through the database
 *   model dispatch client (resolve → authorize → provider HTTP call →
 *   meter). The anthropic/responses protocol variants and the GET history
 *   reads answer honest 503 until those adapters compose.
 */

export interface SelfGatewayRouteOptions extends NativeGatewayOptions {
  pool: Pool;
  keyCatalog?: KeyCatalog;
  auditCopy?: typeof auditKeyCopy;
  keys: GatewayKeyService | null;
  securityPolicies?: GatewaySecurityPolicyService;
  /**
   * Ad-hoc (non-dispatched) session inference: per-request principal AND
   * identifier, resolved through the same single verified resolution as
   * dispatched runs but WITHOUT fabricating a trusted InvocationContext —
   * the ModelClient port reserves that for sealed run bindings and refuses
   * hand-built ones (model_route_drift).
   */
  modelCall:
    | ((input: {
        tenantId: string;
        userId: string;
        accountAuthentication?: import('@keeco/identity').ResourceAuthentication;
        modelIdentifier: string;
        generate: { transcript: unknown[]; tools: unknown[]; stream: boolean };
      }) => Promise<{
        content?: string | null;
        usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
      }>)
    | null;
  /** Authorized model identifiers for the tenant (from the model catalog). */
  listAuthorizedModels: (
    tenantId: string,
    userId?: string,
    accountAuthentication?: import('@keeco/identity').ResourceAuthentication
  ) => Promise<Array<{ id: string; name: string }>>;
  resolveActor: (request: FastifyRequest) => NativeGatewayActor | null;
}

export function registerSelfGatewayRoutes(
  app: FastifyInstance,
  options: SelfGatewayRouteOptions
): void {
  const { pool, keys, modelCall, listAuthorizedModels, resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<NativeGatewayActor | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const owner = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return null;
    const identity = await readResourceIdentity(pool, {
      ...(actor.accountAuthentication ? { account: actor.accountAuthentication } : {}),
      user: { tenantId: actor.tenantId, id: actor.userId }
    });
    if (!identity?.accountId || !keys || !options.keyCatalog) {
      reply.code(identity ? 503 : 403).send({
        error: { code: 'gateway_unavailable', message: '无法确认密钥归属或网关不可用。' }
      });
      return null;
    }
    return { actor, accountId: identity.accountId, keys, models: options.keyCatalog };
  };
  const input = z.strictObject({
    name: z.string().trim().min(1).max(128),
    modelScope: keyModelIds,
    expiresAt: keyExpiration
  });
  const view = (key: import('@keeco/model-gateway').GatewayApiKeyView) => ({
    id: key.id,
    name: key.name,
    status: key.status,
    tokenPreview: key.tokenPreview,
    modelScope: key.scopes.models,
    expiresAt: key.expiresAt,
    lastUsedAt: key.lastUsedAt,
    createdAt: key.createdAt,
    recoverable: key.recoverable
  });
  app.get('/api/self/v1/gateway/api-keys', async (request, reply) => {
    const ctx = await owner(request, reply);
    if (!ctx) return reply;
    const rows = await ctx.keys.list(ctx.actor.tenantId, ctx.accountId);
    return {
      data: rows
        .filter(
          (k) => !k.serviceAccountId && k.ownerAccountId === ctx.accountId && k.status === 'active'
        )
        .map(view)
    };
  });
  app.get('/api/self/v1/gateway/api-keys/models', async (request, reply) => {
    const ctx = await owner(request, reply);
    if (!ctx) return reply;
    return { data: await ctx.models(ctx.actor) };
  });
  app.post('/api/self/v1/gateway/api-keys', async (request, reply) => {
    const ctx = await owner(request, reply);
    if (!ctx) return reply;
    const parsed = input.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: { code: 'invalid_key_scopes', message: '请填写名称、至少一个模型和有效期。' }
      });
    const { name, modelScope, expiresAt } = parsed.data;
    const available = await ctx.models(ctx.actor, false, modelScope);
    if (!validKeyModelScope(modelScope, available))
      return reply.code(403).send({
        error: { code: 'gateway_scope_denied', message: '请选择可用且调用标识不重复的模型。' }
      });
    if (!ctx.keys.canSeal)
      return reply
        .code(503)
        .send({ error: { code: 'gateway_unavailable', message: '密钥加密服务不可用。' } });
    const { key } = await ctx.keys.create({
      tenantId: ctx.actor.tenantId,
      userId: ctx.actor.userId,
      ownerAccountId: ctx.accountId,
      name,
      scopes: { models: modelScope },
      expiresAt
    });
    return reply.code(201).send(view(key));
  });
  const transferInput = gatewayKeyTransferSchema.pick({ ticket: true });
  for (const action of ['copy', 'rotate', 'delete', 'transfer', 'transfer/cancel'] as const) {
    app.post('/api/self/v1/gateway/api-keys/' + action, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const ctx = await owner(request, reply);
      if (!ctx) return reply;
      const { tenantId } = ctx.actor;
      const id = z.uuid().safeParse((request.query as { id?: unknown }).id);
      if (!id.success)
        return reply
          .code(400)
          .send({ error: { code: 'invalid_request', message: '无效的密钥标识。' } });
      try {
        if (action === 'transfer' || action === 'transfer/cancel') {
          const origin = gatewayKeyTransferSchema.shape.origin.safeParse(request.headers.origin);
          if (!origin.success || new URL(origin.data).host !== request.host)
            return reply.code(403).send({
              error: { code: 'origin_mismatch', message: '请在当前 KeeCo 网页操作。' }
            });
          if (action === 'transfer') {
            if (!z.strictObject({}).safeParse(request.body).success)
              return reply
                .code(400)
                .send({ error: { code: 'invalid_request', message: '请求无效。' } });
            return await ctx.keys.issueTransfer(tenantId, id.data, ctx.accountId);
          }
          const input = transferInput.safeParse(request.body);
          if (!input.success)
            return reply
              .code(400)
              .send({ error: { code: 'invalid_request', message: '二维码无效。' } });
          const cancelled = await ctx.keys.cancelTransfer(
            tenantId,
            id.data,
            ctx.accountId,
            input.data.ticket
          );
          return { cancelled };
        }
        if (action === 'copy') {
          const token = await ctx.keys.copy(tenantId, id.data, { accountId: ctx.accountId });
          await (options.auditCopy ?? auditKeyCopy)(pool, ctx.actor, id.data);
          return { token };
        }
        const owned = await ctx.keys.list(tenantId, ctx.accountId);
        const key = owned.find(
          (k) => !k.serviceAccountId && k.ownerAccountId === ctx.accountId && k.id === id.data
        );
        if (!key) throw new GatewayKeyError('gateway_key_not_found', '密钥不存在');
        if (action === 'delete') return view(await ctx.keys.revoke(tenantId, id.data));
        if (!ctx.keys.canSeal || !keyModelIds.safeParse(key.scopes.models).success)
          throw new GatewayKeyError('gateway_key_not_found', '密钥不存在');
        return view((await ctx.keys.rotate(tenantId, id.data)).key);
      } catch (err) {
        if (!(err instanceof GatewayKeyError)) throw err;
        return reply
          .code(err.code === 'gateway_key_not_found' ? 404 : 403)
          .send({ error: { code: err.code, message: '密钥不可用，请刷新列表或重新创建。' } });
      }
    });
  }

  app.post('/api/llm/v1/key-transfer/redeem', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const unavailable = () =>
      reply.code(410).send({
        error: {
          code: 'gateway_key_transfer_unavailable',
          message: '二维码已失效，请在 Web 重新生成。'
        }
      });
    const parsed = transferInput.safeParse(request.body);
    if (!parsed.success || !keys) return unavailable();
    try {
      const { token, id, tenantId, userId } = await keys.redeemTransfer(
        parsed.data.ticket,
        async (user) => (await readResourceIdentity(pool, { user }))?.accountId ?? null
      );
      await (options.auditCopy ?? auditKeyCopy)(pool, { tenantId, userId }, id);
      return { token };
    } catch (error) {
      if (error instanceof GatewayKeyError) return unavailable();
      throw error;
    }
  });

  // ---- model listing (OpenAI-compatible shape) ----
  app.get('/api/self/v1/gateway/models', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    const models = await listAuthorizedModels(
      actor.tenantId,
      actor.userId,
      actor.accountAuthentication
    );
    return reply.send({
      object: 'list',
      data: models.map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: 'keeco',
        created: 0
      }))
    });
  });

  // ---- inference: chat/completions ----
  app.post(
    '/api/self/v1/gateway/chat/completions',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      if (options.nativeCall)
        return nativeGatewayInference(request, reply, actor, options, 'openai.chat');
      if (!modelCall) {
        return reply.code(503).send({
          error: {
            code: 'model_dispatch_unavailable',
            message: 'The session model inference plane is not composed.'
          }
        });
      }
      const body = (request.body ?? {}) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
        stream?: boolean;
      };
      const model = String(body['model'] ?? '').trim();
      if (model === '') {
        return reply
          .status(400)
          .send({ error: { code: 'invalid_request', message: 'model is required.' } });
      }
      const messages = body['messages'] ?? [];
      if (!Array.isArray(messages) || messages.length === 0) {
        return reply.status(400).send({
          error: { code: 'invalid_request', message: 'messages must be a non-empty array.' }
        });
      }
      const policy = await options.securityPolicies?.get(actor.tenantId);
      if (policy) {
        const refusal = securityPolicyRefusal(policy, {
          body: request.body,
          mtls: request.raw.socket instanceof TLSSocket && request.raw.socket.authorized
        });
        if (refusal)
          return reply.code(refusal === 'body_too_large' ? 413 : 403).send({
            error: { code: refusal, message: 'Gateway security policy denied the request.' }
          });
      }
      if (
        body.stream ||
        messages.some(
          (message) =>
            typeof message.content !== 'string' ||
            !['user', 'assistant', 'system'].includes(message.role)
        ) ||
        ('tools' in body && Array.isArray(body.tools) && body.tools.length)
      )
        return reply.code(503).send({
          error: {
            code: 'gateway_protocol_unavailable',
            message: 'This request requires the native model gateway.'
          }
        });
      // Map the OpenAI wire shape to the runtime's transcript format, execute
      // through the dispatch client, and map back. Non-streaming only here;
      // SSE assembly composes with the streaming adapter set.
      const transcript = messages.map((msg) => ({
        role: msg.role === 'assistant' ? 'assistant' : msg.role === 'system' ? 'system' : 'user',
        content: [{ type: 'text', text: String(msg.content ?? '') }]
      }));
      if (policy?.systemPrompt)
        transcript.unshift({
          role: 'system',
          content: [{ type: 'text', text: policy.systemPrompt }]
        });
      try {
        const response = await modelCall({
          tenantId: actor.tenantId,
          userId: actor.userId,
          ...(actor.accountAuthentication
            ? { accountAuthentication: actor.accountAuthentication }
            : {}),
          modelIdentifier: model,
          generate: { transcript, tools: [], stream: false }
        });
        if (
          policy &&
          securityPolicyRefusal(policy, {
            body: request.body,
            mtls: false,
            output: response.content ?? ''
          })
        )
          return reply.code(403).send({
            error: {
              code: 'security_rule_denied',
              message: 'Gateway security policy denied the response.'
            }
          });
        return reply.send({
          id: newEntityId(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: response.content ?? '' },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: response.usage?.promptTokens ?? 0,
            completion_tokens: response.usage?.completionTokens ?? 0,
            total_tokens: response.usage?.totalTokens ?? 0
          }
        });
      } catch (error) {
        return reply.code(502).send({
          error: {
            code: 'model_dispatch_failed',
            message: `The model dispatch failed: ${error instanceof Error ? error.message : 'unknown'}`
          }
        });
      }
    }
  );

  // ---- honest boundaries for uncomposed protocol surfaces ----
  // Registered with literal paths (not a loop) so static route discovery in
  // scripts/lib/api-coverage.mjs can attribute them to this file.
  app.get('/api/self/v1/gateway', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });
  app.get('/api/self/v1/gateway/anthropic/messages', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });
  app.get('/api/self/v1/gateway/responses', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });

  app.get('/api/self/v1/gateway/models/:model', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'POST /api/self/v1/gateway/models/{model}:generateContent.'
      }
    });
  });
  app.post(
    '/api/self/v1/gateway/models/:model',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      const match = /^(.*):(generateContent|streamGenerateContent)$/.exec(
        (request.params as { model: string }).model
      );
      if (!match)
        return reply
          .code(400)
          .send({ error: { code: 'invalid_request', message: 'Unsupported Gemini action.' } });
      return nativeGatewayInference(
        request,
        reply,
        actor,
        options,
        'gemini.generate_content',
        match[2] === 'streamGenerateContent' ? 'stream' : 'inference',
        match[1]
      );
    }
  );
  // GET chat/completions (history read) — honest boundary
  app.get('/api/self/v1/gateway/chat/completions', async (_request, reply) => {
    return reply.code(503).send({
      error: {
        code: 'gateway_history_unavailable',
        message:
          'Chat completion history reads require the usage tracing projection; not yet composed.'
      }
    });
  });
  app.post(
    '/api/self/v1/gateway/responses',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.responses');
    }
  );
  app.post(
    '/api/self/v1/gateway/embeddings',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.embeddings');
    }
  );
  app.post(
    '/api/self/v1/gateway/responses/input_tokens',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      return actor
        ? nativeGatewayInference(request, reply, actor, options, 'openai.responses', 'count_tokens')
        : reply;
    }
  );
  app.post(
    '/api/self/v1/gateway/anthropic/messages',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'anthropic.messages');
    }
  );
  registerNativeMediaRoutes(app, '/api/self/v1/gateway', requireActor, options);
  app.post(
    '/api/self/v1/gateway/anthropic/messages/count_tokens',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireActor(request, reply);
      return actor
        ? nativeGatewayInference(
            request,
            reply,
            actor,
            options,
            'anthropic.messages',
            'count_tokens'
          )
        : reply;
    }
  );
}
