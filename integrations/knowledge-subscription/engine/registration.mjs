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
  video,
  speech
}) {
  // Two speech backends: 'gateway-tts' resolves an openai.audio.speech route
  // from the personal model catalog (DashScope compatible-mode qwen3-tts …);
  // 'macos-speech' keeps the local OS voice. Mac hosts may pick either.
  const speechProvider = speech?.provider ?? (video ? 'macos-speech' : undefined);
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
      // The video pipeline renders through the host's own FFmpeg capability:
      // no Python renderer checkout, no fused-repository commit pinning.
      ...(video
        ? {
            speechProvider: speechProvider ?? 'macos-speech',
            speechVoice:
              speech?.voice ??
              (speechProvider === 'gateway-tts' ? 'Cherry' : (video.voice ?? 'Tingting')),
            ...(speechProvider === 'gateway-tts' && speech?.model
              ? { speechTtsModel: speech.model }
              : {}),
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
