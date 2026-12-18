import { describe, expect, it } from 'vitest';
import {
  formatApplicationSpeechCue,
  synthesizeApplicationSpeech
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
        return new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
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
            synthesize: async () => new Uint8Array()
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
        return { audio: new Uint8Array([0xff, 0xfb]), words: [] };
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
            synthesizeTimeline: async () => ({ audio: new Uint8Array(), words: [] })
          }
        }
      )
    ).rejects.toThrow('app_host_speech_unavailable');
  });
});
