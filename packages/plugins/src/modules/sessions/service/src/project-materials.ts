export type { ProjectMaterialDocument, ProjectMaterialStore } from './project-store.js';
import type { Pool } from 'pg';
import { SqlProjectMaterials } from './project-materials-store.js';
import { pgProjects } from './projects-pg.js';

/** The Web host's project materials. */
export function pgProjectMaterials(pool: Pool): SqlProjectMaterials {
  return new SqlProjectMaterials(pgProjects(pool));
}
