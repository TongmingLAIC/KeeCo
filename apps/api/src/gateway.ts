import type { KeyAccess } from './gateway-key-models.js';
import {
  nativeGatewayInference,
  registerNativeMediaRoutes,
  type NativeGatewayActor,
  type NativeGatewayOptions
} from './gateway-native.js';
import {
  DEFAULT_GATEWAY_MAX_BODY_BYTES,
  GatewayAuthError,
  securityPolicyRefusal,
  type GatewaySecurityPolicyService
} from '@keeco/model-gateway';
import { TLSSocket } from 'node:tls';
import {
  assertGatewayKeyAddress,
  assertGatewayKeyScope,
  gatewayKeyScopeAllows
} from './gateway-key-policy.js';
import { newEntityId } from '@keeco/ids';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GatewayKeyService } from '@keeco/model-gateway';

export interface GatewayRouteOptions extends NativeGatewayOptions {
  keys: GatewayKeyService | null;
  keyAccess?: KeyAccess;
  securityPolicies?: GatewaySecurityPolicyService;
  /** Same ad-hoc inference port the self gateway uses (see self-gateway.ts). */
  modelCall:
    | ((input: {
        tenantId: string;
        userId: string;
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
    userId?: string
  ) => Promise<Array<{ id: string; name: string }>>;
}

interface GatewayActor extends NativeGatewayActor {
  keyScopes: Record<string, unknown>;
  scopedModels?: Array<{ id: string; name: string }>;
  gatewayKeyId: string;
  remoteAddress: string | null;
  authorizeModel: (id: string, protocol: string) => Promise<void>;
}

export function gatewayKeyAdmission(
  keys: Pick<GatewayKeyService, 'verify'> | null,
  access?: KeyAccess
) {
  /**
   * Bearer gateway-key admission, mirroring the websearch gateway profile:
   * service-account keys act as their service subject, personal keys as
   * their user. Anything unverifiable fails closed into 401.
   */
  return async (request: FastifyRequest, reply: FastifyReply): Promise<GatewayActor | null> => {
    const header = request.headers.authorization;
    const vendorHeader = request.headers['x-api-key'] ?? request.headers['x-goog-api-key'];
    const token = header?.startsWith('Bearer ')
      ? header.slice('Bearer '.length).trim()
      : typeof vendorHeader === 'string'
        ? vendorHeader.trim()
        : '';
    if (token === '' || !keys) {
      reply.code(401).send({
        error: { code: 'invalid_api_key', message: '需要有效的网关 API Key。' }
      });
      return null;
    }
    try {
      const key = await keys.verify(token);
      // Fastify resolves the peer through only the host-configured trusted proxies.
      const remoteAddress = request.ip ?? null;
      assertGatewayKeyAddress(key.scopes ?? {}, remoteAddress);
      const userId = key.serviceAccountId ?? key.userId ?? '';
      if (userId === '' || (access && !key.recoverable)) {
        reply.code(401).send({
          error: { code: 'invalid_api_key', message: '需要有效的网关 API Key。' }
        });
        return null;
      }
      const available = await access?.(key, remoteAddress);
      // Different owners can register the same provider and model. Never pick one by order.
      const unique = available?.filter(
        (m) => !available.some((other) => other.id !== m.id && other.modelId === m.modelId)
      );
      const granted = (field: 'modelId' | 'id', value: string) => {
        const model = unique?.find((m) => m[field] === value);
        if (!model)
          throw new GatewayAuthError(
            'gateway_scope_denied',
            403,
            '当前 API Key 无权访问所选模型。'
          );
        return model;
      };
      return {
        ...(unique
          ? {
              resolveModel: (value: string) => granted('modelId', value).id,
              publicModelId: (id: string) => granted('id', id).modelId,
              scopedModels: unique.map((m) => ({ id: m.modelId, name: m.name }))
            }
          : {}),
        ...(key.serviceAccountId ? { serviceAccountId: key.serviceAccountId } : {}),
        tenantId: key.tenantId,
        userId,
        keyScopes: key.scopes ?? {},
        gatewayKeyId: key.id,
        remoteAddress,
        authorizeModel: async (id, protocol) => {
          // Re-read revocation, expiry and scopes immediately before dispatch.
          const current = await keys.verify(token).catch(() => {
            throw Object.assign(new Error('网关 API Key 已失效，请重新创建。'), {
              httpStatus: 401,
              code: 'invalid_api_key'
            });
          });
          if (
            current.id !== key.id ||
            current.ownerAccountId !== key.ownerAccountId ||
            current.serviceAccountId !== key.serviceAccountId ||
            current.tenantId !== key.tenantId ||
            (current.serviceAccountId ?? current.userId ?? '') !== userId
          ) {
            throw Object.assign(new Error('网关 API Key 的归属已变化，请重新创建。'), {
              httpStatus: 401,
              code: 'invalid_api_key'
            });
          }
          assertGatewayKeyAddress(current.scopes ?? {}, remoteAddress);
          assertGatewayKeyScope(current.scopes ?? {}, protocol, id);
          if (
            access &&
            !(await access(current, remoteAddress, protocol, id)).some(
              (m) => m.id === id && m.modelId === granted('id', id).modelId
            )
          )
            throw new GatewayAuthError('gateway_scope_denied', 403, '所选模型的访问权限已撤销。');
        }
      };
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        reply.code(error.httpStatus).send({ error: { code: error.code, message: error.message } });
        return null;
      }
      reply.code(401).send({
        error: { code: 'invalid_api_key', message: '需要有效的网关 API Key。' }
      });
      return null;
    }
  };
}

export function registerGatewayRoutes(app: FastifyInstance, options: GatewayRouteOptions): void {
  const { modelCall, listAuthorizedModels } = options;
  const requireKey = gatewayKeyAdmission(options.keys, options.keyAccess);

  // ---- model listing (OpenAI-compatible shape) ----
  app.get('/api/llm/v1/models', async (request, reply) => {
    const actor = await requireKey(request, reply);
    if (!actor) return reply;
    const models = actor.scopedModels ?? (await listAuthorizedModels(actor.tenantId, actor.userId));
    return reply.send({
      object: 'list',
      data: models
        .filter(
          (m) => actor.scopedModels || gatewayKeyScopeAllows(actor.keyScopes, 'models', [m.id])
        )
        .map((m) => ({
          id: m.id,
          object: 'model',
          owned_by: 'keeco',
          created: 0
        }))
    });
  });

  // ---- inference: chat/completions ----
  app.post(
    '/api/llm/v1/chat/completions',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      if (options.nativeCall)
        return nativeGatewayInference(request, reply, actor, options, 'openai.chat');
      if (!modelCall) {
        return reply.code(503).send({
          error: {
            code: 'model_dispatch_unavailable',
            message: '模型推理服务暂不可用，请稍后重试。'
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
          .code(400)
          .send({ error: { code: 'invalid_request', message: '请指定要调用的模型。' } });
      }
      const messages = body['messages'] ?? [];
      if (!Array.isArray(messages) || messages.length === 0) {
        return reply.code(400).send({
          error: { code: 'invalid_request', message: '请提供非空的对话消息列表。' }
        });
      }
      const policy = await options.securityPolicies?.get(actor.tenantId);
      if (policy) {
        const refusal = securityPolicyRefusal(policy, {
          body: request.body,
          mtls: request.raw.socket instanceof TLSSocket && request.raw.socket.authorized
        });
        if (refusal)
          return reply.code(403).send({
            error: { code: refusal, message: '网关安全策略拒绝此请求。' }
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
            message: '此请求需要原生模型网关，请改用非流式请求。'
          }
        });
      // Same mapping as the self gateway: OpenAI wire shape → runtime
      // transcript → dispatch → OpenAI completion envelope. Non-streaming.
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
        const modelIdentifier = actor.resolveModel?.(model) ?? model;
        await actor.authorizeModel(modelIdentifier, 'openai.chat');
        const response = await modelCall({
          tenantId: actor.tenantId,
          userId: actor.userId,
          modelIdentifier,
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
              message: '网关安全策略拒绝此响应。'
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
        const refusal = error as { httpStatus?: number; code?: string };
        if (refusal.httpStatus === 401 || refusal.httpStatus === 403)
          return reply.code(refusal.httpStatus).send({
            error: {
              code: refusal.code,
              message: '网关 API Key 拒绝了此请求。'
            }
          });
        return reply.code(502).send({
          error: {
            code: 'model_dispatch_failed',
            message: '模型调用失败，请稍后重试。'
          }
        });
      }
    }
  );

  // The inference route speaks POST only; a GET is a method mismatch, not a
  // missing dependency.
  app.get('/api/llm/v1/chat/completions', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '请使用 POST /api/llm/v1/chat/completions 并携带网关 API Key 发起推理。'
      }
    });
  });

