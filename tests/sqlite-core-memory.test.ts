import { ensureTestLocalOwner, seedLegacyLocalAccount } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { saveScopedMemorySchema } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it('keeps current Markdown, versions and receipts durable; enforces CAS, authorization and erasure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-core-memory-sqlite-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const localOwner = await ensureTestLocalOwner(db);
  const scope = { kind: 'personal' as const, id: localOwner.ownerId };
  let allowed = true;
  const open = () =>
    openSqliteCoreMemory(db, async (actor: string) =>
      actor === scope.id && allowed ? [{ ...scope, label: '个人记忆', writable: true }] : []
    );
  let memory = await open();
  try {
    const save = {
      commandId: 'save',
      scope,
      memory: { text: '保留原始 Markdown' },
      enabled: true,
      private: true
    };
    const first = await memory.saveDocument(scope.id, save);
    expect(first.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    memory.close();
    await memory.drain();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    memory = await open();
    expect(await memory.saveDocument(scope.id, save)).toEqual({ ...first, replayed: true });
    await expect(
      memory.saveDocument(scope.id, { ...save, memory: { text: 'changed' } })
    ).rejects.toMatchObject({ code: 'memory_conflict' });
    await expect(memory.document('other', scope)).rejects.toMatchObject({ code: 'memory_denied' });
    const disabled = await memory.save(scope.id, {
      commandId: 'disable',
      scope,
      title: '',
      body: '保留原始 Markdown',
      enabled: false,
      private: true,
      expectedRevision: 1
    });
    expect(disabled.revision).toBe(2);
    await expect(
      memory.save(scope.id, {
        commandId: 'stale',
        scope,
        title: '',
        body: 'overwrite',
        enabled: true,
        private: true,
        expectedRevision: 1
      })
    ).rejects.toMatchObject({ code: 'memory_conflict' });
    allowed = false;
    await expect(memory.forget(scope.id, { commandId: 'forget', scope })).rejects.toMatchObject({
      code: 'memory_denied'
    });
    allowed = true;
    await memory.forget(scope.id, { commandId: 'forget', scope });
    expect(await memory.document(scope.id, scope)).toMatchObject({
      memory: { text: '' },
      enabled: true,
      revision: 3
    });
    const history = await memory.history(scope.id, scope);
    expect(history).toHaveLength(3);
    expect(history.every((r) => r.memory.text === '' && r.erased)).toBe(true);
    expect(JSON.stringify((await db.query('SELECT data FROM memory_versions')).rows)).not.toContain(
      '保留原始 Markdown'
    );
  } finally {
    memory.close();
    await memory.drain();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

const stopBefore = (db: SqliteDatabase, domain: string) =>
  new Proxy(db, {
    get(target, key) {
      if (key === 'migrate')
        return async (...args: Parameters<SqliteDatabase['migrate']>) => {
          if (args[0] === domain) throw new Error('legacy runtime');
          return target.migrate(...args);
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

it('adopts legacy account memory under the local owner before moving it into columns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-core-memory-owner-columns-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const accountId = await seedLegacyLocalAccount(db);
    await expect(
      openSqliteCoreMemory(stopBefore(db, 'core-memory-local-owner'), async () => [])
    ).rejects.toThrow('legacy runtime');
    const input = saveScopedMemorySchema.parse({
      commandId: 'saved-before-upgrade',
      scope: { kind: 'personal', id: accountId },
      title: '个人记忆',
      body: '原有记忆',
      enabled: true,
      private: true
    });
    const { commandId, ...semantic } = input;
    const id = newEntityId();
    const record = {
      id,
      scope: input.scope,
      title: input.title,
      body: input.body,
      enabled: true,
      private: true,
      deleted: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    };
    await db.transaction([
      {
        sql: 'INSERT INTO memory_records VALUES(?,?,?,?,?)',
        params: [id, 'personal', accountId, 1, JSON.stringify(record)]
      },
      {
        sql: 'INSERT INTO memory_versions VALUES(?,?,?,?)',
        params: [id, 1, JSON.stringify(record), commandId]
      },
      {
        sql: 'INSERT INTO memory_commands VALUES(?,?,?,?,?,?)',
        params: [
          'personal',
          accountId,
          commandId,
          sha256Hex(JSON.stringify([false, semantic])),
          id,
          1
        ]
      }
    ]);
    const { ownerId } = await ensureTestLocalOwner(db);
    const scope = { kind: 'personal' as const, id: ownerId };
    const authority = async () => [{ ...scope, label: '个人记忆', writable: true }];
    for (let open = 0; open < 2; open++) {
      const memory = await openSqliteCoreMemory(db, authority);
      expect(await memory.current(null, scope)).toEqual({ ...record, scope });
      expect((await memory.history(null, scope))[0]).toMatchObject({
        revision: 1,
        memory: { text: '原有记忆' }
      });
      expect(await memory.save(null, { ...input, scope })).toEqual({
        id,
        revision: 1,
        replayed: true
      });
      await expect(memory.save(null, { ...input, scope, body: '不同内容' })).rejects.toMatchObject({
        code: 'memory_conflict'
      });
      expect(
        (
          await db.query(
            "SELECT domain FROM keeco_schema_versions WHERE domain IN ('core-memory-local-owner','core-memory-columns') ORDER BY domain"
          )
        ).rows
      ).toEqual([{ domain: 'core-memory-columns' }, { domain: 'core-memory-local-owner' }]);
      memory.close();
      await memory.drain();
      await db.close();
      db = await SqliteDatabase.open(path);
    }
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('moves JSON records into columns without losing versions, receipts or erasure, and reopens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-core-memory-columns-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  const { ownerId } = await ensureTestLocalOwner(db);
  const personal = { kind: 'personal' as const, id: ownerId };
  const global = { kind: 'global' as const, id: 'public' };
  const authority = async () => [
    { ...personal, label: '个人记忆', writable: true },
    { ...global, label: '全局记忆', writable: true }
  ];
  try {
    await expect(
      openSqliteCoreMemory(stopBefore(db, 'core-memory-columns'), authority)
    ).rejects.toThrow('legacy runtime');
    const kept = newEntityId(),
      forgotten = newEntityId();
    const record = (id: string, scope: typeof personal | typeof global, revision: number) => ({
      id,
      scope,
      title: '个人记忆',
      body: `正文 ${revision}`,
      revision,
      enabled: revision === 1,
      private: scope.kind === 'personal',
      deleted: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: `2026-01-0${revision}T00:00:00.000Z`
    });
    const erased = { ...record(forgotten, global, 1), title: '', body: null, enabled: false };
    await db.transaction([
      {
        sql: 'INSERT INTO memory_records VALUES(?,?,?,?,?)',
        params: [kept, 'personal', ownerId, 2, JSON.stringify(record(kept, personal, 2))]
      },
      {
        sql: 'INSERT INTO memory_records VALUES(?,?,?,?,?)',
        params: [
          forgotten,
          'global',
          'public',
          2,
          JSON.stringify({ ...erased, revision: 2, deleted: true })
        ]
      },
      ...[1, 2].flatMap((revision) => [
        {
          sql: 'INSERT INTO memory_versions VALUES(?,?,?,?)',
          params: [
            kept,
            revision,
            JSON.stringify(record(kept, personal, revision)),
            `kept-${revision}`
          ]
        },
        {
          sql: 'INSERT INTO memory_commands VALUES(?,?,?,?,?,?)',
          params: ['personal', ownerId, `kept-${revision}`, 'digest', kept, revision]
        }
      ]),
      {
        sql: 'INSERT INTO memory_versions VALUES(?,?,?,?)',
        params: [forgotten, 1, JSON.stringify({ ...erased, erased: true }), 'forgotten-1']
      },
      {
        sql: 'INSERT INTO memory_versions VALUES(?,?,?,?)',
        params: [
          forgotten,
          2,
          JSON.stringify({ ...erased, revision: 2, deleted: true }),
          'forgotten-2'
        ]
      }
    ]);
    for (let open = 0; open < 2; open++) {
      const memory = await openSqliteCoreMemory(db, authority);
      expect(await memory.current(null, personal)).toEqual(record(kept, personal, 2));
      expect(await memory.document(null, global)).toMatchObject({
        memory: { text: '' },
        revision: 2,
        enabled: true
      });
      expect((await memory.historyIndex(null, personal)).items).toEqual([
        {
          revision: 2,
          commandId: 'kept-2',
          enabled: false,
          updatedAt: '2026-01-02T00:00:00.000Z',
          erased: false
        },
        {
          revision: 1,
          commandId: 'kept-1',
          enabled: true,
          updatedAt: '2026-01-01T00:00:00.000Z',
          erased: false
        }
      ]);
      expect((await memory.historyIndex(null, global)).items.map((item) => item.erased)).toEqual([
        true,
        true
      ]);
      await expect(
        memory.saveDocument(null, {
          commandId: 'kept-2',
          scope: personal,
          memory: { text: 'replay' },
          enabled: true
        })
      ).rejects.toMatchObject({ code: 'memory_conflict' });
      memory.close();
      await memory.drain();
      await db.close();
      db = await SqliteDatabase.open(path);
    }
    const memory = await openSqliteCoreMemory(db, authority);
    expect(
      await memory.saveDocument(null, {
        commandId: 'after-upgrade',
        scope: personal,
        memory: { text: '升级后' },
        enabled: true,
        expectedRevision: 2
      })
    ).toEqual({ id: kept, revision: 3, replayed: false });
    expect((await memory.history(null, personal)).map((item) => item.revision)).toEqual([3, 2, 1]);
    memory.close();
    await memory.drain();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
