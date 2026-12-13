import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageTransaction } from '@keeco/storage/driver';
import type {
  ProjectFileChange,
  ProjectFileLineRange,
  ProjectFileRead,
  ProjectFileSearchHit,
  ProjectFileView
} from '@keeco/contracts';
import {
  applyFileEdit,
  fileView,
  isTextContent,
  matchesIn,
  normalizePrefix,
  readProjectFileContent,
  requirePath,
  PROJECT_FILE_MAX_BYTES,
  PROJECT_FILE_MAX_FILES,
  PROJECT_FILE_MAX_TOTAL_BYTES
} from './project-file-content.js';
import type {
  FileEdit,
  FileSearch,
  FileWrite,
  ProjectFileStore,
  ProjectWorkspaceFileStore
} from './project-file-store.js';
import type { ProjectTreeDirectory } from './project-file-tree.js';
import { SqlProjectFileTree } from './project-file-tree-store.js';
import { ProjectError } from './project-errors.js';
import { lineChangeStat } from './project-line-changes.js';
import type { ProjectActor } from './project-store.js';
import type { ProjectTreeTransfer } from './project-tree-transfer.js';
import { isExpectationFailure, type SqlProjects } from './projects-store.js';

type Row = Record<string, EngineValue>;
type Tx = Pick<StorageTransaction, 'query'>;

const SEARCH_FILE_CAP = 200;
const SEARCH_FILE_BYTES = 2_097_152;
const SEARCH_PAGE = 50;
const FILE_COLUMNS =
  'id,path,version,content_digest,size_bytes,updated_at,deleted_at,content,is_text';

const digestOf = (content: Buffer) => createHash('sha256').update(content).digest('hex');
const bytesOf = (value: EngineValue | undefined) => Buffer.from(value as Uint8Array);
const view = (r: Row) =>
  fileView({
    path: String(r['path']),
    version: Number(r['version']),
    content_digest: String(r['content_digest']),
    size_bytes: Number(r['size_bytes']),
    updated_at: new Date(String(r['updated_at'])),
    deleted_at: r['deleted_at'] === null ? null : new Date(String(r['deleted_at']))
  });

/** The lines a stored text added and removed, for callers that report them. */
function withLines(
  file: ProjectFileView,
  input: { content: Buffer; reportLines?: boolean },
  isText: boolean,
  previous: string | null
): ProjectFileChange {
  const changes =
    input.reportLines && isText
      ? lineChangeStat(previous, input.content.toString('utf8'))
      : undefined;
  return changes ? { ...file, changes } : file;
}

const denied = () => new ProjectError('project_denied', '项目不存在或不可访问。');

/**
 * Project files on any engine. Every mutation takes the project row's write
 * lock first, so writers of one project run one at a time and a same-path
 * create race surfaces as `project_file_exists`; reads hold the project and
 * its owner's identity until they finish.
 */
export class SqlProjectFiles implements ProjectFileStore, ProjectWorkspaceFileStore {
  private ready = false;

  constructor(private readonly projects: SqlProjects) {}

  private get engine() {
    return this.projects.engine;
  }

  private async requireFiles() {
    if (!this.ready)
      this.ready = (
        await Promise.all(
          ['project_files', 'project_directories', 'project_file_path_revisions'].map(
            async (table) => (await this.engine.describe(table)).length > 0
          )
        )
      ).every(Boolean);
    if (!this.ready) throw new ProjectError('project_unavailable', '项目文件等待服务更新。');
  }

  /**
   * Runs `work` holding the owned project. Writes keep the project active;
   * reads stay open on archived projects. A project bound to a local folder
   * keeps its files there, never here.
   */
  private async within<T>(
    actor: ProjectActor,
    id: string,
    writable: boolean,
    work: (tx: Tx, tree: SqlProjectFileTree) => Promise<T>
  ): Promise<T> {
    await this.requireFiles();
    const owner = await this.projects.requireOwner(actor);
    const owned = `id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?`;
    const params = [id, actor.tenantId, actor.userId, owner.id];
    const now = new Date().toISOString();
    try {
      return await this.engine.transact(async (tx) => {
        await tx.guard(owner.guards);
        const project = writable
          ? (
              await tx.query(
                `UPDATE projects SET revision=revision WHERE ${owned} RETURNING lifecycle,local_path`,
                params
              )
            ).rows[0]
          : (await this.readProject(tx, actor, owner, id))[0];
        if (!project) throw denied();
        if (project['local_path'] !== null)
          throw new ProjectError(
            'project_unavailable',
            '本地代码文件读写尚未启用；不会将操作转写到项目资料文件区。'
          );
        if (writable && project['lifecycle'] !== 'active')
          throw new ProjectError('project_archived', '项目已归档，恢复后才能修改文件。');
        return work(tx, new SqlProjectFileTree(tx, actor, id, now));
      });
    } catch (error) {
      // An identity guard failed: the actor no longer holds the owner.
      if (isExpectationFailure(error)) throw denied();
      throw error;
    }
  }

