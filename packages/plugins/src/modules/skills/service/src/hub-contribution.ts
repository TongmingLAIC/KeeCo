import { defineTable, sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';

export interface HubContribution {
  id: string;
  tenantId: string;
  accountId: string;
  sourceKey: string;
  skillId: string;
  communityUserId: string;
  remoteAssetId: string;
  slug: string;
  version: string;
  reviewStatus: string;
  requestDigest?: string;
  mode?: 'create' | 'update' | 'fork';
}
export interface HubContributionStore {
  get(
    tenantId: string,
    accountId: string,
    sourceKey: string,
    skillId: string,
    communityUserId: string
  ): Promise<HubContribution | null>;
  save(value: Omit<HubContribution, 'id'>): Promise<HubContribution>;
}
const KEY =
  'tenant_id = ? AND account_id = ? AND source_key = ? AND skill_id = ? AND community_user_id = ?';

/** The contribution store of every host; the host supplies the engine. */
export class SqlHubContributionStore implements HubContributionStore {
  constructor(private readonly engine: StorageEngine) {}
  async get(
    tenantId: string,
    accountId: string,
    sourceKey: string,
    skillId: string,
    communityUserId: string
  ) {
    const row = (
      await this.engine.query(`SELECT facts FROM skill_hub_contributions WHERE ${KEY}`, [
        tenantId,
        accountId,
        sourceKey,
        skillId,
        communityUserId
      ])
    ).rows[0];
    return row ? (JSON.parse(String(row['facts'])) as HubContribution) : null;
  }
  /** A contribution keeps the id it was first stored with. */
  async save(value: Omit<HubContribution, 'id'>) {
    const key = [
      value.tenantId,
      value.accountId,
      value.sourceKey,
      value.skillId,
      value.communityUserId
    ];
    const created = { ...value, id: newEntityId() };
    const inserted = await this.engine.query(
      `INSERT INTO skill_hub_contributions
         (id, tenant_id, account_id, source_key, skill_id, community_user_id, facts)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, account_id, source_key, skill_id, community_user_id) DO NOTHING
       RETURNING id`,
      [created.id, ...key, JSON.stringify(created)]
    );
    if (inserted.rows[0]) return created;
    const prior = (
      await this.engine.query(`SELECT id FROM skill_hub_contributions WHERE ${KEY}`, key)
    ).rows[0];
    if (!prior) throw new Error('skill_hub_contribution_unavailable');
    const record = { ...value, id: String(prior['id']) };
    await this.engine.query(`UPDATE skill_hub_contributions SET facts = ? WHERE ${KEY}`, [
      JSON.stringify(record),
      ...key
    ]);
    return record;
  }
}

export const skillHubContributionsTable = defineTable({
  name: 'skill_hub_contributions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    account_id: { type: 'text' },
    source_key: { type: 'text' },
    skill_id: { type: 'text' },
    community_user_id: { type: 'text' },
    facts: { type: 'json' }
  },
  unique: [['tenant_id', 'account_id', 'source_key', 'skill_id', 'community_user_id']]
});

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteHubContributionStore(
  db: SqliteDatabase
): Promise<SqlHubContributionStore> {
  await db.migrate('skill-hub-contributions', 1, [
    {
      sql: `CREATE TABLE skill_hub_contributions(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,account_id TEXT NOT NULL,source_key TEXT NOT NULL,
      skill_id TEXT NOT NULL,community_user_id TEXT NOT NULL,facts TEXT NOT NULL,
      UNIQUE(tenant_id,account_id,source_key,skill_id,community_user_id))`
    }
  ]);
  return new SqlHubContributionStore(sqliteEngine(db));
}
