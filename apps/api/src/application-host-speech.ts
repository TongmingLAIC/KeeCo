import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { z } from 'zod';

const exec = promisify(execFile);
const requestSchema = z.strictObject({
  segments: z.array(z.string().trim().min(1).max(100)).min(1).max(24)
});
const timestamp = (seconds: number) => {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};

/** libass does not reliably wrap unspaced CJK SRT text; bound each visual line. */
export function formatApplicationSpeechCue(text: string): string {
  const clean = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\{}<>]/g, '')
    .trim();
  const lines: string[] = [];
  let line = '',
    width = 0;
  for (const character of Array.from(clean)) {
    const units = character.codePointAt(0)! < 128 ? 0.6 : 1;
    if (width + units > 18) {
      lines.push(line.trim());
      line = '';
      width = 0;
    }
    line += character;
    width += units;
  }
  if (line.trim()) lines.push(line.trim());
  return lines.join('\n');
}

/** Explicit desktop speech backend. No fallback voices; providers are operator-configured. */
export async function synthesizeApplicationSpeech(
  value: unknown,
  options: {
    configuration: Record<string, string>;
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
    /**
     * Gateway-backed TTS resolved through the personal model catalog. When
     * supplied, `speechProvider: 'gateway-tts'` synthesizes through any
     * OpenAI-compatible `/audio/speech` route (e.g. DashScope qwen3-tts)
     * instead of a local OS voice. Mac hosts may keep 'macos-speech'.
     */
    gatewayTts?: {
      modelId: string;
      voice: string;
      synthesize(input: {
        text: string;
        model: string;
        voice: string;
        signal: AbortSignal;
      }): Promise<Uint8Array>;
    };
  }
) {
  const { segments } = requestSchema.parse(value);
  if (segments.join('').length > 800) throw new Error('app_host_speech_budget_exhausted');
  const { speechProvider, speechVoice, ffmpeg, ffprobe } = options.configuration;
  const gateway = speechProvider === 'gateway-tts' ? options.gatewayTts : undefined;
  const osVoice = speechProvider === 'macos-speech' ? speechVoice : undefined;
  if (gateway) {
    if (!gateway.modelId || !gateway.voice || !ffmpeg || !ffprobe)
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
    if (!gateway) {
      const voices = (await run('/usr/bin/say', ['-v', '?'])).stdout;
      if (
        !voices
          .split('\n')
          .some((line) => line.startsWith(osVoice! + ' ') && line.includes('zh_CN'))
      )
        throw new Error('app_host_speech_voice_unavailable');
    }
    let duration = 0;
    const cues: string[] = [],
      files: string[] = [];
    for (const [index, text] of segments.entries()) {
      await options.assertCurrent();
      const audio = join(root, `${index}.${gateway ? 'mp3' : 'aiff'}`);
      if (gateway) {
        const speech = await gateway.synthesize({
          text,
          model: gateway.modelId,
          voice: gateway.voice,
          signal: options.signal
        });
        if (!speech?.length || speech.length > 8000000)
          throw new Error('app_host_speech_upstream_invalid');
        await writeFile(audio, speech, { mode: 0o600 });
      } else {
        const input = join(root, `${index}.txt`);
        await writeFile(input, text, { mode: 0o600 });
        // The macOS gate above already rejected a missing voice.
        await run('/usr/bin/say', ['-v', osVoice!, '-r', '230', '-f', input, '-o', audio]);
      }
      const seconds = await probe(audio);
      if (!Number.isFinite(seconds) || seconds <= 0 || duration + seconds > 240)
        throw new Error('app_host_speech_duration_invalid');
      cues.push(
        `${index + 1}\n${timestamp(duration)} --> ${timestamp(duration + seconds)}\n${formatApplicationSpeechCue(text)}\n`
      );
      duration += seconds;
      files.push(`file '${join(root, `${index}.${gateway ? 'mp3' : 'aiff'}`)}'`);
    }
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
    if (!audio.length || audio.length > 8000000) throw new Error('app_host_speech_size_limit');
    return {
      audio: audio.toString('base64'),
      subtitles: Buffer.from(cues.join('\n')).toString('base64'),
      duration,
      provider: gateway ? 'gateway-tts' : 'macos-speech',
      voice: gateway ? `${gateway.modelId}:${gateway.voice}` : osVoice
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
