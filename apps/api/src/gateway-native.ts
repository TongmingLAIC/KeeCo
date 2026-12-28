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
        message: '原生模型网关暂不可用。'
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
      error: { code: 'invalid_request', message: '请求体必须是 JSON 对象或 multipart 表单。' }
    });
  }
  const model = modelIdentifier ?? (body instanceof FormData ? body.get('model') : body['model']);
  if (typeof model !== 'string' || !model.trim())
    return reply.code(400).send({
      error: {
        code: 'invalid_request',
        message: '请指定要调用的模型。'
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
          message: '网关安全策略拒绝此请求。'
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
          message: '当前文本输出策略仅支持非流式 JSON 响应。'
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
            message: '网关安全策略拒绝此响应。'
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
        '本月可用额度不足（含待确认用量预占），请查看用量与对账状态或联系管理员调整额度，请勿重复重试。',
      quota_exceeded: '已达到请求频率或提供方预算上限，如有 Retry-After 请按其重试。',
      billing_dispatch_expired: '请求预占在派发前已过期，未向上游发送请求，请重新提交。',
      model_protocol_mismatch:
        '该模型没有适用于所请求 API 协议的路由，请使用匹配路由的模型或配置受支持的路由，重试此请求无济于事。',
      model_route_unavailable: '该模型当前没有可用的提供方路由。',
      modelhub_credential_unavailable: '模型提供方凭据暂不可用。',
      provider_budget_operation_unverifiable:
        '该提供方设有严格的令牌或费用预算，但本次操作没有经过验证的模型容量，网关无法在该预算下安全放行。',
      provider_budget_pricing_unavailable: '该提供方设有费用预算，但缺少经过验证的模型定价。',
      provider_http_error: '上游模型提供方拒绝了该请求。',
      provider_adapter_busy: '模型适配器正忙，请稍后重试。',
      provider_adapter_unavailable: '当前主机无法运行该模型适配器。',
      provider_request_too_large: '请求内容超过模型适配器的输入上限。',
      provider_unsupported_protocol: '请检查模型协议、操作、版本和输入结构。',
      provider_invalid_response: '模型提供方返回了无效响应。',
      provider_timeout: '上游模型提供方响应超时。',
      provider_unreachable: '无法连接上游模型提供方。'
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
        message: messages[code] ?? '模型网关未能完成此操作，请稍后重试。',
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
