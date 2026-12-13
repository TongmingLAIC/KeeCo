import type { Pool } from 'pg';
import { SqlProjectFiles } from './project-files-store.js';
import { pgProjects } from './projects-pg.js';

/** The Web host's project files. */
export function pgProjectFiles(pool: Pool): SqlProjectFiles {
  return new SqlProjectFiles(pgProjects(pool));
}
