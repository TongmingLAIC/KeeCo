import type { SqliteDatabase } from '@keeco/storage/local';
import { SessionFolders, initializeCodingRoots } from './session-folders.js';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from './application-policy.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ProjectError, type ProjectActor, type SqliteProjects } from '../sessions/index.js';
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
import { localGitMetadata } from './local-git-metadata.js';
import { searchLocalPathNames, type LocalPathQuery } from './local-path-search.js';

const execute = promisify(execFile);
const within = (root: string, path: string) => {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
};
const unavailable = () =>
  new ProjectError('project_unavailable', '本地目录不可用或已被替换，请检查原文件夹。');
type Folder = { path: string; device: string; inode: string };
export type LocalCloneDirectoryReceipt = { parent: Folder; folder: Folder; gitIdentity: string };
type Selection = {
  purpose: 'project' | 'session';
  actor: string;
  folder: Folder;
  expiresAt: number;
};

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
    private readonly projects: SqliteProjects,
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
  private async identify(selected: string): Promise<Folder> {
    if (!this.active) throw unavailable();
    if (!isAbsolute(selected)) throw unavailable();
    const path = await realpath(selected);
    const home = await realpath(homedir());
    const data = await realpath(this.dataRoot);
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
      within(data, path) ||
      protectedRoots.some((root) => within(root, path)) ||
      path.split(sep).some((part) => part.startsWith('.') || part.endsWith('.app'))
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
      const current = await this.identify(folder.path);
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
  async choose(actor: ProjectActor, purpose: 'project' | 'session' = 'project') {
    // Native dialogs can remain open while the owner or application permission
    // changes. Revalidate before opening and before issuing a selection token.
    const validate = async () => {
      this.owner(actor);
      if (purpose === 'session') await this.projects.ownerId(actor);
      else await this.projects.list(actor);
      await this.assertApplicationPermission(
        actor,
        purpose === 'session' ? 'projects.files.read' : 'projects.manage'
      );
      this.owner(actor);
    };
    await validate();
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
      await validate();
      // An opaque, short-lived selection capability, never an entity ID.
      const token = randomBytes(32).toString('base64url');
      for (const [key, entry] of this.selections)
        if (entry.actor === this.owner(actor)) this.selections.delete(key);
      this.selections.set(token, {
        purpose,
        actor: this.owner(actor),
        folder,
        expiresAt: Date.now() + 600_000
      });
      return { token, path: folder.path, name: basename(folder.path) };
    } finally {
      this.choosing = false;
    }
  }
  async create(actor: ProjectActor, input: z.infer<typeof projectCreateSchema>, token: string) {
    return this.withApplicationPermission(actor, 'projects.create', async () => {
      const selection = this.selections.get(token);
      if (
        !selection ||
        selection.purpose !== 'project' ||
        selection.actor !== this.owner(actor) ||
        selection.expiresAt < Date.now()
      )
        throw new ProjectError('project_denied', '文件夹选择已过期，请重新选择。');
      const folder = await this.validate(selection.folder);
      // Retain the token briefly so a lost HTTP response can safely retry the command.
      return this.projects.create(actor, input, folder);
    });
  }
  async update(actor: ProjectActor, id: string, expectedRevision: number, token: string | null) {
    return this.withApplicationPermission(actor, 'projects.manage', async () => {
      this.owner(actor);
      await this.projects.get(actor, id);
      const selection = token === null ? null : this.selections.get(token);
      if (
        token !== null &&
        (!selection ||
          selection.purpose !== 'project' ||
          selection.actor !== this.owner(actor) ||
          selection.expiresAt < Date.now())
      )
        throw new ProjectError('project_denied', '文件夹选择已过期，请重新选择。');
      const validate = async () => {
        this.owner(actor);
        if (selection) await this.validate(selection.folder);
        await this.assertApplicationPermission(actor, 'projects.manage');
      };
      return this.projects.setLocalFolder(
        actor,
        id,
        expectedRevision,
        selection?.folder ?? null,
        validate
      );
    });
  }
  /** Host-only child creation capability. The API supplies a chooser token, never a path. */
  async prepareChild(actor: ProjectActor, token: string, name: string) {
    await this.assertApplicationPermission(actor, 'projects.create');
    repositoryCloneDirectorySchema.parse(name);
    const selection = this.selections.get(token);
    if (
      !selection ||
      selection.purpose !== 'project' ||
      selection.actor !== this.owner(actor) ||
      selection.expiresAt < Date.now()
    )
      throw new ProjectError('project_denied', '文件夹选择已过期，请重新选择。');
    await this.projects.list(actor);
    const parent = await this.validate(selection.folder);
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
    folderName: string
  ): Promise<Folder> {
    repositoryCloneDirectorySchema.parse(folderName);
    const root = resolve(resolution.root);
    if (!isAbsolute(root)) throw unavailable();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const rootReal = await realpath(root);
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
    return { path: target, device: String(stat.dev), inode: String(stat.ino) };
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
      const project = await this.projects.create(actor, input, folder, undefined, source);
      await validate();
      return project;
    });
  }
  /** Empty-state guide: give an unbound project its default workspace now. */
  async createWorkspaceForProject(actor: ProjectActor, id: string, expectedRevision: number) {
    return this.withApplicationPermission(actor, 'projects.manage', async () => {
      this.owner(actor);
      const project = await this.projects.get(actor, id);
      if (project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
      if (project.localFolder) throw new ProjectError('project_conflict', '此项目已有工作目录。');
      const resolution = await this.workspaceResolution();
      const folder = await this.materializeWorkspaceFolder(
        resolution,
        projectWorkspaceFolderSlug(project.name)
      );
      const source = this.toSource(resolution);
      const validate = async () => {
        this.owner(actor);
        await this.validate(folder);
        await this.assertApplicationPermission(actor, 'projects.manage');
      };
      await validate();
      return this.projects.setLocalFolder(actor, id, expectedRevision, folder, validate, source);
    });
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
  async has(actor: ProjectActor, id: string) {
    if (!this.active) throw unavailable();
    return (
      !!(await this.standalone(actor, id)) || !!(await this.projects.get(actor, id)).localFolder
    );
  }
  /** A trusted plugin may use this root only while revalidating its authority. */
  async access(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ) {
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
    work: (port: import('../sessions/index.js').ProjectGitIndexPort) => Promise<T>,
    signal?: AbortSignal,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ): Promise<T> {
    return this.gitPort(actor, id, work, signal, permission, false);
  }
  async ignoredPaths(actor: ProjectActor, id: string) {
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
      undefined,
      'projects.files.read',
      true
    );
  }
  private async gitPort<T>(
    actor: ProjectActor,
    id: string,
    work: (port: import('../sessions/index.js').ProjectGitIndexPort) => Promise<T>,
    signal: AbortSignal | undefined,
    permission: ProjectApplicationPermission,
    readSubmoduleIndex: boolean
  ): Promise<T> {
    const access = await this.access(actor, id, permission);
    const metadata = await localGitMetadata(
      access.path,
      (path) => this.identify(path),
      readSubmoduleIndex
    );
    if (!metadata) throw new ProjectError('project_unavailable', '当前目录尚未初始化 Git 仓库。');
    let defaultsIdentity: string | undefined;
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
      `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`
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
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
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
    const configuration = await run(['config', '--local', '--no-includes', '--null', '--list']);
    if (
      configuration.exitCode !== 0 ||
      configuration.text
        .split('\0')
        .some((entry) =>
          /^(filter\.|include\.|includeif\.|extensions\.worktreeconfig|core\.attributesfile)/i.test(
            entry.split('\n')[0] ?? ''
          )
        )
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
  private async git(actor: ProjectActor, id: string, args: string[], signal?: AbortSignal) {
    return this.withGit(actor, id, (port) => port.run(args), signal);
  }
  async status(actor: ProjectActor, id: string, signal?: AbortSignal) {
    const result = await this.git(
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
    const result = await this.git(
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
    const result = await this.git(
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

declare module '@keeco/cordis' {
  interface Context {
    localProjectFolders: LocalProjectFolders;
  }
}

export function createLocalProjectFoldersPlugin(options: {
  searchHome?: string;
  db?: SqliteDatabase;
  projects: SqliteProjects;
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
