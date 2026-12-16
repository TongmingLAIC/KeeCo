import { getEventListeners } from 'node:events';
import { execPath } from 'node:process';
import { expect, it } from 'vitest';
import {
  BoundedQueue,
  boundedLineLength,
  chunkOutput,
  sleep,
  spawnFirstPartyTrustedChild
} from '@keeco/protocol-acp';

it('settles exit and killTree without an uncaught error when spawnFirstPartyTrustedChild gets ENOENT', async () => {
  const child = spawnFirstPartyTrustedChild({
    command: '/nonexistent/keeco-acp-missing-binary',
    args: [],
    env: {}
  });
  const outcome = await child.exit;
  expect(outcome).toEqual({ code: null, signal: null });
  await expect(child.killTree()).resolves.toBeUndefined();
});

it('rejects non-positive, non-finite, and fractional maxLineBytes in boundedLineLength', () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    }
  });
  for (const invalid of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 1.5]) {
    expect(() => boundedLineLength(source, invalid), String(invalid)).toThrow(RangeError);
  }
});

it('detaches the AbortSignal listener when sleep resolves before abort', async () => {
  const controller = new AbortController();
  for (let i = 0; i < 5; i += 1) {
    await sleep(1, controller.signal);
  }
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0);
});

it('rejects BoundedQueue.next() with the failure error even after fail() has already settled', async () => {
  const queue = new BoundedQueue<string>(2);
  await queue.push('buffered-item');
  const boom = new Error('transport lost: EOF');
  queue.fail(boom);

  // Buffered items drain first, then the terminal failure is surfaced instead of silent EOF.
  await expect(queue.next()).resolves.toEqual({ value: 'buffered-item', done: false });
  await expect(queue.next()).rejects.toBe(boom);

  // A cleanly closed queue must not be retroactively mutated by a late fail().
  const clean = new BoundedQueue<string>(2);
  clean.close();
  clean.fail(new Error('late error'));
  await expect(clean.next()).resolves.toEqual({ value: undefined, done: true });
});

it('preserves null and undefined as BoundedQueue failure reasons', async () => {
  const nullFailure = new BoundedQueue<string>(1);
  nullFailure.fail(null);
  await expect(nullFailure.next()).rejects.toBeNull();

  const undefinedFailure = new BoundedQueue<string>(1);
  undefinedFailure.fail(undefined);
  await expect(undefinedFailure.next()).rejects.toBeUndefined();
});

it('rejects invalid chunkChars in chunkOutput instead of entering an infinite loop', () => {
  for (const invalid of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2.5]) {
    expect(() => chunkOutput('hello', invalid), String(invalid)).toThrow(RangeError);
  }
  expect(chunkOutput('abcdef', 2)).toEqual(['ab', 'cd', 'ef']);
});

it('spawns and reaps a valid first-party child cleanly', async () => {
  const child = spawnFirstPartyTrustedChild({
    command: execPath,
    args: ['-e', 'process.stdout.end("ACP_OK")'],
    env: {}
  });
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
  const outcome = await child.exit;
  expect(Buffer.concat(chunks).toString('utf8')).toBe('ACP_OK');
  expect(outcome).toEqual({ code: 0, signal: null });
  await expect(child.killTree()).resolves.toBeUndefined();
});
