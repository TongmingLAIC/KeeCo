import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callBuiltinMcp } from '../packages/execution-plane/src/builtin-mcp.js';

const tool = {
  id: 'fixture.operation',
  description: 'Run an operation',
  schema: z.strictObject({}),
  executionTimeoutMs: 250,
  parallelRead: false,
  run: async () => ({})
};

afterEach(() => vi.useRealTimers());

it.each([
  ['none', 'TOOL_TIMEOUT', 'Narrow the request'],
  ['idempotent', 'EXTERNAL_UNKNOWN', 'effect is unconfirmed'],
  ['external-unknown', 'EXTERNAL_UNKNOWN', 'effect is unconfirmed']
] as const)('drains a timed-out %s operation without retry', async (sideEffect, code, cue) => {
  vi.useFakeTimers();
  const stopped = vi.fn();
  const dispatch = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { completed: true };
  });
  const pending = callBuiltinMcp({ ...tool, sideEffect }, {}, dispatch).finally(stopped);
  const assertion = expect(pending).rejects.toMatchObject({
    code,
    message: expect.stringContaining('timed out after 250 ms.')
  });
  await vi.advanceTimersByTimeAsync(251);
  expect(stopped).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(250);
  await assertion;
  await expect(pending).rejects.toThrow(cue);
  expect(dispatch).toHaveBeenCalledOnce();
});

it('preserves a handler failure even when its code resembles an SDK timeout', async () => {
  const failure = Object.assign(new Error('owner error'), {
    code: 'REQUEST_TIMEOUT',
    data: { timeout: tool.executionTimeoutMs }
  });
  await expect(
    callBuiltinMcp(tool, {}, async () => {
      throw failure;
    })
  ).rejects.toBe(failure);
});
