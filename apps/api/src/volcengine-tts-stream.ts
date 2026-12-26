/**
 * What the two Volcengine speech protocols share: the address rules, the base64
 * audio handling, the line-buffered stream loop, and the failure classes with
 * their operator diagnostics. A protocol supplies only how it builds its request
 * and how it reads one line of its own stream. Credentials never leave here.
 */
import { newEntityId } from '@keeco/ids';
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import {
  readBounded,
  rejectionReason,
  transportReason,
  upstreamExcerpt,
  type SpeechDiagnostic,
  type SpeechDiagnosticError
} from './gateway-tts.js';
import type { TimedWord } from './speech-cues.js';

export const MAX_AUDIO_BYTES = 8_000_000;
/** One base64 audio frame is a few hundred KB; anything larger is not a frame. */
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
/** Total raw stream ceiling: covers 8 MB base64 audio plus alignment/SSE framing without allowing endless non-audio floods. */
const MAX_STREAM_BYTES = 24 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
/** A version segment the person named: `v` plus digits, such as `/api/v3`. */
const VERSION_SEGMENT = /\/v\d+(?:[a-z]+\d*)?$/i;

export interface VolcengineTransport {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export interface VolcengineStreamOptions extends VolcengineTransport {
  text: string;
  signal: AbortSignal;
  /** What the diagnostic calls the upstream model: a resource id, or a model id. */
  model: string;
  voice: string;
}

/** Protocol-neutral names for the shared stream layer; the Volcengine ones stay. */
export type SpeechStreamOptions = VolcengineStreamOptions;

/**
 * Resolves the operation URL from the address the person typed. The address
 * ends at a version segment, or at the operation under one. In both cases the
 * result is the versioned base followed by `operation()`, so a per-request
 * segment (such as a voice) is always the one asked for now. `operationBase`
 * returns the versioned base when the path already is the operation, else
 * undefined.
 */
export function volcengineEndpoint(
  baseUrl: string,
  operation: () => string,
  operationBase: (path: string) => string | undefined
): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('app_host_speech_endpoint_invalid');
  }
  // Same address rules as every other connection, so one form behaves alike
  // everywhere. `wss` is a websocket scheme and these protocols are HTTP only.
  if (!isProviderEndpoint(baseUrl) || url.protocol === 'wss:')
    throw new Error('app_host_speech_endpoint_invalid');
  const base = url.pathname.replace(/\/+$/, '');
  const typed = operationBase(base);
  if (typed === undefined && !VERSION_SEGMENT.test(base))
    throw new Error('app_host_speech_endpoint_invalid');
  url.pathname = (typed ?? base) + operation();
  return url;
}

/** The request headers both protocols send; a protocol adds its own on top. */
export function volcengineHeaders(apiKey: string, requestIdHeader: string): Record<string, string> {
  return {
    'X-Api-Key': apiKey,
    [requestIdHeader]: newEntityId(),
    'Content-Type': 'application/json'
  };
}

/** Decodes one base64 audio frame, refusing a payload that is not base64. */
export function decodeAudioFrame(data: string): Uint8Array {
  // Node decodes permissively: a payload that is not base64 must not pass as audio.
  if (!BASE64_PATTERN.test(data)) throw new Error('app_host_speech_upstream_invalid');
  const chunk = new Uint8Array(Buffer.from(data, 'base64'));
  if (!chunk.byteLength) throw new Error('app_host_speech_upstream_invalid');
  return chunk;
}

/**
 * Parses one JSON line; the empty, comment and SSE framing lines are skipped.
 * An SSE event may carry `id:` and `retry:` lines before its `data:` line
 * (Alibaba Cloud numbers every event); those are framing, not payloads.
 */
export function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':')) return undefined;
  if (/^(?:event|id|retry):/.test(trimmed)) return undefined;
  const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
  if (!payload) return undefined;
  let frame: unknown;
  try {
    frame = JSON.parse(payload);
  } catch {
    throw new Error('app_host_speech_upstream_invalid');
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame))
    throw new Error('app_host_speech_upstream_invalid');
  return frame as Record<string, unknown>;
}

export function readTimedWord(entry: unknown): TimedWord | undefined {
  const word = entry as { word?: unknown; startTime?: unknown; endTime?: unknown } | null;
  if (
    typeof word?.word !== 'string' ||
    typeof word.startTime !== 'number' ||
    typeof word.endTime !== 'number'
  )
    return undefined;
  return { text: word.word, startTime: word.startTime, endTime: word.endTime };
}

/** A refusal the upstream stated in its own stream, with its code and message. */
export class UpstreamRejected extends Error {
  constructor(
    readonly code: string,
    readonly upstreamMessage: string
  ) {
    super(`volcengine_tts_rejected_${code}`);
  }
}

/** Volcengine reports a failure as `{code, message}` or `{error:{message}}` at the top level. */
export function volcengineErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } } | null;
    if (typeof parsed?.error?.message === 'string') return parsed.error.message;
    if (typeof parsed?.message === 'string') return parsed.message;
  } catch {
    /* not JSON: the caller sanitizes the raw body */
  }
  return body;
}

