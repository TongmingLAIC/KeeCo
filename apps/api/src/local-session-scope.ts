import type { LocalProjectFolders } from '@keeco/plugins/composition/libraries/workspace/folders';
import type { SessionScope } from '@keeco/plugins/composition/libraries/workspace/shell';
import type { SessionWorkspaces } from '@keeco/execution-plane';

type Actor = { tenantId: string; userId: string };

/** Project and session grants are independent. An explicit write grant still applies
 * when the other scope only granted read access to the same directory. */
export function commandDirectories(
  session: SessionScope['directories'],
  project: SessionScope['directories']
): SessionScope['directories'] {
  const accessByPath = new Map<string, 'read' | 'write'>();
  for (const { path, access } of [...session, ...project])
    if (accessByPath.get(path) !== 'write') accessByPath.set(path, access);
  return Array.from(accessByPath, ([path, access]) => ({ path, access }));
}

/** The one place a session is turned into the directory its capabilities act in: the folder
 * of its project, the folder selected for it, otherwise its own working directory; with the
 * folders its owner granted to it besides. */
export function localSessionScopes(input: {
  localFolders: LocalProjectFolders | undefined;
  workspaces: SessionWorkspaces;
  target(actor: Actor, sessionId: string): Promise<{ projectId: string; lifecycle: string }>;
  codingRoot(actor: Actor, sessionId: string): Promise<string | null>;
  sourceFiles(actor: Actor, id: string): Promise<Readonly<Record<string, string>>>;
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
    if (bound.lifecycle !== 'active') throw Error('session_scope_changed');
    const access = await localFolders.access(actor, bound.projectId, 'projects.execute');
    const kind = (await localFolders.sessionFolder(actor, sessionId))
      ? 'session-folder'
      : 'project';
    const readProjectDirectories = () =>
      localFolders.projectDirectories(actor, bound.projectId, access.revision);
    const projectFolders = kind === 'project' ? await readProjectDirectories() : [];
    return {
      kind,
      id: bound.projectId,
      revision: access.revision,
      root: access.path,
      directories: commandDirectories(directories, projectFolders),
      sourceFiles: () => input.sourceFiles(actor, bound.projectId),
      validate: async () => {
        const current = await target(actor, sessionId);
        if (current.projectId !== bound.projectId || current.lifecycle !== 'active')
          throw Error('session_scope_changed');
        await access.validate();
        await keepDirectories();
        if (projectFolders.length) {
          const live = await readProjectDirectories();
          for (const folder of projectFolders)
            if (
              !live.some(
                (entry) =>
                  entry.id === folder.id &&
                  entry.path === folder.path &&
                  entry.access === folder.access
              )
            )
              throw Error('session_scope_changed');
        }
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
