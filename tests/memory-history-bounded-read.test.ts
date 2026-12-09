import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { applyCoreMemorySchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import { CallGate } from '../packages/plugins/src/modules/memory/engine/src/admission.js';
import { localCoreMemory } from '../packages/plugins/src/modules/memory/engine/src/core-memory-local.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

it('indexes three complete maximum-size revisions without loading their bodies and authorizes each version read', async () => {
  const binding = new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'));
  const driver = MobileSqliteDriver.open(binding);
  const localOwner = await ensureTestLocalOwner(driver);
  const scope = { kind: 'personal' as const, id: localOwner.ownerId };
  let allowed = true;
  await applyCoreMemorySchema(driver);
  const owner = localCoreMemory(
    sqliteEngine(driver),
    async () => (allowed ? [{ ...scope, label: 'Personal', writable: true }] : []),
    new CallGate()
  );
  try {
    for (let revision = 1; revision <= 3; revision++) {
      await owner.saveDocument(
        {},
        {
          scope,
          commandId: newEntityId(),
          memory: { text: String(revision) + '忆'.repeat(999999) },
          enabled: true,
          private: true
        }
      );
    }
    const execute = vi.spyOn(binding, 'execute');
    const first = await owner.historyIndex({}, scope, { limit: 2 });
    const second = await owner.historyIndex({}, scope, {
      limit: 2,
      beforeRevision: first.nextBeforeRevision!
    });
    expect(first.items.map((row) => row.revision)).toEqual([3, 2]);
    expect(first.nextBeforeRevision).toBe(2);
    expect(second.items.map((row) => row.revision)).toEqual([1]);
    expect(second.nextBeforeRevision).toBeNull();
    expect(Buffer.byteLength(JSON.stringify([first, second]))).toBeLessThan(2048);
    for (const result of execute.mock.results) {
      if (result.type !== 'return' || !result.value.read) continue;
      expect(Buffer.byteLength(JSON.stringify(result.value.rows))).toBeLessThan(2048);
      for (const row of result.value.rows) {
        expect(row).not.toHaveProperty('data');
        expect(row).not.toHaveProperty('facts');
      }
    }
    execute.mockRestore();
    for (let revision = 1; revision <= 3; revision++) {
      const item = await owner.historyVersion({}, scope, revision);
      expect(item?.memory.text).toBe(String(revision) + '忆'.repeat(999999));
      expect(item).toMatchObject({ revision, enabled: true, erased: false });
    }
    expect(await owner.historyVersion({}, scope, 99)).toBeNull();
    expect(await owner.historyVersion({}, scope, Number.MAX_SAFE_INTEGER)).toBeNull();
    expect(
      (await owner.historyIndex({}, scope, { beforeRevision: Number.MAX_SAFE_INTEGER })).items.map(
        (row) => row.revision
      )
    ).toEqual([3, 2, 1]);
    allowed = false;
    await expect(owner.historyIndex({}, scope)).rejects.toMatchObject({ code: 'memory_denied' });
    await expect(owner.historyVersion({}, scope, 1)).rejects.toMatchObject({
      code: 'memory_denied'
    });
    allowed = true;
    await owner.forget({}, { scope, commandId: newEntityId() });
    expect((await owner.historyIndex({}, scope)).items.every((row) => row.erased)).toBe(true);
    for (const revision of [1, 2, 3])
      expect(await owner.historyVersion({}, scope, revision)).toMatchObject({
        erased: true,
        memory: { text: '' }
      });
    expect(
      (await owner.history({}, scope)).every((row) => row.erased && row.memory.text === '')
    ).toBe(true);
  } finally {
    owner.close();
    await owner.drain();
    await driver.close();
  }
});