  private async readProject(
    tx: StorageTransaction,
    actor: ProjectActor,
    owner: Awaited<ReturnType<SqlProjects['requireOwner']>>,
    id: string
  ) {
    await tx.guard([this.projects.projectGuard(actor, owner, id)]);
    return (
      await tx.query(
        `SELECT lifecycle,local_path FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?`,
        [id, actor.tenantId, actor.userId, owner.id]
      )
    ).rows;
  }

  /** The project the actor's own live session is linked to. */
  async sessionProject(actor: ProjectActor, sessionId: string) {
    const row = (
      await this.engine.query(
        `SELECT ps.project_id FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
          WHERE ps.session_id=? AND ps.tenant_id=? AND s.owner_type='human' AND s.owner_id=? AND s.lifecycle<>'tombstoned'`,
        [sessionId, actor.tenantId, actor.userId]
      )
    ).rows[0];
    if (!row) throw new Error('project_session_required');
    return this.projects.get(actor, String(row['project_id']));
  }

  async target(actor: ProjectActor, sessionId: string) {
    const project = await this.sessionProject(actor, sessionId);
    return { projectId: project.id, lifecycle: project.lifecycle };
  }

  list(actor: ProjectActor, projectId: string, prefix?: string) {
    return this.within(actor, projectId, false, (_tx, tree) => tree.list(prefix));
  }
  observeNode(actor: ProjectActor, id: string, path: string) {
    return this.within(actor, id, false, (_tx, tree) => tree.observe(path));
  }
  copy(
    actor: ProjectActor,
    id: string,
    input: { path: string; destination: string; expectedRevision: string }
  ) {
    return this.within(actor, id, true, (_tx, tree) => tree.copy(input));
  }
  exportTree(actor: ProjectActor, id: string, input: { path: string; expectedRevision: string }) {
    return this.within(actor, id, false, (_tx, tree) => tree.exportTree(input));
  }
  importTree(actor: ProjectActor, id: string, snapshot: ProjectTreeTransfer, destination: string) {
    return this.within(actor, id, true, (_tx, tree) => tree.importTree(snapshot, destination));
  }
  createDirectory(actor: ProjectActor, id: string, input: { path: string }) {
    return this.within(actor, id, true, (_tx, tree) => tree.createDirectory(input));
  }
  move(
    actor: ProjectActor,
    id: string,
    input: { path: string; destination: string; expectedRevision: string }
  ) {
    return this.within(actor, id, true, (_tx, tree) => tree.move(input));
  }
  removeNode(actor: ProjectActor, id: string, input: { path: string; expectedRevision: string }) {
    return this.within(actor, id, true, (_tx, tree) => tree.removeNode(input));
  }
  syncWorkspaceDirectory(
    actor: ProjectActor,
    projectId: string,
    input: Parameters<ProjectWorkspaceFileStore['syncWorkspaceDirectory']>[2]
  ) {
    return this.within(actor, projectId, true, (_tx, tree) => tree.syncWorkspaceDirectory(input));
  }

  /** The live path of a file the actor's project holds. */
  async sourcePath(actor: ProjectActor, projectId: string, fileId: string) {
    const row = await this.within(
      actor,
      projectId,
      false,
      async (tx) =>
        (
          await tx.query(
            'SELECT path FROM project_files WHERE tenant_id=? AND project_id=? AND id=? AND deleted_at IS NULL',
            [actor.tenantId, projectId, fileId]
          )
        ).rows[0]
    );
    if (!row) throw new ProjectError('project_file_not_found', '项目来源文件不存在或不可访问。');
    return String(row['path']);
  }

  /** Live bytes, pinned to `expectedVersion` when given. */
  async readBytes(actor: ProjectActor, projectId: string, path: string, expectedVersion?: number) {
    requirePath(path);
    const row = await this.within(
      actor,
      projectId,
      false,
      async (tx) =>
        (
          await tx.query(
            `SELECT ${FILE_COLUMNS} FROM project_files WHERE tenant_id=? AND project_id=? AND path=? AND deleted_at IS NULL`,
            [actor.tenantId, projectId, path]
          )
        ).rows[0]
    );
    if (!row) throw new ProjectError('project_file_not_found', '文件不存在。');
    const file = view(row);
    if (expectedVersion !== undefined && expectedVersion !== file.version)
      throw new ProjectError('project_file_version_conflict', '文件已变化，请重新读取。');
    return { file, fileId: String(row['id']), bytes: bytesOf(row['content']) };
  }

