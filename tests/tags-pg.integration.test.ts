import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { SqlTags } from '../apps/api/src/storage/tag-store.js';
import {
  TagsService,
  type CreateCommand,
  type ListQuery,
  type TagsActor,
  type TagsAuditWriter,
  type TagsPermissionPort,
  type TagsServiceDeps,
  SqlTagUsageReader
} from '@keeco/tags';
/** Production migrations in a disposable schema. Optional external catalog
 * rows only exercise the usage adapter; tag persistence and constraints are real. */
async function openTagsDatabase() {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const schema = `tags_migrated_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const admin = createPool(database, () => {});
  const pools: Pool[] = [];
  try {
    await migrate(admin, resolve('migrations'), schema);
  } catch (error) {
    await dropTestSchema(admin, schema);
    await admin.end();
    throw error;
  }
  const reopen = async () => {
    const pool = createPool(database, () => {});
    pools.push(pool);
    return pool;
  };
  return {
    pool: await reopen(),
    reopen,
    async close() {
      await Promise.allSettled(pools.map((pool) => pool.end()));
      try {
        await dropTestSchema(admin, schema);
      } finally {
        await admin.end();
      }
    }
  };
}
async function usageModel(pool: Pool) {
  const id = newEntityId(),
    providerId = newEntityId(),
    tenantId = newEntityId();
  await pool.query(
    `INSERT INTO model_providers(id,tenant_id,provider_key,name,base_url,credential_ref,status,created_at,updated_at)
    VALUES($1,$2,'tag-test','Tag test','https://invalid.example','', 'active',now(),now())`,
    [providerId, tenantId]
  );
  await pool.query(
    `INSERT INTO models(id,tenant_id,provider_id,model_id,upstream_model_id,name,status,created_at,updated_at)
    VALUES($1,$2,$3,'tag-test','tag-test','"Tag test"'::jsonb,'active',now(),now())`,
    [id, tenantId, providerId]
  );
  return id;
}
const tagStore = (pool: Pool) =>
  new SqlTags(
    postgresEngine(pool, { detached: true }),
    new SqlTagUsageReader(postgresEngine(pool, { detached: true }))
  );
const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const ACTOR: TagsActor = { tenantId: 'tenant-1', userId: 'user-1' };
const MANAGER: TagsActor = { tenantId: 'tenant-1', userId: 'user-1' };
const allowPort: TagsPermissionPort = { authorize: async () => 'allow' };

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Poll a condition with a wall-clock deadline. A bare setImmediate spin gives
 * a real database round-trip (connect + BEGIN + INSERT through the Docker
 * port forward) almost no time to land, so turn-counted spins are racy under
 * full-suite load; the deadline keeps the intent without the flake.
 */
const until = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await tick();
};

const listQuery = (): ListQuery => ({
  page: 1,
  pageSize: 10,
  offset: 0,
  search: '',
  type: '',
  status: '',
  sort: 'sort_order',
  order: 'asc'
});

const createCommand = (over: Partial<CreateCommand> = {}): CreateCommand => ({
  label: 'New Tag',
  iconKey: '',
  avatarUrl: '',
  badge: '',
  colorTheme: 'system',
  colorHex: '',
  type: 'general',
  description: '',
  status: 'active',
  sortOrder: 0,
  ...over
});

class FailingAudit implements TagsAuditWriter {
  async record(): Promise<void> {
    throw new Error('audit write failed');
  }
}

async function auditCount(pool: Pool): Promise<number> {
  const result = await pool.query<{ n: string }>('SELECT count(*) AS n FROM tags_audit_log');
  return Number(result.rows[0]!.n);
}

async function tagRows(pool: Pool): Promise<Array<{ id: string; label: string; badge: string }>> {
  return (await pool.query('SELECT id,label,badge FROM global_tags ORDER BY id')).rows;
}

describe('global tags PostgreSQL persistence (production migrations, exclusive schema)', () => {
  let db: Awaited<ReturnType<typeof openTagsDatabase>> | undefined;
  afterEach(async () => {
    const closing = db;
    db = undefined;
    if (closing) await closing.close();
  });

  async function database() {
    return (db ??= await openTagsDatabase());
  }

  function makeService(pool: Pool, over: Partial<TagsServiceDeps> = {}): TagsService {
    const tags = tagStore(pool);
    return new TagsService({
      store: tags,
      audit: tags,
      transactor: tags,
      permission: allowPort,
      usage: tags.usage,
      now: () => FIXED_NOW,
      ...over
    });
  }

  it('keeps equal names as separate entities and merges locale patches by ID', async () => {
    const { pool } = await database();
    const service = makeService(pool);
    const a = await service.create(
      MANAGER,
      createCommand({
        label: '视觉',
        i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Vision' } } }
      })
    );
    const b = await service.create(
      MANAGER,
      createCommand({
        label: '视觉',
        i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Vision' } } }
      })
    );
    expect(a.id).not.toBe(b.id);
    const changed = await service.update(MANAGER, a.id, {
      i18n: {
        defaultLocale: 'zh-CN',
        translations: { en: { label: 'Image', description: 'Details' } }
      }
    });
    expect(changed.label).toBe('视觉');
    expect(changed.i18n?.translations.en).toEqual({ label: 'Image', description: 'Details' });
    expect(changed).not.toHaveProperty('labelKey');
    expect((await service.listByIds([a.id, a.id, b.id])).map((t) => t.id)).toEqual(
      expect.arrayContaining([a.id, b.id])
    );
    expect(await auditCount(pool)).toBe(3);
  });
  it('counts stable references after changing a tag label', async () => {
    const { pool } = await database();
    const service = makeService(pool);
    const tag = await service.create(MANAGER, createCommand({ label: '视觉' }));
    const modelId = await usageModel(pool);
    const agentId = newEntityId();
    await pool.query(
      "CREATE TABLE agent_catalog (id text PRIMARY KEY, tags text[] NOT NULL DEFAULT '{}')"
    );
    await pool.query('INSERT INTO agent_catalog(id) VALUES($1)', [agentId]);
    await pool.query("INSERT INTO asset_tag_links VALUES('model',$2,$1),('agent',$3,$1)", [
      tag.id,
      modelId,
      agentId
    ]);
    await service.update(MANAGER, tag.id, {
      i18n: { defaultLocale: 'zh-CN', translations: { en: { label: 'Vision' } } }
    });
    expect((await service.list(ACTOR, listQuery())).items[0]?.usageCount).toBe(2);
    expect(
      (
        await new SqlTagUsageReader(postgresEngine(pool, { detached: true })).usageByIds([tag.id])
      ).counts.get(tag.id)
    ).toBe(2);
  });

  it('rolls back create when the audit insert fails', async () => {
    const harness = await database();
    const failing = makeService(harness.pool, { audit: new FailingAudit() });
    await expect(failing.create(MANAGER, createCommand({ label: 'Rollback' }))).rejects.toThrow(
      'audit write failed'
    );
    expect(await tagRows(harness.pool)).toHaveLength(0);
    expect(await auditCount(harness.pool)).toBe(0);
  });

  it('keeps committed tags after the pool is closed and a new service reads them', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    const created = await service.create(
      MANAGER,
      createCommand({ label: '持久标签', type: 'feature' })
    );
    await service.update(MANAGER, created.id, { badge: 'PERSISTED' });
    // A model in the migrated production table remains referenced by tag ID
    // after the pool is replaced, independently of translated display labels.
    const modelId = await usageModel(harness.pool);
    await harness.pool.query("INSERT INTO asset_tag_links VALUES('model',$2,$1)", [
      created.id,
      modelId
    ]);
    await harness.pool.end();

    const reopened = await harness.reopen();
    const store = tagStore(reopened);
    const page = await store.list(listQuery());
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      label: '持久标签',
      badge: 'PERSISTED',
      type: 'feature',
      usageCount: 1
    });
    expect(page.usageUnavailable).toEqual(['agents']); // still no agent_catalog here
    expect(await auditCount(reopened)).toBe(2);
  });

  it('service close waits for an in-flight delayed PostgreSQL transaction to commit', async () => {
    const harness = await database();
    const real = tagStore(harness.pool);
    let releaseGate: (() => void) | undefined;
    const gated: TagsAuditWriter = {
      record: async (entry, tx) => {
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        await real.record(entry, tx); // same transaction: commits with it
      }
    };
    const service = makeService(harness.pool, { audit: gated, store: real, transactor: real });

    const inFlight = service.create(MANAGER, createCommand({ label: '延迟标签' }));
    await until(() => releaseGate !== undefined);
    expect(releaseGate).toBeDefined(); // the INSERT has run inside the open transaction

    // REAL-transaction proof: another connection cannot see the uncommitted row.
    const observer = await harness.reopen();
    const before = await observer.query<{ n: string }>('SELECT count(*) AS n FROM global_tags');
    expect(Number(before.rows[0]!.n)).toBe(0);

    service.close();
    const drained = service.drain();
    let settled = false;
    void drained.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    for (let turn = 0; turn < 10; turn += 1) await tick();
    expect(settled).toBe(false); // drain is waiting for the in-flight write

    releaseGate!();
    await drained;
    await expect(inFlight).resolves.toMatchObject({ label: '延迟标签' });
    const after = await observer.query<{ n: string }>('SELECT count(*) AS n FROM global_tags');
    expect(Number(after.rows[0]!.n)).toBe(1);
    expect(await auditCount(observer)).toBe(1); // mutation AND audit committed together
    await expect(service.listByIds(['延迟标签'])).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'tags_unavailable'
    });
  });
});
