import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { usageRollupSchemaSql } from './helpers/usage-rollup-schema.js';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService } from '../packages/usage/src/monthly-budget.js';
// @ts-expect-error maintenance module is shared verbatim with the production operator script
import { refundModelRetryIncident } from '../scripts/maintenance/model-retry-incident-refund.mjs';
const url = process.env.KEECO_INCIDENT_TEST_URL;
describe.skipIf(!url)('model retry incident safety (disposable PostgreSQL)', () => {
  const schema = `model_retry_incident_${randomBytes(8).toString('hex')}`;
  let pool: Pool;
  const tenant = newEntityId(),
    user = newEntityId(),
    session = newEntityId(),
    source = newEntityId();
  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 5, options: `-c search_path=${schema}` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE highlight_discovery_jobs(stream text,source_id text,event_key text,session_id text,payload jsonb DEFAULT '{}',status text DEFAULT 'pending',attempts int DEFAULT 0,next_attempt_at timestamptz DEFAULT now(),error_code text,redacted boolean DEFAULT false,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),PRIMARY KEY(stream,source_id,event_key));
 CREATE TABLE highlight_discovery_preferences(session_id text PRIMARY KEY,enabled boolean,updated_at timestamptz DEFAULT now());
 CREATE TABLE agent_run_tool_approvals(run_id text,call_id text,arguments_digest text,expires_at timestamptz,status text,tool_name text,decided_by text);
 CREATE TABLE agent_runs(id text,session_id text);
 CREATE TABLE sessions(id text,tenant_id text,lifecycle text);
 CREATE TABLE session_items(id text,payload jsonb);
 CREATE TABLE usage_events(id text PRIMARY KEY,tenant_id text,request_id text,subject_user_id text,legacy_quota_exempt boolean,cost_decimal numeric,total_tokens bigint,status text,model_catalog_id text,currency text);
 CREATE TABLE request_traces(tenant_id text,request_id text,request_snapshot jsonb);
 CREATE TABLE monthly_quotas(id text PRIMARY KEY,used_tokens bigint,used_cost numeric(38,12),reserved_tokens bigint,reserved_cost numeric(38,12),updated_at timestamptz);
 CREATE TABLE monthly_quota_reservations(id text PRIMARY KEY,tenant_id text,user_id text,request_id text,state text,currency text,actual_tokens bigint,actual_cost numeric(38,12),estimated_tokens bigint,estimated_cost numeric(38,12),exchange_rate numeric(38,12),pricing_snapshot jsonb,model_catalog_id text,account_id text,funding_kind text,funding_owner_id text,dispatch_state text DEFAULT 'untracked',reconciliation_state text,reconciliation_attempts integer DEFAULT 0,reconciliation_next_at timestamptz,reconciled_at timestamptz,reconciliation_error text,rollup_revision bigint DEFAULT 0,updated_at timestamptz);
 CREATE TABLE monthly_quota_reservation_subjects(reservation_id text,quota_id text);
 CREATE TABLE ops_audit_trail(id text PRIMARY KEY,action text,resource_id text,note text);`);
    await pool.query(usageRollupSchemaSql);
  });
  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  });
  beforeEach(async () => {
    await pool.query(
      'TRUNCATE highlight_discovery_jobs,highlight_discovery_preferences,sessions,session_items,usage_events,request_traces,monthly_quotas,monthly_quota_reservations,monthly_quota_reservation_subjects,ops_audit_trail'
    );
    await pool.query("INSERT INTO sessions VALUES($1,$2,'open');", [session, tenant]);
    await pool.query("INSERT INTO session_items VALUES($1,'{}')", [source]);
  });
  async function seed(state = 'settled') {
    const base = `attempt:${newEntityId()}`,
      request = `${base}:recovery:1`,
      r = newEntityId(),
      q = newEntityId();
    await pool.query(
      "INSERT INTO usage_events (id,tenant_id,request_id,subject_user_id,legacy_quota_exempt,cost_decimal,total_tokens,status) VALUES($1,$2,$3,$4,false,12,100,'failed')",
      [newEntityId(), tenant, request, user]
    );
    await pool.query(
      'INSERT INTO request_traces VALUES($1,$2,\'{"contextPack":{"inputDigest":"sha256:proof"}}\')',
      [tenant, request]
    );
    await pool.query('INSERT INTO request_traces VALUES($1,$2,$3)', [
      tenant,
      base,
      JSON.stringify({ contextPack: { inputDigest: 'sha256:proof' } })
    ]);
    await pool.query('INSERT INTO monthly_quotas VALUES($1,100,12,50,3,now())', [q]);
    await pool.query(
      'INSERT INTO monthly_quota_reservations(id,tenant_id,request_id,state,actual_tokens,actual_cost,estimated_tokens,estimated_cost,exchange_rate) VALUES($1,$2,$3,$4,$5,$6,50,3,1)',
      [
        r,
        tenant,
        request,
        state,
        state === 'settled' ? '100' : null,
        state === 'settled' ? '12' : null
      ]
    );
    await pool.query('INSERT INTO monthly_quota_reservation_subjects VALUES($1,$2)', [r, q]);
    return {
      request,
      r,
      q,
      entry: {
        requestId: request,
        userId: user,
        digest: 'sha256:proof',
        reason: 'repeated background failure'
      }
    };
  }
  async function refund(entries: unknown[]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await refundModelRetryIncident(client, {
        tenantId: tenant,
        entries,
        auditId: newEntityId()
      });
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  it('rejects successful retry and base input mismatch before changing quota', async () => {
    const s = await seed();
    await pool.query("UPDATE usage_events SET status='succeeded'");
    await expect(refund([s.entry])).rejects.toThrow('successful or unfinished');
    await pool.query("UPDATE usage_events SET status='failed'");
    await pool.query(
      "UPDATE request_traces SET request_snapshot='{}' WHERE request_id NOT LIKE '%:recovery:%'"
    );
    await expect(refund([s.entry])).rejects.toThrow('input mismatch');
    expect(
      (await pool.query('SELECT used_cost,reserved_cost FROM monthly_quotas')).rows[0]
    ).toEqual({ used_cost: '12.000000000000', reserved_cost: '3.000000000000' });
  });
  it('refunds exactly once, preserves supplier receipts, and rolls back mismatched evidence', async () => {
    const s = await seed();
    await expect(refund([{ ...s.entry, digest: 'wrong' }])).rejects.toThrow();
    expect((await pool.query('SELECT used_cost FROM monthly_quotas')).rows[0].used_cost).toBe(
      '12.000000000000'
    );
    await refund([s.entry]);
    const again = await refund([s.entry]);
    expect(again.refundedRequests).toHaveLength(0);
    expect((await pool.query('SELECT used_cost FROM monthly_quotas')).rows[0].used_cost).toBe(
      '0.000000000000'
    );
    expect(
      (await pool.query('SELECT actual_cost FROM monthly_quota_reservations')).rows[0].actual_cost
    ).toBe('12.000000000000');
    expect((await pool.query('SELECT count(*) FROM ops_audit_trail')).rows[0].count).toBe('1');
  });
  it('rolls back an earlier refund when a later request fails validation', async () => {
    const a = await seed();
    const b = await seed();
    await expect(refund([a.entry, { ...b.entry, digest: 'wrong' }])).rejects.toThrow();
    expect(
      (await pool.query('SELECT count(*) FROM usage_events WHERE legacy_quota_exempt')).rows[0]
        .count
    ).toBe('0');
    expect(
      (await pool.query('SELECT sum(used_cost) AS cost FROM monthly_quotas')).rows[0].cost
    ).toBe('24.000000000000');
    expect((await pool.query('SELECT count(*) FROM ops_audit_trail')).rows[0].count).toBe('0');
  });
  it('late receipts remain recorded without charging waived calls or releasing holds twice', async () => {
    const s = await seed('uncertain');
    await refund([s.entry]);
    const service = new MonthlyBudgetService(pool);
    await service.ledger.transaction(tenant, async (tx) => {
      await service.settleInTransaction(tx, tenant, s.r, { tokens: 200n, cost: '20' });
      await service.settleInTransaction(tx, tenant, s.r, { tokens: 200n, cost: '20' });
    });
    expect(
      (await pool.query('SELECT used_cost,reserved_cost FROM monthly_quotas')).rows[0]
    ).toEqual({ used_cost: '12.000000000000', reserved_cost: '0.000000000000' });
    expect(
      (await pool.query('SELECT actual_cost,state FROM monthly_quota_reservations')).rows[0]
    ).toEqual({ actual_cost: '20.000000000000', state: 'settled' });
  });
});
