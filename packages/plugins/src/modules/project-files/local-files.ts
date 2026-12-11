import { ProjectFilePreconditionError, unconfirmedEffect } from '@keeco/session/portable';
import { initializeCodingRoots } from '../projects/session-folders.js';
import type { ProjectApplicationPermission } from '../projects/application-policy.js';
import {
  initializeLocalWriteEvidence,
  writeLocalFileOnce,
  type LocalWriteDispatch
} from './local-write-evidence.js';
import { LocalCodeTree } from './local-tree.js';
import { constants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import {
  projectSourceLimits,
  type ProjectFileRead,
  type ProjectFileView,
  type ProjectFileEntry,
  type ProjectFileDirectory,
  type ProjectFileSearchHit
} from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  ProjectError,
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
} from '../sessions/index.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';

const MAX_FILE = 1024 * 1024;
const MAX_FILES = 2000;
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
const textOf = (bytes: Buffer) => {
  try {
    return bytes.includes(0) ? null : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};
export { allowedCodePath } from '../sessions/index.js';
import { allowedCodePath } from '../sessions/index.js';
type Access = Pick<Awaited<ReturnType<LocalProjectFolders['access']>>, 'path' | 'validate'>;
export type CodeSnapshot = {
  version: 'code-tree-v2';
  digest: string;
  directories: string[];
  files: { path: string; digest: string; version: number; mode: number; bytes: Buffer }[];
  excluded: string[];
};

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
    work: (access: Access) => Promise<T>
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
    await (await this.access(actor, id, permission)).validate();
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
      if (stat.size > limit)
        throw new ProjectError(
          'project_file_too_large',
          `文件超过 ${limit / 1048576} MiB 读取上限。`
        );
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
        if (bytes.length > limit)
          throw new ProjectError(
            'project_file_too_large',
            `文件超过 ${limit / 1048576} MiB 读取上限。`
          );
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
      return await this.folders.withApplicationPermission(actor, permission, () =>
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
      instructions: { path: string; text: string }[];
    }
  > {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const found = await this.bytes(access, path);
      if (!found) throw new ProjectError('project_file_not_found', '本地文件不存在。');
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
      const source = { projectId: id, fileId: String(identity.id) };
      const text = textOf(found.bytes);
      if (text === null)
        return {
          file,
          ...source,
          formatClass: 'binary',
          contentLength: found.bytes.length,
          note: '非 UTF-8 文本，仅展示文件信息。',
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
    ignored?: ReadonlySet<string>
  ): AsyncGenerator<{
    path: string;
    kind: 'excluded' | 'directory' | 'file' | 'other';
  }> {
    if (allowMissing && ignored) {
      const parts = prefix.split('/');
      if (parts.some((_, i) => ignored.has(parts.slice(0, i + 1).join('/')))) return;
    }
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
      if (!allowedCodePath(path) || ignored?.has(path) || entry.isSymbolicLink()) {
        yield { path, kind: 'excluded' };
      } else if (entry.isDirectory()) {
        yield { path, kind: 'directory' };
        yield* this.walkEntries(access, path, false, ignored);
      } else {
        yield { path, kind: entry.isFile() ? 'file' : 'other' };
      }
    }
  }

  private async ignoredPaths(actor: ProjectActor, id: string, access: Access) {
    const marker = await lstat(join(access.path, '.git')).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    });
    if (!marker) return;
    return this.folders.ignoredPaths(actor, id);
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
  async snapshot(actor: ProjectActor, id: string): Promise<CodeSnapshot> {
    return this.withDirectory(actor, id, 'projects.files.read', async (access) => {
      const files: CodeSnapshot['files'] = [],
        directories: string[] = [],
        excluded: string[] = [];
      let total = 0,
        visited = 0;
      const scan = this.scanning(access);
      const ignored = await this.ignoredPaths(actor, id, access);
      for await (const { path, kind } of this.walkEntries(scan, '', false, ignored)) {
        if (++visited > projectSourceLimits.entries)
          throw new ProjectError(
            'project_file_quota',
            '项目条目超过快照限制，请选择更具体的项目目录。'
          );
        if (kind === 'excluded') {
          if (excluded.length < 100) excluded.push(path);
        } else if (kind === 'directory') directories.push(path);
        else if (kind === 'file') {
          const found = await this.bytes(scan, path, projectSourceLimits.fileBytes);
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
      }
      await access.validate();
      return {
        version: 'code-tree-v2',
        files,
        directories,
        excluded,
        digest: digest(
          Buffer.from(
            JSON.stringify([
              'code-tree-v2',
              directories,
              files.map(({ path, digest, mode }) => [path, digest, mode])
            ])
          )
        )
      };
    });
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
      const text = textOf(found.bytes);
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
    return this.folders.withApplicationPermission(actor, 'projects.files.write', () =>
      this.withDirectory(actor, id, 'projects.files.write', async (access) => {
        const found = await this.bytes(access, path);
        const previous = await this.observe(id, path, found?.bytes ?? null);
        if ((found && (version === 0 || version !== previous.version)) || (!found && version !== 0))
          throw new ProjectFilePreconditionError();
        const text = found ? textOf(found.bytes) : null;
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
    return this.folders.withApplicationPermission(actor, 'projects.files.write', () =>
      this.withDirectory(actor, id, 'projects.files.write', async (access) => {
        await dispatch.validate();
        const pending =
          (
            await this.db.query(
              'SELECT 1 FROM local_folder_write_evidence WHERE run_id=? AND call_id=?',
              [dispatch.native.runId, dispatch.native.callId]
            )
          ).rows.length > 0;
        const absolute = await this.path(access, input.path, !pending);
        return writeLocalFileOnce({
          db: this.db,
          dispatch,
          actor,
          projectId: id,
          ...input,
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
      if (!input.oldString || input.oldString === input.newString)
        throw new ProjectError('project_conflict', '修改内容无效。');
      const parts = text.split(input.oldString);
      replacements = parts.length - 1;
      if (!replacements || (!input.replaceAll && replacements !== 1))
        throw new ProjectError(
          replacements ? 'project_file_edit_ambiguous' : 'project_file_edit_no_match',
          '请重新读取文件，提供唯一的原文。'
        );
      return parts.join(input.newString);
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
