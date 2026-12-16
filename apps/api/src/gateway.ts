import type { KeyAccess } from './gateway-key-models.js';
import {
  nativeGatewayInference,
  registerNativeMediaRoutes,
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

/**
 * API-key gateway — the OpenAI-compatible inference surface external coding
 * agents call with `Authorization: Bearer <gateway key>`. The same verified
 * resolution underneath as the session-authenticated self gateway
 * (self-gateway.ts): model list from the tenant-authorized catalog, chat
 * completions proxied through the ad-hoc model dispatch client.
 *
 * Protocol variants whose serving adapters are not composed (anthropic
 * messages, responses, embeddings, gemini generateContent) answer honest 503
 * boundaries — never a fabricated envelope. The bare BaseURL prefixes the
 * documentation strings reference (`/api/gateway/anthropic`,
 * `/api/gateway/anthropic/v1`) hold no resource and answer 404.
 */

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

interface GatewayActor {
  tenantId: string;
  userId: string;
  keyScopes: Record<string, unknown>;
  serviceAccountId?: string;
  resolveModel?: (model: string) => string;
  scopedModels?: Array<{ id: string; name: string }>;
  gatewayKeyId: string;
  remoteAddress: string | null;
  authorizeModel: (model: string, protocol: string) => Promise<void>;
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
        error: { code: 'invalid_api_key', message: 'A valid gateway API key is required.' }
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
          error: { code: 'invalid_api_key', message: 'A valid gateway API key is required.' }
        });
        return null;
      }
      const available = await access?.(key, remoteAddress);
      const resolveModel = (value: string) => {
        if (!available) return value;
        const exact = available.find((m) => m.id === value);
        const matches = exact ? [exact] : available.filter((m) => m.modelId === value);
        if (matches.length !== 1)
          throw new GatewayAuthError('gateway_scope_denied', 403, 'Model is outside the key grant');
        return matches[0]!.id;
      };
      return {
        ...(available
          ? {
              resolveModel,
              scopedModels: available.map((m) => ({
                id:
                  available.filter((a) => a.modelId === m.modelId).length === 1 &&
                  !available.some((a) => a.id === m.modelId)
                    ? m.modelId
                    : m.id,
                name: m.name
              }))
            }
          : {}),
        ...(key.serviceAccountId ? { serviceAccountId: key.serviceAccountId } : {}),
        tenantId: key.tenantId,
        userId,
        keyScopes: key.scopes ?? {},
        gatewayKeyId: key.id,
        remoteAddress,
        authorizeModel: async (model, protocol) => {
          // Re-read revocation, expiry and scopes immediately before dispatch.
          const current = await keys.verify(token).catch(() => {
            throw Object.assign(new Error('Gateway key rejected'), {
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
            throw Object.assign(new Error('Gateway key principal changed'), {
              httpStatus: 401,
              code: 'invalid_api_key'
            });
          }
          assertGatewayKeyAddress(current.scopes ?? {}, remoteAddress);
          const id = resolveModel(model);
          assertGatewayKeyScope(current.scopes ?? {}, protocol, id);
          if (
            access &&
            !(await access(current, remoteAddress, protocol, id)).some((m) => m.id === id)
          )
            throw new GatewayAuthError('gateway_scope_denied', 403, 'Model access was revoked');
        }
      };
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        reply.code(error.httpStatus).send({ error: { code: error.code, message: error.message } });
        return null;
      }
      reply.code(401).send({
        error: { code: 'invalid_api_key', message: 'A valid gateway API key is required.' }
      });
      return null;
    }
  };
}

export function registerGatewayRoutes(app: FastifyInstance, options: GatewayRouteOptions): void {
  const { modelCall, listAuthorizedModels } = options;
  const requireKey = gatewayKeyAdmission(options.keys, options.keyAccess);

  // ---- model listing (OpenAI-compatible shape) ----
  app.get('/api/gateway/v1/models', async (request, reply) => {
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
    '/api/gateway/v1/chat/completions',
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
            message: 'The gateway inference plane is not composed.'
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
          .send({ error: { code: 'invalid_request', message: 'model is required.' } });
      }
      const messages = body['messages'] ?? [];
      if (!Array.isArray(messages) || messages.length === 0) {
        return reply.code(400).send({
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
          return reply.code(403).send({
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
        await actor.authorizeModel(model, 'openai.chat');
        const response = await modelCall({
          tenantId: actor.tenantId,
          userId: actor.userId,
          modelIdentifier: actor.resolveModel?.(model) ?? model,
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
        const refusal = error as { httpStatus?: number; code?: string };
        if (refusal.httpStatus === 401 || refusal.httpStatus === 403)
          return reply.code(refusal.httpStatus).send({
            error: {
              code: refusal.code,
              message: 'Gateway API key denied the request.'
            }
          });
        return reply.code(502).send({
          error: {
            code: 'model_dispatch_failed',
            message: `The model dispatch failed: ${error instanceof Error ? error.message : 'unknown'}`
          }
        });
      }
    }
  );

  // The inference route speaks POST only; a GET is a method mismatch, not a
  // missing dependency.
  app.get('/api/gateway/v1/chat/completions', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'POST /api/gateway/v1/chat/completions with a gateway API key.'
      }
    });
  });

  // Native inference uses POST; GET must not suggest the composed protocol is unavailable.
  app.get('/api/gateway/v1/responses', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });
  app.post(
    '/api/gateway/v1/responses',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.responses');
    }
  );
  app.get('/api/gateway/v1/embeddings', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });
  app.post(
    '/api/gateway/v1/embeddings',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'openai.embeddings');
    }
  ); // Gemini generateContent template (`models/{model}:generateContent`): one
  // path segment after /models/ carries both the model id and the action.
  app.get('/api/gateway/v1/models/:model', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'POST /api/gateway/v1/models/{model}:generateContent.'
      }
    });
  });
  app.post(
    '/api/gateway/v1/models/:model',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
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
  app.get('/api/gateway/anthropic/v1/messages', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: 'Use POST for inference on this endpoint.'
      }
    });
  });
  app.post(
    '/api/gateway/anthropic/v1/messages',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      if (!actor) return reply;
      return nativeGatewayInference(request, reply, actor, options, 'anthropic.messages');
    }
  );
  // Bare BaseURL prefixes referenced by the documentation strings: no
  // resource lives at these paths.
  app.get('/api/gateway/anthropic', async (_request, reply) => {
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: 'No resource at this BaseURL prefix.' } });
  });
  app.get('/api/gateway/anthropic/v1', async (_request, reply) => {
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: 'No resource at this BaseURL prefix.' } });
  });
  registerNativeMediaRoutes(app, '/api/gateway/v1', requireKey, options);
  app.post(
    '/api/gateway/v1/responses/input_tokens',
    { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
    async (request, reply) => {
      const actor = await requireKey(request, reply);
      return actor
        ? nativeGatewayInference(request, reply, actor, options, 'openai.responses', 'count_tokens')
        : reply;
    }
  );
  app.post(
    '/api/gateway/anthropic/v1/messages/count_tokens',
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