  async read(
    actor: ProjectActor,
    projectId: string,
    path: string,
    offset = 0,
    expectedVersion?: number,
    lines?: ProjectFileLineRange
  ): Promise<ProjectFileRead & { fileId: string; projectId: string }> {
    const { file, fileId, bytes } = await this.readBytes(actor, projectId, path);
    if (expectedVersion !== undefined && expectedVersion !== file.version)
      throw new ProjectError(
        'project_file_version_conflict',
        `文件已是版本 ${file.version}，请重新读取后再修改。`
      );
    return { ...readProjectFileContent(file, bytes, offset, lines), fileId, projectId };
  }

  /** Text files under the prefix that contain the query, most recently changed first. */
  async search(
    actor: ProjectActor,
    projectId: string,
    input: FileSearch
  ): Promise<{ hits: ProjectFileSearchHit[]; scannedFiles: number; truncated: boolean }> {
    const prefix = normalizePrefix(input.prefix);
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const needle = input.query.toLowerCase();
    const matched = await this.within(actor, projectId, false, async (tx) => {
      const found: { path: string; text: string }[] = [];
      for (let offset = 0; found.length <= SEARCH_FILE_CAP; offset += SEARCH_PAGE) {
        const rows = (
          await tx.query(
            `SELECT path,content FROM project_files
              WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL AND is_text
                AND substr(path,1,length(CAST(? AS TEXT)))=CAST(? AS TEXT) AND size_bytes<=?
              ORDER BY updated_at DESC,path LIMIT ? OFFSET ?`,
            [actor.tenantId, projectId, prefix, prefix, SEARCH_FILE_BYTES, SEARCH_PAGE, offset]
          )
        ).rows;
        for (const row of rows) {
          const text = new TextDecoder().decode(row['content'] as Uint8Array);
          if (text.toLowerCase().includes(needle)) found.push({ path: String(row['path']), text });
          if (found.length > SEARCH_FILE_CAP) break;
        }
        if (rows.length < SEARCH_PAGE) break;
      }
      return found;
    });
    const hits: ProjectFileSearchHit[] = [];
    for (const row of matched.slice(0, SEARCH_FILE_CAP)) {
      for (const hit of matchesIn(row.text, needle)) {
        if (hits.length >= limit) break;
        hits.push({ ...hit, path: row.path });
      }
      if (hits.length >= limit) break;
    }
    return { hits, scannedFiles: matched.length, truncated: matched.length > SEARCH_FILE_CAP };
  }

  /** Conditional create/overwrite for model-facing string writes: expectedVersion 0 = new file, N = replace version N. */
  write(actor: ProjectActor, projectId: string, input: FileWrite): Promise<ProjectFileChange> {
    return this.store(actor, projectId, {
      path: input.path,
      content: Buffer.from(input.content, 'utf8'),
      expectedVersion: input.expectedVersion,
      reportLines: true
    });
  }