/** The stream state a protocol's line reader appends to. */
export interface VolcengineStreamState {
  audio: Uint8Array[];
  words: TimedWord[];
  /** The upstream's own billed-character count, when its protocol reports one. */
  billedChars?: number;
  /** The upstream's own token counts, when its protocol reports them. */
  billedTokens?: { input: number; output: number };
}

export type SpeechStreamState = VolcengineStreamState;

/**
 * Sends one synthesis request and assembles the stream. `read` consumes one
 * parsed line and returns `'finish'` once the protocol's own end signal arrived;
 * it throws `UpstreamRejected` for a failure the stream states itself.
 *
 * The failure codes are the host's vocabulary (`app_host_speech_*`) and are
 * unchanged from when the 2.0 protocol carried them alone.
 */
export async function readVolcengineStream(input: {
  options: VolcengineStreamOptions;
  url: URL;
  headers: Record<string, string>;
  body: string;
  read(line: Record<string, unknown>, state: VolcengineStreamState): 'finish' | void;
}): Promise<VolcengineStreamState> {
  const { options } = input;
  const facts = {
    model: options.model,
    voice: options.voice,
    inputChars: Array.from(options.text).length
  };
  const failure = (
    code: string,
    detail: Record<string, unknown>,
    cause?: unknown
  ): SpeechDiagnosticError =>
    Object.assign(new Error(code, cause === undefined ? undefined : { cause }), {
      speechDiagnostic: {
        url: input.url.toString(),
        ...facts,
        reason: 'unknown',
        ...detail
      } satisfies SpeechDiagnostic
    });
  const response = await (options.fetchImpl ?? fetch)(input.url, {
    method: 'POST',
    headers: input.headers,
    body: input.body,
    redirect: 'error',
    signal: options.signal
  }).catch((cause: unknown) => {
    // The transport failed before any status line existed; changing the voice cannot fix it.
    if (options.signal.aborted) throw cause;
    throw failure(
      'app_host_speech_upstream_unreachable',
      { reason: transportReason(cause) },
      cause
    );
  });
  if (!response.ok) {
    // At most a few kilobytes of the provider's own answer are read and sanitized.
    const rejected = await readBounded(response.body, 4096);
    await response.body?.cancel().catch(() => undefined);
    throw failure(`app_host_speech_upstream_rejected_${response.status}`, {
      status: response.status,
      reason: rejectionReason(rejected),
      upstreamMessage: upstreamExcerpt(volcengineErrorMessage(rejected), [
        options.apiKey,
        options.text
      ])
    });
  }
  const reader = response.body?.getReader();
  if (!reader) {
    await response.body?.cancel().catch(() => undefined);
    throw failure('app_host_speech_upstream_invalid', { status: response.status });
  }
  const state: VolcengineStreamState = { audio: [], words: [] };
  let audioBytes = 0;
  let streamBytes = 0;
  let pending = '';
  let finished = false;
  const decoder = new TextDecoder();
  const take = (line: Record<string, unknown>): void => {
    const before = state.audio.length;
    if (input.read(line, state) === 'finish') finished = true;
    // Counted here so a protocol cannot append audio past the ceiling.
    for (const chunk of state.audio.slice(before)) {
      audioBytes += chunk.byteLength;
      if (audioBytes > MAX_AUDIO_BYTES) throw new Error('app_host_speech_upstream_invalid');
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      streamBytes += value.byteLength;
      if (streamBytes > MAX_STREAM_BYTES) throw new Error('app_host_speech_upstream_invalid');
      // A frame ends at a newline; a partial line waits for the next network chunk.
      pending += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const frame = parseJsonLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (frame) take(frame);
        newline = pending.indexOf('\n');
      }
      if (pending.length > MAX_FRAME_BYTES) throw new Error('app_host_speech_upstream_invalid');
    }
    pending += decoder.decode();
    const last = parseJsonLine(pending);
    if (last) take(last);
  } catch (cause) {
    await reader.cancel().catch(() => undefined);
    if (options.signal.aborted) throw cause;
    if (cause instanceof UpstreamRejected)
      throw failure(
        'app_host_speech_upstream_rejected',
        {
          status: response.status,
          reason: cause.code,
          upstreamMessage: upstreamExcerpt(cause.upstreamMessage, [options.apiKey, options.text])
        },
        cause
      );
    if (cause instanceof Error && cause.message === 'app_host_speech_upstream_invalid')
      throw failure(cause.message, { status: response.status }, cause);
    throw failure('app_host_speech_upstream_interrupted', { status: response.status }, cause);
  } finally {
    reader.releaseLock();
  }
  if (!finished) throw failure('app_host_speech_upstream_interrupted', { status: response.status });
  if (!state.audio.length)
    throw failure('app_host_speech_upstream_invalid', { status: response.status });
  return state;
}

export const readSpeechStream = readVolcengineStream;
