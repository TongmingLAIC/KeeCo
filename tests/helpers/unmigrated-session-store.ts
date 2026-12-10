import { SqlSessionStore, sqliteSessionProjects } from '@keeco/session';
import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';

/** A session store over a database whose sessions schema the test migrates itself. */
export function unmigratedSessionStore(database: SqliteDatabase): SqlSessionStore {
  return new SqlSessionStore(sqliteEngine(database), sqliteSessionProjects(database));
}
