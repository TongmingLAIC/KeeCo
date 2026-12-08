import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { StorageTransaction } from '@keeco/storage/driver';
import type { ProjectFileEntry, ProjectFileMoveResult } from '@keeco/contracts';
import { isTextContent } from './project-file-content.js';
import { ProjectError } from './project-errors.js';
import type { ProjectActor } from './project-store.js';
import {
  buildProjectTreeTransfer,
  planProjectTreeImport,
  validateProjectRootTransfer,
  type ProjectTreeTransfer
} from './project-tree-transfer.js';
import {
  observeProjectTreeNode,
  planProjectDirectoryCreate,
  planProjectTreeCopy,
  planProjectTreeMove,
  projectPathContains,
  projectPathParents,
  projectTreeNodes,
  requireProjectTreePath,
  requireProjectTreeRevision,
  type ProjectTreeDirectory,
  type ProjectTreeState
} from './project-file-tree.js';

const MAX_DIRECTORIES = 32_000;

/**
 * One project's file tree inside a transaction that already holds the
 * project: its write lock for a mutation, its guard for a read.
 */
export class SqlProjectFileTree {
  constructor(
    private readonly tx: Pick<StorageTransaction, 'query'>,
    private readonly actor: ProjectActor,
    private readonly id: string,
    private readonly now: string
  ) {}

  private get scope() {
    return [this.actor.tenantId, this.id];
  }

  async state(): Promise<
    Omit<ProjectTreeState, 'files'> & {
      files: (ProjectTreeState['files'][number] & { sizeBytes: number })[];
    }
  > {
    const files = await this.tx.query(
      'SELECT id,path,version,content_digest,size_bytes FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
      this.scope
    );
    const directories = await this.tx.query(
      'SELECT id,path,revision FROM project_directories WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL',
      this.scope
    );
    return {
      files: files.rows.map((row) => ({
        id: String(row['id']),
        path: String(row['path']),
        version: Number(row['version']),
        digest: String(row['content_digest']),
        sizeBytes: Number(row['size_bytes'])
      })),
      directories: directories.rows.map((row) => ({
        id: String(row['id']),
        path: String(row['path']),
        revision: Number(row['revision'])
      }))
    };
  }

  private async directories(state: ProjectTreeState, paths: string[]) {
    const known = new Set(state.directories.map((entry) => entry.path));
    const missing = [...new Set(paths)].filter((path) => !known.has(path));
    if (known.size + missing.length > MAX_DIRECTORIES)
      throw new ProjectError('project_file_quota', '项目文件夹数量超过上限。');
    for (const path of missing)
      await this.tx.query(
        'INSERT INTO project_directories(id,tenant_id,project_id,path,revision,updated_at,deleted_at) VALUES(?,?,?,?,1,?,NULL)',
        [newEntityId(), ...this.scope, path, this.now]
      );
  }

  /** Workspace guards are captured by the owner, never accepted from model parameters. */
  async requireWorkspaceParents(path: string, parents: ProjectTreeDirectory[]) {
    const state = await this.state();
    for (const parent of projectPathParents(path)) {
      const expected = parents.find((entry) => entry.path === parent);
      const current = state.directories.find((entry) => entry.path === parent);
      if (
        !expected ||
        !current ||
        current.id !== expected.id ||
        current.revision !== expected.revision
      )
        throw new ProjectError(
          'project_file_version_conflict',
          '执行期间父文件夹已变化，请核对执行结果。'
        );
    }
  }

  async workspaceDirectories() {
    const state = await this.state();
    await this.directories(
      state,
      [...projectTreeNodes(state)].filter(([, kind]) => kind === 'directory').map(([path]) => path)
    );
    return (await this.state()).directories;
  }

  async syncWorkspaceDirectory(input: {
    path: string;
    expected: ProjectTreeDirectory | null;
    parents: ProjectTreeDirectory[];
    remove?: boolean;
  }): Promise<ProjectTreeDirectory | null> {
    requireProjectTreePath(input.path);
    await this.requireWorkspaceParents(input.path, input.parents);
    const state = await this.state();
    const current = state.directories.find((entry) => entry.path === input.path);
    if (input.expected) {
      if (
        !current ||
        current.id !== input.expected.id ||
        current.revision !== input.expected.revision
      )
        throw new ProjectError(
          'project_file_version_conflict',
          '执行期间文件夹已变化，请核对执行结果。'
        );
    } else {
      if (input.remove || projectTreeNodes(state).has(input.path))
        throw new ProjectError('project_file_exists', '目标位置已存在文件或文件夹。');
      await this.directories(state, [input.path]);
      return (await this.state()).directories.find((entry) => entry.path === input.path)!;
    }
    if (!input.remove) return current!;
    if (
      [...state.files, ...state.directories].some(
        (entry) => entry.path !== input.path && projectPathContains(input.path, entry.path)
      )
    )
      throw new ProjectError('project_file_version_conflict', '文件夹仍有内容，未删除。');
    await this.removeDirectory(current!.id);
    return null;
  }

