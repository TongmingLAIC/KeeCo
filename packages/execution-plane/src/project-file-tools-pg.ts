import type { Pool } from 'pg';
import { pgProjectFiles, pgProjects, ownedSessionProjectFile } from '@keeco/plugins/sessions';
import type { ProjectFileToolStorage } from './project-file-tools.js';
import { withWebProjectFileWrite } from './web-application-call.js';

export function pgProjectFileToolStorage(pool: Pool): ProjectFileToolStorage {
  const files = pgProjectFiles(pool);
  const projects = pgProjects(pool);
  return {
    files,
    target: (actor, sessionId) => ownedSessionProjectFile(projects, actor, sessionId),
    writeBound(input, resolveProject) {
      const { actor, sessionId, native, path, content, expectedVersion } = input;
      const args = { path, content, expectedVersion };
      return withWebProjectFileWrite(pool, native, actor, sessionId, args, async () =>
        files.write(actor, await resolveProject(), args)
      );
    }
  };
}
