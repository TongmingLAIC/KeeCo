import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import {
  editionTitle,
  fittedSize,
  fittingPictures,
  planScenes,
  renderHostVideo,
  toAss,
  titleCardSeconds,
  visibleSeconds,
  wrap
} from '../apps/api/src/host-video-render.js';

/** Contract tests with deterministic fixtures; no real FFmpeg is invoked. */
describe('host video renderer boundaries', () => {
  const base = {
    ffmpeg: resolve('fixture-ffmpeg'),
    ffprobe: resolve('fixture-ffprobe'),
    signal: new AbortController().signal,
    assertCurrent: async () => {}
  };
  const image = { body: Buffer.from('fake').toString('base64'), mime: 'image/jpeg' };

  it('rejects relative tool paths', async () => {
    await expect(
      renderHostVideo({
        ...base,
        ffmpeg: 'ffmpeg',
        input: { orientation: 'landscape', images: [image], audio: 'YQ==', subtitles: 'MQ==' }
      })
    ).rejects.toThrow('host_video_paths_invalid');
  });

  it('rejects an empty or oversized image list', async () => {
    for (const images of [[], Array.from({ length: 21 }, () => image)]) {
      await expect(
        renderHostVideo({
          ...base,
          input: { orientation: 'landscape', images, audio: 'YQ==', subtitles: 'MQ==' }
        })
      ).rejects.toThrow('host_video_image_count_invalid');
    }
  });

  it('rejects unsupported image mime types', async () => {
    await expect(
      renderHostVideo({
        ...base,
        input: {
          orientation: 'landscape',
          images: [{ ...image, mime: 'image/gif' }],
          audio: 'YQ==',
          subtitles: 'MQ=='
        }
      })
    ).rejects.toThrow('host_video_image_invalid');
  });
});

// A story's pictures each hold at least MIN_PICTURE_SECONDS of visible time.
// One that would be shown shorter is left out, from the last back; a story
// with pictures always shows at least one, however briefly it is spoken.
describe('picture planning', () => {
  it('keeps every picture when the story is long enough for all of them', () => {
    expect(fittingPictures(30, 3)).toBe(3);
    // Eleven seconds less a 4.4-second card leaves 6.6: two, not three.
    expect(fittingPictures(11, 3)).toBe(2);
  });

  it('leaves out pictures a short story cannot hold for three seconds each', () => {
    // Ten seconds less a four-second card leaves six: room for two, not three.
    expect(fittingPictures(10, 3)).toBe(2);
    // Five seconds less a two-second card leaves three: one picture.
    expect(fittingPictures(5, 3)).toBe(1);
  });

  it('always shows one picture of a story that has any, even when spoken briefly', () => {
    expect(fittingPictures(2, 2)).toBe(1);
    expect(fittingPictures(0.5, 4)).toBe(1);
    expect(fittingPictures(30, 0)).toBe(0);
  });

  it('honours a different minimum when one is given', () => {
    expect(fittingPictures(10, 3, 2)).toBe(3);
    expect(fittingPictures(10, 3, 4)).toBe(1);
  });
});

// A title card holds eight seconds when the story can spare them, and a share
// of the narration when it cannot, so the pictures keep most of the story. A
// story too short for a one-second beat has no card at all.
describe('title cards', () => {
  it('holds eight seconds once the story is long enough to spare them', () => {
    expect(titleCardSeconds(20)).toBe(8);
    expect(titleCardSeconds(60)).toBe(8);
  });

  it('takes a share of a shorter story so the pictures keep most of it', () => {
    expect(titleCardSeconds(3)).toBeCloseTo(1.2, 6);
    expect(titleCardSeconds(6)).toBeCloseTo(2.4, 6);
    expect(titleCardSeconds(12)).toBeCloseTo(4.8, 6);
  });

  it('is skipped when the story cannot spare a beat', () => {
    expect(titleCardSeconds(2)).toBe(0);
    expect(titleCardSeconds(0)).toBe(0);
  });
});

