import { registerNativeVideoRoutes } from './gateway-video.js';
import { Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  DEFAULT_GATEWAY_MAX_BODY_BYTES,
  securityPolicyRefusal,
  type GatewaySecurityPolicyService,
  type NativeModelCall
} from '@keeco/model-gateway';

export interface NativeGatewayOptions {
  nativeCall?: NativeModelCall | null;
  videoGateway?: import('@keeco/model-gateway').VideoGateway | null;
  securityPolicies?: GatewaySecurityPolicyService;
}

export interface NativeGatewayActor {
  gatewayKeyId?: string;
  serviceAccountId?: string;
  resolveModel?: (model: string) => string;
  publicModelId?: (id: string) => string;
  remoteAddress?: string | null;
  tenantId: string;
  userId: string;
  accountAuthentication?: import('@keeco/identity').ResourceAuthentication;
  authorizeModel?: (id: string, protocol: string) => Promise<void>;
}

export async function nativeGatewayInference(
  request: FastifyRequest,
  reply: FastifyReply,
  actor: NativeGatewayActor,
  options: NativeGatewayOptions,
  protocol: string,
  operation = 'inference',
  modelIdentifier?: string
) {
  if (!options.nativeCall)
    return reply.code(503).send({
      error: {
        code: 'gateway_protocol_unavailable',
        message: 'The native model gateway is not composed.'
      }
    });
  let body: Record<string, unknown> | FormData;
  try {
    if (Buffer.isBuffer(request.body))
      body = await new Response(new Uint8Array(request.body), {
        headers: { 'content-type': String(request.headers['content-type'] ?? '') }
      }).formData();
    else if (request.body && typeof request.body === 'object' && !Array.isArray(request.body))
      body = { ...(request.body as Record<string, unknown>) };
    else throw new Error('invalid body');
  } catch {
    return reply.code(400).send({
      error: { code: 'invalid_request', message: 'A JSON object or multipart body is required.' }
    });
  }
  const model = modelIdentifier ?? (body instanceof FormData ? body.get('model') : body['model']);
  if (typeof model !== 'string' || !model.trim())
    return reply.code(400).send({
      error: {
        code: 'invalid_request',
        message: 'model is required.'
      }
    });
  const policy = await options.securityPolicies?.get(actor.tenantId);
  const policyBody =
    body instanceof FormData
      ? Object.fromEntries(
          [...body].map(([key, value]) => [
            key,
            typeof value === 'string'
              ? value
              : { name: value.name, type: value.type, size: value.size }
          ])
        )
      : body;
  if (policy) {
    const refusal = securityPolicyRefusal(policy, {
      body: policyBody,
      mtls: request.raw.socket instanceof TLSSocket && request.raw.socket.authorized
    });
    const tooLarge =
      Buffer.isBuffer(request.body) &&
      request.body.byteLength > (policy.maxBodyBytes || DEFAULT_GATEWAY_MAX_BODY_BYTES);
    if (refusal || tooLarge)
      return reply.code(tooLarge || refusal === 'body_too_large' ? 413 : 403).send({
        error: {
          code: tooLarge ? 'body_too_large' : refusal,
          message: 'Gateway security policy denied the request.'
        }
      });
    // Text DLP cannot inspect arbitrary binary or multipart media. Refuse explicitly, never bypass it.
    if (
      policy.dlpEnabled &&
      (body instanceof FormData ||
        operation === 'stream' ||
        body['stream'] === true ||
        protocol.startsWith('openai.audio.') ||
        protocol.startsWith('openai.images.'))
    )
      return reply.code(403).send({
        error: {
          code: 'output_policy_unsupported_transport',
          message: 'The configured text output policy requires a non-streaming JSON response.'
        }
      });
    if (policy.systemPrompt && !(body instanceof FormData)) {
      if (protocol === 'openai.chat' && Array.isArray(body['messages']))
        body['messages'] = [{ role: 'system', content: policy.systemPrompt }, ...body['messages']];
      else if (protocol === 'openai.responses')
        body['instructions'] = [policy.systemPrompt, body['instructions']]
          .filter(Boolean)
          .join('\n\n');
      else if (protocol === 'anthropic.messages')
        body['system'] = [
          { type: 'text', text: policy.systemPrompt },
          ...(Array.isArray(body['system'])
            ? body['system']
            : typeof body['system'] === 'string'
              ? [{ type: 'text', text: body['system'] }]
              : [])
        ];
      else if (protocol === 'gemini.generate_content') {
        const current = body['systemInstruction'] as { parts?: unknown[] } | undefined;
        body['systemInstruction'] = {
          ...current,
          parts: [{ text: policy.systemPrompt }, ...(current?.parts ?? [])]
        };
      }
    }
  }
  const cancellation = new AbortController();
  const abort = () => {
    if (!reply.raw.writableFinished) cancellation.abort();
  };
  request.raw.on('aborted', abort);
  reply.raw.on('close', abort);
  const clear = () => {
    request.raw.off('aborted', abort);
    reply.raw.off('close', abort);
  };
  try {
    const headers: Record<string, string> = {};
    const resolved = actor.resolveModel?.(model.trim()) ?? model.trim();
    await actor.authorizeModel?.(resolved, protocol);
    for (const key of [
      'anthropic-version',
      'anthropic-beta',
      'openai-beta',
      'x-client-request-id',
      'x-codex-turn-state'
    ])
      if (typeof request.headers[key] === 'string') headers[key] = request.headers[key];
    const result = await options.nativeCall({
      ...actor,
      modelIdentifier: resolved,
      ...(actor.resolveModel && { responseModelId: model.trim() }),
      request: {
        protocol,
        operation,
        body,
        headers,
        signal: cancellation.signal,
        ...(actor.authorizeModel
          ? {
              validateInput: async () => actor.authorizeModel!(resolved, protocol)
            }
          : {})
      }
    });
    if (policy?.dlpEnabled) {
      const output = await new Response(result.body).text();
      if (securityPolicyRefusal(policy, { body: policyBody, mtls: false, output })) {
        clear();
        return reply.code(403).send({
          error: {
            code: 'security_rule_denied',
            message: 'Gateway security policy denied the response.'
          }
        });
      }
      clear();
      return reply.code(result.status).headers(result.headers).send(output);
    }
    const stream = Readable.fromWeb(result.body as Parameters<typeof Readable.fromWeb>[0]);
    stream.once('close', clear);
    stream.once('error', clear);
    return reply.code(result.status).headers(result.headers).send(stream);
  } catch (error) {
    clear();
    cancellation.abort();
    const safe = (error ?? {}) as {
      status?: unknown;
      statusCode?: unknown;
      httpStatus?: unknown;
      code?: unknown;
      retryAfterMs?: unknown;
    };
    const status =
      safe.code === 'quota_exceeded'
        ? 429
        : Number(safe.httpStatus ?? safe.status ?? safe.statusCode);
    if (
      status === 429 &&
      typeof safe.retryAfterMs === 'number' &&
      Number.isFinite(safe.retryAfterMs)
    )
      reply.header('retry-after', String(Math.max(1, Math.ceil(safe.retryAfterMs / 1000))));
    const code =
      typeof safe.code === 'string' && /^[a-z_]+$/.test(safe.code)
        ? safe.code
        : 'model_dispatch_failed';
    const publicDetails =
      safe &&
      typeof safe === 'object' &&
      'publicDetails' in safe &&
      safe.publicDetails &&
      typeof safe.publicDetails === 'object' &&
      !Array.isArray(safe.publicDetails)
        ? (safe.publicDetails as Record<string, unknown>)
        : undefined;
    const statusCode = status >= 400 && status <= 599 ? status : 502;
    const messages: Record<string, string> = {
      monthly_quota_exceeded:
        'Monthly quota is insufficient: consumed usage and pending usage reservations count toward your limit. Check usage/reconciliation or ask your administrator to adjust the quota. Retrying unchanged will not help. 本月可用额度不足（含待确认用量预占），请查看用量与对账状态或联系管理员调整额度，请勿重复重试。',
      quota_exceeded:
        'Request rate or provider budget limit reached. Respect Retry-After when present.',
      billing_dispatch_expired:
        'The request reservation expired before dispatch. No upstream request was sent; submit a new request.',
      model_protocol_mismatch:
        'This model has no route for the requested API protocol. Use a model with a matching route or configure a supported route; retrying this request will not help.',
      model_route_unavailable: 'This model has no available route to an active provider.',
      modelhub_credential_unavailable: 'The model provider credential is unavailable.',
      provider_budget_operation_unverifiable:
        'The provider has a strict token or spending budget, but this operation has no verified model capacity. The gateway cannot safely admit it under that budget.',
      provider_budget_pricing_unavailable:
        'The provider has a spending budget, but verified model pricing is unavailable.',
      provider_http_error: 'The upstream model provider rejected the request.',
      provider_adapter_busy: 'Model adapters are busy. Retry later.',
      provider_adapter_unavailable: 'This host cannot run the model adapter.',
      provider_request_too_large: 'This request exceeds the model adapter input limit.',
      provider_unsupported_protocol:
        'Check the model protocol, operation, version and input schema.',
      provider_invalid_response: 'The model provider returned an invalid response.',
      provider_timeout: 'The upstream model provider timed out.',
      provider_unreachable: 'The upstream model provider could not be reached.'
    };
    // Admission failures precede model tracing. Keep a correlatable, bounded
    // diagnostic without logging prompts, tokens, provider bodies or credentials.
    request.log.warn(
      { event: 'gateway.native.failed', requestId: request.id, protocol, code, statusCode },
      'Native model request failed'
    );
    return reply.code(statusCode).send({
      error: {
        code,
        ...(code === 'monthly_quota_exceeded'
          ? { type: 'insufficient_quota', retryable: false }
          : {}),
        message: messages[code] ?? 'The model gateway could not complete this operation.',
        ...(publicDetails ? { details: publicDetails } : {})
      }
    });
  }
}

