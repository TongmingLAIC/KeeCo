import { projectWorkspaceFolderSlug } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import { projectApplicationGuardOf, ProjectError, type SqlProjects } from '@keeco/session/portable';
import type { TrustedFileFacility } from '../src/trusted-files.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';

export function attachMobileWorkspaces(
  projects: SqlProjects,
  files: TrustedFileFacility,
  resolve: () => Promise<TrustedLocalOwnerView | null>
) {
  try {
    if (JSON.parse(files.call('workspace.supported', '{}')).value !== true) return;
  } catch {
    return;
  }
  const ownerOf = async (actor: { tenantId: string; userId: string }) => {
    const current = await resolve();
    if (
      current?.scope.status !== 'active' ||
      current.scope.tenantId !== actor.tenantId ||
      current.scope.userId !== actor.userId
    )
      throw new ProjectError('project_denied', '当前账号不可创建项目。');
    return sha256Hex(current.ownerId);
  };
  const prepare = async (actor: { tenantId: string; userId: string }, name: string) => {
    const owner = await ownerOf(actor);
    const leaf =
      Array.from(projectWorkspaceFolderSlug(name)).slice(0, 48).join('') + '-' + newEntityId();
    const result = JSON.parse(files.call('workspace.prepare', JSON.stringify({ owner, leaf })));
    const { device, inode } = result.value ?? {};
    if (typeof device !== 'string' || !device || typeof inode !== 'string' || !inode)
      throw new ProjectError('project_unavailable', '无法创建项目目录，请检查设备存储空间。');
    // The absolute sandbox container can change on app updates and must never cross the bridge.
    return {
      folder: { path: 'Projects/' + owner + '/' + leaf, device, inode },
      workspaceSource: 'data-root-fallback' as const,
      async validate() {
        if ((await ownerOf(actor)) !== owner)
          throw new ProjectError('project_denied', '当前账号已变更。');
      },
      async discard() {
        const removed = files.call(
          'workspace.discard',
          JSON.stringify({ owner, leaf, device, inode })
        );
        if (JSON.parse(removed).value !== true) throw new Error('workspace_cleanup_failed');
      }
    };
  };
  projects.attachDefaultWorkspace(prepare);
  return async (permissions: Parameters<typeof projectApplicationGuardOf>[0]) => {
    const live = await resolve();
    if (live?.scope.status !== 'active') return;
    const actor = { tenantId: live.scope.tenantId, userId: live.scope.userId };
    const policy = projectApplicationGuardOf(permissions);
    const required = ['projects.manage', 'projects.files.read', 'projects.files.write'] as const;
    const unbound = await policy.withPermissions(actor, required, () =>
      projects.unboundWorkspaces(actor)
    );
    if (!unbound.length) return;
    const existing: string[] = [];
    for (const table of ['project_files', 'project_directories', 'local_code_files'])
      if ((await projects.engine.describe(table)).length) existing.push(table);
    for (const { id, revision } of unbound) {
      try {
        await policy.withPermissions(actor, required, async () => {
          const project = await projects.get(actor, id);
          if (
            project.localFolder ||
            project.repository ||
            project.lifecycle !== 'active' ||
            project.revision !== revision
          )
            return;
          const prepared = await prepare(actor, project.name);
          let committed = false;
          try {
            await projects.setLocalFolder(
              actor,
              id,
              revision,
              prepared.folder,
              prepared.validate,
              prepared.workspaceSource,
              async (tx) => {
                // A restored desktop workspace must keep its original file history.
                for (const table of existing)
                  if (
                    (await tx.query(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`, [id])).rows
                      .length
                  )
                    throw new Error('workspace_files_present');
                return () => {
                  committed = true;
                };
              }
            );
          } finally {
            if (!committed) await prepared.discard();
          }
        });
      } catch {
        // A busy project, a changed grant or unavailable storage must not block login.
      }
    }
  };
}