  /**
   * Buffer-level conditional store — the single write authority shared by the
   * write/edit tools and workspace sync-back. Binary content is accepted and
   * marked not text so text search skips it; the same expectedVersion rules
   * apply, so a process writing over a file that moved during a command
   * surfaces as a version conflict instead of a silent overwrite.
   */
  store(
    actor: ProjectActor,
    projectId: string,
    input: {
      path: string;
      content: Buffer;
      expectedVersion: number;
      workspaceParents?: ProjectTreeDirectory[];
      /** The model-facing write reports the lines it added and removed. */
      reportLines?: boolean;
    }
  ): Promise<ProjectFileChange> {
    requirePath(input.path);
    const content = input.content;
    if (content.length > PROJECT_FILE_MAX_BYTES)
      throw new ProjectError(
        'project_file_too_large',
        `文件超过 ${PROJECT_FILE_MAX_BYTES} 字节上限。`
      );
    return this.within(actor, projectId, true, async (tx, tree) => {
      const prior = await this.latest(tx, actor, projectId, input.path);
      if (!prior) {
        if (input.expectedVersion !== 0)
          throw new ProjectError(
            'project_file_not_found',
            '文件不存在；创建新文件请传 expectedVersion 0。'
          );
      } else if (prior['deleted_at'] !== null) {
        if (input.expectedVersion !== 0)
          throw new ProjectError(
            'project_file_version_conflict',
            `文件已删除（历史版本 ${Number(prior['version'])}）；重建请传 expectedVersion 0。`
          );
      } else if (input.expectedVersion === 0)
        throw new ProjectError(
          'project_file_exists',
          `文件已存在（当前版本 ${Number(prior['version'])}）；覆盖请传当前版本。`
        );
      else if (input.expectedVersion !== Number(prior['version']))
        throw new ProjectError(
          'project_file_version_conflict',
          `文件已被修改，当前版本 ${Number(prior['version'])}；请重新读取后再写。`
        );
      if (input.workspaceParents)
        await tree.requireWorkspaceParents(input.path, input.workspaceParents);
      await tree.prepareWrite(input.path);
      const version = await tree.nextVersion(input.path, Number(prior?.['version'] ?? 0));
      const alive = !!prior && prior['deleted_at'] === null;
      await this.checkQuota(tx, actor, projectId, {
        replacedBytes: alive ? Number(prior!['size_bytes']) : 0,
        addedFiles: alive ? 0 : 1,
        newBytes: content.length
      });
      const isText = isTextContent(content);
      const values = [
        version,
        digestOf(content),
        content,
        content.length,
        isText ? 1 : 0,
        actor.userId,
        new Date().toISOString()
      ];
      const stored = prior
        ? await tx.query(
            `UPDATE project_files SET version=?,content_digest=?,content=?,size_bytes=?,is_text=?,written_by=?,updated_at=?,deleted_at=NULL
              WHERE tenant_id=? AND project_id=? AND id=? RETURNING ${FILE_COLUMNS}`,
            [...values, actor.tenantId, projectId, prior['id']!]
          )
        : await tx.query(
            `INSERT INTO project_files(version,content_digest,content,size_bytes,is_text,written_by,updated_at,id,tenant_id,project_id,path,deleted_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL) RETURNING ${FILE_COLUMNS}`,
            [...values, newEntityId(), actor.tenantId, projectId, input.path]
          );
      await tree.recordVersion(input.path, version);
      // A deleted or binary predecessor has no text to compare: the write counts as a creation.
      const previous =
        alive && Number(prior!['is_text']) === 1
          ? bytesOf(prior!['content']).toString('utf8')
          : null;
      return withLines(view(stored.rows[0]!), input, isText, previous);
    });
  }

  /** Anchor-based edit: the old string must be unique (or replaceAll), then version-checked. */
  edit(
    actor: ProjectActor,
    projectId: string,
    input: FileEdit
  ): Promise<{ file: ProjectFileChange; replacements: number }> {
    requirePath(input.path);
    if (input.oldString === input.newString)
      throw new ProjectError('project_conflict', '新内容与原内容相同，无需修改。');
    return this.within(actor, projectId, true, async (tx, tree) => {
      const prior = await this.latest(tx, actor, projectId, input.path);
      if (!prior || prior['deleted_at'] !== null)
        throw new ProjectError('project_file_not_found', '文件不存在。');
      if (input.expectedVersion !== Number(prior['version']))
        throw new ProjectError(
          'project_file_version_conflict',
          `文件已被修改，当前版本 ${Number(prior['version'])}；请重新读取后再编辑。`
        );
      const before = bytesOf(prior['content']).toString('utf8');
      const applied = applyFileEdit(before, input.oldString, input.newString, input.replaceAll);
      if ('error' in applied)
        throw new ProjectError(
          applied.error === 'no_match'
            ? 'project_file_edit_no_match'
            : 'project_file_edit_ambiguous',
          applied.error === 'no_match'
            ? '未找到要替换的内容；请重新读取文件确认原文。'
            : `要替换的内容出现 ${applied.occurrences} 次；扩大上下文使其唯一或使用 replaceAll。`
        );
      const content = Buffer.from(applied.next, 'utf8');
      if (content.length > PROJECT_FILE_MAX_BYTES)
        throw new ProjectError(
          'project_file_too_large',
          `修改后文件超过 ${PROJECT_FILE_MAX_BYTES} 字节上限。`
        );
      await this.checkQuota(tx, actor, projectId, {
        replacedBytes: Number(prior['size_bytes']),
        addedFiles: 0,
        newBytes: content.length
      });
      const version = await tree.nextVersion(input.path, Number(prior['version']));
      const updated = await tx.query(
        `UPDATE project_files SET version=?,content_digest=?,content=?,size_bytes=?,is_text=?,written_by=?,updated_at=?
          WHERE tenant_id=? AND project_id=? AND id=? RETURNING ${FILE_COLUMNS}`,
        [
          version,
          digestOf(content),
          content,
          content.length,
          isTextContent(content) ? 1 : 0,
          actor.userId,
          new Date().toISOString(),
          actor.tenantId,
          projectId,
          prior['id']!
        ]
      );
      await tree.recordVersion(input.path, version);
      const file = view(updated.rows[0]!);
      const changes = lineChangeStat(before, applied.next);
      return { file: changes ? { ...file, changes } : file, replacements: applied.replacements };
    });
  }

