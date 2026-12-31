import { encodeBase64Text } from '@keeco/contracts/base64';
import { AsrTransportError, type AsrStreamClient } from '../types.js';
import type { SpeechSocketDialer } from '../speech-relay.js';
import { AsrEventQueue, AsrProviderError } from './queue.js';
import { parseOpenAICompatibleMessage } from './openai-protocol.js';

/** Provider protocol shared by native and Node hosts; transport owns TLS and credentials. */
export async function dialOpenAICompatibleWithSocket(
  dial: SpeechSocketDialer,
  config: Readonly<Record<string, string>>
): Promise<AsrStreamClient> {
  let target: URL;
  try {
    target = new URL(config.baseUrl ?? '');
  } catch {
    throw new AsrProviderError('openai_compatible', 'baseUrl must be a ws:// or wss:// URL');
  }
  if (!['ws:', 'wss:'].includes(target.protocol) || target.username || target.password)
    throw new AsrProviderError('openai_compatible', 'baseUrl must be a ws:// or wss:// URL');
  if (config.model?.trim()) target.searchParams.set('model', config.model.trim());
  if (config.language?.trim()) target.searchParams.set('language', config.language.trim());
  const socket = await dial(target.toString(), {
    headers: { Authorization: `Bearer ${config.apiKey ?? ''}`, 'OpenAI-Beta': 'realtime=v1' }
  });
  const queue = new AsrEventQueue(256);
  let closed = false;
  let stopped = false;
  const failure = () => new AsrTransportError('语音传输中断');
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    queue.end();
    await socket.close();
  };
  let timer: ReturnType<typeof setTimeout>;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      queue.push({ kind: 'error', cause: failure() });
      void close().catch(() => undefined);
    }, 5 * 60_000);
    timer.unref?.();
  };
  touch();
  void (async () => {
    try {
      for await (const message of socket.messages) {
        if (closed) return;
        if (typeof message !== 'string') throw failure();
        const [event, meaningful] = parseOpenAICompatibleMessage(message);
        touch();
        if (meaningful && event) {
          queue.push(event);
          if (event.kind === 'error') return;
        }
      }
      if (!closed && !stopped) queue.push({ kind: 'error', cause: failure() });
    } catch {
      if (!closed) queue.push({ kind: 'error', cause: failure() });
    } finally {
      await close().catch(() => undefined);
    }
  })();
  return {
    async sendAudio(pcm) {
      if (closed || stopped) throw failure();
      await socket.send(
        JSON.stringify({ type: 'input_audio_buffer.append', audio: encodeBase64Text(pcm) })
      );
    },
    async finish() {
      if (closed) throw failure();
      stopped = true;
      await socket.send('{"type":"input_audio_buffer.commit"}');
    },
    events: () => queue.iterator(),
    close
  };
}
