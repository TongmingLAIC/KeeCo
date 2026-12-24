import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  formatApplicationSpeechCue,
  isMp3,
  synthesizeApplicationSpeech,
  toMp3,
  type SegmentSpeechVoice,
  type TimelineSpeechVoice
} from '../apps/api/src/application-host-speech.js';

describe('host speech subtitle boundary', () => {
  it('wraps long Chinese text without omitting narration', () => {
    const text = '这是一段没有空格的中文口播字幕需要完整显示在视频画面中并且不能裁掉文字';
    const cue = formatApplicationSpeechCue(text);
    expect(cue.split('\n').every((line) => Array.from(line).length <= 18)).toBe(true);
    expect(cue.replaceAll('\n', '')).toBe(text);
  });
  it('breaks at a pause instead of leaving the final punctuation on a separate line', () => {
    expect(formatApplicationSpeechCue('先选择你关心的新闻来源，再填入关注点。')).toBe(
      '先选择你关心的新闻来源，\n再填入关注点。'
    );
    const sentence = '这是一段没有停顿而且需要换行的长字幕。';
    const cue = formatApplicationSpeechCue(sentence);
    expect(cue).not.toMatch(/\n[。，]/);
    expect(cue.replaceAll('\n', '')).toBe(sentence);
  });
  it('keeps mixed narration and prevents model text from adding subtitle control lines', () => {
    const cue = formatApplicationSpeechCue('AI 简报\n\n<b>报道</b>{\\an8}内容');
    expect(cue).not.toMatch(/[<>{}\\]/);
    expect(cue).not.toContain('\n\n');
    expect(cue).toContain('AI 简报');
  });
  it('requires an explicitly configured host speech backend', async () => {
    await expect(
      synthesizeApplicationSpeech(
        { segments: ['中文新闻'] },
        {
          configuration: {},
          signal: new AbortController().signal,
          assertCurrent: async () => {}
        }
      )
    ).rejects.toThrow('app_host_speech_unavailable');
  });
  it('gateway TTS synthesizes per segment without an OS voice and reports the route identity', async () => {
    const requested: Array<{ text: string; voice: string }> = [];
    const gatewayTts = {
      modelId: 'qwen3-tts-flash',
      voice: 'Cherry',
      synthesize: async ({ text, voice }: { text: string; voice: string }) => {
        requested.push({ text, voice });
        // Deterministic stand-in for a real MP3 frame; the pipeline only needs bytes.
        return { audio: new Uint8Array([0xff, 0xfb, 0x90, 0x00]), mediaType: 'audio/mpeg' };
      }
    };
    await expect(
      synthesizeApplicationSpeech(
        { segments: ['第一句', '第二句'] },
        {
          configuration: {
            speechProvider: 'gateway-tts',
            ffmpeg: 'C:\\tools\\ffmpeg.exe',
            ffprobe: 'C:\\tools\\ffprobe.exe'
          },
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          gatewayTts
        }
      )
    ).rejects.toThrow(); // no real ffprobe on the test host: synthesis itself ran first
    expect(requested.length).toBeGreaterThanOrEqual(1);
    expect(requested[0]).toEqual({ text: '第一句', voice: 'Cherry' });
  });
  it('gateway TTS fails closed when the upstream returns empty audio', async () => {
    await expect(
      synthesizeApplicationSpeech(
        { segments: ['中文'] },
        {
          configuration: { speechProvider: 'gateway-tts' },
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          gatewayTts: {
            modelId: 'qwen3-tts-flash',
            voice: 'Cherry',
            synthesize: async () => ({ audio: new Uint8Array(), mediaType: 'audio/mpeg' })
          }
        }
      )
    ).rejects.toThrow('app_host_speech_unavailable');
  });
  it('a timeline voice synthesizes the whole narration once, joined without separators', async () => {
    const requested: string[] = [];
    const timelineVoice = {
      modelId: 'seed-tts-2.0',
      voice: 'zh_female_vv_uranus_bigtts',
      synthesizeTimeline: async ({ text }: { text: string }) => {
        requested.push(text);
        return { audio: new Uint8Array([0xff, 0xfb]), mediaType: 'audio/mpeg', words: [] };
      }
    };
    await expect(
      synthesizeApplicationSpeech(
        { segments: ['第一句。', '第二句。'] },
        {
          configuration: {
            speechProvider: 'gateway-tts',
            ffmpeg: 'C:\\tools\\ffmpeg.exe',
            ffprobe: 'C:\\tools\\ffprobe.exe'
          },
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          gatewayTts: {
            modelId: 'qwen3-tts-flash',
            voice: 'Cherry',
            synthesize: async () => {
              throw new Error('the per-segment synthesizer must not run for a timeline protocol');
            }
          },
          timelineVoice
        }
      )
    ).rejects.toThrow(); // no real ffprobe on the test host: synthesis itself ran first
    expect(requested).toEqual(['第一句。第二句。']);
  });
  it('a timeline voice fails closed when the upstream returns empty audio', async () => {
    await expect(
      synthesizeApplicationSpeech(
        { segments: ['中文'] },
        {
          configuration: { speechProvider: 'gateway-tts' },
          signal: new AbortController().signal,
          assertCurrent: async () => {},
          timelineVoice: {
            modelId: 'seed-tts-2.0',
            voice: 'zh_female_vv_uranus_bigtts',
            synthesizeTimeline: async () => ({
              audio: new Uint8Array(),
              mediaType: 'audio/mpeg',
              words: []
            })
          }
        }
      )
    ).rejects.toThrow('app_host_speech_unavailable');
  });
});

