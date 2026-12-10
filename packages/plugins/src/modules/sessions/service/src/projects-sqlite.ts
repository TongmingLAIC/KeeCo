import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { requireDefaultSessionsHash } from './platform-hash.js';
import { newEntityId } from '@keeco/ids';
import type { ProjectView, ProjectRepositoryLink, WorkspaceRootSource } from '@keeco/contracts';
import {
  projectAppearanceSchema,
  projectSessionBatchSchema,
  workspaceRootSourceSchema,
  type ProjectSessionQuery
} from '@keeco/contracts';
import {
  projectSessionPages,
  projectSessionPageSize,
  type ProjectSessionBatchRow
} from './project-session-pages.js';
import type { SessionAdmissionProjectPort } from './admission-sqlite.js';
import { ProjectError } from './project-errors.js';
import type { ProjectRepository, ProjectActor, ProjectDeletePreview } from './project-store.js';
import { listedSessionSql } from './catalog-listing-sqlite.js';
import type { SessionSqliteDatabase, SessionSqlStatement, SessionSqlValue } from './sqlite.js';

export type { ProjectRepository, ProjectDeletePreview } from './project-store.js';
type Row = Record<string, SessionSqlValue>;
const view = (r: Row): ProjectView => ({
  id: String(r.id),
  name: String(r.name),
  description: String(r.description),
  ...(r.appearance
    ? { appearance: projectAppearanceSchema.parse(JSON.parse(String(r.appearance))) }
    : {}),
  lifecycle: r.lifecycle as ProjectView['lifecycle'],
  revision: Number(r.revision),
  folderRevision: Number(r.folder_revision ?? 0),
  sessionCount: Number(r.session_count ?? 0),
  createdAt: new Date(Number(r.created_at)).toISOString(),
  updatedAt: new Date(Number(r.updated_at)).toISOString(),
  ...(r.repository_link
    ? { repository: JSON.parse(String(r.repository_link)) as ProjectRepositoryLink }
    : {}),
  ...(r.workspace_source
    ? { workspaceSource: workspaceRootSourceSchema.parse(String(r.workspace_source)) }
    : {}),
  ...(r.local_path ? { localFolder: { path: String(r.local_path) } } : {})
});
const owner = `SELECT a.id FROM identity_accounts a JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
  JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
  JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active'
  WHERE a.status='active' AND t.id=? AND u.id=?`;
// Preserve historical ownership references after an explicitly proven claim.
// Tenant and user guards still apply; this does not union grants or memberships.
const claimedOwners = `WITH RECURSIVE claimed(id,depth) AS (
  SELECT ?,0 UNION ALL
  SELECT h.old_account_id,c.depth+1 FROM identity_account_id_history h
  JOIN claimed c ON h.new_account_id=c.id WHERE c.depth<16
) SELECT id FROM claimed`;
const listedProjectSessionsSql = `FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
  WHERE ps.project_id=p.id AND ps.tenant_id=p.tenant_id AND s.lifecycle<>'tombstoned'
    AND s.owner_type='human' AND s.owner_id=p.owner_user_id AND ${listedSessionSql}`;
const listedProjectSql = `(p.external_history=0 OR p.revision>1 OR EXISTS (SELECT 1 ${listedProjectSessionsSql}))`;

