import { deferred } from './helpers/resource-deferred.js';
import { resolve } from 'node:path';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, InMemoryObjectStore, postgresEngine } from '@keeco/storage';
import {
  TraceStore,
  archiveDueTraceTenants,
  archiveDueTraces,
  decodeTraceArchive,
  encodeTraceArchive
} from '@keeco/traces';
import { newEntityId } from '@keeco/ids';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

let pool: ReturnType<typeof createPool>,
  admin: ReturnType<typeof createPool>,
  other: ReturnType<typeof createPool>,
  schema: string;
beforeAll(async () => {
  const config = await loadConfig(
    process.env.KEECO_TEST_DATABASE_CONFIG ?? resolve('.local/test-database.yaml')
  );
  if (!config.database) throw new Error('Dedicated test database required');
  schema = 'trace_resource_' + newEntityId().replaceAll('-', '');
  admin = createPool({ ...config.database, maxConnections: 1 }, () => {});
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = createPool({ ...config.database, schema, maxConnections: 1 }, () => {});
  other = createPool({ ...config.database, schema, maxConnections: 1 }, () => {});
  await migrateTestSchema(pool, schema);
});
afterAll(async () => {
  await pool?.end();
  await other?.end();
  if (admin) {
    try {
      await dropTestSchema(admin, schema);
    } finally {
      await admin.end();
    }
  }
});
const insert = async (tenantId: string) => {
  const id = newEntityId();
  await pool.query(
    `INSERT INTO request_traces(request_id,tenant_id,user_id,status,total_tokens,completed_at)
    VALUES($1,$2,$3,'succeeded',10,now()-interval '30 days')`,
    [id, tenantId, newEntityId()]
  );
  return id;
};
it('scheduled entry applies all due tenants, with pool size one and readable cold copies', async () => {
  const store = new InMemoryObjectStore();
  const tenants = [newEntityId(), newEntityId()];
  for (const tenant of tenants) await insert(tenant);
  const reports: unknown[] = [],
    errors: unknown[] = [];
  await archiveDueTraceTenants(
    { pool, store, hotRetentionDays: 7 },
    (r) => reports.push(r),
    (e) => errors.push(e)
  );
  expect(errors).toEqual([]);
  expect(reports).toHaveLength(2);
  const ledger = await pool.query('SELECT * FROM trace_archive_ledger WHERE tenant_id=ANY($1)', [
    tenants
  ]);
  expect(ledger.rows).toHaveLength(2);
  for (const row of ledger.rows) {
    const bytes = await store.get(row.archive_key);
    expect(decodeTraceArchive<{ request_id: string }>(bytes!).request_id).toBe(row.request_id);
  }
  expect(
    (await pool.query('SELECT * FROM request_traces WHERE tenant_id=ANY($1)', [tenants])).rows
  ).toEqual([]);
});
it('coordinates automatic/manual workers and never deletes a row changed during object upload', async () => {
  const tenantId = newEntityId(),
    id = await insert(tenantId),
    store = new InMemoryObjectStore();
  const original = store.put.bind(store),
    entered = deferred<void>(),
    finish = deferred<void>();
  store.put = async (...args) => {
    entered.resolve();
    await finish.promise;
    return original(...args);
  };
  const first = archiveDueTraces({ pool, store, tenantId, hotRetentionDays: 7 }, { apply: true });
  await entered.promise;
  expect(
    (await archiveDueTraces({ pool: other, store, tenantId, hotRetentionDays: 7 }, { apply: true }))
      .uploaded
  ).toBe(0);
  await other.query('UPDATE request_traces SET total_tokens=20 WHERE request_id=$1', [id]);
  finish.resolve();
  expect((await first).deleted).toBe(0);
  store.put = original;
  expect(
    (await archiveDueTraces({ pool, store, tenantId, hotRetentionDays: 7 }, { apply: true }))
      .deleted
  ).toBe(1);
  expect(
    (await pool.query('SELECT total_tokens FROM trace_archive_ledger WHERE request_id=$1', [id]))
      .rows[0]?.total_tokens
  ).toBe(20);
});

