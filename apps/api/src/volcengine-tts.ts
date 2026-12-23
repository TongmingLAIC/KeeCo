/**
 * Volcengine Doubao 2.0 (and 1.0) unidirectional speech synthesis over HTTPS.
 * The trusted host calls `POST …/tts/unidirectional` and assembles the streamed
 * JSON (HTTP chunked or SSE) into one MP3 plus the word timeline the upstream
 * reports, which the host turns into captions. The stream plumbing lives in
 * `volcengine-tts-stream.ts`; this module is the 2.0 wire format only.
 */
import {
  decodeAudioFrame,
  parseJsonLine,
  readTimedWord,
  readVolcengineStream,
  UpstreamRejected,
  volcengineEndpoint,
  volcengineHeaders,
  type VolcengineStreamState,
  type VolcengineTransport
} from './volcengine-tts-stream.js';
import type { TimedWord } from './speech-cues.js';

export const VOLCENGINE_TTS_PROTOCOL = 'volcengine.tts.http';
/** `X-Api-Resource-Id`: the model generation a speaker belongs to. */
export const VOLCENGINE_TTS_RESOURCES = [
  'seed-tts-2.0',
  'seed-icl-2.0',
  'seed-tts-1.0',
  'seed-tts-1.0-concurr',
  'seed-icl-1.0',
  'seed-icl-1.0-concurr'
] as const;
/** `SessionFinish`: the only code that proves the whole utterance was synthesized. */
const SESSION_FINISH = 20000000;
const SPEAKER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UNIDIRECTIONAL_SUFFIX = '/tts/unidirectional';
/** The version segment the operation must sit under, when the full URL is typed. */
const VERSION_BEFORE_SUFFIX = /\/v\d+(?:[a-z]+\d*)?$/i;

export interface VolcengineTtsInput {
  text: string;
  /** `X-Api-Resource-Id`. */
  resource: string;
  speaker: string;
  signal: AbortSignal;
}

export interface VolcengineTtsResult {
  audio: Uint8Array;
  /** The media type the protocol actually produced; a consumer transcodes from it rather than assuming one. */
  mediaType: string;
  /** Word boundaries relative to the start of `audio`, in seconds. */
  words: TimedWord[];
  /** The upstream's billed-character count; absent when the protocol reports none. */
  billedChars?: number;
  /** The upstream's token counts; absent unless the protocol reports them. */
  billedTokens?: { input: number; output: number };
}

/** What every host speech protocol answers with, whatever vendor spoke it. */
export type SpeechTtsResult = VolcengineTtsResult;

export type VolcengineTtsResource = (typeof VOLCENGINE_TTS_RESOURCES)[number];

export function isVolcengineTtsResource(value: unknown): value is VolcengineTtsResource {
  return (VOLCENGINE_TTS_RESOURCES as readonly string[]).includes(value as string);
}

/**
 * The upstream endpoint. The person types either the base up to and including
 * the version segment, or the full operation URL; only in the first case is the
 * operation path appended, so both spellings reach the same address.
 */
export function volcengineTtsEndpoint(baseUrl: string): URL {
  return volcengineEndpoint(
    baseUrl,
    () => UNIDIRECTIONAL_SUFFIX,
    (path) =>
      path.endsWith(UNIDIRECTIONAL_SUFFIX) &&
      VERSION_BEFORE_SUFFIX.test(path.slice(0, -UNIDIRECTIONAL_SUFFIX.length))
        ? path.slice(0, -UNIDIRECTIONAL_SUFFIX.length)
        : undefined
  );
}

/** Request for one utterance: MP3, Markdown and emoji filtered out of the narration. */
export function volcengineTtsRequest(
  input: VolcengineTtsInput,
  apiKey: string
): { headers: Record<string, string>; body: string } {
  if (!SPEAKER_PATTERN.test(input.speaker)) throw new Error('app_host_speech_voice_invalid');
  const secondGeneration = input.resource.endsWith('-2.0');
  return {
    headers: {
      ...volcengineHeaders(apiKey, 'X-Api-Request-Id'),
      'X-Api-Resource-Id': input.resource,
      // Asks the upstream to state its own billed-character count in the closing
      // frame: that count, not our estimate, is what the person is charged for.
      'X-Control-Require-Usage-Tokens-Return': '*'
    },
    body: JSON.stringify({
      req_params: {
        text: input.text,
        speaker: input.speaker,
        audio_params: {
          format: 'mp3',
          sample_rate: 24000,
          // 2.0 reports words as narrated; 1.0 only offers normalized-reading timestamps.
          ...(secondGeneration ? { enable_subtitle: true } : { enable_timestamp: true })
        },
        additions: JSON.stringify({ disable_markdown_filter: true, disable_emoji_filter: true })
      }
    })
  };
}

/** Parses one `{code, data, sentence}` line; SSE framing lines are skipped. */
export function parseVolcengineFrame(line: string): Record<string, unknown> | undefined {
  return parseJsonLine(line);
}

/** Reads one `{code, data, sentence}` line; `SessionFinish` ends the stream. */
function readFrame(line: Record<string, unknown>, state: VolcengineStreamState): 'finish' | void {
  const code = line['code'];
  if (typeof code !== 'number' || !Number.isInteger(code))
    throw new Error('app_host_speech_upstream_invalid');
  if (code === SESSION_FINISH) {
    const textWords = (line['usage'] as { text_words?: unknown } | undefined)?.text_words;
    if (typeof textWords === 'number' && Number.isSafeInteger(textWords) && textWords >= 0)
      state.billedChars = textWords;
    return 'finish';
  }
  if (code !== 0)
    throw new UpstreamRejected(
      String(code),
      typeof line['message'] === 'string' ? line['message'] : ''
    );
  const data = line['data'];
  if (typeof data === 'string' && data.length) state.audio.push(decodeAudioFrame(data));
  const reported = (line['sentence'] as { words?: unknown } | undefined)?.words;
  if (Array.isArray(reported))
    for (const entry of reported) {
      const word = readTimedWord(entry);
      if (word) state.words.push(word);
    }
}

/**
 * Synthesizes one utterance. Resolves only after the `SessionFinish` frame; a
 * stream that ends earlier is an interrupted upstream, not a short utterance.
 */
export async function synthesizeVolcengineTts(
  input: VolcengineTtsInput,
  options: VolcengineTransport
): Promise<VolcengineTtsResult> {
  if (!isVolcengineTtsResource(input.resource)) throw new Error('app_host_speech_route_changed');
  const url = volcengineTtsEndpoint(options.baseUrl);
  const request = volcengineTtsRequest(input, options.apiKey);
  const state = await readVolcengineStream({
    options: {
      ...options,
      text: input.text,
      signal: input.signal,
      model: input.resource,
      voice: input.speaker
    },
    url,
    headers: request.headers,
    body: request.body,
    read: readFrame
  });
  return {
    audio: Buffer.concat(state.audio),
    // Both protocols ask the upstream for MP3 and label the answer as such.
    mediaType: 'audio/mpeg',
    words: state.words,
    ...(state.billedChars !== undefined ? { billedChars: state.billedChars } : {})
  };
}
