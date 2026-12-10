import { type SqliteDriverPort } from '@keeco/storage/driver';

export async function applySkillHubContributionSchema(
  db: Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>
): Promise<void> {
  await db.migrate('skill-hub-contributions', 1, [
    {
      sql: `CREATE TABLE skill_hub_contributions(
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,account_id TEXT NOT NULL,source_key TEXT NOT NULL,
      skill_id TEXT NOT NULL,community_user_id TEXT NOT NULL,facts TEXT NOT NULL,
      UNIQUE(tenant_id,account_id,source_key,skill_id,community_user_id))`
    }
  ]);
}
