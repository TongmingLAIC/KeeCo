import {
  ProviderParameterRefusalError,
  classifyAbort,
  ProviderHttpError,
  ProviderOutputLimitError
} from './errors.js';
import type { AdapterGenerateRequest } from './types.js';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { MODEL_EXECUTION_TIMEOUT_MS, validateModelDispatch } from '@keeco/agent-protocol';

/** Byte-chunk concatenation without a Node `Buffer` (Uint8Array in/out). */
function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export { versionedBase } from './endpoint-base.js';

/**
 * `touch` re-arms the timeout: a streamed answer is limited by how long the
 * provider stays silent. A separate absolute deadline bounds even a stream
 * that continuously produces content.
 */
export function combineSignals(
  timeoutMs: number,
  caller?: AbortSignal,
  maxDurationMs = Math.max(timeoutMs, MODEL_EXECUTION_TIMEOUT_MS)
): { signal: AbortSignal; timeout: AbortSignal; touch: () => void; clear: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let absoluteTimer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  const clear = () => {
    cleared = true;
    if (timer !== undefined) clearTimeout(timer);
    if (absoluteTimer !== undefined) clearTimeout(absoluteTimer);
    timer = undefined;
    absoluteTimer = undefined;
  };
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      const reason = new Error(`timed out after ${timeoutMs}ms`);
      reason.name = 'TimeoutError';
      controller.abort(reason);
    }, timeoutMs);
    timer.unref?.();
  };
  absoluteTimer = setTimeout(() => {
    const reason = new Error(`stream exceeded ${maxDurationMs}ms`);
    reason.name = 'TimeoutError';
    controller.abort(reason);
    clear();
  }, maxDurationMs);
  absoluteTimer.unref?.();
  arm();
  const timeout = controller.signal;
  return {
    timeout,
    signal: caller ? AbortSignal.any([timeout, caller]) : timeout,
    touch: () => {
      if (!cleared && !timeout.aborted) arm();
    },
    clear
  };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Closing a failed upstream body is best-effort.
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new ProviderHttpError(
      'provider_response_too_large',
      response.status,
      'model provider response exceeded size limit'
    );
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ProviderHttpError(
          'provider_response_too_large',
          response.status,
          'model provider response exceeded size limit'
        );
      }
      chunks.push(value);
    }
    return concatBytes(chunks);
  } finally {
    reader.releaseLock();
  }
}

export function classifyHttpStatus(status: number): ProviderHttpError {
  if (status === 401 || status === 403)
    return new ProviderHttpError(
      status === 401 ? 'provider_authentication_failed' : 'provider_permission_denied',
      status,
      status === 401 ? '模型认证失败，请检查模型连接凭据。' : '当前账号无权调用此模型。'
    );
  if (status >= 300 && status < 400)
    return new ProviderHttpError(
      'provider_redirect',
      status,
      `model provider redirected with HTTP ${status}`
    );
  return new ProviderHttpError('provider_http_error', status, `model provider HTTP ${status}`);
}

function rejectedOutputMaximum(error: unknown, envelope: unknown): number | undefined {
  let detail = error;
  // SophNet streams wrap the same parameter error as JSON inside an error message.
  if (
    detail == null &&
    envelope &&
    typeof envelope === 'object' &&
    'message' in envelope &&
    typeof envelope.message === 'string' &&
    envelope.message.startsWith('[invalid_params]: data: ')
  ) {
    detail = JSON.parse(envelope.message.slice('[invalid_params]: data: '.length))?.error;
  }
  if (
    !detail ||
    typeof detail !== 'object' ||
    !('code' in detail) ||
    !('message' in detail) ||
    typeof detail.message !== 'string'
  )
    return undefined;
  let range;
  if (String(detail.code) === '1210') {
    const message =
      /^\[1210\]\[(.+)\]\[[-a-zA-Z0-9_]{1,128}\]$/.exec(detail.message)?.[1] ?? detail.message;
    range = /^max_tokens参数非法：限制数值范围\[1,([1-9]\d{0,8})\]$/.exec(message);
  } else if (
    detail.code === 'invalid_parameter_error' &&
    'type' in detail &&
    detail.type === 'invalid_request_error'
  ) {
    range = /^Range of max_tokens should be \[1, ([1-9]\d{0,8})\]$/.exec(detail.message);
  }
  return range ? Number(range[1]) : undefined;
}

