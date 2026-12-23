import { ProjectFilePreconditionError, unconfirmedEffect } from '@keeco/session/portable';
import { initializeCodingRoots } from '../../libraries/workspace/coding-roots.js';
import type { ProjectApplicationPermission } from '@keeco/session/portable';
import {
  initializeLocalWriteEvidence,
  writeLocalFileOnce,
  type LocalWriteDispatch
} from './local-write-evidence.js';
import { LocalCodeTree } from './local-tree.js';
import { isLocalText, localPreviewFormat } from './local-file-format.js';
import { locateDefinition } from './definition.js';
import type { FileDefinitionQuery, FileEditArguments } from '../../libraries/workspace/files.js';
import { constants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import {
  projectSourceLimits,
  type DesktopWorkspaceFile,
  projectSourcePathsSchema,
  type ProjectFileRead,
  type ProjectFileView,
  type ProjectFileEntry,
  type ProjectFileDirectory,
  type ProjectFileSearchHit
} from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  ProjectError,
  applyFileEdit,
  projectTextWindow,
  normalizePrefix,
  lineChangeStat,
  type ProjectActor,
  type ProjectFileStore,
  type FileSearch,
  type FileWrite,
  type FileEdit,
  type FileRemove,
  type ProjectTreeTransfer
} from '@keeco/session';
import type { LocalProjectFolders } from '../../libraries/workspace/folders.js';

function localEdit(text: string, { oldString, newString, replaceAll = false }: FileEditArguments) {
  if (!oldString || oldString === newString)
    throw new ProjectFilePreconditionError(
      '原文不能为空，新内容须与原文不同。',
      'project_conflict'
    );
  if ([oldString, newString].some((s) => s.includes('\0') || Buffer.from(s).toString('utf8') !== s))
    throw new ProjectFilePreconditionError(
      '替换内容必须是完整的 UTF-8 文本。',
      'project_file_invalid_path'
    );
  const edit = applyFileEdit(text, oldString, newString, replaceAll);
  if ('error' in edit)
    throw new ProjectError(
      edit.error === 'no_match' ? 'project_file_edit_no_match' : 'project_file_edit_ambiguous',
      edit.error === 'no_match'
        ? '未找到要替换的内容，请重新读取文件确认原文。'
        : `原文出现 ${edit.occurrences} 次，请补充上下文使其唯一。`
    );
  return edit;
}

const MAX_FILE = 1024 * 1024;
const MAX_PREVIEW = 30 * 1024 * 1024;
const tooLarge = (limit: number) =>
  new ProjectError('project_file_too_large', `文件超过 ${limit / 1048576} MiB 读取上限。`);
const MAX_FILES = 2000;
const definitionSource = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const DIRECTORY_PAGE_SIZE = 256;
const DIRECTORY_STAT_CONCURRENCY = 16;
const compareNames = (a: string, b: string) => a.localeCompare(b) || (a < b ? -1 : Number(a > b));
const compareKinds = (a: boolean, b: boolean) => Number(b) - Number(a);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const denied = () =>
  new ProjectError(
    'project_file_invalid_path',
    '此路径不可访问：目录元数据、凭据、依赖缓存和符号链接不属于可编辑源码。'
  );
const conflict = () =>
  new ProjectError('project_file_version_conflict', '文件已被其他操作修改，请重新读取后再编辑。');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const ignoredPath = (path: string, ignored?: ReadonlySet<string>) => {
  if (!ignored) return false;
  const parts = path.split('/');
  return parts.some((_, i) => ignored.has(parts.slice(0, i + 1).join('/')));
};
const treeFailure = (reason: unknown): unknown => {
  if (reason instanceof ProjectError) return reason;
  const code = (reason as NodeJS.ErrnoException).code;
  if (code === 'ENOENT')
    return new ProjectError('project_file_not_found', '文件或目标文件夹不存在，请刷新后重试。');
  if (code === 'EEXIST')
    return new ProjectError('project_file_exists', '目标位置已存在同名文件或文件夹。');
  if (code === 'ENOTEMPTY')
    return new ProjectError(
      'project_file_version_conflict',
      '文件夹中出现了其他内容，剩余文件已保留，请刷新后核对。'
    );
  if (code === 'EACCES' || code === 'EPERM')
    return new ProjectError('project_denied', '系统拒绝了文件操作，请检查文件权限或占用状态。');
  return reason;
};
const textOf = (bytes: Buffer, path?: string) =>
  isLocalText(bytes, path) ? bytes.toString('utf8') : null;
export { allowedCodePath } from '@keeco/session';
import { allowedCodePath } from '@keeco/session';
type Access = Pick<Awaited<ReturnType<LocalProjectFolders['access']>>, 'path' | 'validate'>;
type SourceSelection = {
  paths: ReadonlySet<string>;
  parents: ReadonlySet<string>;
  recursive: boolean;
};

