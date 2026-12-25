import { WORKSPACE_FALLBACK_DIR_NAME, type SqliteDatabase } from '@keeco/storage/local';
import { initializeCodingRoots } from '@keeco/local-schema';
import { SessionFolders } from './session-folders.js';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from './application-policy.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ProjectError, type ProjectActor, type SqlProjects } from '@keeco/session';
import type { Context, Plugin } from '@keeco/cordis';
import {
  parseProjectGitStatus,
  projectFilePathSchema,
  projectWorkspaceFolderSlug,
  repositoryCloneDirectorySchema,
  workspaceRootSourceSchema,
  type ProjectWorkspaceResolution,
  type WorkspaceRootSource,
  type projectCreateSchema
} from '@keeco/contracts';
import type { z } from 'zod';
import { gitNullDevice, localGitMetadata } from '../../libraries/workspace/local-git-metadata.js';
import { stageProjectFiles } from './workspace-transfer.js';
import { searchLocalPathNames } from './local-path-names.js';
import type { LocalPathQuery } from '../../libraries/desktop/path-query.js';

const execute = promisify(execFile);
const within = (root: string, path: string) => {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
};
const unavailable = () =>
  new ProjectError('project_unavailable', '本地目录不可用或已被替换，请检查原文件夹。');

async function requireNoWorktreeConfig(gitDir: string) {
  try {
    await lstat(join(gitDir, 'config.worktree'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  throw new ProjectError(
    'project_unavailable',
    '当前 Git 读取仅支持没有独立 config.worktree 文件的工作树。'
  );
}

import type {
  Folder,
  SelectedAuxiliary,
  SavedAuxiliary,
  LocalCloneDirectoryReceipt
} from '../../libraries/workspace/folders.js';
export type { LocalCloneDirectoryReceipt } from '../../libraries/workspace/folders.js';
type Selection = {
  purpose: 'project' | 'session' | 'auxiliary';
  actor: string;
  ownerId: string;
  folder: Folder;
  expiresAt: number;
  claim?: { command: string | symbol; pending: number; committed: boolean };
};

function requireSeparateFolders(main: Folder, auxiliary: readonly Folder[]) {
  const checked = [main];
  for (const folder of auxiliary) {
    if (
      checked.some(
        (other) =>
          (other.device === folder.device && other.inode === folder.inode) ||
          within(other.path, folder.path) ||
          within(folder.path, other.path)
      )
    )
      throw new ProjectError(
        'project_conflict',
        '项目文件夹不能重复或相互包含，请选择其他文件夹。'
      );
    checked.push(folder);
  }
}

/** Desktop authority: HTTP/model arguments cannot supply a filesystem root. */
export class LocalProjectFolders {
  private active = true;
  private application?: ProjectApplicationGuard;
  /** Only the trusted composition may attach the existing application authority. */
  attachApplicationGuard(application: ProjectApplicationGuard) {
    if (this.application) throw new Error('project_application_already_attached');
    this.application = application;
  }
  withApplicationPermission<T>(
    actor: ProjectActor,
    permission: ProjectApplicationPermission,
    task: () => Promise<T>
  ): Promise<T> {
    return this.application ? this.application.withPermissions(actor, [permission], task) : task();
  }
  assertApplicationPermission(
    actor: ProjectActor,
    permission: ProjectApplicationPermission
  ): Promise<void> {
    if (this.application?.assertPermission)
      return this.application.assertPermission(actor, permission);
    return this.withApplicationPermission(actor, permission, async () => undefined);
  }
  private readonly lifetime = new AbortController();
  private choosing = false;
  private readonly selections = new Map<string, Selection>();
  constructor(
    private readonly projects: SqlProjects,
    private readonly dataRoot: string,
    private readonly pick: () => Promise<string | null>,
    private readonly sessions?: SessionFolders,
    private readonly searchHome = homedir(),
    /** Default-workspace ladder resolved by the trusted host; absent = capability off. */
    private readonly resolveWorkspaceRoot?: () => Promise<ProjectWorkspaceResolution>
  ) {}
  private owner(actor: ProjectActor) {
    if (!this.active) throw unavailable();
    return `${actor.tenantId}:${actor.userId}`;
  }
  private async identify(selected: string, source?: WorkspaceRootSource): Promise<Folder> {
    if (!this.active) throw unavailable();
    if (!isAbsolute(selected)) throw unavailable();
    const path = await realpath(selected);
    const home = await realpath(homedir());
    const data = await realpath(this.dataRoot);
    const managed =
      source === 'data-root-fallback' &&
      dirname(path) === join(data, WORKSPACE_FALLBACK_DIR_NAME) &&
      repositoryCloneDirectorySchema.safeParse(basename(path)).success;
    const protectedRoots = [
      '/Applications',
      '/System',
      '/Library',
      '/usr',
      '/bin',
      '/sbin',
      '/dev',
      '/private/etc',
      '/private/var/db',
      '/private/var/root'
    ];
    if (
      within(path, home) ||
      within(path, data) ||
      (within(data, path) && !managed) ||
      protectedRoots.some((root) => within(root, path)) ||
      (managed ? [basename(path)] : path.split(sep)).some(
        (part) => part.startsWith('.') || part.endsWith('.app')
      )
    )
      throw new ProjectError(
        'project_denied',
        '请选择具体项目文件夹。主目录、系统目录、KeeCo 数据目录及包含该数据目录的上级目录均不可用。新建项目时，请选择项目子文件夹。'
      );
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable();
    return { path, device: String(stat.dev), inode: String(stat.ino) };
  }
  private async validate(folder: Folder) {
    try {
      const current = await this.identify(folder.path, folder.workspaceSource);
      if (
        current.path !== folder.path ||
        current.device !== folder.device ||
        current.inode !== folder.inode
      )
        throw unavailable();
      return current;
    } catch {
      throw unavailable();
    }
  }
  async choose(actor: ProjectActor, purpose: Selection['purpose'] = 'project') {
    // Native dialogs can remain open while the owner or application permission
    // changes. Revalidate before opening and before issuing a selection token.
    const validate = async () => {
      this.owner(actor);
      if (purpose !== 'session') {
        await this.projects.list(actor);
        await this.assertApplicationPermission(actor, 'projects.manage');
      }
      const ownerId = await this.projects.ownerId(actor);
      this.owner(actor);
      return ownerId;
    };
    const ownerId = await validate();
    if (this.choosing) throw new ProjectError('project_conflict', '文件夹选择窗口已打开。');
    this.choosing = true;
    try {
      for (const [token, entry] of this.selections)
        if (entry.expiresAt < Date.now()) this.selections.delete(token);
      const path = await this.pick().catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'host_control_timeout')
          throw new ProjectError(
            'project_unavailable',
            '文件夹选择已超时，请关闭系统选择窗口后重试。'
          );
        throw error;
      });
      this.owner(actor);
      if (!path) return null;
      const folder = await this.identify(path);
      if ((await validate()) !== ownerId)
        throw new ProjectError('project_denied', '本机所有者已变化，请重新选择文件夹。');
      // An opaque, short-lived selection capability, never an entity ID.
      const token = randomBytes(32).toString('base64url');
      // A project form holds the main selection and multiple independent auxiliary selections.
      if (purpose !== 'auxiliary')
        for (const [key, entry] of this.selections)
          if (entry.actor === this.owner(actor) && entry.purpose !== 'auxiliary')
            this.selections.delete(key);
      this.selections.set(token, {
        purpose,
        actor: this.owner(actor),
        ownerId,
        folder,
        expiresAt: Date.now() + 600_000
      });
      return { token, path: folder.path, name: basename(folder.path) };
    } finally {
      this.choosing = false;
    }
  }
  private selected(
    actor: ProjectActor,
    ownerId: string,
    token: string,
    purpose: Selection['purpose']
  ) {
    const selection = this.selections.get(token);
    if (
      !selection ||
      selection.purpose !== purpose ||
      selection.actor !== this.owner(actor) ||
      selection.ownerId !== ownerId ||
      selection.expiresAt < Date.now()
    )
      throw new ProjectError('project_denied', '文件夹选择已过期，请重新选择。');
    return selection.folder;
  }
  /** A settings selection is single-use. A create selection can retry that same command only. */
  private async commitSelections<T>(
    choices: readonly (SelectedAuxiliary | SavedAuxiliary)[],
    command: string | symbol,
    commit: () => Promise<T>
  ) {
    const entries = choices.flatMap((choice) => {
      if (!('selectionToken' in choice)) return [];
      const selection = this.selections.get(choice.selectionToken);
      if (
        !selection ||
        selection.expiresAt < Date.now() ||
        (selection.claim && selection.claim.command !== command)
      )
        throw new ProjectError('project_denied', '请重新选择要添加的辅助文件夹。');
      return [selection];
    });
    const claims = entries.map((selection) => {
      const claim = (selection.claim ??= { command, pending: 0, committed: false });
      claim.pending++;
      return { selection, claim };
    });
    try {
      const result = await commit();
      for (const { claim } of claims) claim.committed = true;
      return result;
    } finally {
      for (const { selection, claim } of claims)
        if (--claim.pending === 0 && !claim.committed) delete selection.claim;
    }
  }
  async create(
    actor: ProjectActor,
    input: z.infer<typeof projectCreateSchema>,
    token: string,
    auxiliary: SelectedAuxiliary[] = []
  ) {
    return this.withApplicationPermission(actor, 'projects.create', async () => {
      const ownerId = await this.projects.ownerId(actor);
      const folder = await this.validate(this.selected(actor, ownerId, token, 'project'));
      // Retain the token briefly so a lost HTTP response can safely retry the command.
      if (!auxiliary.length) return this.projects.create(actor, input, folder);
      return this.withApplicationPermission(actor, 'projects.manage', async () => {
        const auxiliaryFolders = auxiliary.map(({ selectionToken, access }) => ({
          ...this.selected(actor, ownerId, selectionToken, 'auxiliary'),
          access
        }));
        requireSeparateFolders(folder, auxiliaryFolders);
        await Promise.all(auxiliaryFolders.map((item) => this.validate(item)));
        return this.commitSelections(auxiliary, input.commandKey, () =>
          this.projects.create(actor, input, { ...folder, auxiliaryFolders })
        );
      });
    });
  }
  /**
   * Default workspace (feat/project-default-workspace). The client supplies a
   * folder NAME only — never a path. The root comes from the host's trusted
   * ladder (personal.workspaceRoot → D: with headroom → largest other volume →
   * dataRoot/workspaces), so the only client-controlled bytes are the final
   * segment, validated by repositoryCloneDirectorySchema and re-asserted to
   * stay inside the root. Existing folders are never overwritten.
   */
  private workspaceResolution() {
    if (!this.resolveWorkspaceRoot)
      throw new ProjectError('project_unavailable', '此宿主不支持默认工作区，请手动选择文件夹。');
    return this.resolveWorkspaceRoot();
  }
  private toSource(resolution: ProjectWorkspaceResolution): WorkspaceRootSource {
    return workspaceRootSourceSchema.parse(resolution.source);
  }
  /** Ensures the root, joins the name, and re-asserts containment. */
  private async materializeWorkspaceFolder(
    resolution: ProjectWorkspaceResolution,
    folderName: string,
    exclusive = false
  ): Promise<Folder> {
    folderName = repositoryCloneDirectorySchema.parse(folderName);
    if (!isAbsolute(resolution.root)) throw unavailable();
    const root = resolve(resolution.root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const rootReal = await realpath(root);
    if (
      resolution.source === 'data-root-fallback' &&
      rootReal !== join(await realpath(this.dataRoot), WORKSPACE_FALLBACK_DIR_NAME)
    )
      throw unavailable();
    const target = join(rootReal, folderName);
    // The schema forbids separators and reserved device names; this assertion
    // is the defense in depth the design requires before any disk write.
    if (!within(rootReal, target) || target === rootReal) throw unavailable();
    const conflict = () =>
      new ProjectError('project_conflict', '目标文件夹已经存在，请更换名称；已有内容不会被覆盖。');
    const ensure = async () => {
      try {
        await mkdir(target, { mode: 0o700 });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (exclusive) throw conflict();
      }
      // EEXIST: an idempotent command retry (or a lost response) lands here
      // with the folder it created itself. Adopting an EMPTY directory keeps
      // that retry safe; any existing content still refuses, never overwrites.
      const stat = await lstat(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw unavailable();
      const entries = await readdir(target);
      if (entries.length) throw conflict();
    };
    try {
      await ensure();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        // The root was removed between the two mkdirs; recreate it once.
        await mkdir(rootReal, { recursive: true, mode: 0o700 });
        await ensure();
      } else throw error;
    }
    const stat = await lstat(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unavailable();
    return {
      path: target,
      device: String(stat.dev),
      inode: String(stat.ino),
      workspaceSource: this.toSource(resolution)
    };
  }
  private async freshWorkspace(
    actor: ProjectActor,
    name: string,
    permission: 'projects.create' | 'projects.manage'
  ) {
    this.owner(actor);
    await this.assertApplicationPermission(actor, permission);
    const resolution = await this.workspaceResolution();
    const slug = projectWorkspaceFolderSlug(name);
    const base =
      repositoryCloneDirectorySchema.safeParse(slug).success &&
      !slug.toLowerCase().endsWith('.app') &&
      Buffer.byteLength(slug) <= 240
        ? slug
        : 'project';
    const create = (name: string) => this.materializeWorkspaceFolder(resolution, name, true);
    const folder = await create(base).catch((error: unknown) => {
      if (!(error instanceof ProjectError && error.code === 'project_conflict')) throw error;
      return create(
        `${projectWorkspaceFolderSlug(base.slice(0, 80))}-${randomBytes(5).toString('hex')}`
      );
    });
    const discard = async () => {
      try {
        await this.validate(folder);
        await rmdir(folder.path);
      } catch {
        // Only remove our own, still-empty directory.
      }
    };
    const validate = async () => {
      this.owner(actor);
      await this.validate(folder);
      await this.assertApplicationPermission(actor, permission);
    };
    try {
      await validate();
      return { folder, workspaceSource: this.toSource(resolution), discard, validate };
    } catch (error) {
      await discard();
      throw error;
    }
  }
  async enableDefaultWorkspaces(actor: ProjectActor) {
    if (!this.resolveWorkspaceRoot) return 0;
    this.projects.attachDefaultWorkspace((actor, name) =>
      this.freshWorkspace(actor, name, 'projects.create')
    );
    const pending = await this.projects.unboundWorkspaces(actor);
    let skipped = 0;
    for (const { id, revision } of pending) {
      try {
        await this.createWorkspaceForProject(actor, id, revision);
      } catch {
        // A busy project or unavailable disk must not prevent opening the other projects.
        skipped++;
      }
    }
    return skipped;
  }
  /** Dialog preview: the ladder's choice plus the slug for the current name. */
  async resolveDefaultWorkspace(actor: ProjectActor, projectName: string) {
    return this.withApplicationPermission(actor, 'projects.create', async () => {
      this.owner(actor);
      const resolution = await this.workspaceResolution();
      return { folderName: projectWorkspaceFolderSlug(projectName), ...resolution };
    });
  }
  /** Create a project with a fresh folder under the default workspace root. */
  async createWithDefaultWorkspace(
    actor: ProjectActor,
    input: z.infer<typeof projectCreateSchema>,
    folderName: string
  ) {
    return this.withApplicationPermission(actor, 'projects.create', async () => {
      this.owner(actor);
      const resolution = await this.workspaceResolution();
      const folder = await this.materializeWorkspaceFolder(resolution, folderName);
      const source = this.toSource(resolution);
      const validate = async () => {
        this.owner(actor);
        await this.validate(folder);
        await this.assertApplicationPermission(actor, 'projects.create');
      };
      await validate();
      const { path, device, inode } = folder;
      const project = await this.projects.create(
        actor,
        input,
        { path, device, inode },
        undefined,
        source
      );
      await validate();
      return project;
    });
  }
  async createWorkspaceForProject(actor: ProjectActor, id: string, expectedRevision: number) {
    const bind = async () => {
      this.owner(actor);
      const project = await this.projects.get(actor, id);
      if (project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
      if (project.localFolder || project.repository || project.revision !== expectedRevision)
        throw new ProjectError('project_conflict', '项目目录已变化，请刷新后重试。');
      const workspace = await this.freshWorkspace(actor, project.name, 'projects.manage');
      const transfer = stageProjectFiles(this.projects, actor, id, workspace);
      try {
        await transfer.stage();
        return await this.projects.setLocalFolder(
          actor,
          id,
          expectedRevision,
          workspace.folder,
          transfer.validate,
          workspace.workspaceSource,
          transfer.publish
        );
      } catch (error) {
        await transfer.discard();
        throw error;
      }
    };
    return this.application
      ? this.application.withPermissions(
          actor,
          ['projects.manage', 'projects.files.read', 'projects.files.write'],
          bind
        )
      : bind();
  }
  private async displacedWorkspace(id: string): Promise<Folder | null> {
    const prior = (
      await this.projects.engine.query(
        'SELECT path,device,inode,source FROM local_project_default_folders WHERE project_id=?',
        [id]
      )
    ).rows[0];
    if (!prior) return null;
    return {
      path: String(prior['path']),
      device: String(prior['device']),
      inode: String(prior['inode']),
      workspaceSource: workspaceRootSourceSchema.exclude(['user-selected']).parse(prior['source'])
    };
  }
  async update(actor: ProjectActor, id: string, expectedRevision: number, token: string | null) {
    return this.withApplicationPermission(actor, 'projects.manage', async () => {
      this.owner(actor);
      const project = await this.projects.get(actor, id);
      if (project.revision !== expectedRevision)
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      const current = await this.projects.localFolder(actor, id);
      if (current && current.projectRevision !== expectedRevision)
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      const restore =
        token === null && current?.workspaceSource === 'user-selected' && this.resolveWorkspaceRoot
          ? await this.displacedWorkspace(id)
          : null;
      const selection =
        token === null
          ? restore
          : this.selected(actor, await this.projects.ownerId(actor), token, 'project');
      if (token !== null && selection && current?.auxiliaryFolders.length)
        requireSeparateFolders(selection, current.auxiliaryFolders);
      const validate = async () => {
        this.owner(actor);
        if (selection) await this.validate(selection);
        await this.assertApplicationPermission(actor, 'projects.manage');
      };
      return this.projects.setLocalFolder(
        actor,
        id,
        expectedRevision,
        selection,
        validate,
        restore?.workspaceSource ?? 'user-selected',
        async (tx) => {
          // Switching between explicit folders must not replace the original default identity.
          if (
            token !== null &&
            current?.workspaceSource &&
            current.workspaceSource !== 'user-selected'
          )
            await tx.query(
              'INSERT INTO local_project_default_folders(project_id,path,device,inode,source) VALUES(?,?,?,?,?)',
              [id, current.path, current.device, current.inode, current.workspaceSource]
            );
          if (restore)
            await tx.query('DELETE FROM local_project_default_folders WHERE project_id=?', [id]);
        }
      );
    });
  }
  async updateAuxiliaryFolders(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    choices: (SelectedAuxiliary | SavedAuxiliary)[]
  ) {
    return this.withApplicationPermission(actor, 'projects.manage', async () => {
      const ownerId = await this.projects.ownerId(actor);
      const main = await this.projects.localFolder(actor, id);
      if (!main) throw new ProjectError('project_conflict', '请先关联主文件夹。');
      if (main.projectRevision !== expectedRevision)
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      const existing = new Map(main.auxiliaryFolders.map((item) => [item.id, item]));
      // Removing or narrowing a grant must stay possible if a drive is offline.
      const elevated: Folder[] = [];
      const auxiliary = choices.map((choice) => {
        if ('selectionToken' in choice) {
          const folder = this.selected(actor, ownerId, choice.selectionToken, 'auxiliary');
          elevated.push(folder);
          return { ...folder, access: choice.access };
        }
        const saved = existing.get(choice.id);
        if (!saved) throw new ProjectError('project_conflict', '辅助文件夹已变化，请刷新后重试。');
        if (saved.access === 'read' && choice.access === 'write') elevated.push(saved);
        return { ...saved, access: choice.access };
      });
      requireSeparateFolders(main, auxiliary);
      const validate = async () => {
        this.owner(actor);
        if (elevated.length)
          await Promise.all([main, ...elevated].map((folder) => this.validate(folder)));
        await this.assertApplicationPermission(actor, 'projects.manage');
      };
      return this.commitSelections(choices, Symbol(), () =>
        this.projects.setAuxiliaryFolders(actor, id, expectedRevision, auxiliary, validate)
      );
    });
  }
  async projectDirectories(actor: ProjectActor, id: string, revision: number) {
    return this.withApplicationPermission(actor, 'projects.execute', async () => {
      this.owner(actor);
      const main = await this.projects.localFolder(actor, id);
      if (!main || main.revision !== revision) throw unavailable();
      await this.validate(main);
      const valid = await Promise.all(
        main.auxiliaryFolders.map((folder) =>
          this.validate(folder).then(
            () => ({ id: folder.id, path: folder.path, access: folder.access }),
            () => undefined
          )
        )
      );
      this.owner(actor);
      return valid.filter((item) => item !== undefined);
    });
  }
  /** Host-only child creation capability. The API supplies a chooser token, never a path. */
  async prepareChild(actor: ProjectActor, token: string, name: string) {
    await this.assertApplicationPermission(actor, 'projects.create');
    repositoryCloneDirectorySchema.parse(name);
    const selection = this.selected(actor, await this.projects.ownerId(actor), token, 'project');
    await this.projects.list(actor);
    const parent = await this.validate(selection);
    const path = join(parent.path, name);
    const validateParent = async () => {
      await this.projects.list(actor);
      await this.validate(parent);
      await this.assertApplicationPermission(actor, 'projects.create');
    };
    return {
      path,
      create: async () => {
        await validateParent();
        try {
          await mkdir(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new ProjectError(
              'project_conflict',
              '目标文件夹已经存在，请更换名称；已有内容不会被覆盖。'
            );
          throw new ProjectError(
            'project_unavailable',
            '无法创建目标文件夹，请检查目录权限和磁盘空间。'
          );
        }
        await validateParent();
        const folder = await this.identify(path);
        const validate = async () => {
          await validateParent();
          await this.validate(folder);
        };
        return {
          path,
          validate,
          receipt: async (): Promise<LocalCloneDirectoryReceipt> => {
            await validate();
            const metadata = await localGitMetadata(path, (root) => this.identify(root));
            if (!metadata) throw unavailable();
            return { parent, folder, gitIdentity: metadata.identity };
          },
          bind: async (input: z.infer<typeof projectCreateSchema>) => {
            return this.withApplicationPermission(actor, 'projects.create', async () => {
              await validate();
              return this.projects.create(actor, input, folder);
            });
          }
        };
      }
    };
  }
  /** Only a durable receipt recorded by this host can restore a chooser-authorized directory. */
  async recoverClone(actor: ProjectActor, receipt: LocalCloneDirectoryReceipt) {
    const validate = async () => {
      await this.projects.list(actor);
      await this.validate(receipt.parent);
      await this.validate(receipt.folder);
      if (join(receipt.parent.path, basename(receipt.folder.path)) !== receipt.folder.path)
        throw unavailable();
      const metadata = await localGitMetadata(receipt.folder.path, (root) => this.identify(root));
      if (!metadata || metadata.identity !== receipt.gitIdentity) throw unavailable();
      await this.assertApplicationPermission(actor, 'projects.create');
    };
    await validate();
    return { folder: receipt.folder, validate };
  }
  async sessionFolder(actor: ProjectActor, sessionId: string) {
    if (!this.sessions) return null;
    this.owner(actor);
    return this.sessions.get(actor, await this.projects.ownerId(actor), sessionId);
  }
  async canSearchPaths(actor: ProjectActor, sessionId: string) {
    this.owner(actor);
    await this.projects.ownerId(actor);
    await this.assertApplicationPermission(actor, 'projects.files.read');
    return Boolean(await this.sessions?.ownsUngroupedSession(actor, sessionId));
  }
  async searchPaths(
    actor: ProjectActor,
    sessionId: string,
    query: LocalPathQuery,
    signal?: AbortSignal
  ) {
    const check = async () => {
      if (!(await this.canSearchPaths(actor, sessionId)))
        throw new ProjectError('project_denied', '本机路径查找需要本机所有者的独立会话。');
    };
    await check();
    const result = await searchLocalPathNames(
      this.searchHome,
      this.dataRoot,
      query,
      signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    );
    await check();
    return result;
  }
  async grantedFolders(actor: ProjectActor, sessionId: string) {
    if (!this.sessions) return [];
    this.owner(actor);
    const folders = await this.sessions.granted(
      actor,
      await this.projects.ownerId(actor),
      sessionId
    );
    return folders.map(({ id, path, access }) => ({ id, path, access }));
  }
  async grantFolder(
    actor: ProjectActor,
    sessionId: string,
    token: string,
    access: 'read' | 'write'
  ) {
    const selected = this.selections.get(token);
    if (
      !this.sessions ||
      !selected ||
      selected.purpose !== 'session' ||
      selected.actor !== this.owner(actor) ||
      selected.expiresAt < Date.now()
    )
      throw new ProjectError('project_denied', '请重新选择要授权的文件夹。');
    const folder = await this.validate(selected.folder);
    this.selections.delete(token);
    await this.sessions.grant(actor, await this.projects.ownerId(actor), sessionId, folder, access);
    return this.grantedFolders(actor, sessionId);
  }
  async revokeFolder(actor: ProjectActor, sessionId: string, id: string) {
    if (!this.sessions) return [];
    this.owner(actor);
    await this.sessions.revoke(actor, await this.projects.ownerId(actor), sessionId, id);
    return this.grantedFolders(actor, sessionId);
  }
  /** Granted folders that are still the directory the owner chose; a moved or replaced one is
   * left out. */
  async sessionDirectories(actor: ProjectActor, sessionId: string) {
    if (!this.sessions || !this.active) return [];
    this.owner(actor);
    const folders = await this.sessions.granted(
      actor,
      await this.projects.ownerId(actor),
      sessionId
    );
    const valid = await Promise.all(
      folders.map((folder) =>
        this.validate(folder).then(
          () => ({ path: folder.path, access: folder.access }),
          () => undefined
        )
      )
    );
    return valid.filter((folder) => folder !== undefined);
  }
  async bindSession(actor: ProjectActor, sessionId: string, token: string) {
    const selected = this.selections.get(token);
    if (
      !this.sessions ||
      !selected ||
      selected.purpose !== 'session' ||
      selected.actor !== this.owner(actor) ||
      selected.expiresAt < Date.now()
    )
      throw new ProjectError('project_denied', '请重新选择会话文件夹。');
    const folder = await this.validate(selected.folder);
    return this.sessions.bind(actor, await this.projects.ownerId(actor), sessionId, folder);
  }
  private async standalone(actor: ProjectActor, id: string) {
    if (!this.sessions) return null;
    return this.sessions.folder(await this.projects.ownerId(actor), id);
  }
  async withFolderPermission<T>(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission,
    task: () => Promise<T>
  ): Promise<T> {
    if (await this.standalone(actor, id)) return task();
    return this.withApplicationPermission(actor, permission, task);
  }
  async has(actor: ProjectActor, id: string) {
    if (!this.active) throw unavailable();
    return (
      !!(await this.standalone(actor, id)) || !!(await this.projects.get(actor, id)).localFolder
    );
  }
  /** Only a trusted native selection or a sealed reference can reach this lookup. */
  async projectFileRoot(actor: ProjectActor, ownerId: string, path: string, projectId?: string) {
    this.owner(actor);
    if (!projectId) {
      const candidates = (await this.projects.localFolderPaths(actor, ownerId))
        .filter(({ root }) => within(root, path))
        .sort((a, b) => b.root.length - a.root.length);
      projectId = candidates[0]?.projectId;
      if (!projectId) {
        if (within(join(await realpath(this.dataRoot), WORKSPACE_FALLBACK_DIR_NAME), path))
          throw unavailable();
        if (this.resolveWorkspaceRoot) {
          const displaced = await this.projects.engine.query(
            `SELECT f.path FROM local_project_default_folders f JOIN projects p ON p.id=f.project_id
             WHERE p.tenant_id=? AND p.owner_user_id=? AND p.owner_id=?`,
            [actor.tenantId, actor.userId, ownerId]
          );
          if (displaced.rows.some((row) => within(String(row['path']), path))) throw unavailable();
        }
        return null;
      }
    }
    if (!this.application) throw unavailable();
    const id = projectId;
    return this.withApplicationPermission(actor, 'projects.files.read', async () => {
      const main = await this.projects.localFolder(actor, id);
      if (!main || (await this.projects.ownerId(actor)) !== ownerId) throw unavailable();
      const auxiliary = main.auxiliaryFolders.find((folder) => within(folder.path, path));
      if (!auxiliary && !within(main.path, path)) throw unavailable();
      await this.validate(main);
      if (auxiliary) await this.validate(auxiliary);
      const folder = auxiliary ?? main;
      return {
        projectId: id,
        root: folder.path,
        device: folder.device,
        inode: folder.inode,
        folderRevision: main.revision,
        ...(auxiliary ? { auxiliaryId: auxiliary.id } : {})
      };
    });
  }
  /** A trusted plugin may use this root only while revalidating its authority. */
  async access(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ) {
    if (await this.standalone(actor, id)) return this.resourceAccess(actor, id);
    await this.assertApplicationPermission(actor, permission);
    const access = await this.resourceAccess(actor, id);
    await this.assertApplicationPermission(actor, permission);
    return {
      path: access.path,
      revision: access.revision,
      validate: async () => {
        await this.assertApplicationPermission(actor, permission);
        await access.validate();
        await this.assertApplicationPermission(actor, permission);
      }
    };
  }
  /** Resource identity is also needed by cancellation, which consumes no file content. */
  private async resourceAccess(actor: ProjectActor, id: string) {
    const resolve = async () =>
      (await this.standalone(actor, id)) ?? this.projects.localFolder(actor, id);
    const folder = await resolve();
    if (!folder) throw unavailable();
    await this.validate(folder);
    return {
      path: folder.path,
      revision: folder.revision,
      validate: async () => {
        const current = await resolve();
        if (
          !current ||
          current.path !== folder.path ||
          current.device !== folder.device ||
          current.inode !== folder.inode ||
          current.revision !== folder.revision
        )
          throw unavailable();
        await this.validate(current);
      }
    };
  }
  /** Resolve the unified account only after revalidating this local project. */
  async ownerId(actor: ProjectActor, id: string): Promise<string> {
    await (await this.resourceAccess(actor, id)).validate();
    return this.projects.ownerId(actor);
  }

  /** Trusted span used by fixed Git operations; no HTTP/model caller supplies argv or env. */
  async withGit<T>(
    actor: ProjectActor,
    id: string,
    work: (port: import('@keeco/session').ProjectGitIndexPort) => Promise<T>,
    signal?: AbortSignal,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ): Promise<T> {
    return this.gitPort(actor, id, work, signal, permission, 'operation');
  }
  async ignoredPaths(actor: ProjectActor, id: string, signal?: AbortSignal) {
    return this.gitPort(
      actor,
      id,
      async (git) => {
        const result = await git.run([
          'ls-files',
          '--others',
          '--ignored',
          '--exclude-standard',
          '--directory',
          '-z'
        ]);
        if (result.exitCode !== 0)
          throw new ProjectError('project_unavailable', '无法核对 Git 忽略的工作文件。');
        return new Set(
          result.text
            .split('\0')
            .filter(Boolean)
            .map((path) => path.replace(/\/$/u, ''))
        );
      },
      signal,
      'projects.files.read',
      'ignore'
    );
  }
  private async gitPort<T>(
    actor: ProjectActor,
    id: string,
    work: (port: import('@keeco/session').ProjectGitIndexPort) => Promise<T>,
    signal: AbortSignal | undefined,
    permission: ProjectApplicationPermission,
    purpose: 'operation' | 'inspect' | 'ignore'
  ): Promise<T> {
    const readSubmoduleIndex = purpose === 'ignore';
    const access = await this.access(actor, id, permission);
    const metadata = await localGitMetadata(
      access.path,
      (path) => this.identify(path),
      readSubmoduleIndex
    );
    if (!metadata) throw new ProjectError('project_unavailable', '当前目录尚未初始化 Git 仓库。');
    let defaultsIdentity: string | undefined;
    let checkWorktreeConfig = false;
    const readDefaults = async (): Promise<Record<string, string>> => {
      const defaults: Record<string, string> = {};
      // Configuration lookup only: resolve the user's conditional identity/signing settings,
      // without enabling global filters, hooks or arbitrary environment for Git operations.
      const scopes = process.env.GIT_CONFIG_NOSYSTEM ? ['--global'] : ['--system', '--global'];
      for (const scope of scopes) {
        try {
          const result = await execute(
            'git',
            [
              'config',
              scope,
              '--includes',
              '--null',
              '--get-regexp',
              '^(user\\.(name|email)|commit\\.gpgsign|core\\.hookspath)$'
            ],
            {
              cwd: access.path,
              encoding: 'utf8',
              timeout: 5_000,
              maxBuffer: 64 * 1024,
              signal: signal
                ? AbortSignal.any([signal, this.lifetime.signal])
                : this.lifetime.signal,
              env: {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                HOME: homedir(),
                XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
                GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
                GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM
              }
            }
          );
          for (const record of result.stdout.split('\0').filter(Boolean)) {
            const separator = record.indexOf('\n');
            defaults[record.slice(0, separator)] = record.slice(separator + 1);
          }
        } catch (error) {
          if ((error as { code?: unknown }).code === 1) continue;
          throw new ProjectError('project_unavailable', '无法核验 Git 提交配置，请检查配置文件。');
        }
      }
      return defaults;
    };
    const validate = async () => {
      signal?.throwIfAborted();
      await access.validate();
      const current = await localGitMetadata(
        access.path,
        (path) => this.identify(path),
        readSubmoduleIndex
      );
      if (!current || current.identity !== metadata.identity) throw unavailable();
      // The shared config digest does not cover an independent worktree config.
      if (checkWorktreeConfig) await requireNoWorktreeConfig(current.gitDir);
      if (
        defaultsIdentity !== undefined &&
        JSON.stringify(await readDefaults()) !== defaultsIdentity
      )
        throw new ProjectError('project_conflict', 'Git 提交配置已变化，请重新读取暂存区。');
    };
    const fixed = [
      '--literal-pathspecs',
      '--no-optional-locks',
      `--git-dir=${metadata.gitDir}`,
      `--work-tree=${access.path}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'gc.auto=0',
      '-c',
      'maintenance.auto=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'core.pager=cat',
      '-c',
      'color.ui=false',
      '-c',
      'core.splitIndex=false',
      '-c',
      `core.hooksPath=${gitNullDevice}`
    ];
    const run = async (
      args: string[],
      indexFile?: string,
      author?: { name: string; email: string; preserveAuthor?: boolean }
    ) => {
      await validate();
      let text: string;
      let exitCode = 0;
      let stderr: string;
      try {
        const result = await execute('git', [...fixed, ...args], {
          cwd: access.path,
          timeout: ['switch', 'merge', 'rebase', 'cherry-pick', 'revert'].includes(args[0]!)
            ? 60_000
            : 10_000,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
          signal: signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: homedir(),
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: gitNullDevice,
            GIT_TERMINAL_PROMPT: '0',
            GIT_EDITOR: 'true',
            GIT_SEQUENCE_EDITOR: 'true',
            GIT_MERGE_AUTOEDIT: 'no',
            GIT_NO_LAZY_FETCH: '1',
            GIT_PAGER: 'cat',
            LC_ALL: 'C',
            ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
            ...(author
              ? {
                  ...(author.preserveAuthor
                    ? {}
                    : { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email }),
                  GIT_COMMITTER_NAME: author.name,
                  GIT_COMMITTER_EMAIL: author.email
                }
              : {})
          }
        });
        text = result.stdout;
        stderr = result.stderr;
      } catch (cause) {
        const failure = cause as {
          code?: unknown;
          stdout?: unknown;
          stderr?: unknown;
          killed?: boolean;
          signal?: unknown;
        };
        if (typeof failure.code !== 'number' || failure.killed || failure.signal)
          throw new ProjectError(
            'project_unavailable',
            'Git 操作失败或超出限制，请检查本机 Git 和项目状态。'
          );
        exitCode = failure.code;
        text = typeof failure.stdout === 'string' ? failure.stdout : '';
        stderr = typeof failure.stderr === 'string' ? failure.stderr : '';
      }
      await validate();
      return { text, exitCode, stderr };
    };
    // Status/add may invoke executable filters; do not load included configuration.
    // Listing ignored paths reads no file through a filter and overrides every executable setting.
    const configuration = await run(['config', '--local', '--no-includes', '--null', '--list']);
    const keys = configuration.text
      .split('\0')
      .map((entry) => entry.split('\n')[0]?.toLowerCase() ?? '');
    checkWorktreeConfig = keys.includes('extensions.worktreeconfig');
    if (
      configuration.exitCode !== 0 ||
      (purpose !== 'ignore' &&
        keys.some((key) =>
          key === 'extensions.worktreeconfig'
            ? purpose === 'operation'
            : /^(filter\.|include\.|includeif\.|extensions\.worktreeconfig|core\.attributesfile)/.test(
                key
              )
        ))
    )
      throw new ProjectError(
        'project_unavailable',
        '此仓库使用过滤器或外部 Git 配置，当前 Git 面板暂不支持。'
      );
    return work({
      root: access.path,
      gitDir: metadata.gitDir,
      commonDir: metadata.commonDir,
      identity: metadata.identity,
      commitDefaults: async () => {
        const defaults = await readDefaults();
        const identity = JSON.stringify(defaults);
        if (defaultsIdentity !== undefined && identity !== defaultsIdentity)
          throw new ProjectError('project_conflict', 'Git 提交配置已变化，请重新读取暂存区。');
        defaultsIdentity = identity;
        return defaults;
      },
      validate,
      run
    });
  }
  private async inspectGit(
    actor: ProjectActor,
    id: string,
    args: ['ls-files' | 'status' | 'diff' | 'log', ...string[]],
    signal?: AbortSignal
  ) {
    return this.gitPort(
      actor,
      id,
      (port) => port.run(args),
      signal,
      'projects.files.read',
      'inspect'
    );
  }
  async isUntracked(actor: ProjectActor, id: string, path: string, signal?: AbortSignal) {
    projectFilePathSchema.parse(path);
    const result = await this.inspectGit(
      actor,
      id,
      ['ls-files', '--others', '--exclude-standard', '-z', '--', path],
      signal
    );
    if (result.exitCode !== 0 || (result.text && !result.text.endsWith('\0')))
      throw new ProjectError('project_unavailable', '无法核对文件的 Git 跟踪状态。');
    return result.text === path + '\0';
  }
  async status(actor: ProjectActor, id: string, signal?: AbortSignal) {
    const result = await this.inspectGit(
      actor,
      id,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--branch',
        '--untracked-files=all',
        '--ignore-submodules=all'
      ],
      signal
    );
    const parsed = parseProjectGitStatus(result.text);
    return {
      state: null,
      status: {
        localFolder: true,
        branch: parsed.branch,
        dirtyFiles: parsed.changes.length,
        changes: parsed.changes.slice(0, 500),
        entries: parsed.entries.slice(0, 500),
        entriesTruncated: parsed.changes.length > 500 || parsed.incomplete,
        exitCode: result.exitCode
      }
    };
  }
  async diff(actor: ProjectActor, id: string, path?: string, staged = false, signal?: AbortSignal) {
    if (path !== undefined) projectFilePathSchema.parse(path);
    const result = await this.inspectGit(
      actor,
      id,
      [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=all',
        ...(staged ? ['--cached'] : []),
        '--',
        ...(path ? [path] : [])
      ],
      signal
    );
    return {
      exitCode: result.exitCode,
      patch: result.text,
      truncated: false,
      totalBytes: Buffer.byteLength(result.text)
    };
  }
  async log(actor: ProjectActor, id: string, limit: number, path?: string, signal?: AbortSignal) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
      throw new Error('invalid_git_log_limit');
    if (path !== undefined) projectFilePathSchema.parse(path);
    const result = await this.inspectGit(
      actor,
      id,
      [
        'log',
        '--no-show-signature',
        `--max-count=${limit}`,
        '--format=%h %s',
        '--',
        ...(path ? [path] : [])
      ],
      signal
    );
    return {
      exitCode: result.exitCode,
      entries: result.text.trimEnd().split('\n').filter(Boolean)
    };
  }
  gitMetadata(root: string, readSubmoduleIndex = false) {
    return localGitMetadata(root, (path) => this.identify(path), readSubmoduleIndex);
  }
  dispose() {
    this.active = false;
    this.lifetime.abort();
    this.selections.clear();
  }
}

export function createLocalProjectFoldersPlugin(options: {
  searchHome?: string;
  db?: SqliteDatabase;
  projects: SqlProjects;
  dataRoot: string;
  pick: () => Promise<string | null>;
  /** Default-workspace ladder; supplied only by desktop hosts that support it. */
  resolveWorkspaceRoot?: () => Promise<ProjectWorkspaceResolution>;
}): Plugin.Object {
  return {
    name: 'keeco-local-project-folders',
    provide: ['localProjectFolders'],
    async apply(ctx: Context) {
      if (options.db) await initializeCodingRoots(options.db);
      const service = new LocalProjectFolders(
        options.projects,
        options.dataRoot,
        options.pick,
        options.db ? new SessionFolders(options.db) : undefined,
        options.searchHome,
        options.resolveWorkspaceRoot
      );
      ctx.effect(() => () => service.dispose());
      ctx.provide('localProjectFolders', service);
    }
  };
}
