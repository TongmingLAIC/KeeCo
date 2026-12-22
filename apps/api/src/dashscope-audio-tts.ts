/**
 * Alibaba Cloud Model Studio Qwen-Audio-TTS speech synthesis over HTTPS. The
 * trusted host calls `POST …/audio/tts/SpeechSynthesizer` with SSE enabled and
 * assembles the `result` events into one MP3 plus the word timeline the
 * upstream reports, which the host turns into captions the way the Volcengine
 * timelines are. The stream plumbing lives in `volcengine-tts-stream.ts`; this
 * module is the Qwen-Audio-TTS wire format only.
 */
import {
  decodeAudioFrame,
  readSpeechStream,
  UpstreamRejected,
  type SpeechStreamState
} from './volcengine-tts-stream.js';
import {
  dashscopeEndpoint,
  dashscopeHeaders,
  isSpeechId,
  readDashscopeUsage,
  speechResult,
  type SpeechTtsResult
} from './dashscope-speech.js';
import type { TimedWord } from './speech-cues.js';

export const DASHSCOPE_AUDIO_TTS_PROTOCOL = 'dashscope.audio-tts.http';
const OPERATION_PATH = '/api/v1/services/audio/tts/SpeechSynthesizer';

export interface DashscopeAudioTtsInput {
  text: string;
  /** `model` in the body. */
  model: string;
  /** `input.voice` in the body. */
  voice: string;
  signal: AbortSignal;
}

export function dashscopeAudioTtsEndpoint(baseUrl: string): URL {
  return dashscopeEndpoint(baseUrl, OPERATION_PATH);
}

/** Request for one utterance: MP3, word timestamps on. */
export function dashscopeAudioTtsRequest(
  input: DashscopeAudioTtsInput,
  apiKey: string
): { headers: Record<string, string>; body: string } {
  if (!isSpeechId(input.voice)) throw new Error('app_host_speech_voice_invalid');
  if (!isSpeechId(input.model)) throw new Error('app_host_speech_route_changed');
  return {
    headers: dashscopeHeaders(apiKey, true),
    body: JSON.stringify({
      model: input.model,
      input: {
        text: input.text,
        voice: input.voice,
        format: 'mp3',
        // Word timestamps are offered only in streaming mode, which is the
        // whole reason this protocol speaks SSE: nothing here plays audio early.
        word_timestamp_enabled: true
      }
    })
  };
}

/** One reported character: `text` with its bounds in milliseconds. */
function readTimedCharacter(entry: unknown): TimedWord | undefined {
  const word = entry as { text?: unknown; begin_time?: unknown; end_time?: unknown } | null;
  if (
    typeof word?.text !== 'string' ||
    typeof word.begin_time !== 'number' ||
    typeof word.end_time !== 'number'
  )
    return undefined;
  return {
    text: word.text,
    startTime: word.begin_time / 1000,
    endTime: word.end_time / 1000
  };
}

/** Reads one `result` event; `finish_reason: "stop"` ends the stream. */
function readResult(line: Record<string, unknown>, state: SpeechStreamState): 'finish' | void {
  // A failure the upstream states inside a 200 stream: `{code, message, request_id}`.
  const code = line['code'];
  if (typeof code === 'string' && code)
    throw new UpstreamRejected(code, typeof line['message'] === 'string' ? line['message'] : '');
  readDashscopeUsage(line['usage'], state);
  const output = line['output'];
  if (!output || typeof output !== 'object') return;
  const result = output as Record<string, unknown>;
  if (result['finish_reason'] === 'stop') return 'finish';
  if (result['type'] === 'sentence-synthesis') {
    const data = (result['audio'] as { data?: unknown } | undefined)?.data;
    if (typeof data === 'string' && data.length) state.audio.push(decodeAudioFrame(data));
    return;
  }
  if (result['type'] === 'sentence-end') {
    const words = (result['sentence'] as { words?: unknown } | undefined)?.words;
    if (Array.isArray(words))
      for (const entry of words) {
        const word = readTimedCharacter(entry);
        if (word) state.words.push(word);
      }
  }
}

/**
 * Synthesizes one utterance. Resolves only after the event whose
 * `finish_reason` is `stop`; a stream that ends earlier is an interrupted
 * upstream, not a short utterance.
 */
export async function synthesizeDashscopeAudioTts(
  input: DashscopeAudioTtsInput,
  options: { baseUrl: string; apiKey: string }
): Promise<SpeechTtsResult> {
  const url = dashscopeAudioTtsEndpoint(options.baseUrl);
  const request = dashscopeAudioTtsRequest(input, options.apiKey);
  const state = await readSpeechStream({
    options: {
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      text: input.text,
      signal: input.signal,
      model: input.model,
      voice: input.voice
    },
    url,
    headers: request.headers,
    body: request.body,
    read: readResult
  });
  return speechResult(state, 'audio/mpeg');
}