/** Extra native endpoints shared by cookie and key admission; each uses the same auth closure. */
export function registerNativeMediaRoutes(
  app: FastifyInstance,
  prefix: string,
  requireActor: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<NativeGatewayActor | null>,
  options: NativeGatewayOptions
) {
  if (!app.hasContentTypeParser('multipart/form-data'))
    app.addContentTypeParser(
      'multipart/form-data',
      { parseAs: 'buffer', bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
      (_request, body, done) => done(null, body)
    );
  registerNativeVideoRoutes(app, prefix, requireActor, options);
  for (const [path, protocol] of [
    ['/operations', 'model.extension'],
    ['/multimodal-embeddings', 'multimodal.embeddings'],
    ['/images/generations', 'openai.images.generations'],
    ['/images/edits', 'openai.images.edits'],
    ['/images/variations', 'openai.images.variations'],
    ['/contents/generations', 'ark.audio.generations'],
    ['/audio/speech', 'openai.audio.speech'],
    ['/audio/transcriptions', 'openai.audio.transcriptions'],
    ['/audio/translations', 'openai.audio.translations'],
    ['/rerank', 'cohere.rerank']
  ])
    app.post(
      `${prefix}${path}`,
      { bodyLimit: DEFAULT_GATEWAY_MAX_BODY_BYTES },
      async (request, reply) => {
        const actor = await requireActor(request, reply);
        return actor ? nativeGatewayInference(request, reply, actor, options, protocol!) : reply;
      }
    );
}