/** SQLite repository for the same project routes and WorkManagement plugin. */
export class SqliteProjects implements ProjectRepository {
  constructor(readonly database: SessionSqliteDatabase) {}
  static async open(database: SessionSqliteDatabase) {
    const version = Number(
      (await database.query("SELECT version FROM keeco_schema_versions WHERE domain='projects'"))
        .rows[0]?.version ?? 0
    );
    if (version <= 1)
      await database.migrate('projects', 1, [
        {
          script: true,
          sql: `
      CREATE TABLE projects(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_account_id TEXT NOT NULL REFERENCES identity_accounts(id),owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,description TEXT NOT NULL,lifecycle TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX projects_owner ON projects(tenant_id,owner_user_id,updated_at);
      CREATE TABLE project_commands(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));
      CREATE TABLE project_sessions(session_id TEXT PRIMARY KEY REFERENCES sessions(id),tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),linked_by TEXT NOT NULL,linked_at INTEGER NOT NULL);
      CREATE TABLE session_management_creations(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,digest TEXT NOT NULL,session_id TEXT NOT NULL REFERENCES sessions(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));
      CREATE INDEX project_sessions_project ON project_sessions(project_id);
    `
        }
      ]);
    if (version <= 2)
      await database.migrate('projects', 2, [
        { sql: 'UPDATE projects SET revision=1 WHERE revision=0' }
      ]);
    await database.migrate('projects', 3, [
      { sql: 'ALTER TABLE projects ADD COLUMN local_path TEXT' },
      { sql: 'ALTER TABLE projects ADD COLUMN local_device TEXT' },
      { sql: 'ALTER TABLE projects ADD COLUMN local_inode TEXT' },
      {
        sql: 'CREATE UNIQUE INDEX projects_local_folder ON projects(tenant_id,owner_user_id,local_path) WHERE local_path IS NOT NULL'
      }
    ]);
    await database.migrate('project-repository-link', 1, [
      { sql: 'ALTER TABLE projects ADD COLUMN repository_link TEXT' }
    ]);
    await database.migrate('project-folder-binding', 1, [
      { sql: 'ALTER TABLE projects ADD COLUMN folder_revision INTEGER NOT NULL DEFAULT 0' }
    ]);
    await database.migrate('project-appearance', 1, [
      {
        sql: 'ALTER TABLE projects ADD COLUMN appearance TEXT CHECK(appearance IS NULL OR json_valid(appearance))'
      }
    ]);
    await database.migrate('project-external-history', 1, [
      { sql: 'ALTER TABLE projects ADD COLUMN external_history INTEGER NOT NULL DEFAULT 0' }
    ]);
    await database.migrate('project-workspace-source', 1, [
      {
        sql:
          'ALTER TABLE projects ADD COLUMN workspace_source TEXT CHECK(workspace_source IS NULL ' +
          "OR workspace_source IN ('configured-root','d-drive','largest-drive','data-root-fallback','user-selected'))"
      }
    ]);
    return new SqliteProjects(database);
  }
  private async ownership(actor: ProjectActor) {
    const owners = (
      await this.database.query(
        `SELECT h.owner_id AS id FROM host_owners h
      JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
      JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
      WHERE h.tenant_id=? AND h.owner_user_id=?`,
        [actor.tenantId, actor.userId]
      )
    ).rows;
    if (owners.length === 1) {
      await migrateLocalOwnerTables(this.database, 'projects', [
        { table: 'projects', legacyColumn: 'owner_account_id', ownerColumn: 'owner_id' }
      ]);
      return {
        kind: 'local-owner' as const,
        id: String(owners[0]!.id),
        column: 'owner_id',
        aliases: 'SELECT ?',
        authority: `SELECT h.owner_id AS id FROM host_owners h
          JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
          JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
          WHERE h.tenant_id=? AND h.owner_user_id=?`
      };
    }
    if ((await this.database.query('SELECT 1 FROM host_owners LIMIT 1')).rows.length)
      throw new ProjectError('project_denied', '当前主体不可访问项目。');
    const rows = (await this.database.query(owner, [actor.tenantId, actor.userId])).rows;
    if (rows.length !== 1) throw new ProjectError('project_denied', '当前账号不可访问项目。');
    return {
      kind: 'account' as const,
      id: String(rows[0]!.id),
      column: 'owner_account_id',
      aliases: claimedOwners,
      authority: owner
    };
  }
  /** Legacy account consumer: never return an owner ID as an account ID. */
  async accountId(actor: ProjectActor): Promise<string> {
    const subject = await this.ownership(actor);
    if (subject.kind !== 'account')
      throw new ProjectError('project_denied', '此设备使用本机所有者。');
    return subject.id;
  }
  async ownerId(actor: ProjectActor): Promise<string> {
    const subject = await this.ownership(actor);
    if (subject.kind !== 'local-owner')
      throw new ProjectError('project_denied', '本机所有者迁移尚未完成。');
    return subject.id;
  }
  private async rows(actor: ProjectActor, id?: string) {
    const ownership = await this.ownership(actor);
    const account = ownership.id;
    return (
      await this.database.query(
        `SELECT p.*,(SELECT count(*) ${listedProjectSessionsSql}) AS session_count
      FROM projects p WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${ownership.column} IN (${ownership.aliases})
      ${id ? 'AND p.id=?' : `AND ${listedProjectSql}`} ORDER BY p.updated_at DESC,p.id LIMIT 200`,
        [actor.tenantId, actor.userId, account, ...(id ? [id] : [])]
      )
    ).rows;
  }
  async accessGuard(
    actor: ProjectActor,
    id: string,
    revision: number,
    writable: boolean
  ): Promise<SessionSqlStatement> {
    const ownership = await this.ownership(actor);
    const account = ownership.id;
    return {
      sql: `SELECT p.id FROM projects p WHERE p.id=? AND p.tenant_id=? AND p.owner_user_id=? AND p.revision=?
        AND p.${ownership.column} IN (${ownership.aliases}) AND ? IN (${ownership.authority})
        ${writable ? "AND p.lifecycle='active'" : ''}`,
      params: [
        id,
        actor.tenantId,
        actor.userId,
        revision,
        account,
        account,
        actor.tenantId,
        actor.userId
      ],
      expectRows: 1
    };
  }
  async withActiveProject<T>(actor: ProjectActor, id: string, work: () => Promise<T>) {
    const project = await this.get(actor, id);
    if (project.lifecycle !== 'active') throw new ProjectError('project_archived', '项目已归档。');
    if (!this.database.withCommitGuard)
      throw new ProjectError('project_unavailable', '项目写入服务暂不可用。');
    const guard = await this.accessGuard(actor, id, project.revision, true);
    try {
      return await this.database.withCommitGuard([guard], work);
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'sqlite_compare_and_swap_failed')
        throw error;
      // After rollback, attribute the failure to the project only if its own fence changed.
      const current = await this.get(actor, id);
      if (current.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档。');
      if (current.revision !== project.revision)
        throw new ProjectError('project_conflict', '项目已更改，请刷新后重试。');
      throw error;
    }
  }
  async search(actor: ProjectActor, query: string, take: number) {
    const ownership = await this.ownership(actor);
    const result = await this.database.query(
      `SELECT p.* FROM projects p WHERE p.tenant_id=? AND p.owner_user_id=?
        AND p.${ownership.column} IN (${ownership.aliases})
        AND ${listedProjectSql}
        AND (?='' OR instr(lower(p.name || ' ' || p.description),?)>0)
        ORDER BY p.updated_at DESC,p.id LIMIT ?`,
      [actor.tenantId, actor.userId, ownership.id, query, query, take]
    );
    return result.rows.map(view);
  }
  async list(actor: ProjectActor) {
    return { available: true, projects: (await this.rows(actor)).map(view) };
  }
  async get(actor: ProjectActor, id: string) {
    const row = (await this.rows(actor, id))[0];
    if (!row) throw new ProjectError('project_denied', '项目不存在或不可访问。');
    return view(row);
  }
  async create(
    actor: ProjectActor,
    input: Parameters<ProjectRepository['create']>[1],
    /** Trusted host binding only; never parsed from the normal create request. */
    folder?: { path: string; device: string; inode: string },
    /** Trusted clone owner: publish the project, link and receipt in one transaction. */
    publication?: {
      repository: ProjectRepositoryLink;
      statements: (projectId: string) => SessionSqlStatement[];
      validate: () => Promise<void>;
    },
    /** Why the folder above was chosen (feat/project-default-workspace). */
    workspaceSource?: WorkspaceRootSource
  ) {
    return this.database.coordinate(
      `project-create:${actor.tenantId}:${actor.userId}`,
      async () => {
        const ownership = await this.ownership(actor);
        const account = ownership.id;
        const digest = requireDefaultSessionsHash().sha256Hex(
          JSON.stringify([
            input.name,
            input.description,
            ...(folder ? [folder] : []),
            ...(publication ? [publication.repository] : []),
            ...(workspaceSource ? [workspaceSource] : []),
            ...(input.appearance ? [projectAppearanceSchema.parse(input.appearance)] : [])
          ])
        );
        const prior = (
          await this.database.query(
            'SELECT digest,project_id FROM project_commands WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
            [actor.tenantId, actor.userId, input.commandKey]
          )
        ).rows[0];
        if (prior) {
          if (prior.digest !== digest)
            throw new ProjectError('project_conflict', '这次创建请求的内容已变化。');
          const project = await this.get(actor, String(prior.project_id));
          if (publication) {
            if (JSON.stringify(project.repository) !== JSON.stringify(publication.repository))
              throw new ProjectError('project_conflict', '项目的仓库关联已变化，请核对原项目。');
            const guard = await this.accessGuard(actor, project.id, project.revision, true);
            await publication.validate();
            await this.database.transaction([guard, ...publication.statements(project.id)]);
          }
          return project;
        }
        if (folder) {
          const existing = (
            await this.database.query(
              'SELECT id FROM projects WHERE tenant_id=? AND owner_user_id=? AND local_path=?',
              [actor.tenantId, actor.userId, folder.path]
            )
          ).rows[0];
          if (existing) {
            if (publication)
              throw new ProjectError(
                'project_conflict',
                '目标目录已经关联另一个项目，请打开已有项目。'
              );
            const project = await this.get(actor, String(existing.id));
            if (project.lifecycle !== 'active')
              throw new ProjectError('project_archived', '此文件夹的项目已归档，请先恢复项目。');
            return project;
          }
        }
        const id = newEntityId(),
          now = Date.now();
        await publication?.validate();
        await this.database.transaction([
          {
            sql: `SELECT id FROM (${ownership.authority}) WHERE id=?`,
            params: [actor.tenantId, actor.userId, account],
            expectRows: 1
          },
          {
            sql: `INSERT INTO projects(id,tenant_id,${ownership.column},owner_user_id,name,description,revision,created_at,updated_at,local_path,local_device,local_inode,repository_link,appearance,workspace_source) VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)`,
            params: [
              id,
              actor.tenantId,
              account,
              actor.userId,
              input.name,
              input.description,
              now,
              now,
              folder?.path ?? null,
              folder?.device ?? null,
              folder?.inode ?? null,
              publication ? JSON.stringify(publication.repository) : null,
              input.appearance
                ? JSON.stringify(projectAppearanceSchema.parse(input.appearance))
                : null,
              workspaceSource ?? null
            ]
          },
          {
            sql: 'INSERT INTO project_commands VALUES(?,?,?,?,?)',
            params: [actor.tenantId, actor.userId, input.commandKey, digest, id]
          },
          ...(publication?.statements(id) ?? [])
        ]);
        return this.get(actor, id);
      }
    );
  }
  async localFolder(actor: ProjectActor, id: string) {
    const project = await this.get(actor, id);
    if (project.lifecycle !== 'active')
      throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
    const row = (await this.rows(actor, id))[0]!;
    if (!row.local_path) return null;
    return {
      path: String(row.local_path),
      device: String(row.local_device),
      inode: String(row.local_inode),
      revision: Number(row.folder_revision ?? 0)
    };
  }
  /** Only the trusted folder owner supplies a validated path and filesystem identity. */
  async setLocalFolder(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    folder: { path: string; device: string; inode: string } | null,
    validate: () => Promise<void>,
    /** Chooser updates record 'user-selected'; the default ladder records its rung. */
    workspaceSource: WorkspaceRootSource = 'user-selected'
  ) {
    return this.database.coordinate(`local-code:${id}`, () =>
      this.database.coordinate(`project-create:${actor.tenantId}:${actor.userId}`, async () => {
        const project = await this.get(actor, id);
        if (project.lifecycle !== 'active')
          throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
        if (project.revision !== expectedRevision)
          throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
        if (
          folder &&
          (
            await this.database.query(
              'SELECT id FROM projects WHERE tenant_id=? AND owner_user_id=? AND local_path=? AND id<>?',
              [actor.tenantId, actor.userId, folder.path, id]
            )
          ).rows.length
        )
          throw new ProjectError('project_conflict', '此文件夹已关联其他项目，请选择其他文件夹。');
        const tables = new Set(
          (await this.database.query("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(
            (row) => String(row.name)
          )
        );
        const versions = ['local_code_files', 'project_files'].filter((table) => tables.has(table));
        const grantProjectColumn =
          tables.has('external_project_grants') &&
          (await this.database.query('PRAGMA table_info(external_project_grants)')).rows.some(
            (column) => column.name === 'project_id'
          );
        // Advance both stores together so an old editor cannot write through a changed root,
        // even when a same-named file has identical bytes in both directories.
        const maximum = versions.length
          ? Number(
              (
                await this.database.query(
                  `SELECT max(version) AS version FROM (${versions
                    .map((table) => `SELECT version FROM ${table} WHERE project_id=?`)
                    .join(' UNION ALL ')})`,
                  versions.map(() => id)
                )
              ).rows[0]?.version ?? 0
            )
          : 0;
        const idle: SessionSqlStatement = {
          sql: `SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM project_sessions ps WHERE ps.project_id=? AND (
              EXISTS(SELECT 1 FROM agent_runs r WHERE r.session_id=ps.session_id AND r.tenant_id=ps.tenant_id AND r.status IN ('pending','running','canceling'))
              OR EXISTS(SELECT 1 FROM session_inputs i WHERE i.session_id=ps.session_id AND i.tenant_id=ps.tenant_id AND i.kind<>'context' AND i.status IN ('accepted','queued','steer_pending','attached','runtime_received','applied') AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.id IN (json_extract(i.claim,'$.claimedByRun'),json_extract(i.claim,'$.adoptedByRun')) AND r.status IN ('succeeded','failed','canceled')))
              OR EXISTS(SELECT 1 FROM session_goals g WHERE g.session_id=ps.session_id AND g.tenant_id=ps.tenant_id AND g.status IN ('active','paused'))
              OR EXISTS(SELECT 1 FROM session_questions q WHERE q.session_id=ps.session_id AND q.tenant_id=ps.tenant_id AND q.status='asked')
              OR EXISTS(SELECT 1 FROM session_delegations d WHERE d.session_id=ps.session_id AND d.tenant_id=ps.tenant_id AND d.state IN ('pending','dispatched'))
            )) ${tables.has('local_code_executions') ? "AND NOT EXISTS(SELECT 1 FROM local_code_executions WHERE project_id=? AND json_extract(record,'$.status')='running')" : ''}`,
          params: [id, ...(tables.has('local_code_executions') ? [id] : [])],
          expectRows: 1
        };
        await validate();
        try {
          await this.database.transaction([
            await this.accessGuard(actor, id, expectedRevision, true),
            idle,
            {
              sql: 'UPDATE projects SET local_path=?,local_device=?,local_inode=?,workspace_source=?,folder_revision=folder_revision+1,revision=revision+1,updated_at=? WHERE id=? AND revision=? RETURNING id',
              params: [
                folder?.path ?? null,
                folder?.device ?? null,
                folder?.inode ?? null,
                folder ? workspaceSource : null,
                Date.now(),
                id,
                expectedRevision
              ],
              expectRows: 1
            },
            ...versions.map((table) => ({
              sql: `UPDATE ${table} SET version=? WHERE project_id=?`,
              params: [maximum + 1, id]
            })),
            ...(tables.has('external_project_grants')
              ? [
                  {
                    sql: `UPDATE external_project_grants SET state='revoked',decided_at=?
                      WHERE state<>'revoked' AND (
                        session_id IN (SELECT session_id FROM project_sessions WHERE project_id=?)
                        ${grantProjectColumn ? 'OR project_id=?' : ''}
                      )`,
                    params: [new Date().toISOString(), id, ...(grantProjectColumn ? [id] : [])]
                  }
                ]
              : [])
          ]);
        } catch (error) {
          await this.get(actor, id);
          if ((error as { code?: string }).code === 'sqlite_compare_and_swap_failed')
            throw new ProjectError(
              'project_busy',
              '项目已变化或仍有未完成任务，请在任务结束后刷新重试。'
            );
          throw error;
        }
        return this.get(actor, id);
      })
    );
  }
  /** Called only after resolving the remote identity through the connection owner. */
  async setRepository(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    repository: ProjectRepositoryLink | null
  ) {
    const project = await this.get(actor, id);
    if (project.lifecycle !== 'active')
      throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
    if (project.revision !== expectedRevision)
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    try {
      await this.database.transaction([
        await this.accessGuard(actor, id, expectedRevision, true),
        {
          sql: 'UPDATE projects SET repository_link=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? RETURNING id',
          params: [
            repository ? JSON.stringify(repository) : null,
            Date.now(),
            id,
            expectedRevision
          ],
          expectRows: 1
        }
      ]);
    } catch (error) {
      // Re-read authorization before reporting a competing project update.
      await this.get(actor, id);
      if ((await this.get(actor, id)).revision !== expectedRevision)
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      throw error;
    }
    return this.get(actor, id);
  }
  async update(actor: ProjectActor, id: string, input: Parameters<ProjectRepository['update']>[2]) {
    await this.get(actor, id);
    const result = await this.database.query(
      `UPDATE projects SET name=?,description=?,lifecycle=?,appearance=COALESCE(?,appearance),revision=revision+1,updated_at=?
      WHERE id=? AND tenant_id=? AND owner_user_id=? AND revision=? RETURNING *`,
      [
        input.name,
        input.description,
        input.lifecycle,
        input.appearance ? JSON.stringify(projectAppearanceSchema.parse(input.appearance)) : null,
        Date.now(),
        id,
        actor.tenantId,
        actor.userId,
        input.expectedRevision
      ]
    );
    if (!result.rows.length)
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    return this.get(actor, id);
  }
  /** Workspace folders the trusted host created through the default ladder (feat/project-default-workspace). */
  private static readonly ladderWorkspaceSources = new Set([
    'configured-root',
    'd-drive',
    'largest-drive',
    'data-root-fallback'
  ]);
  /** A folder is host-created only for ladder sources; 'user-selected' and legacy NULL rows keep their disk folder. */
  private deletableWorkspaceFolder(row: Row): string | null {
    if (!row.local_path || !row.workspace_source) return null;
    if (!SqliteProjects.ladderWorkspaceSources.has(String(row.workspace_source))) return null;
    return String(row.local_path);
  }
  async deletePreview(actor: ProjectActor, id: string): Promise<ProjectDeletePreview> {
    // Existence and authorization gate; the preview builds from the row below.
    await this.get(actor, id);
    const row = (await this.rows(actor, id))[0]!;
    const sessions = Number(
      (
        await this.database.query(
          `SELECT count(*) AS total FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
        WHERE ps.project_id=? AND ps.tenant_id=? AND s.lifecycle<>'tombstoned'`,
          [id, actor.tenantId]
        )
      ).rows[0]?.total ?? 0
    );
    const attachments = Number(
      (
        await this.database.query(
          `SELECT COALESCE(SUM(json_array_length(i.attachment_version_ids)),0) AS total
        FROM session_inputs i
        WHERE i.tenant_id=? AND i.session_id IN
          (SELECT ps.session_id FROM project_sessions ps WHERE ps.project_id=? AND ps.tenant_id=?)`,
          [actor.tenantId, id, actor.tenantId]
        )
      ).rows[0]?.total ?? 0
    );
    return { sessions, attachments, workspaceFolder: this.deletableWorkspaceFolder(row) };
  }
  async remove(
    actor: ProjectActor,
    id: string,
    input: { expectedRevision: number }
  ): Promise<{ workspaceFolder: string | null }> {
    const project = await this.get(actor, id);
    if (project.revision !== input.expectedRevision)
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    if (!this.database.withCommitGuard)
      throw new ProjectError('project_unavailable', '项目写入服务暂不可用。');
    const tables = new Set(
      (await this.database.query("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(
        (row) => String(row.name)
      )
    );
    const linked =
      'SELECT ps.session_id FROM project_sessions ps WHERE ps.project_id=? AND ps.tenant_id=?';
    const linkedParams = [id, actor.tenantId];
    // Session-scoped facts of the project's conversations. session_events and
    // session_projection_offsets predate the tenant column; every other table carries it.
    const sessionTables: [string, boolean][] = [
      ['session_items', true],
      ['session_events', false],
      ['session_inputs', true],
      ['session_memberships', true],
      ['session_controls', true],
      ['session_aliases', true],
      ['session_goals', true],
      ['session_questions', true],
      ['session_delegations', true],
      ['session_delegation_resources', true],
      ['session_submissions', true],
      ['session_management_creations', true],
      ['session_memory', true],
      ['session_projection_offsets', false]
    ];
    const projectTables: [string, boolean][] = [
      ['project_commands', true],
      ['project_files', true],
      ['project_directories', true],
      ['project_file_path_revisions', true],
      ['project_materials', true],
      // Local file stores key by project only; they predate the tenant column.
      ['local_code_files', false],
      ['local_code_executions', false],
      ['local_project_environments', true],
      ['local_project_environments_next', true],
      // Legacy local projects keep their storage key here without a tenant column.
      ['local_coding_roots', false]
    ];
    const row = (await this.rows(actor, id))[0]!;
    const workspaceFolder = this.deletableWorkspaceFolder(row);
    try {
      await this.database.transaction([
        // Ownership and revision re-asserted in the committing batch; archived projects may be deleted too.
        await this.accessGuard(actor, id, input.expectedRevision, false),
        // Same still-busy fence as setLocalFolder: no active run, queued input,
        // goal, question or delegation may survive into the deleted sessions.
        {
          sql: `SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM project_sessions ps WHERE ps.project_id=? AND ps.tenant_id=? AND (
              EXISTS(SELECT 1 FROM agent_runs r WHERE r.session_id=ps.session_id AND r.tenant_id=ps.tenant_id AND r.status IN ('pending','running','canceling'))
              OR EXISTS(SELECT 1 FROM session_inputs i WHERE i.session_id=ps.session_id AND i.tenant_id=ps.tenant_id AND i.kind<>'context' AND i.status IN ('accepted','queued','steer_pending','attached','runtime_received','applied') AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.id IN (json_extract(i.claim,'$.claimedByRun'),json_extract(i.claim,'$.adoptedByRun')) AND r.status IN ('succeeded','failed','canceled')))
              OR EXISTS(SELECT 1 FROM session_goals g WHERE g.session_id=ps.session_id AND g.tenant_id=ps.tenant_id AND g.status IN ('active','paused'))
              OR EXISTS(SELECT 1 FROM session_questions q WHERE q.session_id=ps.session_id AND q.tenant_id=ps.tenant_id AND q.status='asked')
              OR EXISTS(SELECT 1 FROM session_delegations d WHERE d.session_id=ps.session_id AND d.tenant_id=ps.tenant_id AND d.state IN ('pending','dispatched'))
            ))`,
          params: [id, actor.tenantId],
          expectRows: 1
        },
        ...sessionTables
          .filter(([table]) => tables.has(table))
          .map(([table, tenant]) => ({
            sql: tenant
              ? `DELETE FROM ${table} WHERE tenant_id=? AND session_id IN (${linked})`
              : `DELETE FROM ${table} WHERE session_id IN (${linked})`,
            params: tenant ? [actor.tenantId, ...linkedParams] : [...linkedParams]
          })),
        // Rows bound to the project's legacy storage root, if any session folders point at it.
        ...(tables.has('local_coding_roots')
          ? [
              {
                sql: `DELETE FROM session_coding_folders WHERE root_id IN (SELECT r.id FROM local_coding_roots r WHERE r.project_id=?)`,
                params: [id]
              }
            ]
          : []),
        // project_sessions holds the id list the sessions delete subqueries
        // against, so its own delete must run first: FKs stay deferred until
        // the commit, after every referencing row is gone (identity migrations
        // use the same pragma for batched drops).
        { sql: 'PRAGMA defer_foreign_keys=ON' },
        {
          sql: `DELETE FROM sessions WHERE id IN (${linked})`,
          params: [...linkedParams]
        },
        {
          sql: 'DELETE FROM project_sessions WHERE project_id=? AND tenant_id=?',
          params: [...linkedParams]
        },
        // Material commands reference the project's material rows, not the project.
        ...(tables.has('project_material_commands')
          ? [
              {
                sql: `DELETE FROM project_material_commands WHERE material_id IN
                  (SELECT m.id FROM project_materials m WHERE m.project_id=? AND m.tenant_id=?)`,
                params: [id, actor.tenantId]
              }
            ]
          : []),
        ...projectTables
          .filter(([table]) => tables.has(table))
          .map(([table, tenant]) => ({
            sql: tenant
              ? `DELETE FROM ${table} WHERE tenant_id=? AND project_id=?`
              : `DELETE FROM ${table} WHERE project_id=?`,
            params: tenant ? [actor.tenantId, id] : [id]
          })),
        {
          sql: 'DELETE FROM projects WHERE id=? AND tenant_id=? AND revision=? RETURNING id',
          params: [id, actor.tenantId, input.expectedRevision],
          expectRows: 1
        }
      ]);
    } catch (error) {
      await this.get(actor, id).catch(() => undefined);
      if ((error as { code?: string }).code === 'sqlite_compare_and_swap_failed')
        throw new ProjectError('project_busy', '项目已变化或仍有未完成任务，请刷新后重试。');
      throw error;
    }
    return { workspaceFolder };
  }
  async sessionProjects(actor: ProjectActor, ids: readonly string[]) {
    if (!ids.length) return {};
    const ownership = await this.ownership(actor);
    const account = ownership.id;
    const rows = (
      await this.database.query(
        `SELECT ps.session_id,ps.project_id FROM project_sessions ps JOIN projects p ON p.id=ps.project_id AND p.tenant_id=ps.tenant_id
      WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${ownership.column} IN (${ownership.aliases}) AND ps.session_id IN (${ids.map(() => '?').join(',')})`,
        [actor.tenantId, actor.userId, account, ...ids]
      )
    ).rows;
    return Object.fromEntries(rows.map((r) => [String(r.session_id), String(r.project_id)]));
  }
  async sessionPages(actor: ProjectActor, queries: readonly ProjectSessionQuery[]) {
    const request = projectSessionBatchSchema.parse({ queries });
    const ownership = await this.ownership(actor);
    const account = ownership.id;
    const rows = (
      await this.database.query(
        `
      WITH requested AS (
        SELECT CAST(j.key AS INTEGER) AS group_index,j.value AS request,e.value AS project_id
        FROM json_each(?) j JOIN json_each(j.value,'$.projectIds') e
      ), owned AS (
        SELECT r.* FROM requested r JOIN projects p ON p.id=r.project_id
        WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${ownership.column} IN (${ownership.aliases})
      ), allowed AS (
        SELECT r.group_index FROM requested r LEFT JOIN owned o ON o.group_index=r.group_index AND o.project_id=r.project_id
        GROUP BY r.group_index HAVING COUNT(r.project_id)=COUNT(o.project_id)
      ), ranked AS (
        SELECT o.group_index,ps.project_id,s.id,s.title,s.lifecycle,s.revision,s.updated_at,
          ROW_NUMBER() OVER(PARTITION BY o.group_index ORDER BY s.updated_at DESC,s.id DESC) AS position
        FROM owned o JOIN allowed a ON a.group_index=o.group_index
        JOIN project_sessions ps ON ps.project_id=o.project_id AND ps.tenant_id=?
        JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
        JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
          AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
        WHERE s.lifecycle<>'tombstoned' AND ${listedSessionSql} AND (json_extract(o.request,'$.beforeMillis') IS NULL OR
          s.updated_at<json_extract(o.request,'$.beforeMillis') OR
          (s.updated_at=json_extract(o.request,'$.beforeMillis') AND s.id<json_extract(o.request,'$.before.id')))
      ) SELECT q.group_index,a.group_index AS allowed,r.id,r.project_id,r.title,r.lifecycle,r.revision,r.updated_at
        FROM (SELECT DISTINCT group_index FROM requested) q LEFT JOIN allowed a ON a.group_index=q.group_index
        LEFT JOIN ranked r ON r.group_index=q.group_index AND r.position<=?
        ORDER BY q.group_index,r.position`,
        [
          JSON.stringify(
            request.queries.map((query) => ({
              ...query,
              ...(query.before ? { beforeMillis: Date.parse(query.before.updatedAt) } : {})
            }))
          ),
          actor.tenantId,
          actor.userId,
          account,
          actor.tenantId,
          actor.userId,
          projectSessionPageSize + 1
        ]
      )
    ).rows;
    return projectSessionPages(rows as unknown as ProjectSessionBatchRow[], request.queries.length);
  }
  async sessions(actor: ProjectActor, id: string) {
    await this.get(actor, id);
    return (
      await this.database.query(
        `SELECT s.id,s.title,s.lifecycle,s.revision,s.updated_at FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
      JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
      WHERE ps.tenant_id=? AND ps.project_id=? AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
      ORDER BY s.updated_at DESC,s.id LIMIT 200`,
        [actor.userId, actor.tenantId, id]
      )
    ).rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      lifecycle: String(r.lifecycle),
      revision: Number(r.revision),
      folderRevision: Number(r.folder_revision ?? 0),
      updatedAt: new Date(Number(r.updated_at)).toISOString()
    }));
  }
  async admit(
    input: Parameters<SessionAdmissionProjectPort['admit']>[0]
  ): ReturnType<SessionAdmissionProjectPort['admit']> {
    const prior = (
      await this.database.query(
        'SELECT project_id FROM project_sessions WHERE tenant_id=? AND session_id=?',
        [input.tenantId, input.sessionId]
      )
    ).rows[0];
    const priorId = typeof prior?.project_id === 'string' ? prior.project_id : null;
    if (!input.requestedProjectId) return { ok: true, projectId: priorId };
    if (!input.newSession) return { ok: priorId === input.requestedProjectId, projectId: priorId };
    if (!input.userId) return { ok: false };
    try {
      const actor = { tenantId: input.tenantId, userId: input.userId };
      const project = await this.get(actor, input.requestedProjectId);
      if (project.lifecycle !== 'active') return { ok: false };
      return {
        ok: true,
        projectId: project.id,
        statements: [
          {
            sql: `SELECT 1 FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND lifecycle='active'`,
            params: [project.id, input.tenantId, input.userId],
            expectRows: 1
          },
          {
            sql: 'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
            params: [input.sessionId, input.tenantId, project.id, input.userId, Date.now()]
          }
        ]
      };
    } catch (error) {
      if (error instanceof ProjectError) return { ok: false };
      throw error;
    }
  }
  async assign(
    actor: ProjectActor,
    sessionId: string,
    projectId: string | null,
    expectedRevision: number
  ) {
    await this.ownership(actor);
    if (projectId && (await this.get(actor, projectId)).lifecycle !== 'active')
      throw new ProjectError('project_denied', '项目不可用，请先恢复项目。');
    // The session lock is shared with input admission. SQL guards are repeated
    // in the committing batch so intervening work never slips through.
    await this.database.coordinate(`session:${actor.tenantId}:${sessionId}`, async () => {
      const guard: SessionSqlStatement = {
        sql: `SELECT 1 FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.owner_type='human' AND s.owner_id=? AND s.lifecycle<>'tombstoned' AND s.revision=?
        AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id AND r.status IN ('pending','running','canceling'))
        AND NOT EXISTS(SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id AND i.kind<>'context' AND i.status IN ('accepted','queued','steer_pending','attached','runtime_received','applied') AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.id IN (json_extract(i.claim,'$.claimedByRun'),json_extract(i.claim,'$.adoptedByRun')) AND r.status IN ('succeeded','failed','canceled')))
        AND NOT EXISTS(SELECT 1 FROM session_goals g WHERE g.session_id=s.id AND g.tenant_id=s.tenant_id AND g.status IN ('active','paused'))
        AND NOT EXISTS(SELECT 1 FROM session_questions q WHERE q.session_id=s.id AND q.tenant_id=s.tenant_id AND q.status='asked')
        AND NOT EXISTS(SELECT 1 FROM session_delegations d WHERE d.session_id=s.id AND d.tenant_id=s.tenant_id AND d.state IN ('pending','dispatched'))`,
        params: [sessionId, actor.tenantId, actor.userId, expectedRevision],
        expectRows: 1
      };
      const statements: SessionSqlStatement[] = [guard];
      if (projectId)
        statements.push(
          {
            sql: `SELECT 1 FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND lifecycle='active'`,
            params: [projectId, actor.tenantId, actor.userId],
            expectRows: 1
          },
          {
            sql: `INSERT INTO project_sessions VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id,linked_by=excluded.linked_by,linked_at=excluded.linked_at`,
            params: [sessionId, actor.tenantId, projectId, actor.userId, Date.now()]
          }
        );
      else
        statements.push({
          sql: 'DELETE FROM project_sessions WHERE session_id=? AND tenant_id=?',
          params: [sessionId, actor.tenantId]
        });
      statements.push({
        sql: 'UPDATE sessions SET revision=revision+1,updated_at=? WHERE id=? AND tenant_id=?',
        params: [Date.now(), sessionId, actor.tenantId]
      });
      try {
        await this.database.transaction(statements);
      } catch (error) {
        if ((error as { code?: string }).code === 'sqlite_compare_and_swap_failed')
          throw new ProjectError('project_busy', '会话已变化或仍有未完成任务，请刷新后重试。');
        throw error;
      }
    });
  }
}
