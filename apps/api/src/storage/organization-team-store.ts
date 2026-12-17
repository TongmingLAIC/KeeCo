import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage';
import {
  POLICY_COLUMNS,
  decimalToPicos,
  formatPicos,
  monthlyBudgetLock,
  type BudgetRow,
  type MonthlyBudgetEngine
} from '@keeco/usage';
export type OrganizationTeamOperation =
  | 'parents'
  | 'organizationLock'
  | 'budgetLock'
  | 'audit'
  | 'getTeam'
  | 'insertTeam'
  | 'cycleDay'
  | 'descendants'
  | 'primaryMembers'
  | 'refreshTeamLimits'
  | 'existsTeam'
  | 'hasDependents'
  | 'deleteTeam'
  | 'verifyTeam'
  | 'verifyUsers'
  | 'deleteMember'
  | 'clearPrimary'
  | 'upsertMember'
  | 'detachSync'
  | 'hasPolicy';
export interface OrganizationTeamStore<Tx> {
  budget: Pick<MonthlyBudgetEngine<Tx>, 'refreshCurrentLimitsInTransaction'>;
  transaction<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T>;
  execute(
    tx: Tx,
    operation: OrganizationTeamOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }>;
  update(tx: Tx, id: string, tenantId: string, changes: Record<string, unknown>): Promise<void>;
  teamRows(tx: Tx | null, tenantId: string, id?: string): Promise<BudgetRow[]>;
}

const TEAM_FIELDS = [
  'name',
  'status',
  'description',
  'parent_team_id',
  'monthly_token_limit',
  'monthly_cost_limit',
  'member_monthly_token_limit',
  'member_monthly_cost_limit'
];
const placeholders = (values: readonly unknown[]) => values.map(() => '?').join(',');

/**
 * Teams and memberships of every host. Commands hold the tenant's directory
 * key, which directory synchronization also takes, and the budget key before
 * they read what they change.
 */
