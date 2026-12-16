import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { SqlCostGovernanceStore } from '../apps/api/src/storage/cost-governance-store.js';
import { usageLabelKey } from '../apps/api/src/storage/usage-statistics-store.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

interface Receipt {
  tenant?: string;
  request?: string;
  logical?: string;
  attempt?: number;
  status?: string;
  error?: string;
  catalog?: string;
  model?: string;
  modelName?: string;
  agent?: string;
  agentName?: string;
  exempt?: number;
  protocol?: string;
  detail?: Record<string, number>;
  tokens?: [number, number, number];
  cost?: string | null;
  currency?: string | null;
  mode?: string;
  at?: string;
}

it('reads cost groups from receipts with traced agents, logical requests and paging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-cost-governance-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    await openSqliteMonthlyBudget(db);
    const engine = (await openSqliteUsageStore(db)).engine;
    const tenantId = owner.tenantId;
    await db.query(
      `INSERT INTO billing_currency_rates(base_currency,quote_currency,rate_date,rate,source)
       VALUES('USD','CNY','2026-11-01','7.100000000000','test')`
    );
    const insert = (receipt: Receipt) =>
      db.query(
        `INSERT INTO usage_events(id,tenant_id,request_id,logical_request_id,attempt_index,
           subject_user_id,model_catalog_id,model_id,legacy_model_name,legacy_agent_id,legacy_agent_name,
           legacy_quota_exempt,protocol,status,error_code,prompt_tokens,completion_tokens,total_tokens,
           cost_decimal,currency,created_at,usage_detail,billing_mode)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          newEntityId(),
          receipt.tenant ?? tenantId,
          receipt.request ?? newEntityId(),
          receipt.logical ?? null,
          receipt.attempt ?? null,
          owner.userId,
          receipt.catalog ?? null,
          receipt.model ?? 'model',
          receipt.modelName ?? null,
          receipt.agent ?? null,
          receipt.agentName ?? null,
          receipt.exempt ?? null,
          receipt.protocol ?? 'openai.chat',
          receipt.status ?? 'succeeded',
          receipt.error ?? null,
          ...(receipt.tokens ?? [1, 1, 2]),
          receipt.cost === undefined ? '1.000000000000' : receipt.cost,
          receipt.currency === undefined ? 'CNY' : receipt.currency,
          receipt.at ?? '2026-11-01T16:30:00.000Z',
          JSON.stringify(receipt.detail ?? {}),
          receipt.mode ?? 'legacy'
        ]
      );
    const logical = newEntityId();
    const [traced1, traced2] = [newEntityId(), newEntityId()];
    await insert({
      request: traced1,
      logical,
      attempt: 0,
      status: 'failed',
      catalog: 'm1',
      protocol: 'anthropic.messages',
      detail: { cacheReadTokens: 5 },
      tokens: [10, 1, 11],
      currency: ' usd'
    });
    await insert({
      request: traced2,
      logical,
      attempt: 1,
      catalog: 'm1',
      detail: { cacheReadTokens: 3, cacheWriteTokens: 4 },
      tokens: [20, 2, 22],
      cost: '2.500000000000'
    });
    await insert({
      model: 'raw-model',
      modelName: 'Raw',
      agent: 'agent-legacy',
      agentName: 'Legacy',
      status: 'failed',
      error: 'usage_unavailable',
      currency: 'EUR'
    });
    await insert({ exempt: 1, cost: '9.000000000000' });
    await insert({ tenant: 'other', cost: '9.000000000000' });
    await insert({ model: 'direct-model', mode: 'provider-direct', cost: null, currency: null });

    const store = new SqlCostGovernanceStore(engine, {
      labels: async (_reader, refs) =>
        new Map(
          refs.filter((ref) => ref.id === 'm1').map((ref) => [usageLabelKey(ref), 'Model One'])
        ),
      agents: async (tenant, ids) =>
        new Map(
          tenant === tenantId
            ? ids
                .filter((id) => id === traced1 || id === traced2)
                .map((id) => [id, { id: 'agent-traced', name: 'Traced' }])
            : []
        )
    });
    const { groups, cycleDay } = await store.read(
      tenantId,
      '2026-11-01T00:00:00.000Z',
      '2026-11-03T00:00:00.000Z',
      'day'
    );
    expect(cycleDay).toBe(null);
    const find = (dimension: string, id: string | null) =>
      groups.find((group) => group.dimension === dimension && group.id === id);
    expect(find('summary', null)).toEqual({
      dimension: 'summary',
      id: null,
      label: null,
      requests: 3,
      attempts: 4,
      success: 2,
      failure: 1,
      input: 31,
      output: 4,
      tokens: 35,
      implicitRead: 3,
      explicitRead: 5,
      cacheWrite: 4,
      missingTokens: 1,
      missingCost: 0,
      missingRate: 1,
      missingRateCurrencies: ['EUR'],
      directBilling: 1,
      costs: [
        { currency: 'CNY', amount: '2.500000000000' },
        { currency: 'EUR', amount: '1.000000000000' },
        { currency: 'USD', amount: '1.000000000000' }
      ]
    });
    expect(find('trend', '2026-11-02')).toMatchObject({ requests: 3, attempts: 4 });
    expect(find('agent', 'agent-traced')).toMatchObject({
      label: 'Traced',
      requests: 1,
      attempts: 2,
      success: 1
    });
    expect(find('agent', 'agent-legacy')).toMatchObject({ label: 'Legacy', failure: 1 });
    expect(find('agent', null)).toMatchObject({ label: null, requests: 1 });
    expect(find('model', 'm1')).toMatchObject({ label: 'Model One', requests: 1 });
    expect(find('model', 'raw-model')).toMatchObject({ label: 'Raw' });
    expect(find('model', 'direct-model')).toMatchObject({ label: 'direct-model' });

    for (let index = 0; index < 1005; index++)
      await insert({ tenant: 'bulk', at: '2026-11-01T01:00:00.000Z' });
    const bulk = await store.read(
      'bulk',
      '2026-11-01T00:00:00.000Z',
      '2026-11-02T00:00:00.000Z',
      'hour'
    );
    expect(bulk.groups.find((group) => group.dimension === 'summary')).toMatchObject({
      requests: 1005,
      attempts: 1005,
      costs: [{ currency: 'CNY', amount: '1005.000000000000' }]
    });
    expect(bulk.groups.find((group) => group.dimension === 'trend')?.id).toBe('2026-11-01 09:00');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