it.each(['missing', 'corrupt'] as const)(
  'preserves the hot batch when an acknowledged cold object is %s and retries it',
  async (fault) => {
    const tenantId = newEntityId();
    const ids = [await insert(tenantId), await insert(tenantId)];
    const store = new InMemoryObjectStore();
    const put = store.put.bind(store);
    let uploads = 0;
    store.put = async (key, body) => {
      if (++uploads === 1) return put(key, body);
      if (fault === 'corrupt') await put(key, Buffer.alloc(body.length));
    };
    const apply = () =>
      archiveDueTraces({ pool, store, tenantId, hotRetentionDays: 7 }, { apply: true });
    await expect(apply()).rejects.toThrow('trace_archive_' + fault);
    expect(uploads).toBe(2);
    const hot = await pool.query('SELECT request_id FROM request_traces WHERE tenant_id=$1', [
      tenantId
    ]);
    expect(hot.rows.map((row) => row.request_id).sort()).toEqual([...ids].sort());
    expect(
      (
        await pool.query('SELECT request_id FROM trace_archive_ledger WHERE tenant_id=$1', [
          tenantId
        ])
      ).rows
    ).toEqual([]);

    store.put = put;
    expect(await apply()).toMatchObject({ deleted: 2, ledgerRows: 2, reconciled: true });
    const traces = new TraceStore(postgresEngine(pool, { detached: true }));
    for (const id of ids) {
      const detail = await traces.getTrace(store, tenantId, id);
      expect(detail).toMatchObject({ requestId: id, archived: true, totalTokens: 10 });
    }
  }
);

it.each(['COMMIT', 'ROLLBACK'] as const)(
  'keeps the correct hot trace when a concurrent legacy claim ends with %s',
  async (finish) => {
    const tenantId = newEntityId();
    const id = await insert(tenantId);
    const sibling = await insert(tenantId);
    const store = new InMemoryObjectStore();
    // A zero-token collision cannot be detected by comparing batch token sums.
    const hot = (
      await pool.query('UPDATE request_traces SET total_tokens=0 WHERE request_id=$1 RETURNING *', [
        id
      ])
    ).rows[0]!;
    const legacy = encodeTraceArchive({ ...hot, status: 'failed' });
    const key = 'legacy/' + id;
    await store.put(key, legacy.body);

    const writer = await other.connect();
    const apply = () =>
      archiveDueTraces({ pool, store, tenantId, hotRetentionDays: 7 }, { apply: true });
    let running: ReturnType<typeof apply> | undefined;
    try {
      await writer.query('BEGIN');
      await writer.query(
        `INSERT INTO trace_archive_ledger(tenant_id,request_id,archive_key,sha256,bytes,source,user_id,status,total_tokens,created_at)
       VALUES ($1,$2,$3,$4,$5,'legacy',$6,'failed',0,now())`,
        [tenantId, id, key, legacy.sha256, legacy.bytes, hot.user_id]
      );
      running = apply();
      await expect
        .poll(
          async () =>
            (
              await writer.query(
                'SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting'
              )
            ).rows[0].waiting,
          { timeout: 10_000 }
        )
        .toBe(true);
      await writer.query(finish);
      const report = await running;
      const lookup = new TraceStore(postgresEngine(pool, { detached: true }));
      const legacyCommitted = finish === 'COMMIT';
      expect(await lookup.getTrace(store, tenantId, id)).toMatchObject({
        status: 'succeeded',
        archived: !legacyCommitted
      });
      expect(await lookup.getTrace(store, tenantId, sibling)).toMatchObject({
        status: 'succeeded',
        archived: true
      });
      const moved = legacyCommitted ? 1 : 2;
      expect(report).toMatchObject({
        scanned: 2,
        ledgerRows: moved,
        deleted: moved,
        reconciled: !legacyCommitted
      });
      const ledger = (
        await pool.query(
          'SELECT source,archive_key FROM trace_archive_ledger WHERE tenant_id=$1 AND request_id=$2',
          [tenantId, id]
        )
      ).rows[0];
      expect(ledger).toMatchObject(
        legacyCommitted ? { source: 'legacy', archive_key: key } : { source: 'hot' }
      );
      expect(await apply()).toMatchObject({ scanned: 0, uploaded: 0, deleted: 0 });
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await running;
    }
  }
);
