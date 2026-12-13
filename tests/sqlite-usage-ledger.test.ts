import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { UsageOutboxFlusher, type UsageEventInput } from '@keeco/usage';
import { sqliteEngine } from '@keeco/storage/driver';
import { SqlUsageOutbox } from '@keeco/usage';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
it('retains exact receipts across restart and fences competing outbox leases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-usage-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    let ledger = await openSqliteUsageStore(db);
    let outbox = new SqlUsageOutbox(sqliteEngine(db));
    const input: UsageEventInput = {
      id: newEntityId(),
      tenantId: newEntityId(),
      requestId: newEntityId(),
      logicalRequestId: newEntityId(),
      attemptIndex: 2,
      measurements: [{ unit: 'image', quantity: '2' }],
      subjectUserId: newEntityId(),
      modelId: 'protocol-test',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
      costMicros: 9007199254740993n,
      costDecimal: '9007199254.740993000001',
      currency: 'CNY'
    };
    await outbox.enqueue(input, '2026-01-01T00:00:00.000Z');
    const first = (await outbox.claimDue(1, '2026-01-01T00:00:00.000Z', 1000))[0]!;
    expect(await outbox.claimDue(1, '2026-01-01T00:00:00.500Z', 1000)).toEqual([]);
    const second = (await outbox.claimDue(1, '2026-01-01T00:00:01.000Z', 1000))[0]!;
    expect(second.leaseToken).not.toBe(first.leaseToken);
    await outbox.markDelivered(first.id, first.leaseToken);
    expect(await outbox.pendingCount()).toBe(1);
    await outbox.markFailed(
      second.id,
      1,
      'record_failed',
      '2026-01-01T00:00:02.000Z',
      second.leaseToken
    );
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    ledger = await openSqliteUsageStore(db);
    outbox = new SqlUsageOutbox(sqliteEngine(db));
    const flusher = new UsageOutboxFlusher(
      outbox,
      ledger,
      {},
      () => new Date('2026-01-01T00:00:03Z')
    );
    expect(await flusher.flushOnce()).toBe(1);
    await flusher.close();
    expect(await outbox.pendingCount()).toBe(0);
    expect((await ledger.list(input.tenantId))[0]).toMatchObject({
      costMicros: input.costMicros,
      costDecimal: input.costDecimal,
      usage: input.usage,
      logicalRequestId: input.logicalRequestId,
      attemptIndex: input.attemptIndex,
      measurements: input.measurements
    });
    expect(await ledger.record({ ...input, id: newEntityId(), costMicros: 1n })).toEqual({
      outcome: 'duplicate'
    });
    expect((await ledger.totals(input.tenantId)).requests).toBe(1);
    expect(await ledger.list(newEntityId())).toEqual([]);
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('moves legacy JSON receipts into columns in place and reopens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-usage-sqlite-legacy-'));
  const path = join(directory, 'db.sqlite');
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(path);
    await db.migrate('usage-ledger', 1, [
      {
        sql: `CREATE TABLE usage_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,request_id TEXT NOT NULL,created_at TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),UNIQUE(tenant_id,request_id))`
      },
      { sql: 'CREATE INDEX usage_events_tenant_time ON usage_events(tenant_id,created_at,seq)' },
      {
        sql: `CREATE TABLE usage_outbox(id TEXT PRIMARY KEY,event TEXT NOT NULL CHECK(json_valid(event)),attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,next_attempt_at TEXT NOT NULL,created_at TEXT NOT NULL,lease_token TEXT)`
      },
      { sql: 'CREATE INDEX usage_outbox_due ON usage_outbox(next_attempt_at,id)' }
    ]);
    const tenantId = newEntityId();
    const settled = {
      id: newEntityId(),
      tenantId,
      requestId: newEntityId(),
      logicalRequestId: newEntityId(),
      attemptIndex: 2,
      measurements: [{ unit: 'image', quantity: '2' }],
      subjectUserId: newEntityId(),
      accountId: newEntityId(),
      fundingSource: { kind: 'enterprise', ownerId: tenantId },
      billingMode: 'platform',
      modelCatalogId: newEntityId(),
      modelId: 'legacy-model',
      providerId: 'provider',
      protocol: 'openai.chat',
      status: 'succeeded',
      errorCode: null,
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7, cacheReadTokens: 2 },
      costMicros: '9007199254740993',
      costDecimal: '9007199254.740993000001',
      currency: 'CNY'
    };
    const microsOnly = {
      id: newEntityId(),
      tenantId,
      requestId: newEntityId(),
      modelId: 'legacy-model',
      protocol: 'openai.chat',
      status: 'failed',
      usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 },
      costMicros: '-1500000',
      currency: 'USD'
    };
    for (const [record, at] of [
      [settled, '2026-01-01T00:00:00.000Z'],
      [microsOnly, '2026-01-01T00:00:01.000Z']
    ] as const)
      await db.query(
        'INSERT INTO usage_events(id,tenant_id,request_id,created_at,record) VALUES(?,?,?,?,?)',
        [record.id, tenantId, record.requestId, at, JSON.stringify(record)]
      );
    await db.close();
    for (const _open of ['migrated', 'reopened']) {
      db = await SqliteDatabase.open(path);
      const ledger = await openSqliteUsageStore(db);
      expect(await ledger.list(tenantId)).toEqual([
        {
          ...settled,
          routeId: null,
          costMicros: 9007199254740993n,
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          ...microsOnly,
          logicalRequestId: null,
          attemptIndex: null,
          subjectUserId: null,
          accountId: null,
          fundingSource: null,
          billingMode: 'legacy',
          modelCatalogId: null,
          routeId: null,
          providerId: null,
          errorCode: null,
          costMicros: -1500000n,
          costDecimal: '-1.500000000000',
          createdAt: '2026-01-01T00:00:01.000Z'
        }
      ]);
      await db.close();
      db = undefined;
    }
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
