import { AsrError, type AsrStreamClient } from './types.js';
import { AsrEventQueue } from './outbound/queue.js';
const unavailable = () =>
  new AsrError('asr_unavailable', '转写模型不可用或授权已失效，请重新选择。');

/** Continuous resource checks, independent of whether the microphone is currently silent. */
export async function guardSpeechStream(
  open: () => Promise<AsrStreamClient>,
  validate: () => Promise<void>
): Promise<AsrStreamClient> {
  await validate();
  const client = await open();
  try {
    await validate();
  } catch (error) {
    await client.close();
    throw error;
  }
  const queue = new AsrEventQueue(256);
  let closed: Promise<void> | undefined;
  let failure: unknown;
  let checking: Promise<void> | undefined;
  let checkedAt = 0;
  const close = () =>
    (closed ??= (async () => {
      clearInterval(timer);
      queue.end();
      await client.close();
    })());
  const check = () =>
    (checking ??= validate()
      .then(() => {
        checkedAt = Date.now();
      })
      .catch(async () => {
        failure = unavailable();
        queue.push({ kind: 'error', cause: failure });
        await close();
        throw failure;
      })
      .finally(() => {
        checking = undefined;
      }));
  const timer = setInterval(() => {
    if (!closed) void check().catch(() => undefined);
  }, 1000);
  timer.unref?.();
  void (async () => {
    try {
      for await (const event of client.events()) {
        if (closed) break;
        queue.push(event);
        if (event.kind === 'ended' || event.kind === 'error') break;
      }
    } catch {
      queue.push({ kind: 'error', cause: unavailable() });
    } finally {
      await close();
    }
  })().catch(() => undefined);
  return {
    async sendAudio(pcm) {
      if (failure || closed) throw failure ?? unavailable();
      if (Date.now() - checkedAt >= 1000) await check();
      if (failure || closed) throw failure ?? unavailable();
      await client.sendAudio(pcm);
    },
    async finish() {
      if (failure || closed) throw failure ?? unavailable();
      await check();
      if (failure || closed) throw failure ?? unavailable();
      await client.finish();
    },
    events: () => queue.iterator(),
    close
  };
}