// The whole timeline: an opening card, each story's card and pictures, and a
// closing card. Every frame but the last runs one cross-fade longer than it is
// seen, so the cross-fade into the next frame covers that much of it.
describe('scene plan', () => {
  type Story = { imageCount: number; start: number; end: number };
  const kinds = (stories: Story[]) => planScenes({ stories }).map((frame) => frame.kind);
  const total = (stories: Story[]) =>
    planScenes({ stories }).reduce(
      (sum, frame, index, all) => sum + visibleSeconds(frame, index === all.length - 1),
      0
    );
  const seen = (stories: Story[]) =>
    planScenes({ stories }).map((frame, index, all) => ({
      kind: frame.kind,
      seconds: visibleSeconds(frame, index === all.length - 1)
    }));

  it('frames the stories with an opening and a closing card', () => {
    expect(kinds([{ imageCount: 2, start: 0, end: 20 }])).toEqual([
      'intro',
      'title',
      'image',
      'image',
      'outro'
    ]);
    expect(
      kinds([
        { imageCount: 1, start: 0, end: 12 },
        { imageCount: 1, start: 12, end: 24 }
      ])
    ).toEqual(['intro', 'title', 'image', 'title', 'image', 'outro']);
  });

  it('runs 2.5 seconds before the narration and 3 after it', () => {
    expect(total([{ imageCount: 1, start: 0, end: 30 }])).toBeCloseTo(2.5 + 30 + 3, 6);
    expect(
      total([
        { imageCount: 2, start: 0, end: 12 },
        { imageCount: 1, start: 12, end: 20 }
      ])
    ).toBeCloseTo(2.5 + 20 + 3, 6);
  });

  it('shows every picture for at least three seconds', () => {
    const frames = seen([
      { imageCount: 3, start: 0, end: 14 },
      { imageCount: 2, start: 14, end: 22 }
    ]);
    // Five pictures were offered; the first story keeps two (14 − 5.6s card
    // = 8.4s) and the second one (8 − 3.2s = 4.8s): three play, none under 3s.
    const pictures = frames.filter((frame) => frame.kind === 'image');
    expect(pictures).toHaveLength(3);
    for (const picture of pictures) expect(picture.seconds).toBeGreaterThanOrEqual(3);
  });

  it('leaves out the pictures a story cannot hold, from the last back', () => {
    // Eight seconds less a 3.2-second card leaves 4.8: one of the four pictures.
    const frames = planScenes({ stories: [{ imageCount: 4, start: 0, end: 8 }] });
    expect(frames.filter((frame) => frame.kind === 'image').map((frame) => frame.picture)).toEqual([
      0
    ]);
  });

  it('skips the card and keeps a picture for a story spoken in a breath', () => {
    expect(kinds([{ imageCount: 2, start: 0, end: 1.2 }])).toEqual(['intro', 'image', 'outro']);
  });

  it('holds the title card for the whole of a story with no picture', () => {
    // A story without a picture of its own is not lent another's: its card
    // stays up for exactly its narration, and no picture frame is made.
    const frames = seen([
      { imageCount: 2, start: 0, end: 20 },
      { imageCount: 0, start: 20, end: 32 },
      { imageCount: 1, start: 32, end: 44 }
    ]);
    expect(frames.map((frame) => frame.kind)).toEqual([
      'intro',
      'title',
      'image',
      'image',
      'title',
      'title',
      'image',
      'outro'
    ]);
    // The second title is the pictureless story: 12 seconds, the whole of it.
    expect(frames[4]!.seconds).toBeCloseTo(12, 6);
    // The first story's card is capped at eight, leaving twelve for two pictures.
    expect(frames[1]!.seconds).toBeCloseTo(8, 6);
    expect(frames[2]!.seconds).toBeCloseTo(6, 6);
  });

  it('gives a long story an eight-second card and keeps its pictures to three seconds or more', () => {
    const frames = seen([{ imageCount: 5, start: 0, end: 30 }]);
    expect(frames[1]).toEqual({ kind: 'title', seconds: 8 });
    const pictures = frames.filter((frame) => frame.kind === 'image');
    // Twenty-two seconds for five pictures is 4.4 each: all five play.
    expect(pictures).toHaveLength(5);
    for (const picture of pictures) expect(picture.seconds).toBeGreaterThanOrEqual(3);
  });

  it('carries each picture its place in its story', () => {
    const frames = planScenes({
      stories: [
        { imageCount: 2, start: 0, end: 14 },
        { imageCount: 1, start: 14, end: 26 }
      ]
    });
    expect(
      frames
        .filter((frame) => frame.kind === 'image')
        .map((frame) => [frame.storyIndex, frame.picture])
    ).toEqual([
      [0, 0],
      [0, 1],
      [1, 0]
    ]);
  });
});

describe('edition title', () => {
  it('splits a date, a name and a deck', () => {
    expect(editionTitle('2026-11-25 科技趣闻简报：AI 手搓 MV、…')).toEqual({
      date: '2026-11-25',
      name: '科技趣闻简报'
    });
  });

  it('keeps a date and a name without a deck, and any other title whole', () => {
    expect(editionTitle('2026-11-25 科技趣闻简报')).toEqual({
      date: '2026-11-25',
      name: '科技趣闻简报'
    });
    expect(editionTitle('科技日报')).toEqual({ name: '科技日报' });
    expect(editionTitle('科技日报：AI 大事件')).toEqual({ name: '科技日报' });
    expect(editionTitle('')).toEqual({ name: '' });
  });
});

