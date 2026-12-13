import {
  accountBudgetTotals,
  decimalToPicos,
  formatPicos,
  MonthlyBudgetError,
  type BudgetRow,
  type MonthlyBudgetEngine,
  type SqlBudgetStorage
} from '@keeco/usage';
import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import { SqlLoginEventReader, type LoginEventFilter } from './login-event-reader.js';
import type { LoginEventReader } from './login-event-reader.js';
import type { SqliteMonthlyBudget } from './budget-store-sqlite.js';
import { SqlOrganizationTeams } from './organization-team-store.js';

export interface AdminUserDirectoryStore {
  users(
    tenantId: string,
    query: {
      status: string;
      search: string;
      limit: number | null;
      offset: number;
      canReadLogins: boolean;
    }
  ): Promise<{ data: Record<string, unknown>[]; total: number }>;
}
export interface OrganizationDirectoryStore {
  teamRows(tenantId: string, id?: string): Promise<BudgetRow[]>;
  quota(tenantId: string): Promise<BudgetRow | undefined>;
  members(
    tenantId: string,
    month: string,
    defaultTokens: string,
    defaultCost: string
  ): Promise<BudgetRow[]>;
}
export interface AdminDirectoryStore
  extends AdminUserDirectoryStore, OrganizationDirectoryStore, LoginEventReader {
  tenantKind(tenantId: string): Promise<string | undefined>;
  accountId(tenantId: string, userId: string): Promise<string | null>;
  changeMember(
    tenantId: string,
    userId: string,
    operation: 'delete' | 'suspend' | 'restore'
  ): Promise<boolean>;
  providerBills(tenantId: string): Promise<BudgetRow[]>;
}

export const loginEventsTable = defineTable({
  name: 'login_events',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    email: { type: 'text' },
    outcome: { type: 'text' },
    ip: { type: 'text' },
    created_at: { type: 'timestamp' },
    account_id: { type: 'text' },
    method: { type: 'text' },
    surface: { type: 'text' },
    reason: { type: 'text' },
    user_agent: { type: 'text' },
    request_id: { type: 'text' },
    source_session: { type: 'text', nullable: true },
    failure_count: { type: 'integer' },
    remaining_attempts: { type: 'integer' }
  },
  unique: [['source_session']]
});

export const billingProviderBillsTable = defineTable({
  name: 'billing_provider_bills',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    provider: { type: 'text' },
    period_start: { type: 'date' },
    period_end: { type: 'date' },
    amount_cents: { type: 'integer' },
    currency: { type: 'text' },
    status: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

const SQLITE_DATE = (name: string) =>
  `CHECK (typeof(${name}) IN ('text', 'null') AND ${name} >= '0001-01-01' AND date(${name}) IS ${name})`;

/** The desktop host's directory tables, in the shape the Web host's migrations give them. */
export async function openSqliteAdminDirectory(
  db: SqliteDatabase,
  budget: SqliteMonthlyBudget
): Promise<SqlAdminDirectory> {
  await applyDomainMigrations(db, 'management-directory', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE login_events(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,account_id TEXT NOT NULL DEFAULT '',email TEXT NOT NULL DEFAULT '',outcome TEXT NOT NULL,method TEXT NOT NULL,surface TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',ip TEXT,user_agent TEXT NOT NULL DEFAULT '',request_id TEXT NOT NULL DEFAULT '',failure_count INTEGER NOT NULL DEFAULT 0,remaining_attempts INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL)`
        },
        { sql: 'CREATE INDEX login_events_tenant_time ON login_events(tenant_id,created_at,id)' },
        {
          sql: `CREATE TABLE billing_provider_bills(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),provider TEXT NOT NULL,amount_cents TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL)`
        }
      ]
    },
    {
      version: 2,
      rebuild: true,
      statements: [
        {
          sql: `CREATE TABLE login_events_next(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL DEFAULT '',email TEXT NOT NULL DEFAULT '',outcome TEXT NOT NULL DEFAULT '',ip TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,account_id TEXT NOT NULL DEFAULT '',method TEXT NOT NULL DEFAULT 'unknown',surface TEXT NOT NULL DEFAULT 'unknown',reason TEXT NOT NULL DEFAULT '',user_agent TEXT NOT NULL DEFAULT '',request_id TEXT NOT NULL DEFAULT '',source_session TEXT UNIQUE,failure_count INTEGER NOT NULL DEFAULT 0,remaining_attempts INTEGER NOT NULL DEFAULT 0)`
        },
        {
          sql: `INSERT INTO login_events_next(id,tenant_id,user_id,email,outcome,ip,created_at,account_id,method,surface,reason,user_agent,request_id,failure_count,remaining_attempts)
            SELECT id,tenant_id,user_id,email,outcome,COALESCE(ip,''),created_at,account_id,method,surface,reason,user_agent,request_id,failure_count,remaining_attempts FROM login_events`
        },
        { sql: 'DROP TABLE login_events' },
        { sql: 'ALTER TABLE login_events_next RENAME TO login_events' },
        { sql: 'CREATE INDEX login_events_tenant_time ON login_events(tenant_id,created_at,id)' },
        {
          sql: `CREATE TABLE billing_provider_bills_next(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),provider TEXT NOT NULL DEFAULT '',period_start TEXT NOT NULL ${SQLITE_DATE('period_start')},period_end TEXT NOT NULL ${SQLITE_DATE('period_end')},amount_cents INTEGER NOT NULL DEFAULT 0,currency TEXT NOT NULL DEFAULT 'CNY',status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO billing_provider_bills_next(id,tenant_id,provider,period_start,period_end,amount_cents,currency,status,created_at)
            SELECT id,tenant_id,provider,COALESCE(date(created_at),'1970-01-01'),COALESCE(date(created_at),'1970-01-01'),CAST(amount_cents AS INTEGER),'CNY',status,created_at FROM billing_provider_bills`
        },
        { sql: 'DROP TABLE billing_provider_bills' },
        { sql: 'ALTER TABLE billing_provider_bills_next RENAME TO billing_provider_bills' }
      ]
    }
  ]);
  return new SqlAdminDirectory(budget.storage, budget.service);
}

