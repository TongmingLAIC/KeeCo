import { AsrError, type AsrStreamClient } from './types.js';
import { AsrEventQueue } from './outbound/queue.js';

export const ASR_STREAM_PROTOCOL = 'tlaic.asr-stream.v1';

/** Trusted transport only. Device credentials never cross into a renderer. */
export interface SpeechSocket {
  send(data: string | Uint8Array): Promise<void>;
  messages: AsyncIterable<string | Uint8Array>;
  close(): Promise<void>;
}
export type SpeechSocketDialer = (
  url: string,
  options: {
    headers: Record<string, string>;
    protocols?: readonly string[];
    signal?: AbortSignal;
  }
) => Promise<SpeechSocket>;

export async function dialSpeechRelay(
  dial: SpeechSocketDialer,
  url: URL,
  deviceKey: string,
  signal?: AbortSignal
): Promise<AsrStreamClient> {
  const socket = await dial(url.toString(), {
    headers: { authorization: `Bearer ${deviceKey}` },
    protocols: [ASR_STREAM_PROTOCOL],
    ...(signal ? { signal } : {})
  });
  const queue = new AsrEventQueue(256);
  const unavailable = () =>
    new AsrError('asr_unavailable', '企业转写连接已失效，请检查授权后重试。');
  let ready = false;
  let ended = false;
  let closed = false;
  let resolveReady!: () => void;
  let rejectReady!: (cause: unknown) => void;
  const opened = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      queue.end();
      await socket.close();
    })());
  const fail = (cause: AsrError = unavailable()) => {
    if (closed) return;
    rejectReady(cause);
    queue.push({ kind: 'error', cause });
    void close().catch(() => undefined);
  };
  const abort = () => fail();
  const timer = setTimeout(() => fail(), 15_000);
  timer.unref?.();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) fail();
  void (async () => {
    try {
      for await (const message of socket.messages) {
        if (closed) break;
        if (typeof message !== 'string') throw unavailable();
        const event = JSON.parse(message) as { type?: string; text?: unknown; message?: unknown };
        if (event.type === 'ready' && !ready) {
          ready = true;
          clearTimeout(timer);
          resolveReady();
        } else if ((event.type === 'partial' || event.type === 'final') && ready) {
          if (typeof event.text !== 'string') throw unavailable();
          queue.push({ kind: event.type, text: event.text });
        } else if (event.type === 'ended' && ready) {
          ended = true;
          queue.push({ kind: 'ended' });
          break;
        } else if (event.type === 'error') {
          // This is the authenticated KeeCo relay's public, normalized error frame,
          // not a raw provider response. Preserve its actionable explanation.
          throw typeof event.message === 'string' &&
            event.message.trim() &&
            event.message.length <= 1000
            ? new AsrError('asr_unavailable', event.message)
            : unavailable();
        }
      }
      if (!ended && !closed) fail();
    } catch (cause) {
      fail(cause instanceof AsrError ? cause : unavailable());
    } finally {
      await close().catch(() => undefined);
    }
  })();
  await opened;
  return {
    async sendAudio(pcm) {
      if (closed || !pcm.byteLength || pcm.byteLength > 65536) throw unavailable();
      await socket.send(pcm);
    },
    async finish() {
      if (closed) throw unavailable();
      await socket.send('{"type":"stop"}');
    },
    events: () => queue.iterator(),
    close
  };
}