export async function classifyHttpFailure(response: Response): Promise<ProviderHttpError> {
  // Inspect only bounded structured codes. Upstream messages can echo account
  // IDs, credentials or prompts; never propagate them into public run history.
  if ([400, 402, 403, 429, 502].includes(response.status)) {
    try {
      const parsed: unknown = JSON.parse(decodeUtf8Bytes(await readLimited(response, 8192)));
      const error = parsed && typeof parsed === 'object' && 'error' in parsed ? parsed.error : null;
      if (error && typeof error === 'object') {
        const code = 'code' in error ? error.code : undefined;
        const type = 'type' in error ? error.type : undefined;
        if (
          code === 'insufficient_quota' ||
          code === 'billing_hard_limit_reached' ||
          code === 'monthly_quota_exceeded' ||
          code === 'provider_quota_exceeded' ||
          type === 'insufficient_quota'
        )
          return new ProviderHttpError(
            'provider_quota_exceeded',
            response.status,
            '模型服务额度不足。'
          );
      }
      if (response.status === 400) {
        const maximum = rejectedOutputMaximum(error, parsed);
        if (maximum !== undefined) return new ProviderOutputLimitError(maximum);
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          String(error.code) === '1210' &&
          'type' in error &&
          error.type === 'invalid_request_error' &&
          'message' in error &&
          typeof error.message === 'string' &&
          /^\[1210\]\[API 调用参数有误，请检查文档。\]\[[-a-zA-Z0-9_]{1,128}\]$/.test(error.message)
        )
          return new ProviderParameterRefusalError();
      }
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error.code === 'provider_authentication_failed' ||
          error.code === 'provider_permission_denied')
      ) {
        return new ProviderHttpError(
          error.code,
          response.status,
          error.code === 'provider_authentication_failed'
            ? '模型认证失败，请检查模型连接凭据。'
            : '当前账号无权调用此模型。'
        );
      }
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error.code === 'context_length_exceeded' ||
          (error.code === 'InvalidParameter' &&
            'message' in error &&
            typeof error.message === 'string' &&
            /^Input (?:length \d+ exceeds the maximum length \d+|exceeds the context limit \(\d+ tokens\))/.test(
              error.message
            )))
      ) {
        return new ProviderHttpError(
          'provider_context_exceeded',
          response.status,
          '会话内容超过了模型的上下文容量。请先压缩历史上下文后重试；切换到容量相同的模型无法解决。'
        );
      }
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'InvalidSubscription'
      ) {
        return new ProviderHttpError(
          'provider_subscription_invalid',
          response.status,
          `模型供应商拒绝调用：Coding Plan 订阅无效或已过期。请检查供应商订阅，或选择其他可用模型。（HTTP ${response.status}）`
        );
      }
    } catch {
      // Malformed, oversized, aborted and non-JSON error bodies retain the
      // original HTTP failure, without exposing arbitrary upstream data.
    }
  } else {
    await discardBody(response);
  }
  return classifyHttpStatus(response.status);
}

export interface ProviderJsonResult {
  kind: 'json';
  body: Record<string, unknown>;
  publishedChatReasoning?: true;
}

export interface ProviderStreamResult {
  kind: 'stream';
  liveToolDeclarations: boolean;
  publishedChatReasoning?: true;
  response: Response;
  signal: AbortSignal;
  /** Call only after the protocol parser emits valid content. */
  touch: () => void;
  /** Call once the body is consumed or abandoned. */
  done: () => void;
}

