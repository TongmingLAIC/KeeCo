import { classifyAbort, ProviderHttpError } from './errors.js';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { readResponseLimited } from './http.js';

export interface SseFrame {
  event: string;
  data: string;
}

function parseBlock(block: string): SseFrame | null {
  if (block.startsWith('data:') && !block.includes('\n'))
    return { event: 'message', data: block.slice(block[5] === ' ' ? 6 : 5) };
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
export function iterateSse(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  caller?: AbortSignal
): AsyncGenerator<SseFrame> {
  return readSse(response, maxBytes, timeoutMs, caller, (frame) => frame);
}

export function iterateJsonSse(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  caller: AbortSignal,
  observe: (payload: Record<string, unknown>) => void
): AsyncGenerator<JsonSseFrame> {
  return readSse(response, maxBytes, timeoutMs, caller, (frame) => {
    const payload = parseJsonData(frame.data);
    if (payload) observe(payload);
    return { event: frame.event, data: frame.data, payload };
  });
}

export interface JsonSseFrame extends SseFrame {
  payload: Record<string, unknown> | null;
}

async function* readSse<T>(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  caller: AbortSignal | undefined,
  project: (frame: SseFrame) => T
): AsyncGenerator<T> {
  const reader = response.body?.getReader();
  if (!reader) {
    const raw = await readResponseLimited(response, maxBytes);
    for (const frame of framesFromText(decodeUtf8Bytes(raw))) yield project(frame);
    return;
  }
  const decoder = new TextDecoder();
  const fragments: string[] = [];
  const finishBlock = (tail: string) => {
    if (!fragments.length) return parseBlock(tail);
    fragments.push(tail);
    const block = fragments.join('');
    fragments.length = 0;
    return parseBlock(block);
  };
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
      let text = previousChunkEndedInCr && decoded.startsWith('\n') ? decoded.slice(1) : decoded;
      previousChunkEndedInCr = decoded.endsWith('\r');
      if (!text) continue;
      if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
      let start = 0;
      // A blank line can straddle two reads. Scan only the newly decoded bytes.
      if (text.startsWith('\n') && fragments.at(-1)?.endsWith('\n')) {
        const frame = finishBlock(fragments.pop()!.slice(0, -1));
        if (frame) yield project(frame);
        start = 1;
      }
      for (;;) {
        const end = text.indexOf('\n\n', start);
        if (end === -1) break;
        const frame = finishBlock(text.slice(start, end));
        if (frame) yield project(frame);
        start = end + 2;
      }
      if (start < text.length) fragments.push(text.slice(start));
    }
    const trailing = finishBlock(decoder.decode());
    if (trailing) yield project(trailing);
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
