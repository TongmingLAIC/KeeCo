import { classifyAbort, ProviderHttpError } from './errors.js';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { readResponseLimited } from './http.js';

export interface SseFrame {
  event: string;
  data: string;
}

function parseBlock(block: string): SseFrame | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const split = line.indexOf(':');
    const field = split === -1 ? line : line.slice(0, split);
    const value = split === -1 ? '' : line.slice(split + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length) return null;
  return { event, data: data.join('\n') };
}

/**
 * Reads an SSE body under the same size cap as JSON responses. Yields frames
 * as they complete so callers can abort mid-stream and still keep usage seen
 * so far.
 */
export async function* iterateSse(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  caller?: AbortSignal
): AsyncGenerator<SseFrame> {
  const reader = response.body?.getReader();
  if (!reader) {
    const raw = await readResponseLimited(response, maxBytes);
    yield* framesFromText(decodeUtf8Bytes(raw));
    return;
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let previousChunkEndedInCr = false;
  let total = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  caller?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (caller?.aborted) throw classifyAbort(caller, timeoutMs);
      const { done, value } = await reader.read();
      if (caller?.aborted) throw classifyAbort(caller, timeoutMs);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ProviderHttpError(
          'provider_response_too_large',
          response.status,
          'model provider response exceeded size limit'
        );
      }
      const decoded = decoder.decode(value, { stream: true });
      if (!decoded) continue;
      const text = previousChunkEndedInCr && decoded.startsWith('\n') ? decoded.slice(1) : decoded;
      previousChunkEndedInCr = decoded.endsWith('\r');
      buffer += text.replace(/\r\n?/g, '\n');
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        const frame = parseBlock(block);
        if (frame) yield frame;
      }
    }
    buffer += decoder.decode();
    const trailing = parseBlock(buffer);
    if (trailing) yield trailing;
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    if (caller?.aborted) throw classifyAbort(caller, timeoutMs);
    throw new ProviderHttpError(
      'provider_stream_interrupted',
      502,
      'model provider stream interrupted'
    );
  } finally {
    caller?.removeEventListener('abort', cancel);
    // A downstream converter can reject a frame or the caller can close early.
    // Release the upstream body and its accounting lifecycle in both cases.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function* framesFromText(text: string): Generator<SseFrame> {
  for (const block of text.replace(/\r\n?/g, '\n').split('\n\n')) {
    const frame = parseBlock(block);
    if (frame) yield frame;
  }
}

export function parseJsonData(data: string): Record<string, unknown> | null {
  if (data === '[DONE]') return null;
  try {
    const parsed = JSON.parse(data) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
