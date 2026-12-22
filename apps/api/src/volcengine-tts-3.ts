/**
 * Volcengine Doubao 3.0 speech synthesis over HTTPS. The trusted host calls
 * `POST …/text-to-speech/{voice}/streaming` and assembles the JSONL events into
 * one MP3 plus the word timeline the upstream reports, which the host turns into
 * captions the same way the 2.0 timeline does. The stream plumbing lives in
 * `volcengine-tts-stream.ts`; this module is the 3.0 wire format only.
 */
import {
  decodeAudioFrame,
  readTimedWord,
  readVolcengineStream,
  UpstreamRejected,
  volcengineEndpoint,
  volcengineHeaders,
  type VolcengineStreamState,
  type VolcengineTransport
} from './volcengine-tts-stream.js';
import type { VolcengineTtsResult } from './volcengine-tts.js';

export const VOLCENGINE_TTS_3_PROTOCOL = 'volcengine.tts-3.http';

/** The default 3.0 model; the person may name another one the account is allowed. */
export const VOLCENGINE_TTS_3_DEFAULT_MODEL = 'doubao-seed-tts-3.0';
/** The only `final` reason that means the whole utterance was synthesized. */
const FINAL_REASON_CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';
const STREAMING_SUFFIX = '/streaming';
const TEXT_TO_SPEECH = '/text-to-speech/';
/** One path segment: a voice id never carries a separator, query or fragment. */
const VOICE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const MODEL_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface VolcengineTts3Input {
  text: string;
  /** `model_id` in the body. */
  model: string;
  /** `voice_id` in the URL path. */
  voice: string;
  signal: AbortSignal;
}

/** The operation path under a version segment, with the voice encoded as one segment. */
const streamingPath = (voice: string): string =>
  `${TEXT_TO_SPEECH}${encodeURIComponent(voice)}${STREAMING_SUFFIX}`;

/**
 * The upstream endpoint. The person types either the base up to and including
 * the version segment, or the full operation URL. Either way the voice in the
 * result is the one asked for now: the voice is decided per request, so a voice
 * typed into the connection address is replaced, never kept.
 */
export function volcengineTts3Endpoint(baseUrl: string, voice: string): URL {
  if (!VOICE_PATTERN.test(voice)) throw new Error('app_host_speech_endpoint_invalid');
  return volcengineEndpoint(
    baseUrl,
    () => streamingPath(voice),
    // Returns the versioned base when the address already is this operation.
    operationBase
  );
}

/** The versioned base when `path` is the operation, else undefined. */
function operationBase(path: string): string | undefined {
  if (!path.endsWith(STREAMING_SUFFIX)) return undefined;
  const prefix = path.slice(0, -STREAMING_SUFFIX.length);
  const at = prefix.lastIndexOf(TEXT_TO_SPEECH);
  if (at === -1) return undefined;
  const base = prefix.slice(0, at);
  return /\/v\d+(?:[a-z]+\d*)?$/i.test(base) ? base : undefined;
}

/** Request for one utterance: MP3, subtitles on, inline emotion tags off. */
export function volcengineTts3Request(
  input: VolcengineTts3Input,
  apiKey: string
): { headers: Record<string, string>; body: string } {
  if (!VOICE_PATTERN.test(input.voice)) throw new Error('app_host_speech_voice_invalid');
  if (!MODEL_PATTERN.test(input.model)) throw new Error('app_host_speech_route_changed');
  return {
    // 3.0 names the request id header `X-Request-Id`, unlike the 2.0 protocol.
    headers: volcengineHeaders(apiKey, 'X-Request-Id'),
    body: JSON.stringify({
      text: input.text,
      model_id: input.model,
      enable_subtitle: true,
      output_format: { format: 'mp3', sample_rate: 24000 },
      enable_markdown_filter: true,
      // Narration can carry `[text](url)` Markdown; an inline tag parser would
      // read the link text as an emotion tag.
      enable_inline_tag: false
    })
  };
}

/** Reads one `{event, …}` line; a closed `final` event ends the stream. */
function readEvent(line: Record<string, unknown>, state: VolcengineStreamState): 'finish' | void {
  const event = line['event'];
  if (event === 'audio') {
    const audio = line['audio'];
    if (typeof audio === 'string' && audio.length) state.audio.push(decodeAudioFrame(audio));
    return;
  }
  if (event === 'alignment') {
    const words = line['words'];
    if (Array.isArray(words))
      for (const entry of words) {
        const word = readTimedWord(entry);
        if (word) state.words.push(word);
      }
    return;
  }
  if (event === 'final') {
    const reason = line['reason'];
    if (reason !== FINAL_REASON_CLOSED)
      throw new UpstreamRejected(
        typeof reason === 'string' ? `final_${reason}` : 'final_unknown',
        typeof reason === 'string' ? reason : ''
      );
    return 'finish';
  }
  if (event === 'error') {
    const error = line['error'] as { code?: unknown; message?: unknown } | undefined;
    throw new UpstreamRejected(
      typeof error?.code === 'string' ? error.code : 'error',
      typeof error?.message === 'string' ? error.message : ''
    );
  }
  // `ready` and any event this host does not know carry nothing to assemble.
}

/**
 * Synthesizes one utterance. Resolves only after a closed `final` event; a
 * stream that ends earlier is an interrupted upstream, not a short utterance.
 */
export async function synthesizeVolcengineTts3(
  input: VolcengineTts3Input,
  options: VolcengineTransport
): Promise<VolcengineTtsResult> {
  const url = volcengineTts3Endpoint(options.baseUrl, input.voice);
  const request = volcengineTts3Request(input, options.apiKey);
  const state = await readVolcengineStream({
    options: {
      ...options,
      text: input.text,
      signal: input.signal,
      model: input.model,
      voice: input.voice
    },
    url,
    headers: request.headers,
    body: request.body,
    read: readEvent
  });
  return {
    audio: Buffer.concat(state.audio),
    // Both protocols ask the upstream for MP3 and label the answer as such.
    mediaType: 'audio/mpeg',
    words: state.words,
    ...(state.billedChars !== undefined ? { billedChars: state.billedChars } : {})
  };
}