function sourceSelection(paths: readonly string[], recursive: boolean): SourceSelection {
  const parents = new Set<string>();
  for (const path of paths)
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1))
      parents.add(path.slice(0, i));
  return { paths: new Set(paths), parents, recursive };
}

import type { CodeSnapshot } from '../../libraries/workspace/local-files.js';
export type { CodeSnapshot } from '../../libraries/workspace/local-files.js';

/** The local filesystem is the content owner; SQLite only records monotonic revisions. */
export class LocalCodeFiles implements ProjectFileStore {
  private active = true;
  dispose() {
    this.active = false;
  }
  private async access(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ) {
    if (!this.active) throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
    const access = await this.folders.access(actor, id, permission);
    await this.db.query(
      'INSERT INTO local_coding_roots(id,project_id) SELECT id,id FROM projects WHERE id=? ON CONFLICT(id) DO NOTHING',
      [id]
    );
    return {
      path: access.path,
      revision: access.revision,
      validate: async () => {
        if (!this.active) throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
        await access.validate();
      }
    };
  }
  private withDirectory<T>(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission,
    work: (access: Access & { revision: number }) => Promise<T>
  ) {
    return this.db.coordinate(`local-code:${id}`, async () => {
      const access = await this.access(actor, id, permission);
      // A legacy project and a Session can independently select the same directory.
      return this.db.coordinate('local-code-directory:' + access.path, async () => {
        await access.validate();
        return work(access);
      });
    });
  }
  constructor(
    readonly db: SqliteDatabase,
    readonly folders: LocalProjectFolders
  ) {}
  async initialize() {
    await this.db.migrate('local-code-files', 1, [
      {
        sql: `CREATE TABLE local_code_files(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,
        digest TEXT NOT NULL,version INTEGER NOT NULL,lifecycle TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(project_id,path))`
      }
    ]);
    await initializeCodingRoots(this.db);
    await this.db.migrate('local-code-file-root-references', 1, [
      {
        sql: `CREATE TABLE local_code_files_next(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES local_coding_roots(id),path TEXT NOT NULL,
        digest TEXT NOT NULL,version INTEGER NOT NULL,lifecycle TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(project_id,path))`
      },
      { sql: 'INSERT INTO local_code_files_next SELECT * FROM local_code_files' },
      { sql: 'DROP TABLE local_code_files' },
      { sql: 'ALTER TABLE local_code_files_next RENAME TO local_code_files' }
    ]);
    await initializeLocalWriteEvidence(this.db);
  }
  async validateAccess(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ): Promise<void> {
    await this.currentFolderRevision(actor, id, permission);
  }
  async currentFolderRevision(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission = 'projects.files.read'
  ): Promise<number> {
    const access = await this.access(actor, id, permission);
    await access.validate();
    return access.revision;
  }
  /** Without a revision only original project roots and immutable session roots are attributable. */
  async acceptsLegacyRevision(id: string, revision: number): Promise<boolean> {
    if (revision !== 1) return revision === 0;
    return (
      (
        await this.db.query('SELECT 1 FROM local_coding_roots WHERE id=? AND project_id IS NULL', [
          id
        ])
      ).rows.length > 0
    );
  }
  async ownerId(actor: ProjectActor, id: string): Promise<string> {
    if (!this.active) throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
    return this.folders.ownerId(actor, id);
  }
  private async path(access: Access, path: string, createParents = false) {
    if (!allowedCodePath(path)) throw denied();
    await access.validate();
    let current = access.path;
    const parts = path.split('/');
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (createParents)
        await mkdir(current).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        });
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw denied();
    }
    await access.validate();
    return join(current, parts.at(-1)!);
  }
  private async bytes(
    access: Access,
    path: string,
    limit = MAX_FILE
  ): Promise<{ bytes: Buffer; mode: number } | null> {
    try {
      const absolute = await this.path(access, path);
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw denied();
      if (stat.size > limit) throw tooLarge(limit);
      const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await file.stat();
        if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1)
          throw conflict();
        const buffer = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = await file.read(buffer, length, buffer.length - length, length);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        const bytes = Buffer.from(buffer.subarray(0, length));
        if (bytes.length > limit) throw tooLarge(limit);
        await this.path(access, path);
        const after = await lstat(absolute);
        if (
          after.ino !== opened.ino ||
          after.dev !== opened.dev ||
          after.mtimeMs !== opened.mtimeMs ||
          after.size !== bytes.length
        )
          throw conflict();
        return { bytes, mode: opened.mode & 0o777 };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  private async observe(
    id: string,
    path: string,
    content: Buffer | null
  ): Promise<ProjectFileView> {
    const hash = content ? digest(content) : '';
    const lifecycle = content ? 'alive' : 'deleted';
    const prior = (
      await this.db.query('SELECT * FROM local_code_files WHERE project_id=? AND path=?', [
        id,
        path
      ])
    ).rows[0];
    const changed = !prior || prior.digest !== hash || prior.lifecycle !== lifecycle;
    const version = Number(prior?.version ?? 0) + (changed ? 1 : 0);
    const at = changed ? new Date().toISOString() : String(prior!.updated_at);
    if (changed)
      await this.db.query(
        `INSERT INTO local_code_files(id,project_id,path,digest,version,lifecycle,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project_id,path) DO UPDATE SET digest=excluded.digest,version=excluded.version,lifecycle=excluded.lifecycle,updated_at=excluded.updated_at`,
        [prior?.id ?? newEntityId(), id, path, hash, version, lifecycle, at]
      );
    return {
      path,
      version,
      digest: hash,
      sizeBytes: content?.length ?? 0,
      updatedAt: at,
      lifecycle
    };
  }
  private async treeOperation<T>(
    actor: ProjectActor,
    id: string,
    permission: ProjectApplicationPermission,
    operation: (tree: LocalCodeTree) => Promise<T>
  ) {
    let tree: LocalCodeTree | undefined;
    try {
      return await this.folders.withFolderPermission(actor, id, permission, () =>
        this.withDirectory(actor, id, permission, async (access) => {
          tree = new LocalCodeTree(access, {
            path: (owner, path, parents) => this.path(owner, path, parents),
            allowed: allowedCodePath,
            bytes: (owner, path) => this.bytes(owner, path),
            moving: async (nodes, destination) => {
              const source = nodes[0]!.path;
              for (const node of nodes)
                if (node.kind === 'file') {
                  await this.observe(id, node.path, null);
                  const path = destination + node.path.slice(source.length);
                  // Invalidate both observations before the filesystem commit. A
                  // metadata failure cannot turn a completed move into a failed API response.
                  await this.observe(id, path, null);
                }
            },
            copying: async (nodes, destination) => {
              const source = nodes[0]!.path;
              for (const node of nodes)
                if (node.kind === 'file')
                  await this.observe(id, destination + node.path.slice(source.length), null);
            },
            removed: async (nodes) => {
              for (const node of nodes)
                if (node.kind === 'file') await this.observe(id, node.path, null);
            }
          });
          return operation(tree);
        })
      );
    } catch (reason) {
      if (!tree) throw reason;
      const failure = treeFailure(reason);
      // A failure after the filesystem changed is never a clean refusal.
      throw tree.applied ? unconfirmedEffect(failure) : failure;
    }
  }
  observeNode(actor: ProjectActor, id: string, path: string) {
    return this.treeOperation(actor, id, 'projects.files.read', (tree) => tree.observe(path));
  }
  copy(
    actor: ProjectActor,
    id: string,
    input: { path: string; destination: string; expectedRevision: string }
  ) {
    return this.treeOperation(actor, id, 'projects.files.write', (tree) => tree.copy(input));
  }
  exportTree(actor: ProjectActor, id: string, input: { path: string; expectedRevision: string }) {
    return this.treeOperation(actor, id, 'projects.files.read', (tree) => tree.exportTree(input));
  }
  importTree(actor: ProjectActor, id: string, snapshot: ProjectTreeTransfer, destination: string) {
    return this.treeOperation(actor, id, 'projects.files.write', (tree) =>
      tree.importTree(snapshot, destination)
    );
  }
  createDirectory(actor: ProjectActor, id: string, input: { path: string }) {
    return this.treeOperation(actor, id, 'projects.files.write', (tree) =>
      tree.createDirectory(input)
    );
  }
  move(
    actor: ProjectActor,
    id: string,
    input: { path: string; destination: string; expectedRevision: string }
  ) {
    return this.treeOperation(actor, id, 'projects.files.write', (tree) => tree.move(input));
  }
  removeNode(actor: ProjectActor, id: string, input: { path: string; expectedRevision: string }) {
    return this.treeOperation(actor, id, 'projects.files.write', (tree) => tree.remove(input));
  }
  async list(
    actor: ProjectActor,
    id: string,
    prefix = '',
    page?: { after?: string | undefined }
  ): Promise<ProjectFileDirectory> {
    const access = await this.access(actor, id);
    const directory = prefix ? dirname(await this.path(access, `${prefix}/_`)) : access.path;
    const names = await readdir(directory, { withFileTypes: true });
    const after = page?.after;
    const afterDirectory = after?.startsWith('d:') ?? false;
    const afterName = after?.slice(2) ?? '';
    const candidates = names.filter((entry) => {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      return (
        (!after ||
          (compareKinds(entry.isDirectory(), afterDirectory) ||
            compareNames(entry.name, afterName)) > 0) &&
        (entry.isDirectory() || entry.isFile()) &&
        allowedCodePath(path)
      );
    });
    candidates.sort(
      (a, b) =>
        (page ? compareKinds(a.isDirectory(), b.isDirectory()) : 0) || compareNames(a.name, b.name)
    );
    const limit = page ? DIRECTORY_PAGE_SIZE : MAX_FILES;
    const entries: ProjectFileEntry[] = [];
    for (let index = 0; index < candidates.length && entries.length <= limit;) {
      const batchSize = Math.min(DIRECTORY_STAT_CONCURRENCY, limit + 1 - entries.length);
      const batch = candidates.slice(index, index + batchSize);
      index += batch.length;
      const found = await Promise.all(
        batch.map(async (entry): Promise<ProjectFileEntry | undefined> => {
          if (entry.isDirectory())
            return { name: entry.name, kind: 'directory', version: null, sizeBytes: null };
          const stat = await lstat(join(directory, entry.name)).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ESTALE')
                return null;
              throw error;
            }
          );
          if (stat?.isFile() && stat.nlink === 1)
            return { name: entry.name, kind: 'file', version: null, sizeBytes: stat.size };
        })
      );
      entries.push(...found.filter((entry) => entry !== undefined));
    }
    await access.validate();
    const truncated = entries.length > limit;
    if (truncated) entries.pop();
    const last = entries.at(-1);
    return {
      prefix,
      entries,
      truncated,
      ...(page && truncated && last
        ? { nextCursor: `${last.kind === 'directory' ? 'd' : 'f'}:${last.name}` }
        : {})
    };
  }
  async read(
    actor: ProjectActor,
    id: string,
    path: string,
    offset = 0,
    expectedVersion?: number,
    lines?: import('@keeco/contracts').ProjectFileLineRange
  ): Promise<
    ProjectFileRead & {
      fileId: string;
      projectId: string;
      folderRevision: number;
      mediaType?: string;
      instructions: { path: string; text: string }[];
    }
  > {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const format = localPreviewFormat(path);
      const found = await this.bytes(access, path, format ? MAX_PREVIEW : MAX_FILE);
      if (!found) throw new ProjectError('project_file_not_found', '本地文件不存在。');
      const preview =
        format?.matches(found.bytes.toString('latin1', 0, 12)) && !isLocalText(found.bytes, path);
      if (!preview && found.bytes.length > MAX_FILE) throw tooLarge(MAX_FILE);
      const file = await this.observe(id, path, found.bytes);
      if (expectedVersion !== undefined && expectedVersion !== file.version) throw conflict();
      const instructions: { path: string; text: string }[] = [];
      let directory = '';
      for (const segment of ['', ...path.split('/').slice(0, -1)]) {
        if (segment) directory += `${segment}/`;
        const instructionPath = `${directory}AGENTS.md`;
        const source = await this.bytes(access, instructionPath);
        if (source) {
          if (source.bytes.length > 32_768)
            throw new ProjectError(
              'project_file_too_large',
              '目录 AGENTS.md 超过 32 KiB，请先整理指令。'
            );
          const text = textOf(source.bytes);
          if (text !== null) instructions.push({ path: instructionPath, text });
        }
      }
      await access.validate();
      const identity = (
        await this.db.query(
          "SELECT id FROM local_code_files WHERE project_id=? AND path=? AND lifecycle='alive'",
          [id, path]
        )
      ).rows[0];
      if (!identity) throw conflict();
      const source = {
        projectId: id,
        fileId: String(identity.id),
        folderRevision: access.revision
      };
      const text = preview ? null : textOf(found.bytes, path);
      if (text === null)
        return {
          file,
          ...source,
          formatClass: 'binary',
          contentLength: found.bytes.length,
          ...(preview && format?.mediaType ? { mediaType: format.mediaType } : {}),
          note: '二进制文件，仅展示文件信息。',
          instructions
        };
      return {
        file,
        ...source,
        formatClass: 'text',
        ...projectTextWindow(text, offset, lines),
        instructions
      };
    });
  }
  /** A native handoff needs a stable file identity as well as the workspace's content
   * version. Neither an absolute path nor version metadata supplied by a caller is proof. */
  async desktopFile(actor: ProjectActor, id: string, path: string, expectedVersion?: number) {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const absolute = await this.path(access, path);
      const root = await lstat(access.path, { bigint: true });
      const before = await lstat(absolute, { bigint: true });
      if (!root.isDirectory() || !before.isFile() || before.nlink !== 1n) throw denied();
      const found = await this.bytes(access, path, 32 * 1024 * 1024);
      const current = await lstat(absolute, { bigint: true });
      if (
        !found ||
        current.ino !== before.ino ||
        current.dev !== before.dev ||
        current.ctimeNs !== before.ctimeNs ||
        current.mtimeNs !== before.mtimeNs ||
        current.size !== before.size
      )
        throw conflict();
      const { version } = await this.observe(id, path, found.bytes);
      if (expectedVersion !== undefined && version !== expectedVersion) throw conflict();
      await access.validate();
      const workspace: DesktopWorkspaceFile = {
        root: access.path,
        dev: String(root.dev),
        ino: String(root.ino),
        fileDev: String(current.dev),
        fileIno: String(current.ino),
        size: String(current.size),
        mtimeNs: String(current.mtimeNs),
        ctimeNs: String(current.ctimeNs)
      };
      return {
        workspace,
        parts: path.split('/'),
        version,
        sizeBytes: Number(current.size),
        modifiedAt: current.mtime.toISOString()
      };
    }).catch((reason: unknown) => {
      const failure = treeFailure(reason);
      // Native filesystem errors include absolute names outside the model's path scope.
      if (failure instanceof ProjectError) throw failure;
      throw new ProjectError('project_unavailable', '无法核对原文件，请检查文件是否可以访问。');
    });
  }
  async readSessionImage(actor: ProjectActor, id: string, path: string) {
    const format = localPreviewFormat(path);
    if (!format?.mediaType) return null;
    const { bytes } = await this.readBytes(actor, id, path);
    if (!format.matches(bytes.toString('latin1', 0, 12)) || isLocalText(bytes, path))
      throw conflict();
    return bytes;
  }
  /** Same path/identity/revision owner, without reading parent instruction files. */
  async readBytes(actor: ProjectActor, id: string, path: string, expectedVersion?: number) {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const found = await this.bytes(access, path, 32 * 1024 * 1024);
      if (!found) throw new ProjectError('project_file_not_found', '文件不存在。');
      const file = await this.observe(id, path, found.bytes);
      if (expectedVersion !== undefined && file.version !== expectedVersion) throw conflict();
      await access.validate();
      const row = (
        await this.db.query('SELECT id FROM local_code_files WHERE project_id=? AND path=?', [
          id,
          path
        ])
      ).rows[0];
      if (!row) throw new Error('project_file_observation_missing');
      await access.validate();
      return { file, fileId: String(row.id), bytes: found.bytes };
    });
  }
  /** Resolve a recorded source only within the currently authorized project. */
  async sourcePath(actor: ProjectActor, projectId: string, fileId: string) {
    const row = (
      await this.db.query(
        "SELECT path FROM local_code_files WHERE id=? AND project_id=? AND lifecycle='alive'",
        [fileId, projectId]
      )
    ).rows[0];
    if (!row) throw new ProjectError('project_file_not_found', '项目来源文件不存在或不可访问。');
    await this.validateAccess(actor, projectId);
    return String(row.path);
  }
  private async *walkEntries(
    access: Access,
    prefix: string,
    allowMissing = false,
    ignored?: ReadonlySet<string>,
    selection?: SourceSelection
  ): AsyncGenerator<{
    path: string;
    kind: 'excluded' | 'directory' | 'file' | 'other';
  }> {
    if (allowMissing && ignoredPath(prefix, ignored)) return;
    let entries;
    try {
      const absolute = prefix ? dirname(await this.path(access, `${prefix}/_`)) : access.path;
      entries = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (allowMissing && missing(error)) return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const subtree = selection?.recursive && selection.paths.has(path);
      if (selection && !subtree) {
        if (selection.recursive && selection.parents.has(path) && !entry.isDirectory())
          throw denied();
        if (!(entry.isDirectory() ? selection.parents : selection.paths).has(path)) continue;
      }
      if (!allowedCodePath(path) || ignored?.has(path) || entry.isSymbolicLink()) {
        yield { path, kind: 'excluded' };
      } else if (entry.isDirectory()) {
        yield { path, kind: 'directory' };
        yield* this.walkEntries(access, path, false, ignored, subtree ? undefined : selection);
      } else {
        yield { path, kind: entry.isFile() ? 'file' : 'other' };
      }
    }
  }

  private async ignoredPaths(
    actor: ProjectActor,
    id: string,
    access: Access,
    signal?: AbortSignal
  ) {
    const marker = await lstat(join(access.path, '.git')).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    });
    if (!marker) return;
    return this.folders.ignoredPaths(actor, id, signal);
  }

  /** Check the lease periodically during a bulk read and again before releasing any bytes. */
  private scanning(access: Access): Access {
    let checked = 0;
    return {
      path: access.path,
      validate: async () => {
        if (Date.now() - checked >= 100) {
          await access.validate();
          checked = Date.now();
        }
      }
    };
  }
  async definition(
    actor: ProjectActor,
    id: string,
    query: FileDefinitionQuery,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const timeout = AbortSignal.timeout(12_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const scan = this.scanning(access);
      const limited = (reason: string) => ({ status: 'limited', reason });
      const budget = new Error('definition_budget_exceeded');
      try {
        stop.throwIfAborted();
        if (!allowedCodePath(query.path)) throw denied();
        if (!definitionSource.test(query.path))
          return { status: 'unsupported', reason: '定义查询支持 JavaScript 和 TypeScript 源码。' };
        const ignored = await this.ignoredPaths(actor, id, access, stop);
        if (ignoredPath(query.path, ignored)) throw denied();
        const source = await this.bytes(scan, query.path);
        if (!source) throw new ProjectError('project_file_not_found', '本地文件不存在。');
        const file = await this.observe(id, query.path, source.bytes);
        if (file.version !== query.expectedVersion) throw conflict();
        const names = new Set<string>();
        let visited = 0;
        for await (const entry of this.walkEntries(scan, '', false, ignored)) {
          stop.throwIfAborted();
          if (++visited > projectSourceLimits.entries) throw budget;
          if (
            entry.kind === 'file' &&
            (definitionSource.test(entry.path) || entry.path.endsWith('.json'))
          ) {
            names.add(entry.path);
            if (names.size > projectSourceLimits.files) throw budget;
          }
        }
        if (!names.has(query.path)) throw conflict();
        const inputs = new Map<string, string>();
        let configs = 0,
          sources = 0,
          total = 0;
        const read = async (path: string) => {
          stop.throwIfAborted();
          if (!names.has(path)) throw denied();
          if (path.endsWith('.json') ? ++configs > 128 : ++sources > 64) throw budget;
          const found = path === file.path ? source : await this.bytes(scan, path);
          if (!found) throw conflict();
          if ((total += found.bytes.length) > 8 * MAX_FILE) throw budget;
          if (textOf(found.bytes) === null) throw denied();
          inputs.set(path, digest(found.bytes));
          return found.bytes;
        };
        const result = await locateDefinition(query, [...names], MAX_FILE, read, stop);
        const locations = [...(result.locations ?? []), ...(result.via ?? [])];
        const versions = new Map<string, number>();
        const currentIgnored = await this.ignoredPaths(actor, id, access, stop);
        for (const [path, hash] of inputs) {
          stop.throwIfAborted();
          if (ignoredPath(path, currentIgnored)) throw denied();
          const current = await this.bytes(scan, path);
          if (!current || digest(current.bytes) !== hash) throw conflict();
          if (locations.some((place) => place.path === path)) {
            const observed = await this.observe(id, path, current.bytes);
            versions.set(path, observed.version);
          }
        }
        for (const place of locations) {
          const version = versions.get(place.path);
          if (version === undefined) throw denied();
          Object.assign(place, { version });
        }
        stop.throwIfAborted();
        await access.validate();
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        await access.validate();
        if (timeout.aborted) return limited('定义查询超时，请缩小工作区或按名称搜索。');
        if (error === budget) return limited('定义查询超过文件数量或内容上限，请缩小工作区。');
        if (error instanceof ProjectError && error.code === 'project_file_too_large')
          return limited('所需文件超过单文件读取上限。');
        if (error instanceof ProjectError && error.code === 'project_file_invalid_path')
          return limited('查询范围包含不可读取的路径或非文本文件。');
        throw error;
      }
    });
  }
  private async collectSource(
    actor: ProjectActor,
    id: string,
    selection?: SourceSelection,
    covers?: (path: string) => boolean
  ) {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const files: CodeSnapshot['files'] = [],
        directories: string[] = [],
        excluded: string[] = [];
      let total = 0,
        visited = 0;
      const scan = this.scanning(access);
      const ignored = await this.ignoredPaths(actor, id, access);
      // A selected directory covers its children, but an explicitly named child must still exist.
      const required = selection?.recursive ? new Set(selection.paths) : undefined;
      if (required)
        for (const path of required)
          if (!allowedCodePath(path) || ignoredPath(path, ignored)) throw denied();
      for await (const { path, kind } of this.walkEntries(scan, '', false, ignored, selection)) {
        if (++visited > projectSourceLimits.entries)
          throw new ProjectError(
            'project_file_quota',
            '项目条目超过快照限制，请选择更具体的项目目录。'
          );
        if (kind === 'excluded') {
          if (selection?.recursive && (selection.paths.has(path) || selection.parents.has(path)))
            throw denied();
          if (excluded.length < 100) excluded.push(path);
        } else if (kind === 'directory') directories.push(path);
        else if (kind === 'file') {
          if (covers && !covers(path)) continue;
          let found;
          try {
            found = await this.bytes(scan, path, projectSourceLimits.fileBytes);
          } catch (error) {
            if (!(error instanceof ProjectError && error.code === 'project_file_too_large'))
              throw error;
            await access.validate();
            throw new ProjectError(
              error.code,
              `无法采集 ${JSON.stringify(path)}，${error.message}`,
              {
                cause: error
              }
            );
          }
          if (!found) throw conflict();
          total += found.bytes.length;
          if (files.length >= projectSourceLimits.files || total > projectSourceLimits.totalBytes)
            throw new ProjectError(
              'project_file_quota',
              '项目超过源码快照容量，请缩小工作文件夹。'
            );
          const file = await this.observe(id, path, found.bytes);
          files.push({
            path,
            digest: file.digest,
            version: file.version,
            mode: found.mode,
            bytes: found.bytes
          });
        } else throw denied();
        required?.delete(path);
      }
      await access.validate();
      if (required?.size)
        throw new ProjectError(
          'project_file_not_found',
          `找不到指定的运行输入 ${JSON.stringify(required.values().next().value)}，请核对 sourcePaths。`
        );
      return { files, directories, excluded, folderRevision: access.revision };
    });
  }
  /** Manifest probes allow absent alternatives and never recurse into a matched directory. */
  async sourceInputs(actor: ProjectActor, id: string, paths: readonly string[]) {
    return (await this.collectSource(actor, id, sourceSelection(paths, false))).files;
  }
  /** Content digest by path of the files `covers` selects. The others are not read. */
  async sourceDigests(actor: ProjectActor, id: string, covers: (path: string) => boolean) {
    const { files } = await this.collectSource(actor, id, undefined, covers);
    return Object.fromEntries(files.map(({ path, digest }) => [path, digest]));
  }
  async snapshot(
    actor: ProjectActor,
    id: string,
    sourcePaths?: readonly string[]
  ): Promise<CodeSnapshot> {
    let selection: SourceSelection | undefined;
    if (sourcePaths !== undefined) {
      const parsed = projectSourcePathsSchema.safeParse(sourcePaths);
      if (!parsed.success)
        throw new ProjectError(
          'project_file_invalid_path',
          'sourcePaths 需要非空的项目相对路径列表，不能使用通配符。'
        );
      selection = sourceSelection(parsed.data, true);
    }
    const source = await this.collectSource(actor, id, selection);
    return {
      version: 'code-tree-v2',
      ...source,
      digest: digest(
        Buffer.from(
          JSON.stringify([
            'code-tree-v2',
            source.directories,
            source.files.map(({ path, digest, mode }) => [path, digest, mode])
          ])
        )
      )
    };
  }
  async search(actor: ProjectActor, id: string, input: FileSearch) {
    const access = await this.access(actor, id);
    const hits: ProjectFileSearchHit[] = [];
    const limit = Math.min(input.limit ?? 20, 50);
    const query = input.query.toLocaleLowerCase();
    let scannedFiles = 0,
      visited = 0,
      files = 0,
      total = 0,
      truncated = false;
    const prefix = normalizePrefix(input.prefix).replace(/\/$/u, '');
    const ignored = await this.ignoredPaths(actor, id, access);
    const scan = this.scanning(access);
    search: for await (const entry of this.walkEntries(scan, prefix, !!prefix, ignored)) {
      if (++visited > projectSourceLimits.entries) {
        truncated = true;
        break;
      }
      if (entry.kind !== 'file') continue;
      if (++files > projectSourceLimits.files) {
        truncated = true;
        break;
      }
      let found;
      try {
        found = await this.bytes(scan, entry.path);
      } catch (error) {
        if (!(error instanceof ProjectError && error.code === 'project_file_too_large'))
          throw error;
        truncated = true;
        continue;
      }
      if (!found) throw conflict();
      total += found.bytes.length;
      if (total > projectSourceLimits.totalBytes) {
        truncated = true;
        break;
      }
      const text = textOf(found.bytes, entry.path);
      if (text === null) continue;
      scannedFiles++;
      for (const [index, line] of text.split('\n').entries()) {
        const column = line.toLocaleLowerCase().indexOf(query);
        if (column < 0) continue;
        if (hits.length === limit) {
          truncated = true;
          break search;
        }
        hits.push({
          path: entry.path,
          line: index + 1,
          column: column + 1,
          excerpt: line.slice(Math.max(0, column - 80), column + 240)
        });
      }
    }
    await access.validate();
    return { hits, scannedFiles, truncated };
  }
  private async mutate(
    actor: ProjectActor,
    id: string,
    path: string,
    version: number,
    update: (text: string | null) => string | null
  ) {
    return this.folders.withFolderPermission(actor, id, 'projects.files.write', () =>
      this.withDirectory(actor, id, 'projects.files.write', async (access) => {
        const found = await this.bytes(access, path);
        const previous = await this.observe(id, path, found?.bytes ?? null);
        if ((found && (version === 0 || version !== previous.version)) || (!found && version !== 0))
          throw new ProjectFilePreconditionError();
        const text = found ? textOf(found.bytes, path) : null;
        if (found && text === null)
          throw new ProjectError('project_file_invalid_path', '二进制文件不能通过文本工具修改。');
        const next = update(text);
        if (next !== null && Buffer.byteLength(next) > MAX_FILE)
          throw new ProjectError('project_file_too_large', '文件超过 1 MiB 写入上限。');
        const absolute = await this.path(access, path, next !== null);
        const parent = await lstat(dirname(absolute));
        const current = await this.bytes(access, path);
        if ((current ? digest(current.bytes) : '') !== previous.digest) throw conflict();
        let temporary: string | undefined;
        try {
          if (next !== null) {
            temporary = join(dirname(absolute), `.keeco-write-${randomBytes(16).toString('hex')}`);
            const staged = await open(temporary, 'wx', found?.mode ?? 0o600);
            try {
              await staged.writeFile(next, 'utf8');
              await staged.sync();
            } finally {
              await staged.close();
            }
          }
          await this.path(access, path);
          const parentNow = await lstat(dirname(absolute));
          const latest = await this.bytes(access, path);
          if (
            parentNow.dev !== parent.dev ||
            parentNow.ino !== parent.ino ||
            (latest ? digest(latest.bytes) : '') !== previous.digest
          )
            throw conflict();
          await access.validate();
          let applied = false;
          try {
            if (next === null) {
              await rm(absolute);
              applied = true;
            } else if (!found) {
              try {
                await link(temporary!, absolute);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
                throw error;
              }
              applied = true;
              await rm(temporary!);
              temporary = undefined;
            } else {
              await rename(temporary!, absolute);
              applied = true;
              temporary = undefined;
            }
            const verified = await this.bytes(access, path);
            if ((verified?.bytes.toString('utf8') ?? null) !== next) throw conflict();
            const lines = lineChangeStat(text, next);
            return {
              ...(await this.observe(id, path, verified?.bytes ?? null)),
              ...(lines ? { changes: lines } : {})
            };
          } catch (error) {
            // The file has changed on disk, so a failure past this point is not a clean refusal.
            throw applied ? unconfirmedEffect(error) : error;
          }
        } finally {
          if (temporary) await rm(temporary, { force: true });
        }
      })
    );
  }
  async writeBound(
    actor: ProjectActor,
    id: string,
    input: FileWrite,
    dispatch: LocalWriteDispatch
  ) {
    if (Buffer.byteLength(input.content) > MAX_FILE)
      throw new ProjectError('project_file_too_large', '文件超过 1 MiB 写入上限。');
    return (await this.mutateBound(actor, id, input, dispatch)).file;
  }
  async editBound(
    actor: ProjectActor,
    id: string,
    input: FileEditArguments,
    dispatch: LocalWriteDispatch
  ) {
    const result = await this.mutateBound(actor, id, input, dispatch);
    if (!result.replacements) throw unconfirmedEffect(conflict());
    return { ...result, replacements: result.replacements };
  }
  private mutateBound(
    actor: ProjectActor,
    id: string,
    input: FileWrite | FileEditArguments,
    dispatch: LocalWriteDispatch
  ) {
    return this.folders.withFolderPermission(actor, id, 'projects.files.write', () =>
      this.withDirectory(actor, id, 'projects.files.write', async (access) => {
        await dispatch.validate();
        const pending =
          (
            await this.db.query(
              'SELECT 1 FROM local_folder_write_evidence WHERE run_id=? AND call_id=?',
              [dispatch.native.runId, dispatch.native.callId]
            )
          ).rows.length > 0;
        const absolute = await this.path(access, input.path, !pending && 'content' in input);
        return writeLocalFileOnce({
          db: this.db,
          dispatch,
          actor,
          projectId: id,
          mutation: input,
          applyEdit: localEdit,
          folderRevision: access.revision,
          absolute,
          read: () => this.bytes(access, input.path),
          observe: (bytes) => this.observe(id, input.path, bytes),
          validate: async () => {
            await this.path(access, input.path);
            await dispatch.validate();
          }
        });
      })
    );
  }
  write(actor: ProjectActor, id: string, input: FileWrite) {
    return this.mutate(actor, id, input.path, input.expectedVersion, () => input.content);
  }
  async edit(actor: ProjectActor, id: string, input: FileEdit) {
    let replacements = 0;
    const file = await this.mutate(actor, id, input.path, input.expectedVersion, (text) => {
      if (text === null) throw new ProjectError('project_file_not_found', '本地文件不存在。');
      const edit = localEdit(text, input);
      replacements = edit.replacements;
      return edit.next;
    });
    return { file, replacements };
  }
  remove(actor: ProjectActor, id: string, input: FileRemove) {
    return this.mutate(actor, id, input.path, input.expectedVersion, (text) => {
      if (text === null) throw new ProjectError('project_file_not_found', '本地文件不存在。');
      return null;
    });
  }
}
