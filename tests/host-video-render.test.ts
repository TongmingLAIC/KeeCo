import { describe, expect, it } from 'vitest';
import { renderHostVideo } from '../apps/api/src/host-video-render.js';

/** Contract tests with deterministic fixtures; no real FFmpeg is invoked. */
describe('host video renderer boundaries', () => {
  const base = {
    ffmpeg: 'C:\\tools\\ffmpeg.exe',
    ffprobe: 'C:\\tools\\ffprobe.exe',
    signal: new AbortController().signal,
    assertCurrent: async () => {}
  };
  const image = { body: Buffer.from('fake').toString('base64'), mime: 'image/jpeg' };

  it('rejects relative tool paths', async () => {
    await expect(
      renderHostVideo({
        ...base,
        ffmpeg: 'ffmpeg',
        input: { images: [image], audio: 'YQ==', subtitles: 'MQ==' }
      })
    ).rejects.toThrow('host_video_paths_invalid');
  });

  it('rejects an empty or oversized image list', async () => {
    for (const images of [[], Array.from({ length: 21 }, () => image)]) {
      await expect(
        renderHostVideo({ ...base, input: { images, audio: 'YQ==', subtitles: 'MQ==' } })
      ).rejects.toThrow('host_video_image_count_invalid');
    }
  });

  it('rejects unsupported image mime types', async () => {
    await expect(
      renderHostVideo({
        ...base,
        input: { images: [{ ...image, mime: 'image/gif' }], audio: 'YQ==', subtitles: 'MQ==' }
      })
    ).rejects.toThrow('host_video_image_invalid');
  });
});
