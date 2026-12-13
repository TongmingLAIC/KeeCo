import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteTenantStore } from '../apps/api/src/storage/tenant-store.js';
import { usageTenantSummaries } from '../apps/api/src/storage/usage-statistics-store.js';
import { sqliteEngine } from '@keeco/storage';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('counts active members from relational usage rows, folding user ids into billing accounts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-tenant-summary-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    await ensureTestLocalOwner(db);
    const ledger = await openSqliteUsageStore(db);
    const store = await openSqliteTenantStore(
      db,
      usageTenantSummaries(sqliteEngine(db), { runs: async () => false })
    );
    const tenantId = newEntityId();
    await store.create(tenantId, 'Summary Workspace', newEntityId());
    const [billed, unbilled, account] = [newEntityId(), newEntityId(), newEntityId()];
    await db.query(
      'INSERT INTO billing_account_subjects(tenant_id,user_id,account_id) VALUES(?,?,?)',
      [tenantId, billed, account]
    );
    for (const [subjectUserId, accountId] of [
      [billed, null],
      [unbilled, null],
      [null, account]
    ] as const)
      await ledger.record({
        id: newEntityId(),
        tenantId,
        requestId: newEntityId(),
        subjectUserId,
        accountId,
        modelId: 'aggregation-test',
        protocol: 'openai.chat',
        status: 'succeeded',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      });
    const summary = (await store.summaries([tenantId], true)).get(tenantId);
    expect(summary).toMatchObject({ activeMembers: 2 });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
