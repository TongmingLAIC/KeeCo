import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';

/**
 * The session store selects every declared column, so a rehearsal that stays
 * on a schema below 1117 cannot drive it until the later additive migrations
 * have run. These are applied by hand in file order and the rehearsal's ledger
 * keeps its own version, so a test that later runs the full chain must not
 * call this. 0319 also creates peer grant tables that need later identity
 * tables, so only its draft column is added here.
 */
const ADDITIVE_SESSION_MIGRATIONS = [
  '0293_session_goal_attention.sql',
  '0294_session_goal_completion.sql',
  '0314_session_import_origin.sql',
  '0389_session_agent_draft_targets.sql',
  '0422_session_queue_position.sql',
  '0800_session_core_columns.sql',
  '1010_session_admission_columns.sql',
  '1116_session_project_file_receipts.sql',
  '1117_workspace_file_receipts.sql'
] as const;

export async function applyCurrentSessionColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  for (const name of ADDITIVE_SESSION_MIGRATIONS)
    await pool.query(await readFile(resolve('migrations', name), 'utf8'));
  await pool.query('ALTER TABLE session_drafts ADD COLUMN IF NOT EXISTS peer_binding jsonb');
}
