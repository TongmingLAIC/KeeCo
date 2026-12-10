import { dirname } from 'node:path';
import type { SqliteDatabase } from '@keeco/storage/local';
import { sqliteProjects } from '@keeco/session';
import { LocalProjectFolders } from '@keeco/plugins/projects';
import { LocalRepositoryPushes } from '@keeco/plugins/project-files';
import { ensureTestLocalOwner } from './local-owner.js';

/** Prepare the host's actual owner, push ledger and verification migrations on isolated storage. */
export async function prepareLocalRepositoryPush(db: SqliteDatabase) {
  const owner = await ensureTestLocalOwner(db);
  const projects = sqliteProjects(db);
  const folders = new LocalProjectFolders(projects, dirname(db.path), async () => null);
  await new LocalRepositoryPushes(db, projects, folders).initialize();
  return owner;
}
