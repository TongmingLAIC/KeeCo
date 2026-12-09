import { describe, expect, it } from 'vitest';
import {
  cuesFromSegmentDurations,
  cuesFromWordTimeline,
  formatSpeechCues,
  speechTimestamp
} from '../apps/api/src/speech-cues.js';

describe('segment-duration captions', () => {
  it('times one caption per segment by the measured duration of its own audio', () => {
    const cues = cuesFromSegmentDurations(
      ['第一句。', '第二句。'],
      [1.5, 2.25],
      (text) => `«${text}»`
    );
    expect(cues).toEqual([
      { startSeconds: 0, endSeconds: 1.5, text: '«第一句。»' },
      { startSeconds: 1.5, endSeconds: 3.75, text: '«第二句。»' }
    ]);
    expect(formatSpeechCues(cues)).toBe(
      '1\n00:00:00,000 --> 00:00:01,500\n«第一句。»\n\n2\n00:00:01,500 --> 00:00:03,750\n«第二句。»\n'
    );
  });

  it('formats an SRT timestamp', () => {
    expect(speechTimestamp(3723.4567)).toBe('01:02:03,457');
  });
});

describe('word-timeline captions', () => {
  const word = (text: string, startTime: number, endTime: number) => ({
    text,
    startTime,
    endTime
  });
  /** Every character of `text` speaks in order, one `step` of a second each, from `offset`. */
  const timelineOf = (text: string, offset = 0, step = 0.1) =>
    Array.from(text).map((character, index) =>
      word(character, offset + index * step, offset + (index + 1) * step)
    );
  const texts = (cues: { text: string }[]) => cues.map((cue) => cue.text);

  it('cuts at punctuation, keeps no punctuation, and times each segment by its words', () => {
    const segments = ['据量子位报道，新模型今天发布。'];
    const words = [...timelineOf('据量子位报道', 0.2), ...timelineOf('新模型今天发布', 1.4)];
    const cues = cuesFromWordTimeline(segments, words, 2.5);
    expect(texts(cues)).toEqual(['据量子位报道', '新模型今天发布']);
    // The segment runs from its first to its last word; its two captions share
    // that span by character count (6 and 7).
    expect(cues[0]!.startSeconds).toBeCloseTo(0.2);
    expect(cues[1]!.endSeconds).toBeCloseTo(2.1);
    expect(cues[0]!.endSeconds).toBeCloseTo(cues[1]!.startSeconds);
  });

  it('times each segment from its own words, so a pause between segments is kept', () => {
    const segments = ['第一句', '第二句'];
    const words = [...timelineOf('第一句', 0), ...timelineOf('第二句', 5)];
    const cues = cuesFromWordTimeline(segments, words, 6);
    expect(cues[0]!.startSeconds).toBe(0);
    expect(cues[1]!.startSeconds).toBe(5);
    expect(cues[1]!.endSeconds).toBeCloseTo(5.3);
  });

  it('cuts a run that is still over 13 characters every 13', () => {
    const narration = '一二三四五六七八九十一二三四五六';
    const cues = cuesFromWordTimeline([narration], timelineOf(narration), 1.6);
    expect(texts(cues)).toEqual(['一二三四五六七八九十一二三', '四五六']);
    // 16 characters over 1.6s; the first 13 take 13/16 of it.
    expect(cues[0]!.startSeconds).toBe(0);
    expect(cues[0]!.endSeconds).toBeCloseTo(1.3);
    expect(cues[1]!.startSeconds).toBeCloseTo(1.3);
    expect(cues[1]!.endSeconds).toBeCloseTo(1.6);
  });

  it('prefers the punctuation cut and only then the character limit', () => {
    const narration = '一二三四五六七八九十一二三，四五六七八';
    const cues = cuesFromWordTimeline([narration], timelineOf(narration), 2.1);
    expect(texts(cues)).toEqual(['一二三四五六七八九十一二三', '四五六七八']);
  });

  it('skips a stretch that is only punctuation', () => {
    const cues = cuesFromWordTimeline(['你好——世界'], timelineOf('你好世界'), 0.4);
    expect(texts(cues)).toEqual(['你好', '世界']);
  });

  it('locates a segment whose reported words spell a number as it is read', () => {
    // The narration says "2019"; the upstream reports "二零一九". The segment
    // is still placed on its words and nothing is synthesized again.
    const segments = ['发布会于2019年举行。'];
    const words = timelineOf('发布会于二零一九年举行', 0.5);
    const cues = cuesFromWordTimeline(segments, words, 3);
    expect(texts(cues)).toEqual(['发布会于2019年举行']);
    expect(cues[0]!.startSeconds).toBeCloseTo(0.5);
    // Eleven reported characters at 0.1s each from 0.5s.
    expect(cues[0]!.endSeconds).toBeCloseTo(1.6);
  });

  it('interpolates a segment the words do not place between its located neighbours', () => {
    const segments = ['第一句', '无法对应的句子', '最后一句'];
    const words = [...timelineOf('第一句', 0), ...timelineOf('最后一句', 4)];
    const cues = cuesFromWordTimeline(segments, words, 5);
    // The unplaced segment fills the gap between 0.3s and 4s.
    expect(cues[1]!.startSeconds).toBeCloseTo(0.3);
    expect(cues[1]!.endSeconds).toBeCloseTo(4);
    expect(cues[2]!.startSeconds).toBe(4);
  });

  it('interpolates an unplaced segment before the first located one from the start of the audio', () => {
    const segments = ['开头对不上', '第二句'];
    const cues = cuesFromWordTimeline(segments, timelineOf('第二句', 2), 3);
    expect(cues[0]).toMatchObject({ startSeconds: 0, endSeconds: 2 });
  });

  it('spreads captions over the duration when too few segments are located', () => {
    const segments = ['完全不同的内容', '另一句无关的话', '第三句也对不上'];
    const words = timelineOf('毫不相关的文本', 1);
    const cues = cuesFromWordTimeline(segments, words, 6);
    expect(texts(cues)).toEqual(segments);
    expect(cues[0]!.startSeconds).toBe(0);
    expect(cues[2]!.endSeconds).toBeCloseTo(6);
    // Each segment has seven characters, so each takes a third of the duration.
    expect(cues[0]!.endSeconds).toBeCloseTo(2);
    expect(cues[1]!.endSeconds).toBeCloseTo(4);
  });

  it('spreads captions over the duration when the timeline is empty or malformed', () => {
    expect(texts(cuesFromWordTimeline(['你好', '世界'], [], 2))).toEqual(['你好', '世界']);
    const malformed = [word('你', 1, 0.5), word('好', 1, 2)];
    const cues = cuesFromWordTimeline(['你好'], malformed, 3);
    expect(texts(cues)).toEqual(['你好']);
    expect(cues[0]!.endSeconds).toBeCloseTo(3);
  });

  it('keeps a number whole: its decimal point, thousands separator and percent sign stay', () => {
    const cues = cuesFromWordTimeline(['增长了3.5%，达到1,200。'], [], 4);
    expect(texts(cues)).toEqual(['增长了3.5%', '达到1,200']);
  });

  it('never cuts a number across two captions when the limit falls inside it', () => {
    // Ten characters, then a five-digit number: the limit would split the number.
    const cues = cuesFromWordTimeline(['一二三四五六七八九十12345。'], [], 3);
    expect(texts(cues)).toEqual(['一二三四五六七八九十', '12345']);
  });

  it('still cuts at a period or comma that is not part of a number', () => {
    expect(texts(cuesFromWordTimeline(['第一句。第二句，第三句。'], [], 3))).toEqual([
      '第一句',
      '第二句',
      '第三句'
    ]);
  });
});
