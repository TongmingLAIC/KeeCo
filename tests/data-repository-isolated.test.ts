// Real persistence and filesystem sources. No model client is configured or simulated.
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import { newEntityId, isEntityId } from '@keeco/ids';
import {
  UnifiedDataStore,
  SqlDataRepository,
  textDigest,
  encodeDataArchive,
  type DataRepository,
  type DataInvocation,
  type VersionRef,
  type Representation
} from '@keeco/plugins/data';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { openSqliteDataRepository } from './helpers/local-stores.js';

for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: shared data scope, atomic generations, bounded rows, withdrawal and reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-data-repository-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    const failures: unknown[] = [];
    try {
      let repository: DataRepository;
      let reopen: () => Promise<DataRepository>;
      let countGenerations: () => Promise<number>;
      let removeContent: (id: string) => Promise<unknown>;
      if (driver === 'sqlite') {
        const path = join(root, 'data.sqlite');
        let db = await SqliteDatabase.open(path);
        cleanup.push(() => db.close());
        await ensureTestLocalOwner(db);
        const opened = await Promise.all([
          openSqliteDataRepository(db),
          openSqliteDataRepository(db)
        ]);
        repository = opened[0]!;
        reopen = async () => {
          await db.close();
          db = await SqliteDatabase.open(path);
          return openSqliteDataRepository(db);
        };
        countGenerations = async () =>
          Number((await db.query('SELECT count(*) AS n FROM data_generations')).rows[0]?.n);
        removeContent = (id) =>
          db.query('DELETE FROM data_generation_content WHERE generation_id=?', [id]);
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Independent TEST database required');
        const schema = `data_repository_${randomBytes(8).toString('hex')}`;
        const database = boundedTestDatabase(config.database, schema);
        let pool = createPool(database, () => {});
        cleanup.push(async () => {
          try {
            await dropTestSchema(pool, schema);
          } finally {
            await pool.end();
          }
        });
        await migrateTestSchema(pool, schema);
        repository = new SqlDataRepository(postgresEngine(pool, { detached: true }));
        reopen = async () => {
          await pool.end();
          pool = createPool(database, () => {});
          return new SqlDataRepository(postgresEngine(pool, { detached: true }));
        };
        countGenerations = async () =>
          Number((await pool.query('SELECT count(*) AS n FROM data_generations')).rows[0]?.n);
        removeContent = (id) =>
          pool.query('DELETE FROM data_generation_content WHERE generation_id=$1', [id]);
      }
      const inv: DataInvocation = {
        subjectId: newEntityId(),
        sessionId: newEntityId(),
        operationId: newEntityId(),
        installationId: newEntityId(),
        releaseDigest: `sha256:${'a'.repeat(64)}`,
        signal: new AbortController().signal
      };
      const otherSession = { ...inv, sessionId: newEntityId() };
      const otherAccount = { ...inv, subjectId: newEntityId() };
      let sourceAllowed = true,
        operationAllowed = true;
      const resources = {
        visible: async () => sourceAllowed,
        read: async (_inv: DataInvocation, source: VersionRef) => {
          if (!sourceAllowed || source.resource.kind !== 'keeco') throw new Error('source_denied');
          return readFile(join(root, source.resource.entityId), 'utf8');
        }
      };
      const authority = {
        authorize: async () => {
          if (!operationAllowed) throw new Error('operation_denied');
        }
      };
      const createStore = () => new UnifiedDataStore(repository, resources, {}, authority);
      let store = createStore();
      const file = async (text: string): Promise<VersionRef> => {
        const entityId = newEntityId();
        await writeFile(join(root, entityId), text);
        return {
          resource: { kind: 'keeco', owner: 'file', entityId },
          revision: '1',
          digest: textDigest(text),
          readMode: 'immutable'
        };
      };
      const text = JSON.stringify(
        Array.from({ length: 140 }, (_, i) => ({ 名称: `第${i}项😀`, 金额: '0.10' }))
      );
      const source = await file(text);
      const first = await store.storeStructured(inv, source, '明细.json', null);
      expect(isEntityId(first.generationId)).toBe(true);
      expect(first.tables).toHaveLength(1);
      const tableId = first.tables[0]!.generationId;
      const initial = await store.list(inv);
      expect(initial).toHaveLength(2);
      const archive = encodeDataArchive(initial);
      expect(await store.catalog(otherSession)).toEqual([]);
      expect(await store.list(otherSession, [tableId])).toEqual([]);
      expect(await store.list(otherAccount, [first.generationId])).toEqual([]);
      await expect(store.tablePage(otherSession, tableId, 0, 1)).rejects.toThrow(
        'data_source_unavailable'
      );
      const page = await store.tablePage(inv, tableId, 137, 2);
      expect(page.total).toBe(140);
      expect(page.nextOffset).toBe(139);
      expect(page.items.map((r) => r.values.名称)).toEqual(['第137项😀', '第138项😀']);
      expect(page.items.map((r) => r.locator)).toEqual(
        initial.find((r) => r.id === tableId)!.table!.rowLocators.slice(137, 139)
      );
      expect(await store.forResource(otherSession, source)).toHaveLength(2);
      expect((await store.ownedSources(inv)).items[0]?.sessionIds.sort()).toEqual(
        [inv.sessionId!, otherSession.sessionId!].sort()
      );
      repository = await reopen();
      store = createStore();
      expect(encodeDataArchive(await store.list(inv))).toBe(archive);
      const before = await countGenerations();
      const race = await Promise.allSettled([
        store.storeStructured(inv, source, '更新 A.json', first.generationId),
        createStore().storeStructured(otherSession, source, '更新 B.json', first.generationId)
      ]);
      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(await countGenerations()).toBe(before + 2);
      expect(await store.list(inv, [first.generationId, tableId])).toEqual([]);
      expect(await repository.readGeneration(inv.subjectId, first.generationId)).toEqual(
        initial.find((r) => r.id === first.generationId)
      );
      expect(
        await repository.readGeneration(otherAccount.subjectId, first.generationId)
      ).toBeUndefined();
      const current = (await store.catalog(inv)).find((r) => r.kind === 'document')!;
      // A losing first import must not grant this session access to the existing source.
      const neverBound = { ...inv, sessionId: newEntityId() };
      await expect(store.storeStructured(neverBound, source, '冲突.json', null)).rejects.toThrow();
      expect(await store.catalog(neverBound)).toEqual([]);
      sourceAllowed = false;
      expect(await store.list(inv)).toEqual([]);
      expect((await store.ownedSources(inv)).items).toHaveLength(1);
      await expect(store.forResource(neverBound, source)).rejects.toThrow('source_denied');
      operationAllowed = false;
      await expect(store.forgetSource(inv, current.id)).rejects.toThrow('operation_denied');
      operationAllowed = true;
      const removed = await store.forgetSource(inv, current.id);
      expect(removed.removedGenerations).toHaveLength(2);
      expect(removed.originalDeleted).toBe(false);
      expect(
        await readFile(join(root, (source.resource as { entityId: string }).entityId), 'utf8')
      ).toBe(text);
      sourceAllowed = true;
      expect(await store.catalog(inv)).toEqual([]);
      await store.storeStructured(inv, source, '重新接入.json', null);
      expect(await store.catalog(otherSession)).toEqual([]);
      expect((await store.ownedSources(inv, undefined, '重新')).items).toHaveLength(1);
      expect((await store.ownedSources(inv, undefined, '不存在')).items).toHaveLength(0);

      // Original/derived CAS and exact evidence are shared business logic.
      const graphSource = await file('甲与乙协作。');
      const original = await store.store(inv, graphSource, 'document', null, '关系原文');
      const representation = (await store.list(inv, [original.generationId]))[0]!;
      const triples = [{ subject: '甲', relation: '协作', object: '乙' }];
      const evidence: NonNullable<Representation['graphEvidence']> = [
        { quote: '甲与乙协作。', offset: 0, method: 'agent-extracted' }
      ];
      const graph = await store.replaceGraph(inv, representation, triples, evidence, null, false);
      expect((await store.tablePage(inv, graph.generationId, 0, 1)).items[0]).toMatchObject({
        quote: '甲与乙协作。',
        locator: 'text:0',
        derived: true
      });
      const graphRecord = (await store.list(inv, [graph.generationId]))[0]!;
      await expect(store.forgetSource(inv, graph.generationId)).rejects.toThrow(
        'data_original_representation_required'
      );
      expect((await store.forgetGraph(inv, graphRecord)).retracted).toBe(true);
      await store.store(inv, graphSource, 'document', original.generationId, '更新原文');
      const afterUpdate = await countGenerations();
      await expect(
        store.replaceGraph(inv, representation, triples, evidence, null, false)
      ).rejects.toThrow();
      expect(await countGenerations()).toBe(afterUpdate);
      expect(await repository.readGeneration(inv.subjectId, graph.generationId)).toEqual(
        graphRecord
      );

      // A page is independent of the full-content payload; a full read fails closed if it is damaged.
      const bounded = await store.store(
        inv,
        await file('名称,金额\n甲,0.10\n乙,0.20'),
        'table',
        null,
        '分页'
      );
      await removeContent(bounded.generationId);
      expect((await store.tablePage(inv, bounded.generationId, 1, 1)).items[0]?.values).toEqual({
        名称: '乙',
        金额: '0.20'
      });
      await expect(store.list(inv, [bounded.generationId])).rejects.toThrow(
        'data_generation_parts_missing'
      );
      for (let i = 0; i < 53; i++)
        await store.store(inv, await file(`目录记录 ${i}`), 'document', null, `分页目录 ${i}`);
      const firstPage = await store.ownedSources(inv, undefined, '分页目录');
      expect(firstPage.items).toHaveLength(50);
      expect(firstPage.nextCursor).toBeTruthy();
      operationAllowed = false;
      await expect(store.ownedSources(inv, firstPage.nextCursor, '分页目录')).rejects.toThrow(
        'operation_denied'
      );
      operationAllowed = true;
      const lastPage = await store.ownedSources(inv, firstPage.nextCursor, '分页目录');
      expect(lastPage.items).toHaveLength(3);
      expect(lastPage.nextCursor).toBeUndefined();
      expect(new Set([...firstPage.items, ...lastPage.items].map((r) => r.id)).size).toBe(53);
      expect((await store.ownedSources(otherAccount)).items).toEqual([]);
    } catch (error) {
      failures.push(error);
    } finally {
      for (const close of cleanup.reverse())
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
    }
    if (failures.length) throw new AggregateError(failures, 'Data acceptance or cleanup failed');
  }, 60000);
}
