import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { z } from 'zod';
import { speechDiagnosticOf } from './gateway-tts.js';
import {
  boundsFromSegmentDurations,
  cuesFromSegmentDurations,
  cuesFromWordTimeline,
  formatSpeechCues,
  segmentBoundsFromWordTimeline,
  type TimedWord
} from './speech-cues.js';

const exec = promisify(execFile);
const requestSchema = z.strictObject({
  segments: z.array(z.string().trim().min(1).max(100)).min(1).max(24)
});
const MAX_AUDIO_BYTES = 8_000_000;
const MAX_DURATION_SECONDS = 240;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** libass does not reliably wrap unspaced CJK SRT text; bound each visual line. */
export function formatApplicationSpeechCue(text: string): string {
  const clean = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\{}<>]/g, '')
    .trim();
  const lines: string[] = [];
  const characters = Array.from(clean);
  const closing = /[、，。！？：；…）》】」』”’.,!?;:%)]/u;
  for (let first = 0; first < characters.length;) {
    let end = first;
    let pause = first;
    let width = 0;
    while (end < characters.length) {
      const character = characters[end]!;
      width += character.codePointAt(0)! < 128 ? 0.6 : 1;
      if (width > 18) break;
      end++;
      if (width >= 9 && /[、，。：；！？\s]/u.test(character)) pause = end;
    }
    if (end < characters.length) {
      // Prefer a spoken pause and keep closing punctuation with the preceding word.
      if (pause > first && !closing.test(characters[pause]!)) end = pause;
      while (end > first + 1 && closing.test(characters[end]!)) end--;
    }
    const line = characters.slice(first, end).join('').trim();
    if (line) lines.push(line);
    first = end;
  }
  return lines.join('\n');
}