interface ProviderPostInput {
  dispatch?: import('./types.js').ProviderProtocolDispatch;
  protocol?: string;
  operation?: string;
  inference?: boolean;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  maxResponseBytes: number;
  request: AdapterGenerateRequest;
}

export async function postProvider(
  input: ProviderPostInput
): Promise<ProviderJsonResult | ProviderStreamResult> {
  const deadline = combineSignals(input.timeoutMs, input.request.signal);
  let streaming = false;
  try {
    await validateModelDispatch(input.request, deadline.signal);
    if (input.inference && !input.dispatch) {
      await input.request.beforeInferenceDispatch?.(input.request, deadline.signal);
      // Reservation/entry may await; revalidate after it without repeating its side effects.
      await validateModelDispatch(input.request, deadline.signal);
    }
    deadline.signal.throwIfAborted();
    const result = await send(input, deadline);
    streaming = result.kind === 'stream';
    return result;
  } finally {
    if (!streaming) deadline.clear();
  }
}

async function send(
  input: ProviderPostInput,
  deadline: ReturnType<typeof combineSignals>
): Promise<ProviderJsonResult | ProviderStreamResult> {
  const { signal, timeout } = deadline;
  let response: Response;
  let liveToolDeclarations = !input.dispatch;
  let publishedChatReasoning: true | undefined;
  try {
    if (input.dispatch) {
      if (!input.protocol) throw new Error('model_protocol_required');
      const result = await input.dispatch(
        {
          protocol: input.protocol,
          ...(input.operation ? { operation: input.operation } : {}),
          body: input.body as Record<string, unknown>,
          headers: input.headers,
          signal
        },
        input.request,
        { headers: input.headers, query: Object.fromEntries(new URL(input.url).searchParams) }
      );
      liveToolDeclarations = result.liveToolDeclarations === true;
      publishedChatReasoning = result.publishedChatReasoning;
      response = new Response(result.body, { status: result.status, headers: result.headers });
    } else
      response = await fetch(input.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...input.headers },
        body: JSON.stringify(input.body),
        redirect: 'manual',
        signal
      });
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new ProviderHttpError(
        'provider_timeout',
        0,
        `model provider timed out after ${input.timeoutMs}ms`
      );
    if (signal.aborted) throw classifyAbort(signal, input.timeoutMs);
    if (input.dispatch) throw error; // Preserve trusted gateway authorization and quota refusals.
    throw new ProviderHttpError('provider_unreachable', 0, 'model provider unreachable');
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await discardBody(response);
    throw classifyHttpStatus(response.status || 302);
  }
  if (!response.ok) {
    throw await classifyHttpFailure(response);
  }
  const stream = input.request.stream === true;
  const media = (response.headers.get('content-type') ?? '').toLowerCase();
  if (stream && media.includes('text/event-stream')) {
    const declared = Number(response.headers.get('content-length') ?? Number.NaN);
    if (Number.isFinite(declared) && declared > input.maxResponseBytes) {
      await discardBody(response);
      throw new ProviderHttpError(
        'provider_response_too_large',
        response.status,
        'model provider response exceeded size limit'
      );
    }
    return {
      kind: 'stream',
      response,
      signal,
      liveToolDeclarations,
      ...(publishedChatReasoning ? { publishedChatReasoning } : {}),
      touch: deadline.touch,
      done: deadline.clear
    };
  }
  try {
    const raw = await readLimited(response, input.maxResponseBytes);
    const text = decodeUtf8Bytes(raw);
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new ProviderHttpError(
        'provider_invalid_response',
        response.status,
        'model provider returned an illegal JSON body'
      );
    return {
      kind: 'json',
      body: parsed as Record<string, unknown>,
      ...(publishedChatReasoning ? { publishedChatReasoning } : {})
    };
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    if (timeout.aborted || input.request.signal?.aborted)
      throw classifyAbort(signal, input.timeoutMs);
    throw new ProviderHttpError(
      'provider_invalid_response',
      0,
      'model provider returned a non-JSON body'
    );
  }
}

export async function readResponseLimited(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  return readLimited(response, maxBytes);
}
