import type { SqliteDatabase } from '@keeco/storage';
import type { PluginRegistration } from '../mount.js';
import type { PersonalLocalSessionServices } from '../personal-local.js';
import type { openSqliteProjects } from '@keeco/session';

export interface PersonalResourceHost {
  database: SqliteDatabase;
  sessions: PersonalLocalSessionServices;
  projects: Awaited<ReturnType<typeof openSqliteProjects>>;
}
export type PersonalResource = (host: PersonalResourceHost) => PluginRegistration;
