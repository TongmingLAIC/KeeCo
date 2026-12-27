/**
 * Alibaba Cloud Model Studio Qwen-TTS speech synthesis over HTTPS. The trusted
 * host calls `POST …/multimodal-generation/generation` once and gets back one
 * JSON document naming a wav file on Alibaba Cloud's object storage, which the
 * host downloads. The API takes no audio format, so the answer is labelled
 * with what it is and a consumer that needs another format transcodes from
 * that type. Credentials never leave this module.
 */
import { readProviderMedia } from '@keeco/model-gateway';
import {
  dashscopeEndpoint,
  dashscopeHeaders,
  isSpeechId,
  readDashscopeUsage,
  type SpeechTtsResult
} from './dashscope-speech.js';
import { MAX_AUDIO_BYTES, decodeAudioFrame } from './volcengine-tts-stream.js';
import {
  readBounded,
  rejectionReason,
  speechDiagnosticOf,
  transportReason,
  upstreamExcerpt
} from './gateway-tts.js';

export const DASHSCOPE_TTS_PROTOCOL = 'dashscope.tts.http';
/** The operation the `qwen3-tts-flash` model is served under. */
const OPERATION_PATH = '/api/v1/services/aigc/multimodal-generation/generation';
/** The format the API answers in when it states none: its documented default is wav. */
const DEFAULT_MEDIA_TYPE = 'audio/wav';
/**
 * The most of a successful answer the host will read. The answer is one small
 * JSON document naming an audio file; the audio itself is downloaded under
 * `MAX_AUDIO_BYTES`. A larger body is a misbehaving upstream, not a longer
 * answer, and must not be buffered whole.
 */
const MAX_ANSWER_BYTES = 64 * 1024;
/**
 * The storage host an audio URL may name. The URL is untrusted provider text
 * and must not send the host to an arbitrary address, so only the upstream's
 * own domain is accepted.
 */
const AUDIO_HOST = /(^|\.)aliyuncs\.com$/i;

export interface DashscopeTtsInput {
  text: string;
  /** `model` in the body. */
  model: string;
  /** `input.voice` in the body. */
  voice: string;
  signal: AbortSignal;
}

export function dashscopeTtsEndpoint(baseUrl: string): URL {
  return dashscopeEndpoint(baseUrl, OPERATION_PATH);
}

/** Request for one utterance. The API takes no audio format: the answer is wav. */
export function dashscopeTtsRequest(
  input: DashscopeTtsInput,
  apiKey: string
): { headers: Record<string, string>; body: string } {
  if (!isSpeechId(input.voice)) throw new Error('app_host_speech_voice_invalid');
  if (!isSpeechId(input.model)) throw new Error('app_host_speech_route_changed');
  return {
    headers: dashscopeHeaders(apiKey, false),
    body: JSON.stringify({
      model: input.model,
      input: { text: input.text, voice: input.voice }
    })
  };
}

/**
 * True when the URL is one of the upstream's own audio locations. Only HTTPS
 * is accepted: the upstream signs its links for plain `http://`, but the same
 * signed URL is served over `https://` unchanged (the signature covers the path
 * and query, not the scheme), so a plain-http link is upgraded by the caller
 * rather than fetched as-is.
 */
export function isDashscopeAudioUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    AUDIO_HOST.test(url.hostname.replace(/\.$/, ''))
  );
}

/**
 * The media type of a downloaded answer, reduced to what a consumer compares
 * against: lower-cased, without parameters, and with the vendor's alias for
 * wav spelled the standard way. An answer that states none is the API's
 * documented default.
 */
export function dashscopeAudioMediaType(stated: string | null | undefined): string {
  const base = (stated ?? '').split(';')[0]!.trim().toLowerCase();
  if (base === 'audio/x-wav') return 'audio/wav';
  return base || DEFAULT_MEDIA_TYPE;
}

/**
 * What a signed audio link may say about itself in a diagnostic: the host and
 * the path, never the query. The query carries the signature, the access-key
 * id and the expiry, which let anyone who reads them download the file until
 * it expires; it is a credential, and credentials do not reach the log.
 */
function audioUrlForDiagnostic(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return '';
  }
}

/**
 * Downloads one audio file the upstream named, labelled with its media type.
 *
 * The upstream signs its links for plain `http://`, but the same signed URL is
 * served over `https://` unchanged (the signature covers the path and query,
 * not the scheme), so the link is upgraded first and only then allowed: nothing
 * but an HTTPS address under the upstream's own domain is ever requested. That
 * also lets the download go through the host's public-network channel, which
 * only proxies HTTPS; on a desktop behind a proxy that answers DNS with its
 * own addresses, a plain direct download would be refused as a reserved
 * destination. Redirects are not followed, so the allow-list cannot be bypassed.
 */
