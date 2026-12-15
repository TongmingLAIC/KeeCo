import type { Pool } from 'pg';

/**
 * Copies stored rows between fixtures the way a real writer would: only the
 * columns a table accepts. PostgreSQL refuses any value but DEFAULT for a
 * generated column, so a `SELECT *` over jsonb_populate_record fails once a
 * table grows one.
 */
export async function writableColumns(pool: Pick<Pool, 'query'>, table: string): Promise<string[]> {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Invalid table: ${table}`);
  const { rows } = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND is_generated = 'NEVER'
      ORDER BY ordinal_position`,
    [table]
  );
  return rows.map((row) => row.column_name);
}

/** Inserts `record` as one row of `table`, naming every writable column. */
export async function insertRecordCopy(
  pool: Pick<Pool, 'query'>,
  table: string,
  record: Record<string, unknown>
): Promise<void> {
  const columns = (await writableColumns(pool, table)).map((name) => `"${name}"`);
  await pool.query(
    `INSERT INTO "${table}" (${columns.join(',')})
     SELECT ${columns.join(',')} FROM jsonb_populate_record(NULL::"${table}", $1::jsonb)`,
    [JSON.stringify(record)]
  );
}
