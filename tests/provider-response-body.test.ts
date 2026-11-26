import { expect, it, vi } from 'vitest';
import { readResponseLimited } from '../packages/model-adapters/src/providers/http.js';

it('releases the response reader after a bounded read', async () => {
  const response = new Response('test');
  await expect(readResponseLimited(response, 4)).resolves.toEqual(new TextEncoder().encode('test'));
  expect(response.body?.locked).toBe(false);
});

it('retains the size error when cancelling the provider body fails', async () => {
  const cancel = vi.fn(() => Promise.reject(new Error('cancel failed')));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2, 3));
    },
    cancel
  });
  await expect(readResponseLimited(new Response(body), 2)).rejects.toMatchObject({
    code: 'provider_response_too_large'
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});