export class SqlOrganizationTeams implements OrganizationTeamStore<StorageTransaction> {
  constructor(
    private readonly engine: StorageEngine,
    readonly budget: Pick<
      MonthlyBudgetEngine<StorageTransaction>,
      'refreshCurrentLimitsInTransaction'
    >,
    /** The host synchronizes memberships from a directory into `org_sync_memberships`. */
    private readonly options: { directorySync?: boolean } = {}
  ) {}
  transaction<T>(_tenantId: string, work: (tx: StorageTransaction) => Promise<T>) {
    return this.engine.transact(work);
  }
  /** The sibling-name rule the Web schema also enforces at commit. */
  private async verifyName(
    tx: StorageTransaction,
    tenantId: string,
    id: string,
    name: unknown,
    parent: unknown
  ) {
    const parentId = parent == null ? null : String(parent);
    if (
      (
        await tx.query(
          `SELECT id FROM teams WHERE tenant_id=? AND id<>? AND NOT deleted AND name=?
           AND ((CAST(? AS TEXT) IS NULL AND parent_team_id IS NULL) OR parent_team_id=?)`,
          [tenantId, id, String(name), parentId, parentId]
        )
      ).rows.length
    )
      throw Object.assign(new Error('Team name already exists'), {
        constraint: 'teams_sibling_name'
      });
  }
  async update(
    tx: StorageTransaction,
    id: string,
    tenantId: string,
    changes: Record<string, unknown>
  ) {
    const sets: string[] = [];
    const values: EngineValue[] = [];
    for (const [key, value] of Object.entries(changes)) {
      if (!TEAM_FIELDS.includes(key)) throw Error('invalid_team_field');
      sets.push(`${key}=?`);
      values.push(value as EngineValue);
    }
    if ('name' in changes || 'parent_team_id' in changes) {
      const row = (
        await tx.query('SELECT name,parent_team_id FROM teams WHERE id=? AND tenant_id=?', [
          id,
          tenantId
        ])
      ).rows[0];
      if (row)
        await this.verifyName(
          tx,
          tenantId,
          id,
          'name' in changes ? changes['name'] : row['name'],
          'parent_team_id' in changes ? changes['parent_team_id'] : row['parent_team_id']
        );
    }
    await tx.query(`UPDATE teams SET ${sets.join(',')},updated_at=? WHERE id=? AND tenant_id=?`, [
      ...values,
      new Date().toISOString(),
      id,
      tenantId
    ]);
  }
  async teamRows(tx: StorageTransaction | null, tenantId: string, id?: string) {
    return (
      await (tx ?? this.engine).query(
        `SELECT t.*,count(u.id) AS member_count,
         sum(CASE WHEN u.status='active' THEN 1 ELSE 0 END) AS active_count
         FROM teams t LEFT JOIN team_members m ON m.team_id=t.id
         LEFT JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=t.tenant_id AND u.status<>'deleted'
         WHERE t.tenant_id=? AND NOT t.deleted AND (CAST(? AS TEXT) IS NULL OR t.id=?)
         GROUP BY t.id ORDER BY t.created_at,t.id`,
        [tenantId, id ?? null, id ?? null]
      )
    ).rows;
  }
  async execute(
    tx: StorageTransaction,
    operation: OrganizationTeamOperation,
    values: unknown[]
  ): Promise<{ rows: BudgetRow[]; rowCount: number | null }> {
    const rows = await this.run(tx, operation, values);
    return { rows, rowCount: rows.length };
  }
  private async run(
    tx: StorageTransaction,
    operation: OrganizationTeamOperation,
    values: unknown[]
  ): Promise<BudgetRow[]> {
    const [a, b, c, d, e, f] = values as EngineValue[];
    const now = new Date().toISOString();
    const select = async (sql: string, params: readonly EngineValue[]) =>
      (await tx.query(sql, params)).rows;
    switch (operation) {
      case 'organizationLock': {
        const key = String(a);
        if (!key.startsWith('org-sync:')) throw Error('organization_scope_mismatch');
        await tx.lock(`org-sync/${key.slice('org-sync:'.length)}`);
        return [];
      }
      case 'budgetLock':
        await tx.lock(monthlyBudgetLock(String(a)));
        return [];
      case 'parents':
        return select('SELECT id,parent_team_id FROM teams WHERE tenant_id=? AND NOT deleted', [
          a!
        ]);
      case 'audit':
        await tx.query(
          "INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at) VALUES(?,?,?,'team',?,?,?)",
          [b!, c!, d!, e!, f!, now]
        );
        return [];
      case 'getTeam':
        return select('SELECT * FROM teams WHERE id=? AND tenant_id=? AND NOT deleted', [a!, b!]);
      case 'existsTeam':
        return select('SELECT id FROM teams WHERE id=? AND tenant_id=? AND NOT deleted', [a!, b!]);
      case 'insertTeam':
        await this.verifyName(tx, String(b), String(a), c, e);
        await tx.query(
          `INSERT INTO teams(id,tenant_id,name,description,created_by,created_at,updated_at,parent_team_id,status,deleted,
           monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit)
           VALUES (?,?,?,'',?,?,?,?,'active',FALSE,0,?,0,?)`,
          [a!, b!, c!, d!, now, now, e ?? null, formatPicos(0n), formatPicos(0n)]
        );
        return [];
      case 'cycleDay':
        return select('SELECT billing_cycle_day FROM tenant_quotas WHERE tenant_id=?', [a!]);
      case 'hasPolicy':
        return select('SELECT tenant_id FROM tenant_quotas WHERE tenant_id=?', [a!]);
      case 'descendants':
        // UNION keeps each team once, so a cycle in legacy data still terminates.
        return select(
          `WITH RECURSIVE branch(id) AS (
             SELECT CAST(? AS TEXT) UNION
             SELECT child.id FROM teams child JOIN branch p ON child.parent_team_id=p.id
             WHERE child.tenant_id=? AND NOT child.deleted
           ) SELECT id FROM branch`,
          [a!, b!]
        );
      case 'primaryMembers': {
        const teams = values[0] as string[];
        return teams.length
          ? select(
              `SELECT DISTINCT user_id FROM team_members WHERE is_primary AND team_id IN (${placeholders(teams)})`,
              teams
            )
          : [];
      }
      case 'refreshTeamLimits':
        await this.refreshTeamLimits(tx, String(a), String(b), values[2] as string[]);
        return [];
      case 'hasDependents':
        return select(
          'SELECT 1 AS found FROM team_members WHERE team_id=? UNION ALL SELECT 1 FROM teams WHERE parent_team_id=? AND NOT deleted LIMIT 1',
          [a!, a!]
        );
      case 'deleteTeam':
        await tx.query('UPDATE teams SET deleted=TRUE,updated_at=? WHERE id=? AND tenant_id=?', [
          now,
          a!,
          b!
        ]);
        return [];
      case 'verifyTeam':
        return (
          await select('SELECT id,status FROM teams WHERE id=? AND tenant_id=? AND NOT deleted', [
            a!,
            b!
          ])
        ).filter((row) => c || row['status'] === 'active');
      case 'verifyUsers': {
        const ids = values[0] as string[];
        if (!ids.length) return [];
        const where = `tenant_id=? AND id IN (${placeholders(ids)})${c ? '' : " AND status='active'"}`;
        const found = await select(`SELECT id FROM identity_users WHERE ${where} ORDER BY id`, [
          b!,
          ...ids
        ]);
        // The verified users stay as found until the command commits.
        try {
          await tx.guard([
            {
              sql: `SELECT id FROM identity_users WHERE ${where}`,
              params: [b!, ...ids],
              expectRows: found.length
            }
          ]);
        } catch (error) {
          if ((error as { code?: unknown }).code === 'engine_expectation_failed') return [];
          throw error;
        }
        return found;
      }
      case 'deleteMember':
        return select(
          'DELETE FROM team_members WHERE team_id=? AND user_id=? RETURNING is_primary',
          [a!, b!]
        );
      case 'clearPrimary':
        await tx.query(
          'UPDATE team_members SET is_primary=? WHERE user_id=? AND team_id<>? AND is_primary AND team_id IN (SELECT id FROM teams WHERE tenant_id=?)',
          [0, b!, c!, a!]
        );
        return [];
      case 'upsertMember':
        await tx.query(
          `INSERT INTO team_members(team_id,user_id,role,added_by,added_at,is_primary) VALUES (?,?,?,?,?,?)
           ON CONFLICT (team_id,user_id) DO UPDATE SET
           role=CASE WHEN ? THEN excluded.role ELSE team_members.role END,
           added_by=excluded.added_by,is_primary=(excluded.is_primary OR team_members.is_primary)`,
          [a!, b!, c!, d!, now, values[4] ? 1 : 0, values[5] ? 1 : 0]
        );
        return [];
      case 'detachSync':
        if (this.options.directorySync)
          await tx.query(
            'DELETE FROM org_sync_memberships WHERE tenant_id=? AND team_id=? AND user_id=?',
            [a!, b!, c!]
          );
        return [];
    }
  }

