/** Operator recovery; never infer remote completion merely from elapsed time. */
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, SqliteDatabase } from '@keeco/storage';
import { SqlBudgetReservations, openSqliteBudgetReservations } from '@keeco/quota';

const args = process.argv.slice(2);
const option = (key: string) => {
  const index = args.indexOf(key);
  return index < 0 ? undefined : args[index + 1];
};
const configPath = option('--config'),
  sqlitePath = option('--sqlite');
if ((!configPath && !sqlitePath) || (configPath && sqlitePath))
  throw new Error(
    'Choose exactly one explicit --config PATH or --sqlite PATH. Default action lists pending holds.'
  );
const config = configPath ? await loadConfig(configPath) : undefined;
if (config && !config.database) throw new Error('PostgreSQL database configuration required');
const pool = config?.database
  ? createPool({ ...config.database, maxConnections: 1 }, () => {})
  : undefined;
const db = sqlitePath ? await SqliteDatabase.open(sqlitePath) : undefined;
try {
  const store = pool
    ? new SqlBudgetReservations(postgresEngine(pool, { detached: true }))
    : await openSqliteBudgetReservations(db!);
  const id = option('--confirm-ended');
  if (id) {
    if (!args.includes('--upstream-terminal-verified'))
      throw new Error(
        'Verify the specific upstream attempt ended, then add --upstream-terminal-verified. This charges its full reservation.'
      );
    await store.confirmEnded(id);
    console.log(JSON.stringify({ id, confirmed: true, charge: 'full-reservation' }));
  } else console.log(JSON.stringify(await store.pending(100), null, 2));
} finally {
  await pool?.end();
  await db?.close();
}
