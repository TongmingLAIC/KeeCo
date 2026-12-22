import { getEventListeners } from 'node:events';
import { expect, it } from 'vitest';
import { sleep } from '../packages/protocol-a2a/src/mapping.js';

it('removes the abort listener from signal once sleep() completes normally', async () => {
  const controller = new AbortController();
  for (let i = 0; i < 5; i += 1) {
    await sleep(1, controller.signal);
  }
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

it('rejects immediately when signal is already aborted even for non-positive ms', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stream_closed'));
  await expect(sleep(0, controller.signal)).rejects.toThrow('stream_closed');
});
