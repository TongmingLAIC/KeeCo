import { expect, it } from 'vitest';
import { AsrEventQueue } from '../packages/asr/src/outbound/queue.js';

it('fulfills outstanding reads in the order they were requested', async () => {
  const queue = new AsrEventQueue();
  const iterator = queue.iterator()[Symbol.asyncIterator]();
  const first = iterator.next();
  const second = iterator.next();
  queue.push({ kind: 'partial', text: 'first' });
  queue.push({ kind: 'final', text: 'second' });
  await expect(first).resolves.toEqual({ done: false, value: { kind: 'partial', text: 'first' } });
  await expect(second).resolves.toEqual({ done: false, value: { kind: 'final', text: 'second' } });
});

it('settles every outstanding read when recognition ends', async () => {
  const queue = new AsrEventQueue();
  const iterator = queue.iterator()[Symbol.asyncIterator]();
  const reads = [iterator.next(), iterator.next()];
  queue.end();
  await expect(Promise.all(reads)).resolves.toEqual([
    { done: true, value: undefined },
    { done: true, value: undefined }
  ]);
});