const USER_COLUMNS =
  'id,tenant_id,email,display_name,status,roles,password_change_required,created_at,updated_at';
const MEMBER_COLUMNS =
  'u.id,u.tenant_id,u.email,u.display_name,u.status,u.roles,u.created_at,u.updated_at,bs.account_id';
const CHUNK = 500;

/** Rows of `select` for every chunk of `ids`, which it receives as an IN list. */
async function byIds(
  ids: readonly string[],
  select: (list: string, chunk: readonly string[]) => Promise<Record<string, EngineValue>[]>
): Promise<Record<string, EngineValue>[]> {
  const rows: Record<string, EngineValue>[] = [];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    rows.push(...(await select(chunk.map(() => '?').join(','), chunk)));
  }
  return rows;
}

type Reader = Pick<StorageEngine, 'query'>;

/** The administration directory of every host, over the tenant's budget ledger. */
export class SqlAdminDirectory implements AdminDirectoryStore {
  private readonly teams: SqlOrganizationTeams;
  constructor(
    private readonly ledger: SqlBudgetStorage,
    service: Pick<MonthlyBudgetEngine<StorageTransaction>, 'refreshCurrentLimitsInTransaction'>
  ) {
    this.teams = new SqlOrganizationTeams(ledger.engine, service);
  }
  private get engine(): StorageEngine {
    return this.ledger.engine;
  }
  async tenantKind(id: string) {
    const row = (await this.engine.query('SELECT kind FROM identity_tenants WHERE id=?', [id]))
      .rows[0];
    return row ? String(row['kind']) : undefined;
  }
  async accountId(tenantId: string, userId: string, reader: Reader = this.engine) {
    const row = (
      await reader.query(
        `SELECT m.account_id FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id AND m.tenant_id=u.tenant_id AND m.status='linked' JOIN identity_accounts a ON a.id=m.account_id WHERE u.tenant_id=? AND u.id=? AND u.status<>'deleted'`,
        [tenantId, userId]
      )
    ).rows[0];
    return row ? String(row['account_id']) : null;
  }
  async changeMember(
    tenantId: string,
    userId: string,
    operation: 'delete' | 'suspend' | 'restore'
  ) {
    return this.ledger.transaction(tenantId, async (tx) => {
      const row = (
        await tx.query('SELECT status FROM identity_users WHERE id=? AND tenant_id=?', [
          userId,
          tenantId
        ])
      ).rows[0];
      if (!row) return false;
      if (operation === 'suspend' && row['status'] !== 'active') return false;
      if (
        operation === 'restore' &&
        row['status'] !== 'suspended' &&
        !(row['status'] === 'invited' && (await this.accountId(tenantId, userId, tx)) !== null)
      )
        return false;
      if (operation === 'delete' && row['status'] === 'deleted') return true;
      await tx.transaction([
        {
          sql: 'UPDATE identity_users SET status=?,updated_at=? WHERE id=? AND tenant_id=? AND status=?',
          params: [
            operation === 'delete' ? 'deleted' : operation === 'suspend' ? 'suspended' : 'active',
            new Date().toISOString(),
            userId,
            tenantId,
            String(row['status'])
          ],
          expectRows: 1
        }
      ]);
      return true;
    });
  }
  async providerBills(tenantId: string) {
    return (
      await this.engine.query(
        'SELECT id,provider,amount_cents,status FROM billing_provider_bills WHERE tenant_id=? ORDER BY created_at DESC,id LIMIT 50',
        [tenantId]
      )
    ).rows;
  }
  teamRows(tenantId: string, id?: string) {
    return this.teams.teamRows(null, tenantId, id);
  }
  async quota(tenantId: string) {
    return (await this.engine.query('SELECT * FROM tenant_quotas WHERE tenant_id=?', [tenantId]))
      .rows[0];
  }
  /** The tenant's live teams and their memberships, for resolving each user's affiliations. */
  private async directory(reader: Reader, tenantId: string) {
    const teams = (
      await reader.query('SELECT * FROM teams WHERE tenant_id=? AND NOT deleted', [tenantId])
    ).rows as BudgetRow[];
    const members = (
      await reader.query(
        'SELECT m.team_id,m.user_id,m.is_primary FROM team_members m JOIN teams t ON t.id=m.team_id WHERE t.tenant_id=? AND NOT t.deleted ORDER BY m.team_id',
        [tenantId]
      )
    ).rows as BudgetRow[];
    return (userId: string) => {
      const links = members.filter((m) => m.user_id === userId);
      const primary = links.find((m) => m.is_primary);
      const linked = links.map((m) => teams.find((t) => t.id === m.team_id)!);
      return { teams, links, linked, primary };
    };
  }
  async users(tenantId: string, query: Parameters<AdminUserDirectoryStore['users']>[1]) {
    const affiliations = await this.directory(this.engine, tenantId);
    const conditions = ['tenant_id=?', "status<>'deleted'"];
    const params: EngineValue[] = [tenantId];
    if (query.status) {
      conditions.push('status=?');
      params.push(query.status);
    }
    if (query.search) {
      const pattern = query.search.replace(/[\\%_]/g, '\\$&');
      conditions.push(
        `(lower(email) LIKE '%' || lower(?) || '%' ESCAPE '\\' OR lower(display_name) LIKE '%' || lower(?) || '%' ESCAPE '\\')`
      );
      params.push(pattern, pattern);
    }
    const where = conditions.join(' AND ');
    const [count, page] = await this.engine.transaction([
      { sql: `SELECT count(*) AS n FROM identity_users WHERE ${where}`, params },
      {
        sql: `SELECT ${USER_COLUMNS} FROM identity_users WHERE ${where} ORDER BY created_at DESC,id LIMIT ? OFFSET ?`,
        params: [...params, query.limit ?? Number.MAX_SAFE_INTEGER, query.offset]
      }
    ]);
    const ids = page!.rows.map((user) => String(user['id']));
    const joined = new Map(
      (
        await byIds(
          ids,
          async (list, chunk) =>
            (
              await this.engine.query(
                `SELECT * FROM identity_account_memberships WHERE tenant_id=? AND status='linked' AND user_id IN (${list})`,
                [tenantId, ...chunk]
              )
            ).rows
        )
      ).map((membership) => [
        String(membership['user_id']),
        // The identity schemas name the link time differently on each host.
        membership['linked_at'] ?? membership['created_at'] ?? null
      ])
    );
    const lastLogin = new Map(
      query.canReadLogins
        ? (
            await byIds(
              ids,
              async (list, chunk) =>
                (
                  await this.engine.query(
                    `SELECT user_id,max(created_at) AS at FROM login_events WHERE tenant_id=? AND outcome='success' AND user_id IN (${list}) GROUP BY user_id`,
                    [tenantId, ...chunk]
                  )
                ).rows
            )
          ).map((login) => [String(login['user_id']), login['at']])
        : []
    );
    const data = page!.rows.map((user) => {
      const userId = String(user['id']);
      const { teams, links, linked } = affiliations(userId);
      const primary = links.find((m) => m.is_primary);
      const leaf = linked.find((t) => t.id === primary?.team_id) ?? linked[0];
      const path: string[] = [];
      const seen = new Set<string>();
      let current: BudgetRow | undefined = leaf;
      while (current && !seen.has(current.id) && path.length < 8) {
        path.unshift(current.name);
        seen.add(current.id);
        const parent: string | null = current.parent_team_id;
        current = teams.find((t) => t.id === parent);
      }
      return {
        ...user,
        roles: JSON.parse(String(user['roles'])),
        password_change_required: Boolean(user['password_change_required']),
        team_id: leaf?.id ?? null,
        team_name: leaf?.name ?? null,
        team_path: path.length ? path.join(' / ') : null,
        joined_at: joined.get(userId) ?? null,
        last_login_at: lastLogin.get(userId) ?? null
      };
    });
    return { data, total: Number(count!.rows[0]!['n']) };
  }
  async members(tenantId: string, month: string, defaultTokens: string, defaultCost: string) {
    const hasKeys = (await this.engine.describe('gateway_api_keys')).length > 0;
    return this.engine.transact(async (tx) => {
      const affiliations = await this.directory(tx, tenantId);
      const users = (
        await tx.query(
          `SELECT ${MEMBER_COLUMNS} FROM identity_users u LEFT JOIN billing_account_subjects bs ON bs.user_id=u.id AND bs.tenant_id=u.tenant_id WHERE u.tenant_id=? AND u.status<>'deleted' ORDER BY u.created_at,u.id`,
          [tenantId]
        )
      ).rows;
      const result: BudgetRow[] = [];
      for (const user of users) {
        const userId = String(user['id']),
          accountId = user['account_id'] ? String(user['account_id']) : null;
        const { linked, primary } = affiliations(userId);
        const primaryTeam = linked.find((t) => t.id === primary?.team_id);
        const chain = (await this.ledger.execute(tx, 'teamAncestors', [userId, tenantId])).rows;
        const inheritedTokens = chain.find(
          (t) => BigInt(t.member_monthly_token_limit) > 0n
        )?.member_monthly_token_limit;
        const inheritedCost = chain.find(
          (t) => decimalToPicos(t.member_monthly_cost_limit) > 0n
        )?.member_monthly_cost_limit;
        let policy: BudgetRow | undefined;
        let conflict = false;
        try {
          policy = accountId
            ? await this.ledger.accountPolicy(tx, tenantId, accountId)
            : (await this.ledger.execute(tx, 'subjectPolicy', [tenantId, 'user', userId])).rows[0];
        } catch (error) {
          if (
            !(error instanceof MonthlyBudgetError) ||
            error.code !== 'billing_legacy_policy_conflict'
          )
            throw error;
          conflict = true;
        }
        const customTokens =
          policy?.status === 'active' && BigInt(policy.token_limit) > 0n
            ? BigInt(policy.token_limit) + BigInt(policy.temporary_allowance_tokens)
            : null;
        const customCost =
          policy?.status === 'active' && decimalToPicos(policy.cost_limit) > 0n
            ? decimalToPicos(policy.cost_limit) + decimalToPicos(policy.temporary_allowance_cost)
            : null;
        const baseTokens = customTokens ?? BigInt(inheritedTokens ?? defaultTokens),
          baseCost = customCost ?? decimalToPicos(inheritedCost ?? defaultCost);
        const periods = accountId
          ? await this.ledger.accountRows(tx, tenantId, accountId, month)
          : (await this.ledger.execute(tx, 'periodForSubject', [tenantId, 'user', userId, month]))
              .rows;
        const own = periods.find((r) => r.subject_type === 'account') ?? periods[0];
        const totals = accountBudgetTotals(periods);
        const tokens = own ? BigInt(own.token_limit) : baseTokens,
          cost = own ? decimalToPicos(own.cost_limit) : baseCost;
        const keyCount = hasKeys
          ? Number(
              (
                await tx.query(
                  "SELECT count(*) AS n FROM gateway_api_keys WHERE tenant_id=? AND user_id=? AND NOT deleted AND status='active' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
                  [tenantId, userId, new Date().toISOString()]
                )
              ).rows[0]!['n']
            )
          : null;
        result.push({
          ...user,
          roles: JSON.parse(String(user['roles'])),
          team_ids: linked.map((t) => t.id),
          team_names: linked.map((t) => t.name),
          primary_team_id: primaryTeam?.id ?? null,
          primary_team_name: primaryTeam?.name ?? null,
          quota_tokens: tokens.toString(),
          quota_cost: formatPicos(cost),
          token_source:
            own && tokens !== baseTokens
              ? 'period'
              : customTokens !== null
                ? 'custom'
                : inheritedTokens !== undefined
                  ? 'team'
                  : 'tenant',
          cost_source:
            own && cost !== baseCost
              ? 'period'
              : customCost !== null
                ? 'custom'
                : inheritedCost !== undefined
                  ? 'team'
                  : 'tenant',
          used_tokens: totals.usedTokens.toString(),
          used_cost: formatPicos(totals.usedCost),
          warning_thresholds: policy?.status === 'active' ? policy.warning_thresholds : null,
          overage_policy: policy?.status === 'active' ? policy.overage_policy : null,
          quota_conflict: conflict,
          api_key_count: keyCount
        });
      }
      return result;
    });
  }
  loginEvents(tenantId: string, filter: LoginEventFilter) {
    return new SqlLoginEventReader(this.engine).loginEvents(tenantId, filter);
  }
}