  async prepareWrite(path: string) {
    requireProjectTreePath(path);
    const state = await this.state();
    const nodes = projectTreeNodes(state);
    if (
      nodes.get(path) === 'directory' ||
      projectPathParents(path).some((parent) => nodes.get(parent) === 'file')
    )
      throw new ProjectError('project_file_exists', '该路径与现有文件或文件夹冲突。');
    await this.directories(state, projectPathParents(path));
  }

  /** The version a path's next write takes: above every version the path has ever held. */
  async nextVersion(path: string, previous = 0) {
    return Math.max(previous, await this.pathVersion(path)) + 1;
  }

  async pathVersion(path: string) {
    const row = await this.tx.query(
      'SELECT version FROM project_file_path_revisions WHERE tenant_id=? AND project_id=? AND path=?',
      [...this.scope, path]
    );
    return Number(row.rows[0]?.['version'] ?? 0);
  }

  async recordVersion(path: string, version: number) {
    await this.tx.query(
      `INSERT INTO project_file_path_revisions(tenant_id,project_id,path,version) VALUES(?,?,?,?)
        ON CONFLICT(tenant_id,project_id,path) DO UPDATE SET version=CASE
          WHEN excluded.version>project_file_path_revisions.version THEN excluded.version
          ELSE project_file_path_revisions.version END`,
      [...this.scope, path, version]
    );
  }

  async list(prefix = '') {
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (base) requireProjectTreePath(base);
    const state = await this.state();
    const nodes = projectTreeNodes(state);
    if (base && nodes.get(base) !== 'directory')
      throw new ProjectError('project_file_not_found', '文件夹不存在。');
    const head = base ? `${base}/` : '';
    const files = new Map(state.files.map((file) => [file.path, file]));
    const entries: ProjectFileEntry[] = [];
    for (const [path, kind] of [...nodes].sort(([a], [b]) => a.localeCompare(b))) {
      if (!path.startsWith(head)) continue;
      const name = path.slice(head.length);
      if (!name || name.includes('/')) continue;
      const file = files.get(path);
      entries.push({
        name,
        kind,
        version: file?.version ?? null,
        sizeBytes: file?.sizeBytes ?? null
      });
      if (entries.length > 2000) break;
    }
    return { prefix: head, entries: entries.slice(0, 2000), truncated: entries.length > 2000 };
  }

  async observe(path: string): Promise<ReturnType<typeof observeProjectTreeNode>> {
    return observeProjectTreeNode(await this.state(), path);
  }

  async createDirectory(input: {
    path: string;
  }): Promise<ReturnType<typeof observeProjectTreeNode>> {
    const state = await this.state();
    await this.directories(state, planProjectDirectoryCreate(state, input.path));
    return this.observe(input.path);
  }

  async move(input: {
    path: string;
    destination: string;
    expectedRevision: string;
  }): Promise<ProjectFileMoveResult> {
    const state = await this.state();
    const plan = planProjectTreeMove(state, input);
    const result = { source: input.path, destination: input.destination, kind: plan.kind };
    if (input.path === input.destination) return result;
    const explicit = new Set(plan.directories.map((entry) => entry.path));
    // Materialize implied directories so their empty parents survive the move.
    const implied = [...projectTreeNodes(state)]
      .filter(
        ([path, kind]) =>
          kind === 'directory' && projectPathContains(input.path, path) && !explicit.has(path)
      )
      .map(([path]) => input.destination + path.slice(input.path.length));
    for (const entry of plan.directories)
      await this.tx.query(
        'UPDATE project_directories SET path=?,revision=revision+1,updated_at=? WHERE id=? AND tenant_id=? AND project_id=?',
        [entry.destination, this.now, entry.id, ...this.scope]
      );
    for (const entry of plan.files) {
      const version = await this.nextVersion(entry.destination, entry.version);
      await this.recordVersion(entry.path, entry.version + 1);
      await this.tx.query(
        'UPDATE project_files SET path=?,version=?,updated_at=?,written_by=? WHERE id=? AND tenant_id=? AND project_id=?',
        [entry.destination, version, this.now, this.actor.userId, entry.id, ...this.scope]
      );
      await this.recordVersion(entry.destination, version);
    }
    await this.directories(await this.state(), [
      ...projectPathParents(input.path),
      ...projectPathParents(input.destination),
      ...implied
    ]);
    return result;
  }

