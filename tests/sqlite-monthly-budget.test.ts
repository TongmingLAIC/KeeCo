import { UsageMeter, MonthlyQuotaReconciler, SqlMonthlyReconciliation } from '@keeco/usage';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { seedLegacyLocalAccount } from './helpers/local-owner.js';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';

async function openBudgetThrough(db: SqliteDatabase, through: number) {
  const migrate = db.migrate.bind(db);
  const step = vi.spyOn(db, 'migrate').mockImplementation(async (domain, version, ...args) => {
    if (domain !== 'monthly-budget' || version <= through) await migrate(domain, version, ...args);
  });
  try {
    await openSqliteMonthlyBudget(db);
  } finally {
    step.mockRestore();
  }
}

async function setTenantLimits(
  db: SqliteDatabase,
  tenantId: string,
  limits: { tokens: number; cost: string; memberTokens: number; memberCost: string }
) {
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO tenant_quotas(tenant_id,max_users,max_instances,max_running_instances,billing_cycle_day,
      monthly_token_limit,monthly_cost_limit_cents,monthly_cost_limit,member_monthly_token_limit,
      member_monthly_cost_limit_cents,member_monthly_cost_limit,created_at,updated_at)
     VALUES (?,0,0,0,1,?,0,?,?,0,?,?,?)`,
    [tenantId, limits.tokens, limits.cost, limits.memberTokens, limits.memberCost, now, now]
  );
}

it('requires exactly one live membership and rechecks its ID or exact link instant before billing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-binding-'));
  const db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
  try {
    const accountId = await seedLegacyLocalAccount(db);
    const { storage } = await openSqliteMonthlyBudget(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenant = String(member['tenant_id']);
    const user = String(member['user_id']);
    const attribution = (change?: string) =>
      storage.transaction(tenant, (tx) =>
        storage.attribution(
          {
            ...tx,
            async guard(statements) {
              if (change) await tx.query(change, [user]);
              return tx.guard(statements);
            }
          },
          tenant,
          user
        )
      );
    const unavailable = { code: 'billing_subject_unavailable' };
    const removeId = 'UPDATE identity_account_memberships SET id=NULL WHERE user_id=?';
    await expect(attribution(removeId)).rejects.toMatchObject(unavailable);
    await db.query(removeId, [user]);
    expect(await attribution()).toMatchObject({ accountId });
    await expect(
      attribution("UPDATE identity_account_memberships SET linked_at_epoch='0' WHERE user_id=?")
    ).rejects.toMatchObject(unavailable);
    await db.query('UPDATE identity_account_memberships SET linked_at_epoch=NULL WHERE user_id=?', [
      user
    ]);
    await expect(attribution()).rejects.toMatchObject(unavailable);
    await db.query('UPDATE identity_account_memberships SET id=? WHERE user_id=?', [
      newEntityId(),
      user
    ]);
    expect(await attribution()).toMatchObject({ accountId });
    const other = newEntityId();
    await db.query("INSERT INTO identity_accounts(id,created_at) VALUES(?,'2026-11-01')", [other]);
    await db.query(
      "INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,created_at) VALUES(?,?,?,?,'2026-11-01')",
      [newEntityId(), user, other, tenant]
    );
    await expect(attribution()).rejects.toMatchObject(unavailable);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('enforces the shared monthly budget engine atomically and preserves unknown holds on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    const now = () => new Date('2026-11-11T08:00:00Z');
    let { service } = await openSqliteMonthlyBudget(db, now);
    await setTenantLimits(db, tenantId, {
      tokens: 150,
      cost: '1.000000000000',
      memberTokens: 120,
      memberCost: '0.800000000000'
    });
    const input = {
      tenantId,
      userId,
      requestId: newEntityId(),
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' }
    };
    const results = await Promise.allSettled([
      service.reserve(input),
      service.reserve({ ...input, requestId: newEntityId() })
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')[0]).toMatchObject({
      reason: { code: 'monthly_quota_exceeded' }
    });
    const reserved = results.find((r) => r.status === 'fulfilled')!;
    if (reserved.status !== 'fulfilled') throw Error('reservation required');
    expect(await service.userView(tenantId, userId)).toMatchObject({
      accountId,
      tokenLimit: 120,
      usedTokens: 0,
      reservedTokens: '100',
      reservedCost: '0.500000000000'
    });
    await service.settle(tenantId, reserved.value.id, null);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    ({ service } = await openSqliteMonthlyBudget(db, now));
    expect(await service.userView(tenantId, userId)).toMatchObject({ reservedTokens: '100' });
    await service.settle(tenantId, reserved.value.id, { tokens: 60n, cost: '0.123456789123' });
    await service.settle(tenantId, reserved.value.id, { tokens: 60n, cost: '0.123456789123' });
    expect(await service.userView(tenantId, userId)).toMatchObject({
      usedTokens: 60,
      usedCost: '0.123456789123',
      reservedTokens: '0',
      reservedCost: '0.000000000000'
    });
    await expect(
      service.settle(tenantId, reserved.value.id, { tokens: 61n, cost: '0.123456789123' })
    ).rejects.toMatchObject({ code: 'billing_receipt_conflict' });
    await expect(
      service.reserve({ ...input, requestId: newEntityId(), accountId: newEntityId() })
    ).rejects.toMatchObject({ code: 'billing_account_attribution_conflict' });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('commits corrected receipts and quota together, rejects reassignment and recovers durable receipts after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-receipt-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    let budget = await openSqliteMonthlyBudget(db),
      ledger = await openSqliteUsageStore(db, budget);
    await setTenantLimits(db, tenantId, {
      tokens: 1000,
      cost: '10.000000000000',
      memberTokens: 1000,
      memberCost: '10.000000000000'
    });
    const event = {
      id: newEntityId(),
      tenantId,
      requestId: newEntityId(),
      subjectUserId: userId,
      modelId: 'receipt-contract',
      protocol: 'openai.chat',
      status: 'succeeded' as const,
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 }
    };
    await budget.service.reserve({
      tenantId,
      userId,
      requestId: event.requestId,
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' },
      reconciliation: { event, providerTenantId: tenantId, upstreamModel: event.modelId }
    });
    await ledger.record({ ...event, costMicros: null, costDecimal: null, currency: 'CNY' });
    expect(await budget.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '100',
      usedTokens: 0
    });
    await expect(
      ledger.record({
        ...event,
        subjectUserId: newEntityId(),
        costMicros: 100n,
        costDecimal: '0.1',
        currency: 'CNY'
      })
    ).rejects.toMatchObject({ code: 'billing_receipt_identity_conflict' });
    expect((await ledger.list(tenantId))[0]?.costDecimal).toBeNull();
    await ledger.record({
      ...event,
      costMicros: 100n,
      costDecimal: '0.123456789123',
      currency: 'CNY'
    });
    expect(await budget.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '0',
      usedTokens: 10,
      usedCost: '0.123456789123'
    });
    expect(
      await ledger.record({
        ...event,
        id: newEntityId(),
        costMicros: 100n,
        costDecimal: '0.123456789123',
        currency: 'CNY'
      })
    ).toEqual({ outcome: 'duplicate' });
    await expect(
      ledger.record({ ...event, costMicros: 100n, costDecimal: '0.2', currency: 'CNY' })
    ).rejects.toMatchObject({ code: 'billing_receipt_conflict' });
    const recoveryEvent = { ...event, id: newEntityId(), requestId: newEntityId() };
    await budget.service.reserve({
      tenantId,
      userId,
      requestId: recoveryEvent.requestId,
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' },
      reconciliation: {
        event: recoveryEvent,
        providerTenantId: tenantId,
        upstreamModel: event.modelId
      }
    });
    let recovery = new SqlMonthlyReconciliation(budget.storage.engine);
    await recovery.markDispatched(tenantId, recoveryEvent.requestId);
    await recovery.saveReceipt(recoveryEvent);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    budget = await openSqliteMonthlyBudget(db);
    ledger = await openSqliteUsageStore(db, budget);
    recovery = new SqlMonthlyReconciliation(budget.storage.engine);
    const claim = (await recovery.claim())[0]!;
    expect(claim.request_id).toBe(recoveryEvent.requestId);
    expect(await recovery.claim()).toEqual([]);
    expect(await recovery.finish(claim.id, newEntityId(), 'manual', 'stale', 1)).toBeUndefined();
    // Expire the claimed lease to simulate a worker crash before receipt delivery.
    await db.query(
      'UPDATE monthly_quota_reservations SET reconciliation_lease_until=? WHERE tenant_id=? AND request_id=?',
      ['2000-01-01T00:00:00.000Z', tenantId, recoveryEvent.requestId]
    );
    const meter = new UsageMeter(ledger, { pricingFor: async () => null }, budget.service);
    const reconciler = new MonthlyQuotaReconciler(recovery, budget.service, meter);
    await reconciler.flushOnce();
    await reconciler.close();
    expect(
      (await ledger.list(tenantId)).find((row) => row.requestId === recoveryEvent.requestId)
    ).toMatchObject({ usage: { totalTokens: 10 }, costDecimal: '0.010000000000' });
    expect(await budget.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '0',
      usedTokens: 20,
      usedCost: '0.133456789123'
    });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['before opening', 'during migration'])(
  'preserves conflicting attributions introduced %s and retries without merging accounts',
  async (when) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-attribution-'));
    const file = join(directory, 'db.sqlite');
    let db = await SqliteDatabase.open(file);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const subjects = async () =>
      (
        await db.query(
          'SELECT tenant_id,user_id,account_id FROM billing_account_subjects ORDER BY tenant_id,user_id'
        )
      ).rows;
    const version = async () =>
      (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='monthly-budget'"))
        .rows[0]?.['version'];
    try {
      const accountId = await seedLegacyLocalAccount(db);
      await openBudgetThrough(db, 5);
      const owner = (await subjects())[0]!;
      const tenantId = String(owner['tenant_id']);
      const userId = String(owner['user_id']);
      await setTenantLimits(db, tenantId, {
        tokens: 100,
        cost: '1.000000000000',
        memberTokens: 100,
        memberCost: '1.000000000000'
      });
      const otherTenant = newEntityId();
      const insert =
        'INSERT INTO billing_account_subjects(tenant_id,user_id,account_id) VALUES(?,?,?)';
      const conflict = { tenant_id: otherTenant, user_id: userId, account_id: newEntityId() };
      const addConflict = () => db.query(insert, [otherTenant, userId, conflict.account_id]);
      if (when === 'before opening') await addConflict();
      await db.close();
      db = await SqliteDatabase.open(file);
      const migrate = db.migrate.bind(db);
      const step = vi.spyOn(db, 'migrate').mockImplementation(async (domain, version, ...args) => {
        if (domain === 'monthly-budget' && version === 6 && when === 'during migration')
          await addConflict();
        await migrate(domain, version, ...args);
      });
      const { service } = await openSqliteMonthlyBudget(db);
      step.mockRestore();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('billing_account_subject_conflict')
      );
      expect(await version()).toBe(5);
      expect(await subjects()).toHaveLength(2);
      expect(await subjects()).toEqual(expect.arrayContaining([owner, conflict]));
      expect(await service.userView(tenantId, userId)).toMatchObject({ accountId });
      await expect(service.userView(otherTenant, userId)).rejects.toMatchObject({
        code: 'billing_subject_unavailable'
      });

      await db.query(
        'UPDATE billing_account_subjects SET user_id=? WHERE tenant_id=? AND user_id=?',
        [newEntityId(), otherTenant, userId]
      );
      const resolved = await subjects();
      await openSqliteMonthlyBudget(db);
      expect(await version()).toBe(6);
      await db.close();
      db = await SqliteDatabase.open(file);
      await openSqliteMonthlyBudget(db);
      expect(await subjects()).toEqual(resolved);
      await expect(db.query(insert, [newEntityId(), userId, newEntityId()])).rejects.toThrow();
      for (const membershipFirst of [false, true]) {
        const member = newEntityId();
        const user = {
          sql: `INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at)
          VALUES(?,?,?,'Member','2026-11-01','2026-11-01')`,
          params: [member, tenantId, `${member}@example.test`]
        };
        const membership = {
          sql: `INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,created_at)
          VALUES(?,?,?,?,'2026-11-01')`,
          params: [newEntityId(), member, accountId, tenantId]
        };
        await db.transaction(
          membershipFirst
            ? [{ sql: 'PRAGMA defer_foreign_keys=ON' }, membership, user]
            : [user, membership]
        );
        expect(await subjects()).toContainEqual({
          tenant_id: tenantId,
          user_id: member,
          account_id: accountId
        });
      }
    } finally {
      warn.mockRestore();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('moves every legacy JSON budget record into the relational ledger and reopens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-legacy-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    const legacy = db;
    await openBudgetThrough(legacy, 2);
    const at = '2026-11-01T00:00:00.000Z';
    const teamId = newEntityId(),
      periodId = newEntityId(),
      reservationId = newEntityId(),
      requestId = newEntityId(),
      policyId = newEntityId();
    const records: [string, string, Record<string, unknown>][] = [
      [
        'tenant',
        tenantId,
        {
          tenant_id: tenantId,
          billing_cycle_day: 1,
          monthly_token_limit: '1000',
          monthly_cost_limit: '10',
          member_monthly_token_limit: '500',
          member_monthly_cost_limit: '5'
        }
      ],
      [
        'team',
        teamId,
        {
          id: teamId,
          tenant_id: tenantId,
          name: 'Research',
          created_by: userId,
          parent_team_id: null,
          status: 'active',
          deleted: false,
          description: '',
          monthly_token_limit: '0',
          monthly_cost_limit: '0',
          member_monthly_token_limit: '0',
          member_monthly_cost_limit: '0',
          created_at: at,
          updated_at: at
        }
      ],
      [
        'member',
        JSON.stringify([teamId, userId]),
        {
          tenant_id: tenantId,
          team_id: teamId,
          user_id: userId,
          role: 'owner',
          added_by: userId,
          is_primary: true,
          created_at: at
        }
      ],
      [
        'policy',
        JSON.stringify([tenantId, 'team', teamId]),
        {
          id: policyId,
          tenant_id: tenantId,
          subject_type: 'team',
          subject_id: teamId,
          token_limit: '0',
          cost_limit: '0',
          warning_thresholds: [70, 95],
          overage_policy: 'notify',
          temporary_allowance_tokens: '0',
          temporary_allowance_cost: '0',
          status: 'active',
          updated_by: userId,
          created_at: at,
          updated_at: at
        }
      ],
      [
        'period',
        JSON.stringify([tenantId, 'account', accountId, '2026-11']),
        {
          id: periodId,
          tenant_id: tenantId,
          subject_type: 'account',
          subject_id: accountId,
          month: '2026-11',
          token_limit: '500',
          cost_limit: '5.000000000000',
          used_tokens: '40',
          used_cost: '0.25',
          reserved_tokens: '100',
          reserved_cost: '0.500000000000',
          created_at: at,
          updated_at: at
        }
      ],
      [
        'reservation',
        JSON.stringify([tenantId, requestId]),
        {
          id: reservationId,
          tenant_id: tenantId,
          user_id: userId,
          request_id: requestId,
          state: 'reserved',
          currency: 'CNY',
          exchange_rate: '1.000000000000',
          estimated_tokens: '100',
          estimated_cost: '0.500000000000',
          pricing_snapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' },
          model_catalog_id: null,
          account_id: accountId,
          funding_kind: 'account',
          funding_owner_id: accountId,
          quota_ids: [periodId, periodId],
          dispatch_state: 'untracked',
          reconciliation_state: 'pending',
          reconciliation_attempts: 0,
          reconciliation_next_at: at,
          created_at: at,
          updated_at: at
        }
      ],
      [
        'rate',
        JSON.stringify(['USD', 'CNY', '2026-11-01']),
        {
          base_currency: 'USD',
          quote_currency: 'CNY',
          rate_date: '2026-11-01',
          rate: '7.1',
          source: 'manual'
        }
      ]
    ];
    for (const [entity, key, record] of records)
      await legacy.query(
        'INSERT INTO monthly_budget_records(entity,key,tenant_id,record) VALUES(?,?,?,?)',
        [entity, key, tenantId, JSON.stringify(record)]
      );
    const now = () => new Date('2026-11-11T08:00:00Z');
    await openSqliteMonthlyBudget(db, now);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const { service } = await openSqliteMonthlyBudget(db, now);
    expect(
      (await db.query("SELECT name FROM sqlite_master WHERE name='monthly_budget_records'")).rows
    ).toEqual([]);
    expect((await db.query('SELECT * FROM teams')).rows).toMatchObject([
      { id: teamId, name: 'Research', deleted: 0, monthly_cost_limit: '0.000000000000' }
    ]);
    expect((await db.query('SELECT * FROM team_members')).rows).toMatchObject([
      { team_id: teamId, user_id: userId, role: 'owner', is_primary: 1, added_at: at }
    ]);
    expect(
      (await db.query('SELECT warning_levels,overage_policy FROM monthly_quota_policies')).rows
    ).toEqual([{ warning_levels: '[70,95]', overage_policy: 'notify' }]);
    expect(
      (await db.query('SELECT quota_id FROM monthly_quota_reservation_subjects')).rows
    ).toEqual([{ quota_id: periodId }]);
    expect((await db.query('SELECT rate FROM billing_currency_rates')).rows).toEqual([
      { rate: '7.100000000000' }
    ]);
    expect(await service.userView(tenantId, userId)).toMatchObject({
      tokenLimit: 500,
      usedTokens: 40,
      usedCost: '0.250000000000',
      reservedTokens: '100'
    });
    await service.settle(tenantId, reservationId, { tokens: 60n, cost: '0.1' });
    expect(await service.userView(tenantId, userId)).toMatchObject({
      usedTokens: 100,
      usedCost: '0.350000000000',
      reservedTokens: '0'
    });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