// A picture is shown whole on the canvas: scaled by whichever side is the
// tighter fit, never cropped, and even in both dimensions for yuv420p.
describe('whole picture size', () => {
  const landscape = { width: 1920, height: 1080 };
  const portrait = { width: 1080, height: 1920 };

  it('fits a picture to the canvas by its tighter side', () => {
    // A tall picture on a landscape canvas is limited by height.
    expect(fittedSize({ width: 400, height: 1200 }, landscape)).toEqual({
      width: 360,
      height: 1080
    });
    // A wide picture on a portrait canvas is limited by width.
    expect(fittedSize({ width: 1200, height: 400 }, portrait)).toEqual({
      width: 1080,
      height: 360
    });
    // A square picture on a landscape canvas is limited by height.
    expect(fittedSize({ width: 800, height: 800 }, landscape)).toEqual({
      width: 1080,
      height: 1080
    });
  });

  it('never grows past the canvas and never falls to nothing', () => {
    // Limited by the canvas's height, not stretched to its width.
    expect(fittedSize({ width: 4000, height: 3000 }, landscape)).toEqual({
      width: 1440,
      height: 1080
    });
    expect(fittedSize({ width: 3000, height: 4000 }, landscape)).toEqual({
      width: 810,
      height: 1080
    });
    expect(fittedSize({ width: 1, height: 10000 }, portrait)).toEqual({ width: 2, height: 1920 });
  });

  it('is even in both dimensions, whatever the picture', () => {
    for (const [w, h] of [
      [1920, 1080],
      [1080, 1920],
      [7, 3],
      [999, 1001]
    ])
      for (const canvas of [landscape, portrait]) {
        const fit = fittedSize({ width: w!, height: h! }, canvas);
        expect(fit.width % 2).toBe(0);
        expect(fit.height % 2).toBe(0);
      }
  });
});

describe('card text', () => {
  it('wraps on a character count and stops at the line limit', () => {
    expect(wrap('一二三四五六七八九十', 4, 3)).toEqual(['一二三四', '五六七八', '九十']);
    expect(wrap('一二三四五六七八九十', 4, 2)).toEqual(['一二三四', '五六七八']);
  });

  it('keeps paragraphs apart and drops blank ones', () => {
    expect(wrap('甲\n\n乙丙', 10, 5)).toEqual(['甲', '乙丙']);
  });
});

describe('captions as ASS', () => {
  const canvas = { width: 1080, height: 1920, offset: 2.5, fontSize: 40, marginV: 280 };
  const events = (ass: string) => ass.split('\n').filter((line) => line.startsWith('Dialogue: '));

  it('names the canvas as the reference so sizes are real pixels', () => {
    const ass = toAss('1\n00:00:00,000 --> 00:00:02,500\n第一句\n', canvas);
    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('PlayResY: 1920');
    expect(ass).toContain('Style: Caption,Microsoft YaHei,40,');
    // Bold, outline 2, shadow 1, bottom-centred, 40 px side margins, 280 px up.
    expect(ass).toContain(',&H80000000,1,0,0,0,100,100,0,0,1,2,1,2,40,40,280,1');
  });

  it('moves every cue later by the opening card', () => {
    const srt =
      '1\n00:00:00,000 --> 00:00:02,500\n第一句\n\n2\n00:00:02,600 --> 00:00:04,000\n第二句\n';
    expect(events(toAss(srt, canvas))).toEqual([
      'Dialogue: 0,0:00:02.50,0:00:05.00,Caption,,0,0,0,,第一句',
      'Dialogue: 0,0:00:05.10,0:00:06.50,Caption,,0,0,0,,第二句'
    ]);
  });

  it('carries into the minutes', () => {
    const ass = toAss('1\n00:00:59,000 --> 00:01:00,000\n文字\n', canvas);
    expect(events(ass)).toEqual(['Dialogue: 0,0:01:01.50,0:01:02.50,Caption,,0,0,0,,文字']);
  });

  it('keeps a line break in the SRT as a hard break and drops override tags', () => {
    const ass = toAss('1\n00:00:00,000 --> 00:00:02,000\n第一行\n{\\i1}第二行{}\n', canvas);
    expect(events(ass)).toEqual([
      'Dialogue: 0,0:00:02.50,0:00:04.50,Caption,,0,0,0,,第一行\\N第二行'
    ]);
  });

  it('skips a cue whose end is not after its start', () => {
    const ass = toAss(
      '1\n00:00:05,000 --> 00:00:05,000\n坏\n\n2\n00:00:01,000 --> 00:00:02,000\n好\n',
      canvas
    );
    expect(events(ass)).toEqual(['Dialogue: 0,0:00:03.50,0:00:04.50,Caption,,0,0,0,,好']);
  });
});
