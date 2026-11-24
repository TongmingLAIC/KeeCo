import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const root = fileURLToPath(
  new URL('../../../packages/plugins/src/modules/knowledge-subscription/', import.meta.url)
);
const sha256 = async (path) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
/** Generate operator config only. This neither changes installation state nor grants permissions. */
export async function knowledgeRegistration({
  python,
  crawlerRoot,
  sourcesPath,
  networkHosts,
  defaultSources,
  video
}) {
  return {
    networkHosts,
    configuration: {
      python: resolve(python),
      modelTimeoutMs: video ? '120000' : '60000',
      crawlerRoot: await realpath(crawlerRoot),
      workerSha256: await sha256(join(root, 'python/knowledge_subscription/worker.py')),
      adapterSha256: await sha256(join(root, 'python/knowledge_subscription/adapter.py')),
      sourceWorkerSha256: await sha256(
        join(root, 'python/knowledge_subscription/source_worker.py')
      ),
      ...(video
        ? {
            videoRoot: await realpath(video.root),
            videoCommit: JSON.parse(await readFile(join(root, 'upstream.lock.json'), 'utf8')).video
              .commit,
            videoAdapterSha256: await sha256(join(root, 'engine/video.mjs')),
            videoWorkerSha256: await sha256(
              join(root, 'python/knowledge_subscription/video_worker.py')
            ),
            videoPatchSha256: await sha256(join(root, 'patches/video-host-media.patch')),
            speechProvider: 'macos-speech',
            speechVoice: video.voice ?? 'Tingting',
            ffmpeg: await realpath(video.ffmpeg),
            ffprobe: await realpath(video.ffprobe)
          }
        : {}),
      ...(defaultSources ? { defaultSources: JSON.stringify(defaultSources) } : {}),
      ...(sourcesPath
        ? { sourcesPath: await realpath(sourcesPath), sourcesSha256: await sha256(sourcesPath) }
        : {})
    }
  };
}
