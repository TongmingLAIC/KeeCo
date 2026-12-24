import type { Pool } from 'pg';

/**
 * The agent platform store selects every declared column, so a rehearsal
 * replayed below 0098 cannot seed through it until the schema carries the
 * avatar, A2A switch, localization, audience and source evidence columns
 * later migrations add. The store also reads agents.name as the JSON text
 * 0305/0306 leave behind.
 */
export async function addCurrentAgentColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  // 0305 drops the text length check before the same type change.
  await pool.query('ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_name_check');
  await pool.query('ALTER TABLE agents ALTER COLUMN name TYPE jsonb USING to_jsonb(name)');
  await pool.query(`ALTER TABLE agents
    ADD COLUMN IF NOT EXISTS avatar_ref text,
    ADD COLUMN IF NOT EXISTS a2a_disabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"zh-CN","translations":{}}'`);
  await pool.query('ALTER TABLE agent_drafts ADD COLUMN IF NOT EXISTS source_evidence jsonb');
  await pool.query('ALTER TABLE agent_candidates ADD COLUMN IF NOT EXISTS source_evidence jsonb');
  await pool.query(`ALTER TABLE agent_releases
    ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'store',
    ADD COLUMN IF NOT EXISTS i18n jsonb`);
}

/**
 * Undoes `addCurrentAgentColumns` before a rehearsal applies the real chain
 * from `migrations/`, whose 0223–0361 would otherwise meet the shimmed columns.
 */
export async function dropCurrentAgentColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(
    'ALTER TABLE agents DROP COLUMN IF EXISTS avatar_ref, DROP COLUMN IF EXISTS a2a_disabled, DROP COLUMN IF EXISTS i18n'
  );
  await pool.query("ALTER TABLE agents ALTER COLUMN name TYPE text USING name #>> '{}'");
  await pool.query(
    'ALTER TABLE agents ADD CONSTRAINT agents_name_check CHECK (length(name) > 0 AND length(name) <= 200)'
  );
  await pool.query('ALTER TABLE agent_drafts DROP COLUMN IF EXISTS source_evidence');
  await pool.query('ALTER TABLE agent_candidates DROP COLUMN IF EXISTS source_evidence');
  await pool.query(
    'ALTER TABLE agent_releases DROP COLUMN IF EXISTS audience, DROP COLUMN IF EXISTS i18n'
  );
}
