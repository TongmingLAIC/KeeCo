import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  McpInputDecisionMailbox,
  openSqliteMcpInputDecisionStore,
  InMemoryMcpInputDecisionStore,
  type InvocationContext,
  type McpInputDecisionStore
} from '@keeco/protocol-mcp';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it.each(['sqlite', 'memory'] as const)(
  'isolates and atomically answers %s requests across mailbox instances, cancels and expires without replay',
  async (kind) => {
    let store: McpInputDecisionStore;
    if (kind === 'sqlite') {
      const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-input-'));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
      cleanup.push(() => db.close());
      await openSqliteMcpInputDecisionStore(db);
      store = await openSqliteMcpInputDecisionStore(db);
    } else store = new InMemoryMcpInputDecisionStore();
    const owner = new McpInputDecisionMailbox(1, store),
      api = new McpInputDecisionMailbox(1, store);
    cleanup.push(
      () => owner.close(),
      () => api.close()
    );
    const tenantId = newEntityId(),
      subjectId = newEntityId(),
      workspaceId = newEntityId();
    const invocation = {
      runId: newEntityId(),
      principal: { tenantId, subjectId, subjectKind: 'user', workspaceId, source: 'http-session' }
    } as InvocationContext;
    const abort = new AbortController();
    const input = {
      invocation,
      connectionId: newEntityId(),
      intentId: newEntityId(),
      round: 0,
      nonce: 'protocol-fixture-nonce',
      request: {
        params: {
          message: 'Confirm?',
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer']
          }
        }
      },
      signal: abort.signal
    };
    const result = owner.decide(input);
    await expect(owner.decide({ ...input, nonce: 'second' })).resolves.toEqual({
      nonce: 'second',
      action: 'decline'
    });
    await expect
      .poll(async () => (await api.list(tenantId, workspaceId, subjectId)).length)
      .toBe(1);
    const [row] = await api.list(tenantId, workspaceId, subjectId);
    expect(JSON.stringify(row)).not.toContain('protocol-fixture-nonce');
    expect(await api.list(tenantId, workspaceId, newEntityId())).toEqual([]);
    expect(
      await api.settle(row!.requestId, tenantId, workspaceId, 'accept', {}, newEntityId())
    ).toBe(false);
    expect(await api.settle(row!.requestId, tenantId, newEntityId(), 'accept', {}, subjectId)).toBe(
      false
    );
    const replies = await Promise.all([
      api.settle(row!.requestId, tenantId, workspaceId, 'accept', { answer: 'yes' }, subjectId),
      api.settle(row!.requestId, tenantId, workspaceId, 'decline', undefined, subjectId)
    ]);
    expect(replies.filter(Boolean)).toHaveLength(1);
    await expect(result).resolves.toMatchObject({
      nonce: input.nonce,
      action: replies[0] ? 'accept' : 'decline'
    });
    expect(await store.get(row!.requestId)).toBeNull();
    const cancelled = owner.decide(input);
    abort.abort();
    await expect(cancelled).resolves.toEqual({ nonce: input.nonce, action: 'cancel' });
    expect(await api.list(tenantId, workspaceId, subjectId)).toEqual([]);
    await store.put({
      ...row!,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      answer: null
    });
    expect(await api.list(tenantId, workspaceId, subjectId)).toEqual([]);
    expect(await api.settle(row!.requestId, tenantId, workspaceId, 'accept', {}, subjectId)).toBe(
      false
    );
    const next = owner.decide({ ...input, signal: new AbortController().signal });
    await owner.close();
    await expect(next).resolves.toEqual({ nonce: input.nonce, action: 'cancel' });
    expect(await api.list(tenantId, workspaceId, subjectId)).toEqual([]);
  }
);
