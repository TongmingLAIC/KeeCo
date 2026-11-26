import { expect, it } from 'vitest';
import { iterateSse } from '../packages/model-adapters/src/providers/sse.js';

it('reads mixed SSE line endings across byte boundaries', async () => {
  const bytes = new TextEncoder().encode(
    ': keepalive\revent: update\r\ndata: 第一行\rdata: second\r\r\ndata: next\n\n'
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  });
  await expect(Array.fromAsync(iterateSse(new Response(body), 1024, 1000))).resolves.toEqual([
    { event: 'update', data: '第一行\nsecond' },
    { event: 'message', data: 'next' }
  ]);
});

it('emits CR-delimited frames before the provider sends more data or closes', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ready\r\r'));
    }
  });
  const frames = iterateSse(new Response(body), 1024, 1000);
  try {
    await expect(frames.next()).resolves.toEqual({
      value: { event: 'message', data: 'ready' },
      done: false
    });
  } finally {
    await frames.return(undefined);
  }
});