  // Native inference uses POST; GET must not suggest the composed protocol is unavailable.
  app.get('/api/llm/v1/responses', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '此端点请使用 POST 发起推理。'
      }
    });
  });
  app.post(
    '/api/llm/v1/responses',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.responses');
    }
  );
  app.get('/api/llm/v1/embeddings', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '此端点请使用 POST 发起推理。'
      }
    });
  });
  app.post(
    '/api/llm/v1/embeddings',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.embeddings');
    }
  );
  app.get('/api/llm/v1/models/*', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '请使用 POST /api/llm/v1/models/{model}:generateContent。'
      }
    });
  });
  app.post(
    '/api/llm/v1/models/*',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      const match = /^(.*):(generateContent|streamGenerateContent)$/.exec(
        (request.params as { '*': string })['*']
      );
      if (!match)
        return reply
          .code(400)
          .send({ error: { code: 'invalid_request', message: '不支持的 Gemini 操作。' } });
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
  app.get('/api/llm/anthropic/v1/messages', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '此端点请使用 POST 发起推理。'
      }
    });
  });
  app.post(
    '/api/llm/anthropic/v1/messages',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'anthropic.messages');
    }
  );
  // Bare BaseURL prefixes referenced by the documentation strings: no
  // resource lives at these paths.
  app.get('/api/llm/anthropic', async (_request, reply) => {
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: '此 BaseURL 前缀下没有可用的资源。' } });
  });
  app.get('/api/llm/anthropic/v1', async (_request, reply) => {
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: '此 BaseURL 前缀下没有可用的资源。' } });
  });
  registerNativeMediaRoutes(app, '/api/llm/v1', requireKey, options);
  app.post(
    '/api/llm/v1/responses/input_tokens',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      return actor
        ? nativeGatewayInference(request, reply, actor, options, 'openai.responses', 'count_tokens')
        : reply;
    }
  );
  app.post(
    '/api/llm/anthropic/v1/messages/count_tokens',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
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
