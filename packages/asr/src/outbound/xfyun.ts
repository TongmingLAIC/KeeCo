import { createHash, createHmac } from 'node:crypto';
import WebSocket from 'ws';
import type { AsrEvent, AsrStreamClient } from '../types.js';
import { AsrEventQueue, AsrProviderError } from './queue.js';

/**
 * xfyun RTASR (实时语音转写) WebSocket protocol, ported from
 * the legacy Go `asr/integration/outbound/xfyun_rtasr.go`, per the public
 * RTASR docs (rtasr.xfyun.cn/v1/ws):
 *
 *   - Handshake query: appid, ts (unix seconds), signa where
 *     md5hex = MD5(appid+ts) and signa = Base64(HMAC-SHA1(apiKey, md5hex)).
 *   - Audio: base64-encoded PCM16LE/16k/mono sent as text frames.
 *   - End signal: text frame {"end":"true"}.
 *   - Results: {"action":"result","code":"0","data":"<json string>"} where
 *     data is a JSON array of segments; each segment carries ws[].cw[].w word
 *     entries and an "ls" flag that is true on the last segment of a
 *     finalized sentence. action "error" reports failures.
 */

const XFYUN_RTASR_URL = 'wss://rtasr.xfyun.cn/v1/ws';
const DIAL_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 15_000;
const READ_IDLE_MS = 5 * 60_000;
const MAX_MESSAGE_BYTES = 1 << 20;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Legacy XfyunRTASRSignature: Base64(HMAC-SHA1(apiKey, MD5Hex(base))). */
export function xfyunRTASRSignature(apiKey: string, base: string): string {
  const md5hex = createHash('md5').update(base, 'utf8').digest('hex');
  return createHmac('sha1', apiKey).update(md5hex, 'utf8').digest('base64');
}

/** Legacy ParseXfyunRTASRMessage. */
export function parseXfyunRTASRMessage(data: string): AsrEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    return [{ kind: 'error', cause }];
  }
  if (!isPlainObject(parsed)) {
    return [
      { kind: 'error', cause: new AsrProviderError('xfyun_rtasr', 'malformed message payload') }
    ];
  }
  const message = parsed as { action?: string; code?: string; desc?: string; data?: unknown };
  switch (message.action) {
    case 'started':
      return [];
    case 'error':
      return [
        {
          kind: 'error',
          cause: new AsrProviderError(
            'xfyun_rtasr',
            `${message.desc ?? ''} (code ${message.code ?? ''})`
          )
        }
      ];
    case 'result': {
      let segments: unknown;
      try {
        segments = JSON.parse(typeof message.data === 'string' ? message.data : '');
      } catch (cause) {
        return [{ kind: 'error', cause }];
      }
      if (!Array.isArray(segments)) {
        return [
          {
            kind: 'error',
            cause: new AsrProviderError('xfyun_rtasr', 'malformed result segments')
          }
        ];
      }
      let text = '';
      let final = false;
      for (const segment of segments) {
        if (!isPlainObject(segment) || (segment.ws !== undefined && !Array.isArray(segment.ws))) {
          return [
            {
              kind: 'error',
              cause: new AsrProviderError('xfyun_rtasr', 'malformed result segment')
            }
          ];
        }
        if (Array.isArray(segment.ws)) {
          for (const word of segment.ws) {
            if (!isPlainObject(word) || (word.cw !== undefined && !Array.isArray(word.cw))) {
              return [
                {
                  kind: 'error',
                  cause: new AsrProviderError('xfyun_rtasr', 'malformed result word')
                }
              ];
            }
            if (Array.isArray(word.cw)) {
              for (const candidate of word.cw) {
                if (
                  !isPlainObject(candidate) ||
                  (candidate.w !== undefined && typeof candidate.w !== 'string')
                ) {
                  return [
                    {
                      kind: 'error',
                      cause: new AsrProviderError('xfyun_rtasr', 'malformed result candidate')
                    }
                  ];
                }
                if (typeof candidate.w === 'string') text += candidate.w;
              }
            }
          }
        }
        if (segment.ls) final = true;
      }
      return [{ kind: final ? 'final' : 'partial', text }];
    }
    default:
      return [];
  }
}

class XfyunRTASRClient implements AsrStreamClient {
  private readonly queue = new AsrEventQueue();
  private closed = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly socket: WebSocket) {
    socket.on('message', (raw: Buffer) => {
      // Legacy SetReadLimit(1<<20): oversized messages kill the connection.
      if (raw.byteLength > MAX_MESSAGE_BYTES) {
        socket.close(1009, 'message too big');
        return;
      }
      for (const event of parseXfyunRTASRMessage(raw.toString('utf8'))) {
        this.queue.push(event);
      }
      this.resetIdle();
    });
    socket.on('error', (error) => {
      this.queue.push({ kind: 'error', cause: error });
      this.terminate();
    });
    socket.on('close', () => this.terminate());
    this.resetIdle();
  }

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.terminate(), READ_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private terminate(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.queue.end();
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
  }

  /** Legacy SendAudio: base64 PCM as a text frame. */
  async sendAudio(pcm: Uint8Array): Promise<void> {
    await this.write(Buffer.from(pcm).toString('base64'));
  }

  /** Legacy Finish: {"end":"true"}. */
  async finish(): Promise<void> {
    await this.write('{"end":"true"}');
  }

  events(): AsyncIterable<AsrEvent> {
    return this.queue.iterator();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.terminate();
  }

  private write(payload: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('asr outbound: write timed out')),
        WRITE_TIMEOUT_MS
      );
      timer.unref?.();
      this.socket.send(payload, (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

/** Legacy dialXfyunRTASR. */
export function dialXfyunRTASR(config: Readonly<Record<string, string>>): Promise<AsrStreamClient> {
  const ts = Math.floor(Date.now() / 1000).toString(10);
  const signa = xfyunRTASRSignature(config.apiKey ?? '', (config.appId ?? '') + ts);
  const url =
    `${XFYUN_RTASR_URL}?appid=${encodeURIComponent(config.appId ?? '')}` +
    `&ts=${ts}&signa=${encodeURIComponent(signa)}`;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      handshakeTimeout: DIAL_TIMEOUT_MS,
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false
    });
    let settled = false;
    const cleanup = (): void => {
      socket.removeListener('open', onOpen);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.on('error', () => {});
      socket.terminate();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void =>
      fail(new AsrProviderError('xfyun_rtasr', 'connection closed before handshake completed'));
    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(new XfyunRTASRClient(socket));
    };
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}