// This module hands on MP3 under that name. A protocol that answers in another
// format (Qwen-TTS answers with wav) is transcoded once through the host's
// FFmpeg before the file is written; an answer that is already MP3 is written
// as it came. No test here spawns a real FFmpeg or ffprobe: the stand-in
// records the run, and the pipeline then stops at the probe that follows.
describe('host speech audio format', () => {
  const FFMPEG = 'C:\\tools\\ffmpeg.exe';
  const configuration = {
    speechProvider: 'gateway-tts',
    ffmpeg: FFMPEG,
    ffprobe: 'C:\\tools\\ffprobe.exe'
  };
  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
  const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);

  /** A stand-in FFmpeg: records the run, reads its stdin, answers with MP3 bytes. */
  function fakeFfmpeg(answer = mp3) {
    const runs: Array<{ file: string; args: string[]; input: number[] }> = [];
    const spawnProcess = vi.fn((file: string, args: string[]) => {
      const child = new EventEmitter() as unknown as ChildProcess;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const input: number[] = [];
      runs.push({ file, args, input });
      stdin.on('data', (chunk: Buffer) => void input.push(...chunk));
      stdin.on('end', () => {
        stdout.write(Buffer.from(answer));
        stdout.end();
        child.emit('close', 0);
      });
      return Object.assign(child, { stdin, stdout, kill: vi.fn() });
    });
    return { spawnProcess, runs };
  }
  const run = (
    voices: { gatewayTts?: SegmentSpeechVoice; timelineVoice?: TimelineSpeechVoice },
    spawnProcess: ReturnType<typeof vi.fn>
  ) =>
    synthesizeApplicationSpeech(
      { segments: ['第一句', '第二句'] },
      {
        configuration,
        signal: new AbortController().signal,
        assertCurrent: async () => {},
        spawnProcess: spawnProcess as unknown as typeof import('node:child_process').spawn,
        ...voices
      }
    );

  it('recognises the MP3 it was asked for, under either name and with parameters', () => {
    expect(isMp3('audio/mpeg')).toBe(true);
    expect(isMp3('audio/mp3')).toBe(true);
    expect(isMp3('audio/mpeg; charset=binary')).toBe(true);
    expect(isMp3('AUDIO/MPEG')).toBe(true);
    expect(isMp3('audio/wav')).toBe(false);
    expect(isMp3('audio/x-wav')).toBe(false);
    expect(isMp3('')).toBe(false);
  });

  it('does not run FFmpeg for a timeline answer that is already MP3', async () => {
    const { spawnProcess, runs } = fakeFfmpeg();
    await run(
      {
        timelineVoice: {
          modelId: 'seed-tts-2.0',
          voice: 'vv',
          synthesizeTimeline: async () => ({ audio: mp3, mediaType: 'audio/mpeg', words: [] })
        }
      },
      spawnProcess
    ).catch(() => undefined);
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it('transcodes a wav timeline answer to MP3 once, before the file is probed', async () => {
    const { spawnProcess, runs } = fakeFfmpeg();
    await run(
      {
        timelineVoice: {
          modelId: 'qwen-audio-3.1-tts-flash',
          voice: 'longanhuan_v3.1',
          synthesizeTimeline: async () => ({ audio: wav, mediaType: 'audio/wav', words: [] })
        }
      },
      spawnProcess
    ).catch(() => undefined);
    // Exactly one transcoding run, fed the wav through stdin, asked for MP3.
    expect(runs).toHaveLength(1);
    expect(runs[0]!.file).toBe(FFMPEG);
    expect(runs[0]!.args).toEqual(['-i', 'pipe:0', '-f', 'mp3', 'pipe:1']);
    expect(runs[0]!.input).toEqual([...wav]);
  });

  it('transcodes each wav segment to MP3, so the concat re-encodes one known format', async () => {
    const { spawnProcess, runs } = fakeFfmpeg();
    await run(
      {
        gatewayTts: {
          modelId: 'qwen3-tts-flash',
          voice: 'Cherry',
          synthesize: async () => ({ audio: wav, mediaType: 'audio/x-wav' })
        }
      },
      spawnProcess
    ).catch(() => undefined);
    // Two segments, two transcoding runs; the second may not be reached once
    // the first probe fails on a host without ffprobe.
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0]!.input).toEqual([...wav]);
  });

  it('does not run FFmpeg for segment answers that are already MP3', async () => {
    const { spawnProcess, runs } = fakeFfmpeg();
    await run(
      {
        gatewayTts: {
          modelId: 'seed-tts-2.0',
          voice: 'vv',
          synthesize: async () => ({ audio: mp3, mediaType: 'audio/mpeg' })
        }
      },
      spawnProcess
    ).catch(() => undefined);
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it('pipes the audio through and answers with the MP3 stdout', async () => {
    const { spawnProcess, runs } = fakeFfmpeg();
    const bytes = await toMp3(FFMPEG, wav, new AbortController().signal, spawnProcess as never);
    expect([...bytes]).toEqual([...mp3]);
    expect(runs[0]!.input).toEqual([...wav]);
  });

  it('kills a stuck FFmpeg at the deadline and reports the host unavailable', async () => {
    const kill = vi.fn();
    const spawnProcess = vi.fn(() => {
      const child = new EventEmitter() as unknown as ChildProcess;
      const stdin = new PassThrough();
      stdin.on('error', () => undefined);
      // Reads the audio, then neither answers nor exits.
      return Object.assign(child, { stdin, stdout: new PassThrough(), kill });
    });
    const error = await toMp3(
      FFMPEG,
      wav,
      new AbortController().signal,
      spawnProcess as never,
      50
    ).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ message: 'app_host_speech_unavailable' });
    expect(kill).toHaveBeenCalled();
  });

  it('reports a failed FFmpeg run as invalid upstream audio', async () => {
    const spawnProcess = vi.fn(() => {
      const child = new EventEmitter() as unknown as ChildProcess;
      const stdin = new PassThrough();
      stdin.on('error', () => undefined);
      setImmediate(() => child.emit('close', 1));
      return Object.assign(child, { stdin, stdout: new PassThrough(), kill: vi.fn() });
    });
    await expect(
      toMp3(FFMPEG, wav, new AbortController().signal, spawnProcess as never)
    ).rejects.toThrow('app_host_speech_upstream_invalid');
  });
});
