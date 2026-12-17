import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { SqlUsageStore, rebuildUsageRollups } from '@keeco/usage';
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
    const [ownerId, accountId] = [newEntityId(), newEntityId()];
    // A reservation binds to a billed member: the link trigger captures the subject.
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Rollup','organization')",
      [tenantId]
    );
    await pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'rollup@example.test','Rollup','active','[]','!',now(),now())",
      [ownerId, tenantId]
    );
    await pool.query(
      "INSERT INTO identity_accounts(id,authentication_mode,owner_user_id) VALUES($1,'account',$2)",
      [accountId, ownerId]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [ownerId, accountId, tenantId]
    );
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
           legacy_agent_id,created_at)
         VALUES($1,$2,$3,$4,'model-a','anthropic.messages','succeeded',3,4,7,$5,$6,$7,$8,'agent-a',
           '2026-12-01T10:15:00Z')`,
        [newEntityId(), tenantId, requestId, newEntityId(), cost, currency, detail, latency]
      );
    await pool.query(
      `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,
         estimated_tokens,estimated_cost,actual_tokens,actual_cost,created_at,updated_at,dispatch_state,
         account_id,funding_kind,funding_owner_id,
         reconciliation_state,reconciliation_attempts,reconciliation_next_at)
       VALUES($1,$2,$3,$4,'reserved','CNY',1,0,0,NULL,NULL,now(),now(),'dispatched',$5,'enterprise',$2,'pending',0,now())`,
      [newEntityId(), tenantId, ownerId, settledRequest, accountId]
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
      subjectUserId: newEntityId(),
      modelId: 'model-b',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cacheReadTokens: 1 },
      costDecimal: '0.000000000001',
      currency: 'CNY'
    });
    const stored = async () =>
      (await pool.query('SELECT * FROM usage_rollups ORDER BY id')).rows.map((row) => ({
        ...row,
        last_at: row.last_at?.toISOString() ?? null
      }));
    const maintained = await stored();
    expect(maintained.reduce((sum, row) => sum + Number(row.request_count), 0)).toBe(4);
    await engine.transact((tx) => rebuildUsageRollups(tx, true));
    expect(await stored()).toEqual(maintained);
  });
});