/** Per-utterance synthesis: the protocol declares `segment-duration` captions. */
export interface SegmentSpeechVoice {
  modelId: string;
  voice: string;
  synthesize(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<Uint8Array>;
}

/** Whole-narration synthesis: the protocol declares `word-timeline` captions. */
export interface TimelineSpeechVoice {
  modelId: string;
  voice: string;
  synthesizeTimeline(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<{ audio: Uint8Array; words: TimedWord[] }>;
}

/**
 * Explicit desktop speech backend. No fallback voices; providers are operator-configured.
 * The caller passes `timelineVoice` only for a protocol declared `word-timeline`
 * and `gatewayTts` otherwise, so the caption style is fixed by the protocol.
 */
export async function synthesizeApplicationSpeech(
  value: unknown,
  options: {
    configuration: Record<string, string>;
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
    /**
     * Gateway-backed TTS resolved through the personal model catalog. When
     * supplied, `speechProvider: 'gateway-tts'` synthesizes one utterance per
     * segment through any OpenAI-compatible `/audio/speech` route (e.g.
     * DashScope qwen3-tts) instead of a local OS voice. Mac hosts may keep
     * 'macos-speech'.
     */
    gatewayTts?: SegmentSpeechVoice;
    /** A synthesis protocol that reports word timings; it synthesizes the whole narration at once. */
    timelineVoice?: TimelineSpeechVoice;
  }
) {
  const { segments } = requestSchema.parse(value);
  if (segments.join('').length > 800) throw new Error('app_host_speech_budget_exhausted');
  const { speechProvider, speechVoice, ffmpeg, ffprobe } = options.configuration;
  const timeline = speechProvider === 'gateway-tts' ? options.timelineVoice : undefined;
  const gateway = timeline
    ? undefined
    : speechProvider === 'gateway-tts'
      ? options.gatewayTts
      : undefined;
  const osVoice = speechProvider === 'macos-speech' ? speechVoice : undefined;
  if (gateway || timeline) {
    if (!(gateway ?? timeline)?.modelId || !(gateway ?? timeline)?.voice || !ffmpeg || !ffprobe)
      throw new Error('app_host_speech_unavailable');
  } else if (
    process.platform !== 'darwin' ||
    speechProvider !== 'macos-speech' ||
    !osVoice ||
    !ffmpeg ||
    !ffprobe ||
    !isAbsolute(ffmpeg) ||
    !isAbsolute(ffprobe)
  )
    throw new Error('app_host_speech_unavailable');
  const root = await mkdtemp(join(tmpdir(), 'keeco-host-speech-'));
  const run = (file: string, args: string[]) =>
    exec(file, args, { signal: options.signal, timeout: 120000, maxBuffer: 1000000 });
  const probe = async (file: string) =>
    Number(
      (
        await run(ffprobe, [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          file
        ])
      ).stdout.trim()
    );
  try {
    if (timeline) {
      // One request for the whole narration: the word timeline is relative to
      // this one audio stream, so it must not be re-cut or re-encoded.
      await options.assertCurrent();
      const narration = segments.join('');
      const speech = await timeline
        .synthesizeTimeline({
          text: narration,
          model: timeline.modelId,
          voice: timeline.voice,
          signal: options.signal
        })
        .catch((cause: unknown) => {
          if (options.signal.aborted) throw cause;
          const error =
            cause instanceof Error ? cause : new Error('app_host_speech_upstream_invalid');
          throw Object.assign(error, {
            speechDiagnostic: {
              ...speechDiagnosticOf(error),
              segmentIndex: 0,
              segmentCount: segments.length
            }
          });
        });
      if (!speech.audio?.length || speech.audio.length > MAX_AUDIO_BYTES)
        throw new Error('app_host_speech_upstream_invalid');
      const audio = join(root, 'voice.mp3');
      await writeFile(audio, speech.audio, { mode: 0o600 });
      const duration = await probe(audio);
      if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION_SECONDS)
        throw new Error('app_host_speech_duration_invalid');
      // Captions and the renderer's scene cuts read the same bounds: both are
      // the same pure function of the same words, so a cut never disagrees
      // with a caption.
      const bounds = segmentBoundsFromWordTimeline(segments, speech.words, duration);
      const cues = formatSpeechCues(cuesFromWordTimeline(segments, speech.words, duration));
      await options.assertCurrent();
      return {
        audio: (await readFile(audio)).toString('base64'),
        subtitles: Buffer.from(cues).toString('base64'),
        duration,
        segments: bounds,
        provider: 'gateway-tts',
        voice: `${timeline.modelId}:${timeline.voice}`
      };
    }
    if (!gateway) {
      const voices = (await run('/usr/bin/say', ['-v', '?'])).stdout;
      if (
        !voices
          .split('\n')
          .some((line) => line.startsWith(osVoice! + ' ') && line.includes('zh_CN'))
      )
        throw new Error('app_host_speech_voice_unavailable');
    }
    const durations: number[] = [],
      files: string[] = [];
    for (const [index, text] of segments.entries()) {
      await options.assertCurrent();
      // The gateway can return several audio formats. Let ffprobe detect each segment.
      const audio = join(root, `${index}.${gateway ? 'audio' : 'aiff'}`);
      if (gateway) {
        const speech = await gateway
          .synthesize({
            text,
            model: gateway.modelId,
            voice: gateway.voice,
            signal: options.signal
          })
          .catch((cause: unknown) => {
            if (options.signal.aborted) throw cause;
            // Tag which utterance failed so the host log can point at the
            // request without recording the narration itself. A non-Error
            // rejection from a misbehaving provider is normalized to the
            // host's "invalid upstream audio" code instead of leaking through.
            const position = { segmentIndex: index, segmentCount: segments.length };
            const error =
              cause instanceof Error ? cause : new Error('app_host_speech_upstream_invalid');
            const diagnostic = speechDiagnosticOf(error);
            throw Object.assign(error, {
              speechDiagnostic: { ...diagnostic, ...position }
            });
          });
        if (!speech?.length || speech.length > MAX_AUDIO_BYTES)
          throw new Error('app_host_speech_upstream_invalid');
        await writeFile(audio, speech, { mode: 0o600 });
      } else {
        const input = join(root, `${index}.txt`);
        await writeFile(input, text, { mode: 0o600 });
        // The macOS gate above already rejected a missing voice.
        await run('/usr/bin/say', ['-v', osVoice!, '-r', '230', '-f', input, '-o', audio]);
      }
      const seconds = await probe(audio);
      // Checked per segment so an over-long narration stops before spending more synthesis.
      if (
        !Number.isFinite(seconds) ||
        seconds <= 0 ||
        sum(durations) + seconds > MAX_DURATION_SECONDS
      )
        throw new Error('app_host_speech_duration_invalid');
      durations.push(seconds);
      files.push(`file '${audio}'`);
    }
    const duration = sum(durations);
    const cues = formatSpeechCues(
      cuesFromSegmentDurations(segments, durations, formatApplicationSpeechCue)
    );
    await writeFile(join(root, 'list.txt'), files.join('\n'));
    await run(ffmpeg, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      join(root, 'list.txt'),
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      join(root, 'voice.mp3')
    ]);
    await options.assertCurrent();
    const audio = await readFile(join(root, 'voice.mp3'));
    if (!audio.length || audio.length > MAX_AUDIO_BYTES)
      throw new Error('app_host_speech_size_limit');
    return {
      audio: audio.toString('base64'),
      subtitles: Buffer.from(cues).toString('base64'),
      duration,
      segments: boundsFromSegmentDurations(durations),
      provider: gateway ? 'gateway-tts' : 'macos-speech',
      voice: gateway ? `${gateway.modelId}:${gateway.voice}` : osVoice
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