  /** Tombstones keep version history monotonic; removing twice is idempotent. */
  remove(
    actor: ProjectActor,
    projectId: string,
    input: { path: string; expectedVersion: number; workspaceParents?: ProjectTreeDirectory[] }
  ): Promise<ProjectFileChange> {
    requirePath(input.path);
    return this.within(actor, projectId, true, async (tx, tree) => {
      const prior = await this.latest(tx, actor, projectId, input.path);
      if (!prior) throw new ProjectError('project_file_not_found', '文件不存在。');
      if (prior['deleted_at'] !== null) return view(prior);
      if (input.expectedVersion !== Number(prior['version']))
        throw new ProjectError(
          'project_file_version_conflict',
          `文件已是版本 ${Number(prior['version'])}，请重新读取后再删除。`
        );
      if (input.workspaceParents)
        await tree.requireWorkspaceParents(input.path, input.workspaceParents);
      await tree.prepareWrite(input.path);
      const version = await tree.nextVersion(input.path, Number(prior['version']));
      const now = new Date().toISOString();
      const updated = await tx.query(
        `UPDATE project_files SET deleted_at=?,version=?,updated_at=?
          WHERE tenant_id=? AND project_id=? AND id=? RETURNING ${FILE_COLUMNS}`,
        [now, version, now, actor.tenantId, projectId, prior['id']!]
      );
      await tree.recordVersion(input.path, version);
      return {
        ...view(updated.rows[0]!),
        ...(Number(prior['is_text']) === 1
          ? { changes: lineChangeStat(bytesOf(prior['content']).toString('utf8'), null) }
          : {})
      };
    });
  }

  /** A coherent tree snapshot under the same project lock used by file mutations. */
  snapshotForWorkspace(actor: ProjectActor, projectId: string) {
    return this.within(actor, projectId, true, async (tx, tree) => {
      const directories = await tree.workspaceDirectories();
      const rows = (
        await tx.query(
          'SELECT path,version,content FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY path',
          [actor.tenantId, projectId]
        )
      ).rows;
      return {
        directories,
        files: rows.map((row) => ({
          path: String(row['path']),
          version: Number(row['version']),
          content: bytesOf(row['content'])
        }))
      };
    });
  }

  /** Alive row metadata without bytes (sync-back compares digests, not contents). */
  aliveVersions(actor: ProjectActor, projectId: string): Promise<Map<string, number>> {
    return this.within(actor, projectId, false, async (tx) => {
      const rows = (
        await tx.query(
          'SELECT path,version FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
          [actor.tenantId, projectId]
        )
      ).rows;
      return new Map(rows.map((row) => [String(row['path']), Number(row['version'])]));
    });
  }

  /** The path's live row, else its latest tombstone. */
  private async latest(tx: Tx, actor: ProjectActor, projectId: string, path: string) {
    return (
      await tx.query(
        `SELECT ${FILE_COLUMNS} FROM project_files WHERE tenant_id=? AND project_id=? AND path=?
          ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END,version DESC LIMIT 1`,
        [actor.tenantId, projectId, path]
      )
    ).rows[0];
  }

  private async checkQuota(
    tx: Tx,
    actor: ProjectActor,
    projectId: string,
    delta: { replacedBytes: number; addedFiles: number; newBytes: number }
  ) {
    const usage = (
      await tx.query(
        'SELECT count(*) AS files,coalesce(sum(size_bytes),0) AS bytes FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
        [actor.tenantId, projectId]
      )
    ).rows[0]!;
    if (Number(usage['files']) + delta.addedFiles > PROJECT_FILE_MAX_FILES)
      throw new ProjectError(
        'project_file_quota',
        `项目文件数超过 ${PROJECT_FILE_MAX_FILES} 个上限。`
      );
    if (
      Number(usage['bytes']) - delta.replacedBytes + delta.newBytes >
      PROJECT_FILE_MAX_TOTAL_BYTES
    )
      throw new ProjectError(
        'project_file_quota',
        `项目文件总量超过 ${PROJECT_FILE_MAX_TOTAL_BYTES} 字节上限。`
      );
  }
}
