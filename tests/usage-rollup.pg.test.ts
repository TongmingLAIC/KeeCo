import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { AccountParticipationService, SqlIdentityStore } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { SqlUsageStore, rebuildUsageRollups, usageRollupRow } from '@keeco/usage';
import { readModelUsageHistory } from '../apps/api/src/storage/model-usage-history.js';
import { usageRollupRows } from '../apps/api/src/storage/usage-statistics-store.js';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

describePg('usage rollup (isolated PostgreSQL)', () => {
  it('keeps the rollup equal to a rebuild for writers that do and do not maintain it', async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database required');
    const pool = await openMigratedTestPool(config.database, cleanup);
    const engine = postgresEngine(pool, { detached: true });
    const tenantId = newEntityId();
    const userId = newEntityId();
    await new SqlIdentityStore(engine).createUser({
      id: userId,
      tenantId,
      email: 'member@example.test',
      displayName: 'Member',
      roles: [],
      passwordHash: '!'
    });
    const accountId = await new AccountParticipationService(pool).accountOfUser(userId);
    if (!accountId) throw new Error('Expected a linked member account');
    const [settledRequest, completedRequest, removed] = [
      newEntityId(),
      newEntityId(),
      newEntityId()
    ];
    // Writers that predate the rollup name no rollup_revision; the triggers move their rows.
    for (const [requestId, cost, currency, detail, latency] of [
      [settledRequest, '2', 'CNY', '{"cacheReadTokens":3}', 120],
      [completedRequest, null, null, '{}', null],
      [removed, '1', 'USD', '{"implicitCacheHitTokens":1}', 9000],
      [newEntityId(), '0.5', 'EUR', '{}', 7]
    ] as const)
      await pool.query(
        `INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,
           prompt_tokens,completion_tokens,total_tokens,cost_decimal,currency,usage_detail,legacy_latency_ms,
           legacy_agent_id,created_at,account_id,funding_kind,funding_owner_id)
         VALUES($1,$2,$3,$4,$10,'anthropic.messages','succeeded',3,4,7,$5,$6,$7,$8,'agent-a',
           '2026-12-01T10:15:00Z',$9,'enterprise',$2)`,
        [
          newEntityId(),
          tenantId,
          requestId,
          userId,
          cost,
          currency,
          detail,
          latency,
          accountId,
          requestId === removed ? 'removed' : 'model-a'
        ]
      );
    await pool.query(
      `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,
         estimated_tokens,estimated_cost,actual_tokens,actual_cost,created_at,updated_at,dispatch_state,
         reconciliation_state,reconciliation_attempts,reconciliation_next_at,account_id,funding_kind,funding_owner_id)
       VALUES($1,$2,$3,$4,'reserved','CNY',1,0,0,NULL,NULL,now(),now(),'dispatched','pending',0,now(),$5,'enterprise',$2)`,
      [newEntityId(), tenantId, userId, settledRequest, accountId]
    );
    await pool.query(
      "UPDATE monthly_quota_reservations SET state='settled',actual_tokens=7,actual_cost=1.75 WHERE request_id=$1",
      [settledRequest]
    );
    await pool.query(
      "UPDATE usage_events SET cost_decimal=3,currency='CNY',status='failed' WHERE request_id=$1",
      [completedRequest]
    );
    await pool.query('DELETE FROM usage_events WHERE request_id=$1', [removed]);
    await new SqlUsageStore(engine, { reservations: true }).record({
      id: newEntityId(),
      tenantId,
      requestId: newEntityId(),
      subjectUserId: userId,
      accountId,
      fundingSource: { kind: 'enterprise', ownerId: tenantId },
      modelId: 'model-b',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cacheReadTokens: 1 },
      costDecimal: '0.000000000001',
      currency: 'CNY'
    });
    const stored = async () =>
      (await engine.query('SELECT * FROM usage_rollups ORDER BY id')).rows.map(usageRollupRow);
    for (const row of await stored()) {
      if (row.counts.request_count !== 0) continue;
      expect(Object.values(row.counts).every((value) => value === 0)).toBe(true);
      expect(Object.values(row.amounts).every((value) => value === 0n)).toBe(true);
    }
    const maintained = await usageRollupRows(engine, {
      tenantIds: [tenantId],
      from: '2000-01-01T00:00:00Z',
      to: '2100-01-01T00:00:00Z'
    });
    expect(maintained.reduce((sum, row) => sum + row.counts.request_count, 0)).toBe(4);
    expect(
      maintained.find((row) => row.amounts.reserved_cost === 1_750_000_000_000n)?.dimensions
    ).toMatchObject({ account_id: accountId, subject_user_id: userId, model_id: 'model-a' });
    const history = await readModelUsageHistory(
      engine,
      {
        labels: async () => new Map(),
        traces: async () => new Map()
      },
      tenantId,
      { accountId },
      {}
    );
    expect(history.models.map((model) => model.value)).toEqual(['model-a', 'model-b']);
    await engine.transact((tx) => rebuildUsageRollups(tx, true));
    expect(await stored()).toEqual(maintained);
  });
});
