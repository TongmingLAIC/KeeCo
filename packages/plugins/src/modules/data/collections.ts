import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { DataInvocation } from './contracts.js';
import type { DataAuthority } from './ports.js';
export const dataCollectionSchemas = {
  'data.collection.create': z.strictObject({ name: z.string().trim().min(1).max(200) }),
  'data.collection.list': z.strictObject({
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(20)
  })
};
export type DataCollectionTool = keyof typeof dataCollectionSchemas;
export const dataCollectionDescriptions: Record<DataCollectionTool, string> = {
  'data.collection.create':
    '创建当前账号的数据集合。名称不是身份；返回的 collectionId 可跨会话用于发布、历史和读取，不转移来源权限。',
  'data.collection.list': '分页查看当前账号已创建的数据集合，来源在实际读取时仍逐项授权。'
};
export async function dataCollections(
  db: SqliteDatabase,
  authority: DataAuthority,
  inv: DataInvocation,
  tool: DataCollectionTool,
  raw: unknown
) {
  await authority.authorize(inv, tool === 'data.collection.create' ? 'store' : 'query');
  inv.signal.throwIfAborted();
  if (tool === 'data.collection.create') {
    const args = dataCollectionSchemas[tool].parse(raw),
      id = newEntityId();
    await db.transaction([
      {
        sql: 'INSERT INTO data_collections VALUES(?,?,?,?,?)',
        params: [id, inv.subjectId, inv.installationId, args.name, Date.now()]
      }
    ]);
    return { collectionId: id, name: args.name };
  }
  const args = dataCollectionSchemas[tool].parse(raw);
  const rows = (
    await db.query(
      'SELECT id,name,created_at FROM data_collections WHERE owner_id=? AND installation_id=? ORDER BY id LIMIT ? OFFSET ?',
      [inv.subjectId, inv.installationId, args.limit + 1, args.offset]
    )
  ).rows;
  return {
    items: rows
      .slice(0, args.limit)
      .map((r) => ({ collectionId: r.id, name: r.name, createdAt: r.created_at })),
    nextOffset: rows.length > args.limit ? args.offset + args.limit : null
  };
}
export async function resolveDataCollection(
  db: SqliteDatabase,
  inv: DataInvocation,
  collectionId: string
) {
  const guard = dataCollectionReadGuard({ ...inv, collectionId })!;
  if (!(await db.query(guard.sql, guard.params)).rows.length)
    throw new Error('data_collection_unavailable');
  return { ...inv, collectionId };
}

/** Retain the original collection's ownership in the consuming SQL interval.
 * Selection must not initialize, recreate or change a missing collection. */
export function dataCollectionReadGuard(inv: DataInvocation): SqliteStatement | undefined {
  return inv.collectionId
    ? {
        sql: 'SELECT 1 FROM data_collections WHERE id=? AND owner_id=? AND installation_id=?',
        params: [inv.collectionId, inv.subjectId, inv.installationId],
        expectRows: 1,
        beforeCommit: true
      }
    : undefined;
}

export async function withDataCollectionScope<T>(
  db: SqliteDatabase,
  inv: DataInvocation,
  task: () => Promise<T>
): Promise<T> {
  const signal = inv.signal;
  signal.throwIfAborted();
  const guard = dataCollectionReadGuard(inv);
  if (!guard) return task();
  const lifecycle = {
    get active() {
      return !signal.aborted;
    },
    onDispose: (revoke: () => void) => {
      signal.addEventListener('abort', revoke, { once: true });
      return () => signal.removeEventListener('abort', revoke);
    }
  };
  // Retain collection ownership across writes, not child read snapshots: a later
  // freeze/publish/directory commit may legitimately change their old metadata.
  return db.withLifecycleCommitGuard(lifecycle, () =>
    db.withCommitGuard([guard], async () => {
      await db.query('SELECT 1');
      const result = await db.withLifecycleCommitGuard(lifecycle, task);
      signal.throwIfAborted();
      await db.query('SELECT 1');
      return result;
    })
  );
}
