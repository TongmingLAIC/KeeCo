import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import {
  gitWorkbenchTools,
  type GitWorkbenchPort
} from '../packages/plugins/src/modules/git/git-workbench-tools.js';
import { taskModeAllowsTool } from '../packages/execution-plane/src/harness/task-mode.js';

it.each(['index', 'commit'] as const)(
  'labels %s metadata and directs patch reads without performing additional operations',
  async (view) => {
    const observed = { revision: 'a'.repeat(64), paths: [], unavailableReason: 'No staged files' };
    const review = vi.fn(async () => observed);
    const mutate = vi.fn();
    const owner: GitWorkbenchPort = {
      review,
      updateIndex: mutate,
      commitStaged: mutate,
      changeBranch: mutate,
      resolveConflict: mutate,
      operate: mutate
    };
    const run = {
      id: 'run',
      workspaceId: 'workspace',
      input: {
        principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } },
        sessionContext: { sessionId: 'session' }
      }
    } as RunRecord;
    const tool = gitWorkbenchTools(() => owner).find((item) => item.id === 'git.review')!;
    const result = await tool.run({ view }, run, undefined, { callId: 'review' });
    expect(result).toMatchObject({ ...observed, reviewScope: 'metadata', patchIncluded: false });
    expect(result.nextReads).toEqual([
      { tool: 'git.diff', arguments: { staged: false } },
      { tool: 'git.diff', arguments: { staged: true } }
    ]);
    expect(review).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
    expect(observed).not.toHaveProperty('nextReads');
  }
);

it('keeps model Git arguments separate from trusted session ownership and destructive confirmations', async () => {
  const call = vi.fn(async (input: object) => ({ received: input }));
  const owner: GitWorkbenchPort = {
    review: call,
    updateIndex: call,
    commitStaged: call,
    changeBranch: call,
    resolveConflict: call,
    operate: call
  };
  const tools = gitWorkbenchTools(() => owner);
  const run = {
    id: 'run',
    workspaceId: 'workspace',
    input: {
      principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } },
      sessionContext: { sessionId: 'session' }
    }
  } as RunRecord;
  const dispatch = { callId: 'git-call' };
  const revision = 'a'.repeat(64);
  const author = { name: 'Isolated', email: 'git@example.invalid' };
  const inputs: Record<string, Record<string, unknown>> = {
    review: { view: 'conflict', path: 'src/task.ts' },
    index_update: { action: 'stage', paths: ['src/task.ts'], expectedRevision: revision },
    commit_staged: { expectedRevision: revision, message: 'Update task', author },
    branch_change: { action: 'switch', name: 'main', expectedRevision: revision },
    conflict_resolve: { path: 'src/task.ts', expectedRevision: revision },
    operation: { operation: { action: 'abort', expectedRevision: revision, confirmDiscard: true } }
  };
  for (const tool of tools) {
    expect(z.toJSONSchema(tool.schema).type).toBe('object');
    for (const mode of ['ask', 'plan'] as const) {
      expect(
        taskModeAllowsTool(mode, {
          sideEffect: tool.sideEffect!,
          executionPin: { capability: tool.id }
        })
      ).toBe(tool.id === 'git.review');
    }
    const input = inputs[tool.id.slice('git.'.length)]!;
    const signal = new AbortController().signal;
    await tool.run(input, run, signal, dispatch);
    expect(call.mock.lastCall![0]).toMatchObject({
      actor: { tenantId: 'tenant', userId: 'owner' },
      sessionId: 'session',
      signal
    });
    const before = call.mock.calls.length;
    for (const forged of [
      { actor: { userId: 'other' } },
      { sessionId: 'other' },
      { projectId: 'other' }
    ])
      await expect(tool.run({ ...input, ...forged }, run, signal, dispatch)).rejects.toThrow();
    const canceled = new AbortController();
    canceled.abort();
    await expect(tool.run(input, run, canceled.signal, dispatch)).rejects.toThrow();
    expect(call.mock.calls).toHaveLength(before);
  }
  const review = tools.find((tool) => tool.id === 'git.review')!;
  await expect(review.run({ view: 'conflict' }, run, undefined, dispatch)).rejects.toThrow();
  await expect(
    review.run({ view: 'index', path: 'unrelated' }, run, undefined, dispatch)
  ).rejects.toThrow();
  const operation = tools.find((tool) => tool.id === 'git.operation')!;
  const before = call.mock.calls.length;
  for (const input of [
    { action: 'abort', expectedRevision: revision },
    { action: 'abort', expectedRevision: revision, confirmDiscard: false },
    { action: 'continue', expectedRevision: revision },
    { action: 'continue', expectedRevision: 'stale', author }
  ])
    await expect(operation.run({ operation: input }, run, undefined, dispatch)).rejects.toThrow();
  expect(call.mock.calls).toHaveLength(before);
  await operation.run(
    { operation: { action: 'continue', expectedRevision: revision, author } },
    run,
    undefined,
    dispatch
  );
  expect(call.mock.lastCall![0]).toMatchObject({ action: 'continue', author });
  expect(call.mock.lastCall![0]).not.toHaveProperty('operation');
  await expect(review.run({ view: 'index' }, run)).rejects.toThrow('session_tool_context_required');
  await expect(
    gitWorkbenchTools(() => null)[0]!.run({ view: 'index' }, run, undefined, dispatch)
  ).rejects.toThrow('git_workbench_unavailable');
});
