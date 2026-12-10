import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { memoryScopeSchema } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { contextPolicyPlugin, LINKEEMEM_RECALL } from '@keeco/harness';
import { openLinkeeMem } from '@keeco/memory';
import { previewMemoryRecall } from '@keeco/plugins/memory';
import { SqliteDatabase } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it('edits existing KeeCoMem documents in place and preserves scope, retries, and erasure across engines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linkeemem-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const ctx = new Context();
  const policy = ctx.plugin(contextPolicyPlugin);
  try {
    const { ownerId } = await ensureTestLocalOwner(db);
    // Reuse an ID across scope kinds to catch accidental shared-profile routing.
    const scopes = memoryScopeSchema.options.map((kind) => ({
      kind,
      id: ownerId,
      label: kind,
      writable: true
    }));
    const legacy = await openSqliteCoreMemory(db, async (actor: string) =>
      actor === 'owner' ? scopes : []
    );
    const core = openLinkeeMem(legacy);
    await policy;
    const commands = scopes.map(({ kind, id }) => ({
      scope: { kind, id },
      commandId: 'before-switch',
      memory: { text: kind },
      enabled: true
    }));
    const original = await Promise.all(
      commands.map((input) => legacy.saveDocument('owner', input))
    );
    for (const [index, input] of commands.entries()) {
      expect(await core.saveDocument('owner', input)).toEqual({
        ...original[index],
        replayed: true
      });
      const updated = await core.saveDocument('owner', {
        ...input,
        expectedRevision: 1,
        commandId: 'after-switch',
        memory: { text: input.scope.kind === 'agent' ? '唯一匹配词' : input.scope.kind }
      });
      expect(updated).toEqual({ id: original[index]!.id, revision: 2, replayed: false });
      expect(await legacy.historyVersion('owner', input.scope, 1)).toMatchObject({
        memory: input.memory
      });
      await expect(
        core.forget('stranger', { scope: input.scope, commandId: 'denied' })
      ).rejects.toMatchObject({ code: 'memory_denied' });
    }
    expect(new Set(original.map((receipt) => receipt.id)).size).toBe(5);
    const preview = await previewMemoryRecall(
      core,
      'owner',
      { query: '匹配词', scopes, maxBytes: 15 },
      ctx.contextPolicy,
      AbortSignal.timeout(5000)
    );
    expect(preview.selection.receipt).toMatchObject(LINKEEMEM_RECALL);
    expect(
      preview.records.filter((record) => record.text !== null).map((r) => r.scope.kind)
    ).toEqual(['agent']);
    const input = commands[0]!;
    const forgotten = await core.forget('owner', { scope: input.scope, commandId: 'erase' });
    expect(forgotten).toEqual({ id: original[0]!.id, revision: 3, replayed: false });
    expect(await legacy.saveDocument('owner', input)).toMatchObject({ replayed: true });
    expect((await core.document('owner', input.scope)).memory.text).toBe('');
    expect(
      (await core.history('owner', input.scope)).every((r) => r.erased && !r.memory.text)
    ).toBe(true);
  } finally {
    await policy.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('uses the embedded scorer and upstream top-k on a preauthorized snapshot', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(contextPolicyPlugin);
  await fiber;
  try {
    const materials = Array.from({ length: 10 }, (_, i) => ({
      key: String(i),
      revision: '1',
      digest: 'd',
      text: i === 9 ? 'AlphaBet 中文' : i === 8 ? '中文' : '无'
    }));
    const select = async (query: string) =>
      (
        await ctx.contextPolicy.select(
          { query, materials, maxBytes: 1000 },
          AbortSignal.timeout(5000),
          LINKEEMEM_RECALL
        )
      ).selected;
    expect(await select('alpha\t中文')).toEqual(['9', '8', '0', '1', '2', '3', '4', '5']);
    expect(await select('')).toEqual(materials.slice(0, 8).map((material) => material.key));
  } finally {
    await fiber.dispose();
  }
});