  async removeNode(input: { path: string; expectedRevision: string }) {
    const state = await this.state();
    const source = requireProjectTreeRevision(state, input.path, input.expectedRevision);
    await this.directories(state, projectPathParents(input.path));
    for (const entry of state.files.filter((file) => projectPathContains(input.path, file.path))) {
      await this.tx.query(
        'UPDATE project_files SET deleted_at=?,updated_at=?,version=version+1 WHERE id=? AND tenant_id=? AND project_id=?',
        [this.now, this.now, entry.id, ...this.scope]
      );
      await this.recordVersion(entry.path, entry.version + 1);
    }
    for (const entry of state.directories.filter((directory) =>
      projectPathContains(input.path, directory.path)
    ))
      await this.removeDirectory(entry.id);
    return { path: input.path, kind: source.kind };
  }

  private async removeDirectory(id: string) {
    await this.tx.query(
      'UPDATE project_directories SET deleted_at=?,revision=revision+1,updated_at=? WHERE id=? AND tenant_id=? AND project_id=?',
      [this.now, this.now, id, ...this.scope]
    );
  }

  async exportTree(input: { path: string; expectedRevision: string }) {
    const state = await this.state();
    requireProjectTreeRevision(state, input.path, input.expectedRevision);
    const rows = await this.tx.query(
      `SELECT path,content FROM project_files WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL
        AND (path=? OR substr(path,1,length(CAST(? AS TEXT))+1)=CAST(? AS TEXT) || '/')`,
      [...this.scope, input.path, input.path, input.path]
    );
    return buildProjectTreeTransfer(
      state,
      input,
      new Map(
        rows.rows.map((row) => [String(row['path']), Buffer.from(row['content'] as Uint8Array)])
      )
    );
  }

  async importTree(snapshot: ProjectTreeTransfer, destination: string) {
    const state = await this.state();
    const plan = planProjectTreeImport(state, snapshot, destination);
    await this.importNodes(state, plan.nodes);
    return { source: snapshot.source, destination, kind: plan.kind };
  }

  private async importNodes(state: ProjectTreeState, nodes: ProjectTreeTransfer['nodes']) {
    await this.directories(state, [
      ...nodes.flatMap((node) => projectPathParents(node.path)),
      ...nodes.filter((node) => node.kind === 'directory').map((node) => node.path)
    ]);
    for (const node of nodes) {
      if (node.kind !== 'file') continue;
      const version = await this.nextVersion(node.path);
      const bytes = node.content!;
      await this.tx.query(
        `INSERT INTO project_files(id,tenant_id,project_id,path,version,content_digest,content,size_bytes,is_text,written_by,updated_at,deleted_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`,
        [
          newEntityId(),
          ...this.scope,
          node.path,
          version,
          createHash('sha256').update(bytes).digest('hex'),
          bytes,
          bytes.length,
          isTextContent(bytes) ? 1 : 0,
          this.actor.userId,
          this.now
        ]
      );
      await this.recordVersion(node.path, version);
    }
  }

  /** Initial project contents, under the creator's transaction. No existing nodes may be overwritten. */
  async importRoot(snapshot: ProjectTreeTransfer) {
    const state = await this.state();
    if (state.files.length || state.directories.length)
      throw new ProjectError('project_conflict', '项目已经包含内容，不能重新导入。');
    const plan = validateProjectRootTransfer(snapshot);
    await this.importNodes(state, plan.nodes);
  }

  async copy(input: { path: string; destination: string; expectedRevision: string }) {
    const state = await this.state();
    const plan = planProjectTreeCopy(state, input);
    await this.directories(state, [
      ...projectPathParents(input.destination),
      ...plan.directoryPaths
    ]);
    for (const file of plan.files) {
      const version = await this.nextVersion(file.destination);
      const inserted = await this.tx.query(
        `INSERT INTO project_files(id,tenant_id,project_id,path,version,content_digest,content,size_bytes,is_text,written_by,updated_at,deleted_at)
          SELECT ?,tenant_id,project_id,?,?,content_digest,content,size_bytes,is_text,?,?,NULL
          FROM project_files WHERE id=? AND tenant_id=? AND project_id=? AND version=? AND deleted_at IS NULL RETURNING id`,
        [
          newEntityId(),
          file.destination,
          version,
          this.actor.userId,
          this.now,
          file.id,
          ...this.scope,
          file.version
        ]
      );
      if (inserted.rows.length !== 1)
        throw new ProjectError('project_file_version_conflict', '源文件已变化，请重新复制。');
      await this.recordVersion(file.destination, version);
    }
    return { source: input.path, destination: input.destination, kind: plan.kind };
  }
}
