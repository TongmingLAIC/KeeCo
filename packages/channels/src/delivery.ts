import { assertMessagingDispatch } from './authority.js';
import {
  ConfirmedDeliveryRejection,
  channelContentText,
  validateChannelContent,
  type OutboundDelivery
} from './index.js';

export type ChannelDeliveryBody = Pick<
  OutboundDelivery,
  'text' | 'providerConversation' | 'content'
>;

export function deliveryText(delivery: ChannelDeliveryBody): string {
  const text = delivery.content
    ? channelContentText(validateChannelContent(delivery.content))
    : delivery.text.trim();
  if (!text || !delivery.providerConversation.trim()) throw new Error('invalid_request');
  return text;
}

/** Upper bound for channel provider JSON acknowledgments and token replies (1 MiB). */
export const MAX_CHANNEL_RESPONSE_BYTES = 1 << 20;

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation errors on already-closed or synthetic streams.
  }
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const rawLength = response.headers?.get('content-length');
  if (rawLength !== null && rawLength !== undefined && rawLength.trim() !== '') {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelResponseBody(response);
      throw new Error('delivery_failed');
    }
  }
  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('delivery_failed');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) as unknown;
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('delivery_failed');
    return JSON.parse(text) as unknown;
  }
  return response.json();
}

/** Do not persist provider bodies, URLs or tokens in the outbox error code. */
export async function channelRequestJson(
  url: string,
  init: RequestInit = {},
  phase: 'token' | 'send' = 'send'
): Promise<Record<string, unknown>> {
  try {
    await assertMessagingDispatch();
    if (init.signal?.aborted)
      throw new ConfirmedDeliveryRejection('delivery_failed', { cause: init.signal.reason });
    const deadline = AbortSignal.timeout(25_000);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    // Never follow redirects: 307/308 redirects would forward provider auth
    // headers (e.g. x-acs-dingtalk-access-token) and POST bodies off-origin.
    const response = await fetch(url, { ...init, redirect: 'manual', signal });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await cancelResponseBody(response);
      throw new ConfirmedDeliveryRejection('delivery_failed');
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      if (response.status >= 400 && response.status < 500)
        throw new ConfirmedDeliveryRejection('delivery_failed');
      throw new Error('delivery_failed');
    }
    const result = await readBoundedJson(response, MAX_CHANNEL_RESPONSE_BYTES);
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new Error('delivery_failed');
    return result as Record<string, unknown>;
  } catch (error) {
    if (phase === 'token' || error instanceof ConfirmedDeliveryRejection) {
      throw new ConfirmedDeliveryRejection('delivery_failed', { cause: error });
    }
    throw new Error('delivery_failed', { cause: error });
  }
}

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  };
}

/** A missing/malformed status is an unknown outcome, not a proven rejection. */
export function requireZeroCode(result: Record<string, unknown>, key: 'code' | 'errcode'): void {
  const code = result[key];
  if (typeof code !== 'number') throw new Error('delivery_failed');
  if (code !== 0) throw new ConfirmedDeliveryRejection('delivery_failed');
}

/** A rejection after a successful chunk must never replay the whole reply. */
export async function sendChannelParts<T>(
  parts: readonly T[],
  send: (part: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < parts.length; i += 1) {
    try {
      await send(parts[i]!);
    } catch (error) {
      if (i > 0) throw new Error('delivery_failed', { cause: error });
      throw error;
    }
  }
}

export function escapeCardText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