export async function downloadDashscopeAudio(
  value: unknown,
  facts: Record<string, unknown>,
  signal: AbortSignal,
  fetchMedia: typeof fetch
): Promise<{ audio: Uint8Array; mediaType: string }> {
  const target = typeof value === 'string' ? value.replace(/^http:/i, 'https:') : value;
  if (!isDashscopeAudioUrl(target))
    throw Object.assign(new Error('app_host_speech_upstream_invalid'), {
      speechDiagnostic: { ...facts, url: audioUrlForDiagnostic(String(value)) }
    });
  try {
    const media = await readProviderMedia(fetchMedia, target, MAX_AUDIO_BYTES, signal);
    return { audio: media.bytes, mediaType: dashscopeAudioMediaType(media.mediaType) };
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw Object.assign(new Error('app_host_speech_upstream_unreachable', { cause }), {
      speechDiagnostic: {
        ...facts,
        url: audioUrlForDiagnostic(target),
        reason: transportReason(cause)
      }
    });
  }
}

/**
 * Synthesizes one utterance and answers with the audio as the API produced it,
 * labelled with its media type. `output.audio.data` is used when the upstream
 * inlined the audio; otherwise the file at `output.audio.url` is downloaded.
 */
export async function synthesizeDashscopeTts(
  input: DashscopeTtsInput,
  options: {
    baseUrl: string;
    apiKey: string;
    fetchImpl?: typeof fetch;
    /** The host's public-network channel for downloading the audio the upstream names. */
    fetchMedia: typeof fetch;
  }
): Promise<SpeechTtsResult> {
  const url = dashscopeTtsEndpoint(options.baseUrl);
  const request = dashscopeTtsRequest(input, options.apiKey);
  const facts = {
    model: input.model,
    voice: input.voice,
    inputChars: Array.from(input.text).length
  };
  const failure = (code: string, detail: Record<string, unknown>, cause?: unknown) =>
    Object.assign(new Error(code, cause === undefined ? undefined : { cause }), {
      speechDiagnostic: { url: url.toString(), ...facts, reason: 'unknown', ...detail }
    });
  const response = await (options.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: request.headers,
    body: request.body,
    redirect: 'error',
    signal: input.signal
  }).catch((cause: unknown) => {
    if (input.signal.aborted) throw cause;
    throw failure(
      'app_host_speech_upstream_unreachable',
      { reason: transportReason(cause) },
      cause
    );
  });
  if (!response.ok) {
    const rejected = await readBounded(response.body, 4096);
    await response.body?.cancel().catch(() => undefined);
    throw failure(`app_host_speech_upstream_rejected_${response.status}`, {
      status: response.status,
      reason: rejectionReason(rejected),
      upstreamMessage: upstreamExcerpt(rejected, [options.apiKey, input.text])
    });
  }
  // Read under a cap, like the error path: an unbounded `response.json()`
  // would let a misbehaving upstream make the host buffer any body size.
  // The cap is applied to bytes read, so a multi-byte body cannot slip past.
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('no body');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_ANSWER_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw failure('app_host_speech_upstream_invalid', { status: response.status });
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (input.signal.aborted) throw cause;
    if (speechDiagnosticOf(cause)) throw cause;
    throw failure('app_host_speech_upstream_interrupted', { status: response.status }, cause);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (cause) {
    throw failure('app_host_speech_upstream_invalid', { status: response.status }, cause);
  }
  const frame = answer as Record<string, unknown> | null;
  if (!frame || typeof frame !== 'object')
    throw failure('app_host_speech_upstream_invalid', { status: response.status });
  // A failure the upstream states inside a 200 answer: `{code, message, request_id}`.
  const code = frame['code'];
  if (typeof code === 'string' && code)
    throw failure('app_host_speech_upstream_rejected', {
      status: response.status,
      reason: code,
      upstreamMessage: upstreamExcerpt(
        typeof frame['message'] === 'string' ? frame['message'] : '',
        [options.apiKey, input.text]
      )
    });
  const output = frame['output'] as Record<string, unknown> | null;
  if (!output || output['finish_reason'] !== 'stop')
    throw failure('app_host_speech_upstream_interrupted', { status: response.status });
  const audio = (output['audio'] as Record<string, unknown> | null) ?? {};
  const data = audio['data'];
  const state: { billedChars?: number; billedTokens?: { input: number; output: number } } = {};
  readDashscopeUsage(frame['usage'], state);
  // Inlined audio is the API's own default format; a named file says what it is.
  const produced: { audio: Uint8Array; mediaType: string } =
    typeof data === 'string' && data.length
      ? { audio: decodeAudioFrame(data), mediaType: DEFAULT_MEDIA_TYPE }
      : await downloadDashscopeAudio(audio['url'], facts, input.signal, options.fetchMedia);
  return {
    audio: produced.audio,
    mediaType: produced.mediaType,
    words: [],
    ...(state.billedChars !== undefined ? { billedChars: state.billedChars } : {}),
    // `qwen3-tts-flash` reports its tokens pinned to zero and is billed by
    // characters: those zeros are not a token count.
    ...(state.billedTokens && (state.billedTokens.input > 0 || state.billedTokens.output > 0)
      ? { billedTokens: state.billedTokens }
      : {})
  };
}
