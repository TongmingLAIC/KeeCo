import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';

export async function seedHistoricalSession(
  pool: Pool,
  input: {
    sessionId: string;
    tenantId: string;
    workspaceId: string;
    ownerId: string;
    title: string;
    now: Date;
  }
) {
  const { sessionId, tenantId, workspaceId, ownerId, title, now } = input;
  const { rows } = await pool.query<{ stop_epoch: string }>(
    `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,title,created_at,updated_at)
     VALUES ($1,$2,$3,'human',$4,$5,$6,$6) RETURNING stop_epoch`,
    [sessionId, tenantId, workspaceId, ownerId, title, now]
  );
  await pool.query(
    `INSERT INTO session_memberships
     (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,created_at,updated_at)
     VALUES ($1,$2,$3,'human',$4,'owner',true,$5,$5)`,
    [newEntityId(), sessionId, tenantId, ownerId, now]
  );
  return { stopEpoch: Number(rows[0]!.stop_epoch) };
}

/** Add only the current Session columns needed alongside the original legacy tables. */
export async function migrateSessionColumns(
  pool: Pool,
  surface: 'read' | 'write' | 'delegation' = 'read'
) {
  const files = ['0314_session_import_origin.sql', '0389_session_agent_draft_targets.sql'];
  if (surface !== 'read') files.push('0800_session_core_columns.sql');
  if (surface === 'delegation') {
    files.unshift('0262_session_question_sources.sql');
    files.push(
      '0822_run_principal_columns.sql',
      '0993_session_delegation_lists.sql',
      '1010_session_admission_columns.sql',
      '1111_session_delegation_list_contract.sql'
    );
  }
  for (const file of files) {
    await pool.query(await readFile(resolve('migrations', file), 'utf8'));
  }
}

/** Historical readers join retired resource rows to current Session and Run authorities.
 * Both schemas belong exclusively to this fixture. Current tables resolve first. */
export async function withRetiredTables(
  database: Parameters<typeof createPool>[0],
  executionScope?: string
) {
  const historical = database.schema + '_history';
  const legacy = createPool({ ...database, schema: historical }, () => {});
  try {
    await migrate(legacy, resolve('migrations'), historical, { throughVersion: '0202' });
    const reader = createPool(
      { ...database, schema: database.schema + ',' + historical },
      () => {},
      executionScope
    );
    return {
      reader,
      legacy,
      async close() {
        await reader.end();
        try {
          await legacy.query(`DROP SCHEMA IF EXISTS "${historical}" CASCADE`);
        } finally {
          await legacy.end();
        }
      }
    };
  } catch (error) {
    try {
      await legacy.query(`DROP SCHEMA IF EXISTS "${historical}" CASCADE`);
    } finally {
      await legacy.end();
    }
    throw error;
  }
}
