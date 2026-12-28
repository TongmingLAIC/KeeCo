import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { decimalToPicos, formatPicos } from './money.js';

/** Import authoritative decimal balances and limits without deriving them
 * from rounded cents or replaying historical usage (which would double bill).
 * Explicit migration markers make reruns preserve post-import changes.
 */
export async function importLegacyMonthlyQuotas(
  pool: Pool,
  options: { sourceSchema: string; apply?: boolean }
) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.sourceSchema)) throw new Error('源 schema 无效。');
  const source = `"${options.sourceSchema}"`;
  const client = await pool.connect();
  const report = {
    apply: options.apply ?? false,
    tenantLimits: 0,
    teamLimits: 0,
    policies: 0,
    monthlyBalances: 0,
    historicalSubjects: 0,
    exchangeRates: 0,
    alreadyMapped: 0
  };
  const amount = (decimal: string | null, cents: string | null): string =>
    formatPicos(decimal != null ? decimalToPicos(decimal) : BigInt(cents ?? '0') * 10_000_000_000n);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    if (
      (await client.query('SELECT current_schema() AS name')).rows[0].name === options.sourceSchema
    )
      throw new Error('源与目标不能相同。');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('production-monthly-quota-import'))"
    );
    const tenants = new Map(
      (
        await client.query(
          'SELECT legacy_tenant_id,identity_tenant_id FROM identity_tenant_migration_map WHERE source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [r.legacy_tenant_id, r.identity_tenant_id])
    );
    const users = new Map(
      (
        await client.query(
          'SELECT m.legacy_user_id,u.id,u.tenant_id FROM identity_migration_map m JOIN identity_users u ON u.id=m.identity_user_id'
        )
      ).rows.map((r) => [r.legacy_user_id, r])
    );
    const teams = new Map(
      (
        await client.query(
          'SELECT m.legacy_team_id,t.id,t.tenant_id FROM identity_team_migration_map m JOIN teams t ON t.id=m.team_id WHERE m.source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [r.legacy_team_id, r])
    );
    const tenant = (id: string): string => {
      const target = tenants.get(id);
      if (!target) throw new Error('配额租户未映射。');
      return target;
    };
    const subject = (tenantId: string, kind: string, id: string): string => {
      if (kind === 'tenant' && tenants.get(id) === tenantId) return tenantId;
      const row = kind === 'user' ? users.get(id) : kind === 'team' ? teams.get(id) : null;
      if (!row || row.tenant_id !== tenantId) throw new Error('配额主体未映射或不匹配。');
      return row.id;
    };
    const mapped = async (table: string, id: string): Promise<boolean> => {
      const found = await client.query(
        'SELECT 1 FROM monthly_billing_migration_map WHERE source_schema=$1 AND source_table=$2 AND source_id=$3',
        [options.sourceSchema, table, id]
      );
      if (found.rowCount) report.alreadyMapped++;
      return Boolean(found.rowCount);
    };
    const mark = async (table: string, from: string, to: string) => {
      await client.query('INSERT INTO monthly_billing_migration_map VALUES ($1,$2,$3,$4)', [
        options.sourceSchema,
        table,
        from,
        to
      ]);
    };
    for (const row of (await client.query(`SELECT * FROM ${source}.tenant_quotas ORDER BY id`))
      .rows) {
      if (await mapped('tenant_quotas', row.id)) continue;
      const id = tenant(row.tenant_id);
      await client.query(
        `INSERT INTO tenant_quotas(tenant_id,max_users,max_instances,max_running_instances,billing_cycle_day,
        monthly_token_limit,monthly_cost_limit_cents,member_monthly_token_limit,member_monthly_cost_limit_cents,
        monthly_cost_limit,member_monthly_cost_limit,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          row.max_users,
          row.max_instances,
          row.max_running_instances,
          row.billing_cycle_day,
          row.monthly_token_limit,
          row.monthly_cost_limit_cents,
          row.member_monthly_token_limit,
          row.member_monthly_cost_limit_cents,
          amount(row.monthly_cost_limit, row.monthly_cost_limit_cents),
          amount(row.member_monthly_cost_limit, row.member_monthly_cost_limit_cents),
          row.created_at,
          row.updated_at
        ]
      );
      await mark('tenant_quotas', row.id, id);
      report.tenantLimits++;
    }
    for (const row of (await client.query(`SELECT * FROM ${source}.teams ORDER BY id`)).rows) {
      if (await mapped('teams', row.id)) continue;
      const id = subject(tenant(row.tenant_id), 'team', row.id);
      await client.query(
        `UPDATE teams SET monthly_token_limit=$2,monthly_cost_limit=$3,member_monthly_token_limit=$4,member_monthly_cost_limit=$5 WHERE id=$1`,
        [
          id,
          row.monthly_token_limit,
          amount(row.monthly_cost_limit, row.monthly_cost_limit_cents),
          row.member_monthly_token_limit,
          amount(row.member_monthly_cost_limit, row.member_monthly_cost_limit_cents)
        ]
      );
      await mark('teams', row.id, id);
      report.teamLimits++;
    }
    for (const row of (await client.query(`SELECT * FROM ${source}.quota_policies ORDER BY id`))
      .rows) {
      if (await mapped('quota_policies', row.id)) continue;
      const tenantId = tenant(row.tenant_id);
      const subjectId = subject(tenantId, row.subject_type, row.subject_id);
      const updatedBy = row.updated_by ? users.get(row.updated_by)?.id : null;
      if (row.updated_by && !updatedBy) throw new Error('配额策略作者未映射。');
      const id = newEntityId();
      await client.query(
        `INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_thresholds,
        overage_policy,temporary_allowance_tokens,temporary_allowance_cost,status,updated_by,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          tenantId,
          row.subject_type,
          subjectId,
          row.token_limit,
          amount(row.cost_limit_yuan, row.cost_limit_cents),
          row.warning_thresholds,
          row.overage_policy,
          row.temporary_allowance_tokens,
          amount(row.temporary_allowance_cost_yuan, row.temporary_allowance_cost_cents),
          row.status,
          updatedBy,
          row.created_at,
          row.updated_at
        ]
      );
      await mark('quota_policies', row.id, id);
      report.policies++;
    }
    for (const row of (await client.query(`SELECT * FROM ${source}.monthly_quotas ORDER BY id`))
      .rows) {
      if (await mapped('monthly_quotas', row.id)) continue;
      const tenantId = tenant(row.tenant_id);
      let subjectId: string;
      let subjectType = row.subject_type;
      if (row.subject_type === 'user' && !users.has(row.subject_id)) {
        // Historical quota rows can outlive a physically deleted source user.
        // Preserve the balance under an explicit billing-only tombstone,
        // never fabricate an active login identity or silently discard money.
        const historical = await client.query(
          'SELECT id FROM billing_historical_subjects WHERE tenant_id=$1 AND source_schema=$2 AND source_subject_type=$3 AND source_subject_id=$4',
          [tenantId, options.sourceSchema, row.subject_type, row.subject_id]
        );
        subjectId = historical.rows[0]?.id ?? newEntityId();
        if (!historical.rowCount) {
          await client.query('INSERT INTO billing_historical_subjects VALUES ($1,$2,$3,$4,$5)', [
            subjectId,
            tenantId,
            options.sourceSchema,
            row.subject_type,
            row.subject_id
          ]);
          report.historicalSubjects++;
        }
        subjectType = 'historical_user';
      } else subjectId = subject(tenantId, row.subject_type, row.subject_id);
      const id = newEntityId();
      await client.query(
        `INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          tenantId,
          subjectType,
          subjectId,
          row.month,
          row.token_limit,
          amount(row.cost_limit, row.cost_limit_cents),
          row.used_tokens,
          amount(row.used_cost, row.used_cost_cents),
          row.created_at,
          row.updated_at
        ]
      );
      await mark('monthly_quotas', row.id, id);
      report.monthlyBalances++;
    }
    const rates =
      await client.query(`INSERT INTO billing_currency_rates(base_currency,quote_currency,rate_date,rate,source)
      SELECT base_currency,quote_currency,rate_date,rate,source FROM ${source}.billing_exchange_rates
      ON CONFLICT DO NOTHING`);
    report.exchangeRates = rates.rowCount ?? 0;
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
