import type { NativeModelRequest, NativeModelResult } from '@keeco/agent-protocol';
import type { RegisteredModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import { adapterExchange } from './adapter-exchange.js';
import { lookupProtocol, nativeProviderWireOperation } from './catalog.js';
import { combineSignals, versionedBase, classifyHttpFailure } from './http.js';
import { geminiBase } from './gemini.js';
import { classifyAbort, ProviderHttpError } from './errors.js';
import { asRecord, usageFromUnknown } from './parse.js';
import type { ProviderUsage, ResolvedModelBinding } from './types.js';
import {
  applyProviderRequestCompatibility,
  publishesChatReasoning,
  routeWire
} from './compatibility.js';
import type { ModelUnitUsage } from '@keeco/contracts/model-usage';
import {
  modelApiKeyHeaders,
  modelProtocolAuthentication,
  modelProtocolHeaders
} from '@keeco/contracts/model-service-interfaces';
import { estimateNativeUnitUsage } from './unit-usage.js';

export interface NativeReceipt {
  /** False only when admission failed before fetch was invoked. */
  dispatched?: boolean;
  status: 'succeeded' | 'failed' | 'cancelled' | 'truncated';
  statusCode: number;
  receivedBytes: number;
  upstreamRequestId?: string;
  usage?: ProviderUsage;
  measurements?: ModelUnitUsage[];
  errorCode?: string;
}

/** Observes bounded metadata alongside the unchanged byte stream. Never buffers delivery. */
class UsageObserver {
  private text = '';
  private overflow = false;
  private decoder = new TextDecoder();
  private frame: string[] = [];
  private frameLength = 0;
  private eventType = '';
  private anthropicUsage: Record<string, unknown> | undefined;
  usage: ProviderUsage | undefined;
  finalUsage = false;
  terminalStatus: NativeReceipt['status'] | undefined;
  terminalError: string | undefined;
  measurements: ModelUnitUsage[] | undefined;
  constructor(
    private protocol: string,
    private sse: boolean,
    private json: boolean
  ) {}

  private inspect(value: unknown, eventType?: string): void {
    const body = asRecord(value);
    if (!body) return;
    const type = eventType && eventType !== 'message' ? eventType : body['type'];
    if (
      this.protocol.startsWith('openai.images.') &&
      Array.isArray(body['data']) &&
      body['data'].length > 0 &&
      body['data'].every((item) => {
        const output = asRecord(item);
        return (
          output && (typeof output['url'] === 'string' || typeof output['b64_json'] === 'string')
        );
      })
    )
      this.measurements = [{ unit: 'image', quantity: String(body['data'].length) }];
    if (
      ['openai.audio.transcriptions', 'openai.audio.translations'].includes(this.protocol) &&
      typeof body['duration'] === 'number' &&
      Number.isFinite(body['duration']) &&
      body['duration'] >= 0
    )
      this.measurements = [{ unit: 'audio-second', quantity: String(body['duration']) }];
    if (this.protocol === 'ark.audio.generations') {
      const durationMs = asRecord(body['usage'])?.['duration_ms'];
      if (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0)
        this.measurements = [{ unit: 'audio-second', quantity: String(durationMs / 1_000) }];
    }
    if (this.protocol === 'cohere.rerank') {
      const quantity = asRecord(asRecord(body['meta'])?.['billed_units'])?.['search_units'];
      if (typeof quantity === 'number' && Number.isSafeInteger(quantity) && quantity >= 0)
        this.measurements = [{ unit: 'search-unit', quantity: String(quantity) }];
    }
    const record = asRecord(body['response']) ?? asRecord(body['message']) ?? body;
    const rawError = body['error'];
    const hasErrorEnvelope =
      asRecord(rawError) !== undefined || (typeof rawError === 'string' && rawError.trim() !== '');
    if (this.protocol === 'openai.responses') {
      const responseStatus = record['status'];
      if (
        type === 'error' ||
        type === 'response.failed' ||
        hasErrorEnvelope ||
        responseStatus === 'failed'
      ) {
        this.terminalStatus = 'failed';
        this.terminalError = 'provider_response_failed';
      } else if (type === 'response.incomplete' || responseStatus === 'incomplete') {
        if (this.terminalStatus !== 'failed') {
          this.terminalStatus = 'truncated';
          this.terminalError = 'provider_truncated';
        }
      } else if (
        (type === 'response.completed' || !this.sse) &&
        responseStatus === 'completed' &&
        this.terminalStatus === undefined
      ) {
        this.terminalStatus = 'succeeded';
        this.terminalError = undefined;
      }
    }
    if (this.protocol === 'anthropic.messages') {
      if (type === 'error' || hasErrorEnvelope) {
        this.terminalStatus = 'failed';
        this.terminalError = 'provider_response_failed';
      } else if (type === 'message_stop' && this.terminalStatus === undefined) {
        this.terminalStatus = 'succeeded';
        this.terminalError = undefined;
      }
    }
    if (
      (this.protocol === 'openai.chat' ||
        this.protocol === 'ark.chat' ||
        this.protocol.startsWith('gemini.')) &&
      hasErrorEnvelope
    ) {
      this.terminalStatus = 'failed';
      this.terminalError = 'provider_response_failed';
    }
    const kind =
      this.protocol === 'anthropic.messages'
        ? 'anthropic'
        : this.protocol.startsWith('gemini.')
          ? 'gemini'
          : 'openai';
    let rawUsage = asRecord(record['usage'] ?? record['usageMetadata']);
    if (!rawUsage) return;
    if (kind === 'anthropic') {
      // Standard deltas carry only output tokens; compatibility providers may
      // also replace estimated input/cache buckets with final authoritative counts,
      // while explicit null fields denote omitted counts rather than zero resets.
      if (type === 'message_delta' && this.anthropicUsage) {
        const merged: Record<string, unknown> = { ...this.anthropicUsage };
        for (const [key, entry] of Object.entries(rawUsage)) {
          if (entry !== null && entry !== undefined) merged[key] = entry;
        }
        rawUsage = merged;
      }
      this.anthropicUsage = rawUsage;
    }
    const usage = usageFromUnknown(rawUsage, kind);
    if (usage) {
      this.usage = usage;
      this.finalUsage =
        !this.sse ||
        (kind === 'anthropic'
          ? type === 'message_delta' && typeof asRecord(body['delta'])?.['stop_reason'] === 'string'
          : this.protocol === 'openai.responses'
            ? (type === 'response.completed' && record['status'] !== 'failed') ||
              type === 'response.incomplete'
            : true);
    }
  }

  feed(bytes: Uint8Array): void {
    if (!this.sse && !this.json) return;
    this.text += this.decoder.decode(bytes, { stream: true });
    if (this.sse) {
      let newline: number;
      while ((newline = this.text.indexOf('\n')) >= 0) {
        const line = this.text.slice(0, newline).replace(/\r$/, '');
        this.text = this.text.slice(newline + 1);
        if (line === '') {
          if (!this.overflow) {
            const data = this.frame.join('\n').trim();
            if (
              data === '[DONE]' &&
              ['openai.chat', 'ark.chat'].includes(this.protocol) &&
              this.terminalStatus === undefined
            ) {
              this.terminalStatus = 'succeeded';
              if (this.usage) this.finalUsage = true;
            }
            try {
              this.inspect(JSON.parse(data), this.eventType);
            } catch {
              /* non-JSON event */
            }
          }
          this.frame = [];
          this.frameLength = 0;
          this.eventType = '';
          this.overflow = false;
        } else if (!this.overflow && line.startsWith('event:')) {
          this.eventType = line.slice(6).trim();
        } else if (!this.overflow && line.startsWith('data:')) {
          this.frameLength += line.length;
          if (this.frameLength > 1024 * 1024) {
            this.frame = [];
            this.overflow = true;
          } else this.frame.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (this.text.length > 1024 * 1024) {
        this.text = '';
        this.overflow = true;
      }
    } else if (this.text.length > 16 * 1024 * 1024) {
      this.text = '';
      this.overflow = true;
      this.json = false;
    }
  }

  finish(): void {
    if (this.sse) {
      this.text += this.decoder.decode();
      this.feed(new TextEncoder().encode('\n\n'));
    } else if (this.json && !this.overflow) {
      try {
        this.inspect(JSON.parse(this.text + this.decoder.decode()));
      } catch {
        /* opaque body */
      }
    }
  }
}

/** One exact protocol and provider, with host credential and dispatch validation. No retries. */
export async function executeNativeModel(input: {
  binding: ResolvedModelBinding;
  adapterRoute?: RegisteredModelServiceRoute;
  clientId?: string;
  beforePoll?: () => Promise<void>;
  /** Trusted host transport owns DNS, network policy and socket pinning. */
  fetchImpl?: typeof fetch;
  wireOptions?: { headers: Record<string, string>; query: Record<string, string> };
  request: NativeModelRequest;
  beforeDispatch: () => Promise<void>;
  beforeSend?: () => Promise<void>;
  onResponse?: (upstreamRequestId: string) => Promise<void>;
  onSettled: (receipt: NativeReceipt) => Promise<void>;
}): Promise<NativeModelResult> {
  const { binding, request, adapterRoute } = input;
  const descriptor = lookupProtocol(binding.protocol);
  const operation = descriptor?.operations.find(
    (item) => item.name === (request.operation ?? 'inference')
  );
  if (!descriptor || !operation)
    throw new ProviderHttpError(
      'provider_unsupported_protocol',
      400,
      'Unsupported model operation'
    );
  const form = request.body instanceof FormData;
  const body = form ? new FormData() : structuredClone(request.body);
  if (form)
    for (const [name, value] of (request.body as FormData).entries())
      (body as FormData).append(name, value);
  if (form) (body as FormData).set('model', binding.model);
  else if (!binding.protocol.startsWith('gemini.'))
    (body as Record<string, unknown>)['model'] = binding.model;
  const gemini = binding.protocol.startsWith('gemini.');
  const anthropic = binding.protocol === 'anthropic.messages';
  const base = gemini ? geminiBase(binding.baseUrl) : versionedBase(binding.baseUrl);
  const wire = nativeProviderWireOperation(descriptor, operation);
  const path = wire.path.replace('{model}', encodeURIComponent(binding.model));
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(wire.query ?? {})) url.searchParams.set(key, value);
  for (const [key, value] of Object.entries(input.wireOptions?.query ?? {})) {
    if (/^(?:key|api[-_]?key|access_token|token)$/i.test(key)) continue;
    url.searchParams.set(key, value);
  }
  const headers: Record<string, string> = {
    ...(form ? {} : { 'content-type': 'application/json' }),
    ...modelProtocolHeaders(binding.protocol),
    ...modelApiKeyHeaders(
      modelProtocolAuthentication(
        binding.protocol,
        routeWire(binding, binding.protocol)?.authentication
      ),
      binding.apiKey
    )
  };
  if (anthropic) {
    for (const key of ['anthropic-version', 'anthropic-beta'])
      if (request.headers?.[key]) headers[key] = request.headers[key];
  }
  if (binding.protocol.startsWith('openai.') || binding.protocol === 'ark.chat')
    for (const key of ['openai-beta', 'x-client-request-id', 'x-codex-turn-state'])
      if (request.headers?.[key]) headers[key] = request.headers[key];
  for (const [key, value] of Object.entries(input.wireOptions?.headers ?? {})) {
    if (
      /^(?:authorization|proxy-.*|x-api-key|x-goog-api-key|api-key|host|cookie|set-cookie|connection|content-.*|transfer-encoding|trailer|te|upgrade|keep-alive|forwarded|x-forwarded-.*)$/i.test(
        key
      )
    )
      continue;
    headers[key.toLowerCase()] = value;
  }
  const timeoutMs = binding.timeoutMs ?? 120_000;
  const deadline = combineSignals(timeoutMs, request.signal);
  let response: Response;
  let dispatched = false;
  let polling = false;
  let adapterUsage: ProviderUsage | undefined;
  let acceptedId: string | undefined;
  try {
    const wireBody = form
      ? body
      : applyProviderRequestCompatibility(binding, body as Record<string, unknown>);
    const authorize = async (poll: boolean) => {
      if (poll) {
        // Even a refused poll follows a completed billable request.
        polling = true;
        if (!input.beforePoll)
          throw new ProviderHttpError(
            'provider_permission_denied',
            403,
            'Polling authorization unavailable'
          );
        await input.beforePoll();
      } else {
        deadline.signal.throwIfAborted();
        await input.beforeSend?.();
      }
      deadline.signal.throwIfAborted();
      dispatched = true;
    };
    deadline.signal.throwIfAborted();
    await input.beforeDispatch();
    deadline.signal.throwIfAborted();
    if (adapterRoute) {
      if (
        form !== (descriptor.encoding === 'multipart') ||
        adapterRoute.protocol !== binding.protocol ||
        !operation.billable
      )
        throw new ProviderHttpError(
          'provider_unsupported_protocol',
          400,
          'Unsupported adapter request'
        );
      response = await adapterExchange({
        route: adapterRoute,
        ...(input.clientId && { clientId: input.clientId }),
        baseUrl: binding.baseUrl,
        model: binding.model,
        operation: operation.name,
        body: wireBody,
        apiKey: binding.apiKey,
        signal: deadline.signal,
        timeout: timeoutMs,
        fetchImpl: input.fetchImpl ?? fetch,
        authorize,
        touch: deadline.touch,
        accepted: async (id) => {
          acceptedId = id;
          await input.onResponse?.(id);
        },
        usage: (usage) => {
          adapterUsage = usage;
        }
      });
    } else {
      if (binding.protocol === 'model.extension')
        throw new ProviderHttpError(
          'provider_unsupported_protocol',
          400,
          'A registered adapter is required'
        );
      await authorize(false);
      response = await (input.fetchImpl ?? fetch)(url.toString(), {
        method: wire.method,
        headers,
        body: form ? (body as FormData) : JSON.stringify(wireBody),
        redirect: 'manual',
        signal: deadline.signal
      });
    }
  } catch (error) {
    deadline.clear();
    const unsent =
      !polling &&
      !!error &&
      typeof error === 'object' &&
      'dispatched' in error &&
      error.dispatched === false;
    if (unsent) dispatched = false;
    const failure = deadline.signal.aborted ? classifyAbort(deadline.signal, timeoutMs) : error;
    const detail = failure as { code?: unknown; httpStatus?: unknown; status?: unknown } | null;
    const failureCode =
      typeof detail?.code === 'string' && /^[a-z_]+$/.test(detail.code)
        ? detail.code
        : 'provider_unreachable';
    const failureStatus = Number(detail?.httpStatus ?? detail?.status);
    await input.onSettled({
      dispatched,
      ...(acceptedId && { upstreamRequestId: acceptedId }),
      status: deadline.signal.aborted ? 'cancelled' : 'failed',
      statusCode: failureStatus >= 400 && failureStatus <= 599 ? failureStatus : 502,
      receivedBytes: 0,
      errorCode: failureCode
    });
    if (failure instanceof ProviderHttpError) {
      // No connection was opened within the deadline, so nothing was sent.
      if (unsent && failure.code === 'provider_timeout')
        throw new ProviderHttpError('provider_unreachable', 502, failure.message);
      if (
        dispatched &&
        failure.retryable === undefined &&
        (failure.code === 'provider_timeout' ||
          failure.code === 'provider_unreachable' ||
          failure.code === 'provider_stream_interrupted')
      )
        throw new ProviderHttpError(
          failure.code,
          failure.status,
          failure.message,
          failure.usage,
          false
        );
      throw failure;
    }
    // Admission failures keep their status/code; their messages are sanitized at the API boundary.
    if (
      failure instanceof Error &&
      (('httpStatus' in failure && typeof failure.httpStatus === 'number') ||
        ('status' in failure &&
          typeof failure.status === 'number' &&
          failure.status >= 400 &&
          failure.status <= 599))
    )
      throw failure;
    throw new ProviderHttpError(
      'provider_unreachable',
      502,
      'Model provider request failed',
      undefined,
      !dispatched
    );
  }
  const upstreamRequestId =
    acceptedId ?? response.headers.get('x-request-id') ?? response.headers.get('request-id');
  const receiptIdentity = {
    dispatched: true,
    ...(upstreamRequestId && /^[\x21-\x7e]{1,256}$/.test(upstreamRequestId)
      ? { upstreamRequestId }
      : {})
  };
  if (!acceptedId && receiptIdentity.upstreamRequestId) {
    try {
      await input.onResponse?.(receiptIdentity.upstreamRequestId);
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      deadline.clear();
      await input.onSettled({
        ...receiptIdentity,
        status: 'failed',
        statusCode: response.status,
        receivedBytes: 0,
        errorCode: 'provider_invalid_response'
      });
      throw error;
    }
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    deadline.clear();
    await input.onSettled({
      ...receiptIdentity,
      status: 'failed',
      statusCode: response.status,
      receivedBytes: 0,
      errorCode: 'provider_redirect'
    });
    throw new ProviderHttpError(
      'provider_redirect',
      502,
      'Model provider redirects are not followed'
    );
  }
  if (!response.ok) {
    const error = await classifyHttpFailure(response, url.href, binding.protocol);
    deadline.clear();
    await input.onSettled({
      ...receiptIdentity,
      status: 'failed',
      statusCode: response.status,
      receivedBytes: 0,
      ...(error.usage && { usage: error.usage }),
      errorCode: error.code
    });
    throw error;
  }
  const media = response.headers.get('content-type') ?? 'application/octet-stream';
  const mediaType = media.toLowerCase();
  const observer = new UsageObserver(
    binding.protocol,
    mediaType.includes('text/event-stream'),
    // An extension's domain output may have its own "usage" field. Meter only its explicit envelope.
    binding.protocol !== 'model.extension' && mediaType.includes('json')
  );
  const reader = response.body?.getReader();
  let settlement: Promise<void> | undefined;
  let receivedBytes = 0;
  const settle = (status: NativeReceipt['status'], errorCode?: string): Promise<void> => {
    if (settlement) return settlement;
    deadline.clear();
    deadline.signal.removeEventListener('abort', abort);
    observer.finish();
    // The protocol's final event wins over a later client close/abort. A usage
    // event alone is not proof that generation completed.
    const finalStatus = observer.terminalStatus ?? status;
    const finalError = observer.terminalStatus ? observer.terminalError : errorCode;
    settlement = Promise.resolve().then(() =>
      input.onSettled({
        ...receiptIdentity,
        status: finalStatus,
        statusCode: response.status,
        receivedBytes,
        ...(adapterUsage
          ? { usage: adapterUsage }
          : observer.usage && observer.finalUsage
            ? { usage: observer.usage }
            : {}),
        ...(finalStatus === 'succeeded' &&
        descriptor.role !== 'language' &&
        descriptor.role !== 'embeddings' &&
        receivedBytes > 0
          ? {
              measurements: [
                ...(observer.measurements ??
                  (binding.protocol === 'openai.audio.speech'
                    ? (estimateNativeUnitUsage(request) ?? [])
                    : [])),
                { unit: 'request', quantity: '1' }
              ]
            }
          : {}),
        ...(finalError ? { errorCode: finalError } : {})
      })
    );
    return settlement;
  };
  const abort = () => {
    void settle('cancelled', classifyAbort(deadline.signal, timeoutMs).code).catch(() => {});
    void reader?.cancel().catch(() => {});
  };
  deadline.signal.addEventListener('abort', abort, { once: true });
  if (deadline.signal.aborted) abort();
  const outputHeaders: Record<string, string> = { 'content-type': media };
  // Never forward cookies, credentials, connection headers or upstream content-length (fetch may decompress).
  for (const key of ['x-request-id', 'request-id', 'retry-after', 'x-codex-turn-state']) {
    const value = response.headers.get(key);
    if (value) outputHeaders[key] = value;
  }
  return {
    status: response.status,
    headers: outputHeaders,
    ...(binding.protocol === 'openai.chat' &&
    publishesChatReasoning(routeWire(binding, binding.protocol), binding.model)
      ? { publishedChatReasoning: true }
      : {}),
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          deadline.signal.throwIfAborted();
          const chunk = await reader?.read();
          deadline.signal.throwIfAborted();
          if (!chunk || chunk.done) {
            await settle('succeeded');
            controller.close();
            return;
          }
          deadline.touch();
          receivedBytes += chunk.value.byteLength;
          if (receivedBytes > (binding.maxResponseBytes ?? 128 * 1024 * 1024)) {
            await reader?.cancel();
            throw new ProviderHttpError(
              'provider_response_too_large',
              502,
              'Model provider response exceeded size limit'
            );
          }
          observer.feed(chunk.value);
          controller.enqueue(chunk.value);
        } catch (error) {
          await reader?.cancel().catch(() => {});
          await settle(
            deadline.signal.aborted ? 'cancelled' : 'failed',
            error instanceof ProviderHttpError ? error.code : 'provider_stream_interrupted'
          );
          controller.error(
            error instanceof ProviderHttpError
              ? error
              : new ProviderHttpError(
                  'provider_stream_interrupted',
                  502,
                  'Model provider stream interrupted',
                  undefined,
                  false
                )
          );
        }
      },
      async cancel() {
        const done = settle('cancelled', 'provider_cancelled');
        try {
          await reader?.cancel();
        } catch (error) {
          // Fetch may already have errored its reader on the same abort. The
          // cancellation still waits for the single durable settlement.
          if (!deadline.signal.aborted) throw error;
        } finally {
          await done;
        }
      }
    })
  };
}
