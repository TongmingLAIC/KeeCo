import type { LocalProjectFolders } from '@keeco/plugins/projects';
import type { SessionScope } from '@keeco/plugins/shell';
import type { SessionWorkspaces } from '@keeco/execution-plane';

type Actor = { tenantId: string; userId: string };

/** The one place a session is turned into the directory its capabilities act in: the folder
 * of its project, the folder selected for it, otherwise its own working directory; with the
 * folders its owner granted to it besides. */
export function localSessionScopes(input: {
  localFolders: LocalProjectFolders | undefined;
  workspaces: SessionWorkspaces;
  target(actor: Actor, sessionId: string): Promise<{ projectId: string; lifecycle: string }>;
  codingRoot(actor: Actor, sessionId: string): Promise<string | null>;
  sourceDigest(actor: Actor, id: string): Promise<string>;
}) {
  const { localFolders, workspaces, target, codingRoot } = input;
  return async (actor: Actor, sessionId: string): Promise<SessionScope> => {
    const directories = (await localFolders?.sessionDirectories(actor, sessionId)) ?? [];
    // A revoked or narrowed folder ends commands that were granted it.
    const keepDirectories = async () => {
      if (!directories.length) return;
      const current = (await localFolders?.sessionDirectories(actor, sessionId)) ?? [];
      for (const directory of directories)
        if (!current.some((d) => d.path === directory.path && d.access === directory.access))
          throw Error('session_scope_changed');
    };
    if (!localFolders || !(await codingRoot(actor, sessionId))) {
      const workspace = await workspaces.access(actor, sessionId);
      return {
        kind: 'session-workspace',
        id: workspace.id,
        revision: workspace.revision,
        root: workspace.path,
        directories,
        validate: async () => {
          // A project or folder bound meanwhile is the scope of later calls.
          if (localFolders && (await codingRoot(actor, sessionId)))
            throw Error('session_scope_changed');
          await workspace.validate();
          await keepDirectories();
        },
        authorize: async () => {}
      };
    }
    const bound = await target(actor, sessionId);
    const access = await localFolders.access(actor, bound.projectId, 'projects.execute');
    return {
      kind: (await localFolders.sessionFolder(actor, sessionId)) ? 'session-folder' : 'project',
      id: bound.projectId,
      revision: access.revision,
      root: access.path,
      directories,
      sourceDigest: () => input.sourceDigest(actor, bound.projectId),
      validate: async () => {
        const current = await target(actor, sessionId);
        if (current.projectId !== bound.projectId || current.lifecycle !== 'active')
          throw Error('session_scope_changed');
        await access.validate();
        await keepDirectories();
      },
      authorize: async () => {
        for (const permission of [
          'projects.files.read',
          'projects.files.write',
          'projects.git'
        ] as const)
          await localFolders.assertApplicationPermission(actor, permission);
      }
    };
  };
}
