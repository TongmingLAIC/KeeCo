import { afterEach, expect, it, vi } from 'vitest';
import { officeBuiltinTools } from '../../packages/plugins/src/modules/office/tools.js';
import { callBuiltinMcp } from '../../packages/execution-plane/src/builtin-mcp.js';
import { createLocalOfficeUseTool } from '@keeco/plugins/documents';

afterEach(() => vi.useRealTimers());

it.each(['office.export', 'office.use'])(
  'keeps %s alive past the former 90-second MCP timeout during publication review',
  async (surface) => {
    vi.useFakeTimers();
    const tool =
      surface === 'office.use'
        ? createLocalOfficeUseTool({} as never, vi.fn())
        : officeBuiltinTools({ invokeWithContext: vi.fn() } as never).find(
            (item) => item.id === 'office.export'
          )!;
    const dispatch = vi.fn(async (_name, _args, signal: AbortSignal) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 95_000));
      signal.throwIfAborted();
      return { documentId: 'saved-document', contentReview: { reviewId: 'saved-review' } };
    });
    const pending = callBuiltinMcp(
      tool,
      {
        ...(surface === 'office.use' ? { operation: 'export' } : {}),
        arguments: { documentId: 'saved-document' }
      },
      dispatch
    );
    const assertion = expect(pending).resolves.toMatchObject({ documentId: 'saved-document' });
    await vi.advanceTimersByTimeAsync(95_001);
    await assertion;
    expect(dispatch).toHaveBeenCalledTimes(1);
  }
);

it('still propagates cancellation during publication and waits for the dispatch to settle', async () => {
  const tool = officeBuiltinTools({ invokeWithContext: vi.fn() } as never).find(
    (item) => item.id === 'office.export'
  )!;
  const controller = new AbortController();
  let settled = false;
  const pending = callBuiltinMcp(
    tool,
    { arguments: { documentId: 'saved-document' } },
    async (_name, _args, signal) => {
      controller.abort(new Error('user_stopped'));
      try {
        signal!.throwIfAborted();
      } finally {
        settled = true;
      }
      return {};
    },
    controller.signal
  );
  await expect(pending).rejects.toThrow('user_stopped');
  expect(settled).toBe(true);
});