  /** Current team periods follow the hierarchy's limits; their usage and holds stay. */
  private async refreshTeamLimits(
    tx: StorageTransaction,
    tenantId: string,
    month: string,
    leaves: readonly string[]
  ) {
    const teams = new Map(
      (
        await tx.query(
          "SELECT * FROM teams WHERE tenant_id=? AND NOT deleted AND status='active'",
          [tenantId]
        )
      ).rows.map((team) => [String(team['id']), team])
    );
    const now = new Date().toISOString();
    for (const leafId of leaves) {
      const leaf = teams.get(leafId);
      if (!leaf) continue;
      const chain: Record<string, EngineValue>[] = [];
      const seen = new Set<string>();
      for (
        let current: Record<string, EngineValue> | undefined = leaf;
        current && !seen.has(String(current['id']));
        current =
          current['parent_team_id'] === null
            ? undefined
            : teams.get(String(current['parent_team_id']))
      ) {
        seen.add(String(current['id']));
        chain.push(current);
      }
      const policy = (
        await tx.query(
          `SELECT ${POLICY_COLUMNS} FROM monthly_quota_policies p WHERE p.tenant_id=? AND p.subject_type='team' AND p.subject_id=? AND p.status='active'`,
          [tenantId, leafId]
        )
      ).rows[0];
      const inherited = (column: string, parse: (value: string) => bigint) =>
        parse(String(chain.find((team) => parse(String(team[column])) > 0n)?.[column] ?? '0'));
      const tokens =
        policy && BigInt(String(policy['token_limit'])) > 0n
          ? BigInt(String(policy['token_limit'])) +
            BigInt(String(policy['temporary_allowance_tokens']))
          : inherited('monthly_token_limit', BigInt);
      const cost =
        policy && decimalToPicos(String(policy['cost_limit'])) > 0n
          ? decimalToPicos(String(policy['cost_limit'])) +
            decimalToPicos(String(policy['temporary_allowance_cost']))
          : inherited('monthly_cost_limit', decimalToPicos);
      await tx.query(
        `UPDATE monthly_quotas SET token_limit=?,cost_limit=?,updated_at=?
         WHERE tenant_id=? AND subject_type='team' AND subject_id=? AND month=?`,
        [tokens.toString(), formatPicos(cost), now, tenantId, leafId, month]
      );
    }
  }
}
