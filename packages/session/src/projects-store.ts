import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  StorageEngineError,
  defineTable,
  utcTimestampCursor,
  type CommitFence,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  projectAppearanceSchema,
  projectSessionBatchSchema,
  workspaceRootSourceSchema,
  type ProjectAuxiliaryFolder,
  type ProjectCatalogView,
  type ProjectRepositoryLink,
  type ProjectSessionQuery,
  type ProjectView,
  type WorkspaceRootSource
} from '@keeco/contracts';
import { requireDefaultSessionsHash } from './platform-hash.js';
import { listedSessionSql } from './catalog-listing-sqlite.js';
import {
  projectSessionPages,
  projectSessionPageSize,
  type ProjectSessionBatchRow
} from './project-session-pages.js';
import { ProjectError } from './project-errors.js';
import type { ProjectActor, ProjectDeletePreview, ProjectRepository } from './project-store.js';
import type {
  SessionProjectAdmission,
  SessionProjectCommit,
  SessionProjectGate
} from './session-store.js';

/** Which identity owns a host's projects: the Web host's account, or the device's local owner. */
export type ProjectOwnerKind = 'account' | 'local-owner';

export interface SqlProjectsOptions {
  /** The host's partition kind, or how the host reads it when an owner may be bound later. */
  readonly owner: ProjectOwnerKind | (() => Promise<ProjectOwnerKind>);
  /** Brings the host's local-owner binding schema up to date before a local owner is resolved. */
  readonly prepare?: () => Promise<void>;
  /** Holds a consumer's commits to the project's active ownership; without it `withActiveProject` refuses. */
  readonly fence?: CommitFence;
  /** Session reassignment commits through this engine, which may enforce the request's session policy. */
  readonly sessions?: StorageEngine;
  /**
   * Lets this composition hard-delete projects. Only the host that owns the
   * workspace folders on disk may answer deletion — the cascade's session
   * census is the personal-local one, so a Web deployment keeps deletion
   * unavailable until its own composition ships.
   */
  readonly deletion?: boolean;
}

/** A resolved owner and the identity rows its authority rests on. */
export interface ProjectOwner {
  readonly kind: ProjectOwnerKind;
  readonly id: string;
  readonly column: 'owner_account_id' | 'owner_id';
  readonly guards: readonly GuardStatement[];
}

export interface ProjectFolder {
  path: string;
  device: string;
  inode: string;
}

type DefaultWorkspace = (
  actor: ProjectActor,
  name: string
) => Promise<{
  folder: ProjectFolder;
  workspaceSource: WorkspaceRootSource;
  discard?: () => Promise<void>;
}>;

type AuxiliarySelection = ProjectFolder & Pick<ProjectAuxiliaryFolder, 'access'>;
const auxiliaryFolderSchema = z.array(
  z.strictObject({
    id: z.uuidv7(),
    path: z.string().min(1),
    device: z.string().min(1),
    inode: z.string().min(1),
    access: z.enum(['read', 'write'])
  })
);

export interface ProjectPublication {
  repository: ProjectRepositoryLink;
  statements: (projectId: string) => EngineStatement[];
  validate: () => Promise<void>;
}

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;

const ACCOUNT_OWNER = `SELECT a.id FROM identity_accounts a
  JOIN identity_account_memberships m ON m.account_id=a.id AND m.status='linked'
  JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
  JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active'
  WHERE a.status='active' AND t.id=? AND u.id=?`;
const LOCAL_OWNER = `SELECT h.owner_id AS id FROM host_owners h
  JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
  JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
  WHERE h.tenant_id=? AND h.owner_user_id=?`;

const listedProjectSessionsSql = `FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
  WHERE ps.project_id=p.id AND ps.tenant_id=p.tenant_id AND s.lifecycle<>'tombstoned'
    AND s.owner_type='human' AND s.owner_id=p.owner_user_id AND ${listedSessionSql}`;
const listedProjectSql = `(NOT p.external_history OR p.revision>1 OR EXISTS (SELECT 1 ${listedProjectSessionsSql}))`;
const projectRowsSql = (owner: ProjectOwner, byId = false) =>
  `FROM projects p WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${owner.column}=?
   AND ${byId ? 'p.id=?' : listedProjectSql} ORDER BY p.updated_at DESC,p.id LIMIT 200`;

/** A run, queued input, goal, delegation or open question that a project change must wait for. */
const sessionBusySql = `SELECT 1 AS busy FROM agent_runs WHERE session_id=? AND tenant_id=? AND status IN ('pending','running','canceling')
  UNION ALL SELECT 1 FROM session_inputs i WHERE i.session_id=? AND i.tenant_id=? AND i.kind<>'context'
    AND (i.status IN ('accepted','queued','steer_pending','attached') OR (i.status IN ('runtime_received','applied')
      AND NOT EXISTS (SELECT 1 FROM agent_runs settled WHERE settled.tenant_id=i.tenant_id
        AND settled.id IN (i.claimed_by_run,i.adopted_by_run) AND settled.status IN ('succeeded','failed','canceled'))))
  UNION ALL SELECT 1 FROM session_goals WHERE session_id=? AND tenant_id=? AND status IN ('active','paused')
  UNION ALL SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND status='asked'
  UNION ALL SELECT 1 FROM session_delegations WHERE session_id=? AND tenant_id=? AND state IN ('pending','dispatched')`;
const sessionBusyParams = (sessionId: string, tenantId: string) =>
  Array.from({ length: 5 }, () => [sessionId, tenantId]).flat();

const text = (value: EngineValue | undefined) => String(value ?? '');
const instant = (value: EngineValue | undefined) => new Date(String(value)).toISOString();

function auxiliaryFolders(row: Row) {
  return row['local_path'] && row['auxiliary_folders']
    ? auxiliaryFolderSchema.parse(JSON.parse(text(row['auxiliary_folders'])))
    : [];
}

function encodeAuxiliaryFolders(
  folders: readonly (AuxiliarySelection & { id?: string })[],
  existing: readonly (ProjectFolder & ProjectAuxiliaryFolder)[] = []
) {
  if (!folders.length) return null;
  const prior = new Map(existing.map((folder) => [folder.id, folder]));
  const grants = folders.map(({ id, path, device, inode, access }) => {
    if (id !== undefined) {
      const saved = prior.get(id);
      if (!saved || saved.path !== path || saved.device !== device || saved.inode !== inode)
        throw new ProjectError('project_conflict', '辅助文件夹已变化，请刷新后重试。');
      prior.delete(id);
    }
    return { id: id ?? newEntityId(), path, device, inode, access };
  });
  return JSON.stringify(auxiliaryFolderSchema.parse(grants));
}

const view = (r: Row): ProjectView => ({
  id: text(r['id']),
  name: text(r['name']),
  description: text(r['description']),
  ...(r['appearance']
    ? { appearance: projectAppearanceSchema.parse(JSON.parse(text(r['appearance']))) }
    : {}),
  lifecycle: r['lifecycle'] as ProjectView['lifecycle'],
  revision: Number(r['revision']),
  folderRevision: Number(r['folder_revision'] ?? 0),
  sessionCount: Number(r['session_count'] ?? 0),
  createdAt: instant(r['created_at']),
  updatedAt: instant(r['updated_at']),
  ...(r['repository_link']
    ? { repository: JSON.parse(text(r['repository_link'])) as ProjectRepositoryLink }
    : {}),
  ...(r['auxiliary_folders']
    ? {
        auxiliaryFolders: auxiliaryFolders(r).map(({ id, path, access }) => ({ id, path, access }))
      }
    : {}),
  ...(r['workspace_source']
    ? { workspaceSource: workspaceRootSourceSchema.parse(text(r['workspace_source'])) }
    : {}),
  ...(r['local_path'] ? { localFolder: { path: text(r['local_path']) } } : {})
});

export const isExpectationFailure = (error: unknown) =>
  (error instanceof StorageEngineError && error.code === 'engine_expectation_failed') ||
  (error as { code?: unknown } | null)?.code === 'sqlite_compare_and_swap_failed';

const denied = () => new ProjectError('project_denied', '项目不存在或不可访问。');
const unavailable = () => new ProjectError('project_unavailable', '项目功能等待服务更新。');

/** Projects, their session links and creation receipts, on any engine. */
export class SqlProjects implements ProjectRepository {
  private ready = false;
  private defaultWorkspace?: DefaultWorkspace;

  constructor(
    readonly engine: StorageEngine,
    private readonly options: SqlProjectsOptions
  ) {}

  attachDefaultWorkspace(prepare: DefaultWorkspace) {
    if (this.defaultWorkspace) throw new Error('project_default_workspace_already_attached');
    this.defaultWorkspace = prepare;
  }

  async unboundWorkspaces(actor: ProjectActor) {
    const owner = await this.requireOwner(actor);
    if (owner.kind !== 'local-owner') throw denied();
    const result = await this.engine.query(
      `SELECT id, revision FROM projects
       WHERE tenant_id=? AND owner_user_id=? AND owner_id=? AND lifecycle='active'
         AND local_path IS NULL AND folder_revision=0 AND repository_link IS NULL AND NOT external_history
       ORDER BY updated_at, id`,
      [actor.tenantId, actor.userId, owner.id]
    );
    return result.rows.map((row) => ({ id: text(row['id']), revision: Number(row['revision']) }));
  }

  private async available(): Promise<boolean> {
    if (!this.ready)
      this.ready =
        (await this.engine.describe('projects')).length > 0 &&
        (await this.engine.describe('project_sessions')).length > 0;
    return this.ready;
  }

  private async requireAvailable() {
    if (!(await this.available())) throw unavailable();
  }

  /** The actor's owner on this host; null when the actor holds no active ownership. */
  async ownership(actor: ProjectActor): Promise<ProjectOwner | null> {
    const kind =
      typeof this.options.owner === 'function' ? await this.options.owner() : this.options.owner;
    if (kind === 'local-owner') await this.options.prepare?.();
    const rows = (
      await this.engine.query(
        kind === 'account' ? ACCOUNT_OWNER : LOCAL_OWNER,
        [actor.tenantId, actor.userId],
        'project.ownership'
      )
    ).rows;
    if (rows.length !== 1) return null;
    const id = text(rows[0]!['id']);
    const identity: GuardStatement[] = [
      {
        sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
        params: [actor.userId, actor.tenantId],
        expectRows: 1
      },
      {
        sql: "SELECT id FROM identity_tenants WHERE id=? AND status='active'",
        params: [actor.tenantId],
        expectRows: 1
      }
    ];
    return kind === 'account'
      ? {
          kind,
          id,
          column: 'owner_account_id',
          guards: [
            {
              sql: "SELECT id FROM identity_accounts WHERE id=? AND status='active'",
              params: [id],
              expectRows: 1
            },
            {
              sql: "SELECT account_id FROM identity_account_memberships WHERE account_id=? AND tenant_id=? AND user_id=? AND status='linked'",
              params: [id, actor.tenantId, actor.userId],
              expectRows: 1
            },
            ...identity
          ]
        }
      : {
          kind,
          id,
          column: 'owner_id',
          guards: [
            {
              sql: 'SELECT owner_id FROM host_owners WHERE owner_id=? AND tenant_id=? AND owner_user_id=?',
              params: [id, actor.tenantId, actor.userId],
              expectRows: 1
            },
            ...identity
          ]
        };
  }

  async requireOwner(actor: ProjectActor): Promise<ProjectOwner> {
    const owner = await this.ownership(actor);
    if (!owner) throw new ProjectError('project_denied', '当前账号不可访问项目。');
    return owner;
  }

  /** Legacy account consumer: never return an owner ID as an account ID. */
  async accountId(actor: ProjectActor): Promise<string> {
    const owner = await this.requireOwner(actor);
    if (owner.kind !== 'account')
      throw new ProjectError('project_denied', '此设备使用本机所有者。');
    return owner.id;
  }

  async ownerId(actor: ProjectActor): Promise<string> {
    const owner = await this.requireOwner(actor);
    if (owner.kind !== 'local-owner')
      throw new ProjectError('project_denied', '本机所有者迁移尚未完成。');
    return owner.id;
  }

  /** The guard on one owned project row, held until the enclosing transaction ends. */
  projectGuard(
    actor: ProjectActor,
    owner: ProjectOwner,
    id: string,
    state: { revision?: number; writable?: boolean } = {}
  ): GuardStatement {
    return {
      sql: `SELECT id FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?
        ${state.revision === undefined ? '' : 'AND revision=?'} ${state.writable ? "AND lifecycle='active'" : ''}`,
      params: [
        id,
        actor.tenantId,
        actor.userId,
        owner.id,
        ...(state.revision === undefined ? [] : [state.revision])
      ],
      expectRows: 1
    };
  }

  /** Single-row guards that hold the actor's authority over one project revision. */
  async accessGuards(
    actor: ProjectActor,
    id: string,
    revision: number,
    writable: boolean
  ): Promise<GuardStatement[]> {
    const owner = await this.requireOwner(actor);
    return [...owner.guards, this.projectGuard(actor, owner, id, { revision, writable })];
  }

  private async rows(reader: Reader, actor: ProjectActor, owner: ProjectOwner, id?: string) {
    return (
      await reader.query(
        `SELECT p.*,(SELECT count(*) ${listedProjectSessionsSql}) AS session_count
        ${projectRowsSql(owner, !!id)}`,
        [actor.tenantId, actor.userId, owner.id, ...(id ? [id] : [])]
      )
    ).rows;
  }

  async list(actor: ProjectActor): Promise<ProjectCatalogView> {
    if (!(await this.available()))
      return { available: false, unavailableReason: 'service_unavailable', projects: [] };
    const owner = await this.ownership(actor);
    if (!owner) {
      if (this.options.owner === 'account')
        return { available: false, unavailableReason: 'identity_unavailable', projects: [] };
      throw new ProjectError('project_denied', '当前主体不可访问项目。');
    }
    return { available: true, projects: (await this.rows(this.engine, actor, owner)).map(view) };
  }

  async sessionMemoryProject(actor: ProjectActor & { ownerId: string }, sessionId: string | null) {
    if (!(await this.available())) return null;
    const owner = await this.requireOwner(actor);
    if (owner.kind !== 'local-owner' || owner.id !== actor.ownerId) throw denied();
    if (!sessionId) return null;
    // Match the editor's catalog window before filtering by lifecycle or Session link.
    const { rows } = await this.engine.query(
      `SELECT visible.id,visible.name
       FROM (SELECT p.id,p.name,p.tenant_id,p.lifecycle ${projectRowsSql(owner)}) visible
       JOIN project_sessions ps ON ps.project_id=visible.id AND ps.tenant_id=visible.tenant_id
       WHERE ps.session_id=? AND visible.lifecycle='active'`,
      [actor.tenantId, actor.userId, owner.id, sessionId],
      'project.sessionMemory'
    );
    const row = rows[0];
    return row ? { id: text(row['id']), name: text(row['name']) } : null;
  }

  async get(actor: ProjectActor, id: string): Promise<ProjectView> {
    await this.requireAvailable();
    const owner = await this.requireOwner(actor);
    const row = (await this.rows(this.engine, actor, owner, id))[0];
    if (!row) throw denied();
    return view(row);
  }

  async search(actor: ProjectActor, query: string, take: number) {
    const owner = await this.requireOwner(actor);
    const result = await this.engine.query(
      `SELECT p.* FROM projects p WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${owner.column}=?
        AND ${listedProjectSql}
        AND (?='' OR replace(lower(p.name || ' ' || p.description),?,'')<>lower(p.name || ' ' || p.description))
        ORDER BY p.updated_at DESC,p.id LIMIT ?`,
      [actor.tenantId, actor.userId, owner.id, query, query, take]
    );
    return result.rows.map(view);
  }

  async withActiveProject<T>(actor: ProjectActor, id: string, work: () => Promise<T>) {
    const project = await this.get(actor, id);
    if (project.lifecycle !== 'active') throw new ProjectError('project_archived', '项目已归档。');
    const fence = this.options.fence;
    if (!fence) throw new ProjectError('project_unavailable', '项目写入服务暂不可用。');
    const guards = await this.accessGuards(actor, id, project.revision, true);
    try {
      return await fence(guards, work);
    } catch (error) {
      if (!isExpectationFailure(error)) throw error;
      // After rollback, attribute the failure to the project only if its own fence changed.
      const current = await this.get(actor, id);
      if (current.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档。');
      if (current.revision !== project.revision)
        throw new ProjectError('project_conflict', '项目已更改，请刷新后重试。');
      throw error;
    }
  }

  async create(
    actor: ProjectActor,
    input: Parameters<ProjectRepository['create']>[1],
    /** Trusted host binding only; never parsed from the normal create request. */
    folder?: ProjectFolder & { auxiliaryFolders?: readonly AuxiliarySelection[] },
    /** Trusted clone owner: publish the project, link and receipt in one transaction. */
    publication?: ProjectPublication,
    /** Why the folder above was chosen (feat/project-default-workspace); absent keeps the row NULL. */
    workspaceSource?: WorkspaceRootSource
  ): Promise<ProjectView> {
    await this.requireAvailable();
    return this.engine.coordinate(`project-create:${actor.tenantId}:${actor.userId}`, async () => {
      const owner = await this.ownership(actor);
      if (!owner)
        throw new ProjectError('project_denied', '当前账号不可创建项目，请检查登录状态。');
      const appearance = input.appearance
        ? JSON.stringify(projectAppearanceSchema.parse(input.appearance))
        : null;
      const folderReceipt =
        folder?.auxiliaryFolders?.length === 0
          ? { path: folder.path, device: folder.device, inode: folder.inode }
          : folder;
      const digest = requireDefaultSessionsHash().sha256Hex(
        JSON.stringify([
          input.name,
          input.description,
          ...(folderReceipt ? [folderReceipt] : []),
          ...(publication ? [publication.repository] : []),
          ...(workspaceSource ? [workspaceSource] : []),
          ...(input.appearance ? [projectAppearanceSchema.parse(input.appearance)] : [])
        ])
      );
      const existing = async (prior: Row) => {
        if (prior['digest'] !== digest)
          throw new ProjectError('project_conflict', '这次创建请求的内容已变化。');
        return this.get(actor, text(prior['project_id']));
      };
      const prior = await this.priorCommand(this.engine, actor, input.commandKey);
      if (prior) {
        const project = await existing(prior);
        if (publication) {
          if (JSON.stringify(project.repository) !== JSON.stringify(publication.repository))
            throw new ProjectError('project_conflict', '项目的仓库关联已变化，请核对原项目。');
          await publication.validate();
          await this.engine.transact(async (tx) => {
            await tx.guard([
              ...owner.guards,
              this.projectGuard(actor, owner, project.id, {
                revision: project.revision,
                writable: true
              })
            ]);
            await tx.transaction(publication.statements(project.id));
          });
        }
        return project;
      }
      if (folder) {
        const bound = (
          await this.engine.query(
            'SELECT id FROM projects WHERE tenant_id=? AND owner_user_id=? AND local_path=?',
            [actor.tenantId, actor.userId, folder.path]
          )
        ).rows[0];
        if (bound) {
          if (publication || folder.auxiliaryFolders?.length)
            throw new ProjectError(
              'project_conflict',
              '目标目录已经关联另一个项目，请打开已有项目。'
            );
          const project = await this.get(actor, text(bound['id']));
          if (project.lifecycle !== 'active')
            throw new ProjectError('project_archived', '此文件夹的项目已归档，请先恢复项目。');
          return project;
        }
      }
      await publication?.validate();
      const id = newEntityId();
      const now = new Date().toISOString();
      // Retry receipts describe the request, independent of a host-chosen path or collision suffix.
      const prepared =
        owner.kind === 'local-owner' && !folder && !publication
          ? await this.defaultWorkspace?.(actor, input.name)
          : undefined;
      if (prepared) {
        folder = prepared.folder;
        workspaceSource = prepared.workspaceSource;
      }
      const raced = await this.engine
        .transact(async (tx) => {
          await tx.lock(this.commandLock(actor, input.commandKey));
          const raced = await this.priorCommand(tx, actor, input.commandKey);
          if (raced) return raced;
          await tx.guard(owner.guards);
          await tx.transaction([
            {
              sql: `INSERT INTO projects(id,tenant_id,${owner.column},owner_user_id,name,description,revision,created_at,updated_at,local_path,local_device,local_inode,repository_link,appearance,auxiliary_folders,workspace_source)
              VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?)`,
              params: [
                id,
                actor.tenantId,
                owner.id,
                actor.userId,
                input.name,
                input.description,
                now,
                now,
                folder?.path ?? null,
                folder?.device ?? null,
                folder?.inode ?? null,
                publication ? JSON.stringify(publication.repository) : null,
                appearance,
                encodeAuxiliaryFolders(folder?.auxiliaryFolders ?? []),
                workspaceSource ?? null
              ]
            },
            {
              sql: 'INSERT INTO project_commands(tenant_id,owner_user_id,command_key,digest,project_id) VALUES(?,?,?,?,?)',
              params: [actor.tenantId, actor.userId, input.commandKey, digest, id]
            },
            ...(publication?.statements(id) ?? [])
          ]);
          return null;
        })
        .catch(async (error: unknown) => {
          if (prepared) {
            // A commit that outlived its deadline may have landed; its folder is then in use.
            let landed: Row | undefined;
            try {
              landed = await this.priorCommand(this.engine, actor, input.commandKey);
            } catch {
              throw error;
            }
            if (landed && text(landed['project_id']) === id) return null;
            await prepared.discard?.();
          }
          throw error;
        });
      // A writer that predates this store may have published the same command meanwhile.
      if (raced) {
        await prepared?.discard?.();
        if (publication)
          throw new ProjectError('project_conflict', '这次创建请求已由另一个请求处理，请刷新。');
        return existing(raced);
      }
      return this.get(actor, id);
    });
  }

  /** The command lock creation and material writers of the previous release also take. */
  commandLock(actor: ProjectActor, commandKey: string) {
    return `project-command/${JSON.stringify([{ tenantId: actor.tenantId, userId: actor.userId }, commandKey])}`;
  }

  private async priorCommand(reader: Reader, actor: ProjectActor, commandKey: string) {
    return (
      await reader.query(
        'SELECT digest,project_id FROM project_commands WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
        [actor.tenantId, actor.userId, commandKey]
      )
    ).rows[0];
  }

  /** Include archived roots so a disabled project cannot become a standalone file grant. */
  async localFolderPaths(actor: ProjectActor, ownerId: string) {
    if ((await this.ownerId(actor)) !== ownerId) throw denied();
    const result = await this.engine.query(
      `SELECT id,local_path,auxiliary_folders FROM projects
       WHERE tenant_id=? AND owner_user_id=? AND owner_id=? AND local_path IS NOT NULL`,
      [actor.tenantId, actor.userId, ownerId]
    );
    return result.rows.flatMap((row) =>
      [text(row['local_path']), ...auxiliaryFolders(row).map((folder) => folder.path)].map(
        (root) => ({ projectId: text(row['id']), root })
      )
    );
  }

  async localFolder(actor: ProjectActor, id: string) {
    const owner = await this.requireOwner(actor);
    const row = (await this.rows(this.engine, actor, owner, id))[0];
    if (!row) throw denied();
    if (row['lifecycle'] !== 'active')
      throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
    if (!row['local_path']) return null;
    return {
      path: text(row['local_path']),
      device: text(row['local_device']),
      inode: text(row['local_inode']),
      ...(row['workspace_source']
        ? { workspaceSource: workspaceRootSourceSchema.parse(text(row['workspace_source'])) }
        : {}),
      auxiliaryFolders: auxiliaryFolders(row),
      projectRevision: Number(row['revision']),
      revision: Number(row['folder_revision'] ?? 0)
    };
  }

  async setAuxiliaryFolders(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    folders: readonly (AuxiliarySelection & { id?: string })[],
    validate: () => Promise<void>
  ): Promise<ProjectView> {
    const owner = await this.requireOwner(actor);
    const row = (await this.rows(this.engine, actor, owner, id))[0];
    if (!row) throw denied();
    if (row['lifecycle'] !== 'active')
      throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
    if (Number(row['revision']) !== expectedRevision || !row['local_path'])
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    const encoded = encodeAuxiliaryFolders(folders, auxiliaryFolders(row));
    await validate();
    try {
      await this.engine.transact(async (tx) => {
        await tx.guard(owner.guards);
        await tx.transaction([
          {
            sql: `UPDATE projects SET auxiliary_folders=?,revision=revision+1,updated_at=?
              WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=?
                AND revision=? AND lifecycle='active' AND local_path IS NOT NULL RETURNING id`,
            params: [
              encoded,
              new Date().toISOString(),
              id,
              actor.tenantId,
              actor.userId,
              owner.id,
              expectedRevision
            ],
            expectRows: 1
          }
        ]);
      });
    } catch (error) {
      if (!isExpectationFailure(error)) throw error;
      await this.get(actor, id);
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    }
    return this.get(actor, id);
  }

  private async folderBound(id: string, previousRevision: number, folder: ProjectFolder | null) {
    const row = (
      await this.engine.query(
        'SELECT revision,local_path,local_device,local_inode FROM projects WHERE id=?',
        [id]
      )
    ).rows[0];
    return (
      Number(row?.['revision']) === previousRevision + 1 &&
      row!['local_path'] === (folder?.path ?? null) &&
      row!['local_device'] === (folder?.device ?? null) &&
      row!['local_inode'] === (folder?.inode ?? null)
    );
  }

  /** Only the trusted folder owner supplies a validated path and filesystem identity. */
  async setLocalFolder(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    folder: ProjectFolder | null,
    validate: () => Promise<void>,
    /** Chooser updates record 'user-selected'; the default ladder records its rung. */
    workspaceSource: WorkspaceRootSource = 'user-selected',
    transfer?: (tx: StorageTransaction, version: number) => Promise<void | (() => void)>
  ) {
    return this.engine.coordinate(`local-code:${id}`, () =>
      this.engine.coordinate(`project-create:${actor.tenantId}:${actor.userId}`, async () => {
        const project = await this.get(actor, id);
        if (project.lifecycle !== 'active')
          throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
        if (project.revision !== expectedRevision)
          throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
        if (
          folder &&
          (
            await this.engine.query(
              'SELECT id FROM projects WHERE tenant_id=? AND owner_user_id=? AND local_path=? AND id<>?',
              [actor.tenantId, actor.userId, folder.path, id]
            )
          ).rows.length
        )
          throw new ProjectError('project_conflict', '此文件夹已关联其他项目，请选择其他文件夹。');
        const present = async (table: string) => (await this.engine.describe(table)).length > 0;
        const versions: string[] = [];
        for (const table of ['local_code_files', 'project_files'])
          if (await present(table)) versions.push(table);
        const grantColumns = (await this.engine.describe('external_project_grants')).map(
          (column) => column.name
        );
        const executions = await present('local_code_executions');
        const owner = await this.requireOwner(actor);
        await validate();
        const transferred: { keep?: void | (() => void) } = {};
        try {
          await this.engine.transact(async (tx) => {
            await tx.guard(owner.guards);
            await tx.transaction([
              {
                sql: `UPDATE projects SET local_path=?,local_device=?,local_inode=?,workspace_source=?,${folder && workspaceSource === 'user-selected' ? '' : 'auxiliary_folders=NULL,'}folder_revision=folder_revision+1,revision=revision+1,updated_at=?
                  WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=? AND revision=? AND lifecycle='active' RETURNING id`,
                params: [
                  folder?.path ?? null,
                  folder?.device ?? null,
                  folder?.inode ?? null,
                  folder ? workspaceSource : null,
                  new Date().toISOString(),
                  id,
                  actor.tenantId,
                  actor.userId,
                  owner.id,
                  expectedRevision
                ],
                expectRows: 1
              }
            ]);
            // Advance both stores together so an old editor cannot write through a changed root,
            // even when a same-named file has identical bytes in both directions.
            const maximum = versions.length
              ? Number(
                  (
                    await tx.query(
                      `SELECT max(version) AS version FROM (${versions
                        .map((table) => `SELECT version FROM ${table} WHERE project_id=?`)
                        .join(' UNION ALL ')}) AS versions`,
                      versions.map(() => id)
                    )
                  ).rows[0]?.['version'] ?? 0
                )
              : 0;
            const sessions = (
              await tx.query(
                'SELECT session_id,tenant_id FROM project_sessions WHERE project_id=?',
                [id]
              )
            ).rows;
            for (const session of sessions)
              if (
                (
                  await tx.query(
                    sessionBusySql,
                    sessionBusyParams(text(session['session_id']), text(session['tenant_id']))
                  )
                ).rows.length
              )
                throw busy();
            if (executions)
              for (const execution of (
                await tx.query('SELECT record FROM local_code_executions WHERE project_id=?', [id])
              ).rows)
                if (
                  (JSON.parse(text(execution['record'])) as { status?: unknown }).status ===
                  'running'
                )
                  throw busy();
            transferred.keep = await transfer?.(tx, maximum + 1);
            await tx.transaction([
              ...versions.map((table) => ({
                sql: `UPDATE ${table} SET version=? WHERE project_id=?`,
                params: [maximum + 1, id]
              })),
              ...(grantColumns.length
                ? [
                    {
                      sql: `UPDATE external_project_grants SET state='revoked',decided_at=?
                        WHERE state<>'revoked' AND (
                          session_id IN (SELECT session_id FROM project_sessions WHERE project_id=?)
                          ${grantColumns.includes('project_id') ? 'OR project_id=?' : ''}
                        )`,
                      params: [
                        new Date().toISOString(),
                        id,
                        ...(grantColumns.includes('project_id') ? [id] : [])
                      ]
                    }
                  ]
                : [])
            ]);
          });
          transferred.keep?.();
        } catch (error) {
          // A commit that outlived its deadline may have landed. Transferred files are kept
          // unless the project is known not to use them.
          const bound = await this.folderBound(id, expectedRevision, folder).catch(() => undefined);
          if (bound !== false) transferred.keep?.();
          if (bound) return this.get(actor, id);
          await this.get(actor, id);
          if (isExpectationFailure(error)) throw busy();
          throw error;
        }
        return this.get(actor, id);
      })
    );
  }

  /** Workspace folders the trusted host created through the default ladder (feat/project-default-workspace). */
  private static readonly ladderWorkspaceSources = new Set<WorkspaceRootSource>([
    'configured-root',
    'd-drive',
    'largest-drive',
    'data-root-fallback'
  ]);

  /** A folder is host-created only for ladder sources; 'user-selected' and legacy NULL rows keep their disk folder. */
  private deletableWorkspaceFolder(row: Row): ProjectFolder | null {
    if (!row['local_path'] || !row['workspace_source']) return null;
    const source = workspaceRootSourceSchema.safeParse(text(row['workspace_source']));
    if (!source.success || !SqlProjects.ladderWorkspaceSources.has(source.data)) return null;
    return {
      path: text(row['local_path']),
      device: text(row['local_device']),
      inode: text(row['local_inode'])
    };
  }

  private requireDeletion() {
    if (!this.options.deletion)
      throw new ProjectError('project_unavailable', '此部署暂不支持项目删除。');
  }

  async deletePreview(actor: ProjectActor, id: string): Promise<ProjectDeletePreview> {
    this.requireDeletion();
    // Existence and authorization gate; the preview builds from the row below.
    await this.get(actor, id);
    const owner = await this.requireOwner(actor);
    const row = (await this.rows(this.engine, actor, owner, id))[0]!;
    const sessions = Number(
      (
        await this.engine.query(
          `SELECT count(*) AS total FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
        WHERE ps.project_id=? AND ps.tenant_id=? AND s.lifecycle<>'tombstoned'`,
          [id, actor.tenantId]
        )
      ).rows[0]?.['total'] ?? 0
    );
    // Portable over both engines: attachment counts come from the stored JSON,
    // so no engine-specific array function sits in the preview path.
    let attachments = 0;
    for (const record of (
      await this.engine.query(
        `SELECT i.attachment_version_ids AS attachments FROM session_inputs i
        WHERE i.tenant_id=? AND i.session_id IN
          (SELECT ps.session_id FROM project_sessions ps WHERE ps.project_id=? AND ps.tenant_id=?)`,
        [actor.tenantId, id, actor.tenantId]
      )
    ).rows) {
      try {
        const parsed: unknown = JSON.parse(text(record['attachments']) || '[]');
        if (Array.isArray(parsed)) attachments += parsed.length;
      } catch {
        // An unreadable payload claims zero attachments rather than blocking the preview.
      }
    }
    return {
      sessions,
      attachments,
      workspaceFolder: this.deletableWorkspaceFolder(row)?.path ?? null
    };
  }

  async remove(
    actor: ProjectActor,
    id: string,
    input: { expectedRevision: number }
  ): Promise<{ workspaceFolder: ProjectFolder | null }> {
    this.requireDeletion();
    const project = await this.get(actor, id);
    if (project.revision !== input.expectedRevision)
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    const owner = await this.requireOwner(actor);
    const row = (await this.rows(this.engine, actor, owner, id))[0]!;
    const workspaceFolder = this.deletableWorkspaceFolder(row);
    const present = async (table: string) => (await this.engine.describe(table)).length > 0;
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
      ['local_project_default_folders', false],
      ['local_project_environments', true],
      ['local_project_environments_next', true],
      // Legacy local projects keep their storage key here without a tenant column.
      ['local_coding_roots', false]
    ];
    const existing = new Set<string>();
    for (const [table] of [
      ...sessionTables,
      ...projectTables,
      ['session_coding_folders'] as [string]
    ])
      if (await present(table)) existing.add(table);
    try {
      await this.engine.transact(async (tx) => {
        await tx.guard(owner.guards);
        // The session ids are captured before any delete: project_sessions rows
        // go first (both engines check foreign keys per statement), so the
        // sessions delete cannot resolve them through the link table afterwards.
        const linkedIds = (
          await tx.query('SELECT session_id,tenant_id FROM project_sessions WHERE project_id=?', [
            id
          ])
        ).rows;
        const ids = linkedIds.map((session) => text(session['session_id']));
        const idList = ids.length ? ids.map(() => '?').join(',') : null;
        // Same still-busy fence as setLocalFolder: no active run, queued input,
        // goal, question or delegation may survive into the deleted sessions.
        for (const session of linkedIds)
          if (
            (
              await tx.query(
                sessionBusySql,
                sessionBusyParams(text(session['session_id']), text(session['tenant_id']))
              )
            ).rows.length
          )
            throw busy();
        // Children before parents, in foreign-key order.
        await tx.transaction([
          ...(idList
            ? sessionTables
                .filter(([table]) => existing.has(table))
                .map(([table, tenant]) => ({
                  sql: tenant
                    ? `DELETE FROM ${table} WHERE tenant_id=? AND session_id IN (${idList})`
                    : `DELETE FROM ${table} WHERE session_id IN (${idList})`,
                  params: tenant ? [actor.tenantId, ...ids] : ids
                }))
            : []),
          // Rows bound to the project's legacy storage root, if any session folders point at it.
          ...(existing.has('local_coding_roots') && existing.has('session_coding_folders')
            ? [
                {
                  sql: `DELETE FROM session_coding_folders WHERE root_id IN (SELECT r.id FROM local_coding_roots r WHERE r.project_id=?)`,
                  params: [id]
                }
              ]
            : []),
          {
            sql: 'DELETE FROM project_sessions WHERE project_id=? AND tenant_id=?',
            params: [...linkedParams]
          },
          ...(idList ? [{ sql: `DELETE FROM sessions WHERE id IN (${idList})`, params: ids }] : []),
          // Material commands reference the project's material rows, not the project.
          ...(existing.has('project_material_commands')
            ? [
                {
                  sql: `DELETE FROM project_material_commands WHERE material_id IN
                  (SELECT m.id FROM project_materials m WHERE m.project_id=? AND m.tenant_id=?)`,
                  params: [id, actor.tenantId]
                }
              ]
            : []),
          ...projectTables
            .filter(([table]) => existing.has(table))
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
      });
    } catch (error) {
      if (!isExpectationFailure(error)) throw error;
      await this.get(actor, id).catch(() => undefined);
      throw busy();
    }
    return { workspaceFolder };
  }

  /** Called only after resolving the remote identity through the connection owner. */
  async setRepository(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    repository: ProjectRepositoryLink | null
  ): Promise<ProjectView> {
    const project = await this.get(actor, id);
    if (project.lifecycle !== 'active')
      throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
    if (project.revision !== expectedRevision)
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    const owner = await this.requireOwner(actor);
    const changed = await this.engine.transact(async (tx) => {
      await tx.guard(owner.guards);
      return (
        await tx.query(
          `UPDATE projects SET repository_link=?,revision=revision+1,updated_at=?
           WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=? AND revision=? AND lifecycle='active' RETURNING id`,
          [
            repository ? JSON.stringify(repository) : null,
            new Date().toISOString(),
            id,
            actor.tenantId,
            actor.userId,
            owner.id,
            expectedRevision
          ]
        )
      ).rows.length;
    });
    if (!changed) {
      // Re-read authorization before reporting a competing project update.
      await this.get(actor, id);
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    }
    return this.get(actor, id);
  }

  async update(
    actor: ProjectActor,
    id: string,
    input: Parameters<ProjectRepository['update']>[2]
  ): Promise<ProjectView> {
    await this.get(actor, id);
    const owner = await this.requireOwner(actor);
    const changed = await this.engine.transact(async (tx) => {
      await tx.guard(owner.guards);
      return (
        await tx.query(
          `UPDATE projects SET name=?,description=?,lifecycle=?,appearance=COALESCE(?,appearance),revision=revision+1,updated_at=?
           WHERE id=? AND tenant_id=? AND owner_user_id=? AND ${owner.column}=? AND revision=? RETURNING id`,
          [
            input.name,
            input.description,
            input.lifecycle,
            input.appearance
              ? JSON.stringify(projectAppearanceSchema.parse(input.appearance))
              : null,
            new Date().toISOString(),
            id,
            actor.tenantId,
            actor.userId,
            owner.id,
            input.expectedRevision
          ]
        )
      ).rows.length;
    });
    if (!changed) {
      await this.get(actor, id);
      throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
    }
    return this.get(actor, id);
  }

  async sessionProjects(
    actor: ProjectActor,
    ids: readonly string[]
  ): Promise<Record<string, string>> {
    const summaries = await this.sessionProjectSummaries(actor, ids);
    return Object.fromEntries(Object.entries(summaries).map(([id, project]) => [id, project.id]));
  }

  async sessionProjectSummaries(
    actor: ProjectActor,
    ids: readonly string[]
  ): Promise<Record<string, { id: string; name: string }>> {
    if (!ids.length || !(await this.available())) return {};
    const owner = await this.ownership(actor);
    if (!owner) {
      if (this.options.owner === 'account') return {};
      throw new ProjectError('project_denied', '当前主体不可访问项目。');
    }
    const rows = (
      await this.engine.query(
        `SELECT ps.session_id,ps.project_id,p.name FROM project_sessions ps JOIN projects p ON p.id=ps.project_id AND p.tenant_id=ps.tenant_id
         WHERE p.tenant_id=? AND p.owner_user_id=? AND p.${owner.column}=? AND ps.session_id IN (${ids.map(() => '?').join(',')})`,
        [actor.tenantId, actor.userId, owner.id, ...ids]
      )
    ).rows;
    return Object.fromEntries(
      rows.map((r) => [text(r['session_id']), { id: text(r['project_id']), name: text(r['name']) }])
    );
  }

  async sessionPages(actor: ProjectActor, queries: readonly ProjectSessionQuery[]) {
    const request = projectSessionBatchSchema.parse({ queries });
    await this.requireAvailable();
    const owner = await this.requireOwner(actor);
    const requested = [...new Set(request.queries.flatMap((query) => query.projectIds))];
    const owned = new Set(
      (
        await this.engine.query(
          `SELECT id FROM projects WHERE tenant_id=? AND owner_user_id=? AND ${owner.column}=?
           AND id IN (${requested.map(() => '?').join(',')})`,
          [actor.tenantId, actor.userId, owner.id, ...requested]
        )
      ).rows.map((row) => text(row['id']))
    );
    const rows: ProjectSessionBatchRow[] = [];
    for (const [index, query] of request.queries.entries()) {
      if (!query.projectIds.every((id) => owned.has(id))) continue;
      const before = query.before ? utcTimestampCursor(query.before.updatedAt) : null;
      const sessions = (
        await this.engine.query(
          `SELECT ps.project_id,s.id,s.title,s.lifecycle,s.revision,s.updated_at,
                  CAST(s.updated_at AS TEXT) AS cursor_at FROM project_sessions ps
           JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
           JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
             AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
           WHERE ps.tenant_id=? AND ps.project_id IN (${query.projectIds.map(() => '?').join(',')})
             AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
             AND (CAST(? AS TEXT) IS NULL OR s.updated_at<? OR (s.updated_at=? AND s.id<?))
           ORDER BY s.updated_at DESC,s.id DESC LIMIT ?`,
          [
            actor.userId,
            actor.tenantId,
            ...query.projectIds,
            before,
            before,
            before,
            query.before?.id ?? null,
            projectSessionPageSize + 1
          ]
        )
      ).rows;
      if (!sessions.length)
        rows.push({
          group_index: index,
          allowed: index,
          id: null,
          project_id: null,
          title: null,
          lifecycle: null,
          revision: null,
          updated_at: null
        });
      for (const session of sessions)
        rows.push({
          group_index: index,
          allowed: index,
          id: text(session['id']),
          project_id: text(session['project_id']),
          title: text(session['title']),
          lifecycle: text(session['lifecycle']),
          revision: Number(session['revision']),
          updated_at: text(session['updated_at']),
          cursor_at: utcTimestampCursor(text(session['updated_at']), text(session['cursor_at']))
        });
    }
    return projectSessionPages(rows, request.queries.length);
  }

  async sessions(actor: ProjectActor, id: string) {
    await this.get(actor, id);
    return (
      await this.engine.query(
        `SELECT s.id,s.title,s.lifecycle,s.revision,s.updated_at FROM project_sessions ps
         JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
         JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human'
           AND m.principal_id=? AND m.status='active'
         WHERE ps.tenant_id=? AND ps.project_id=? AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
         ORDER BY s.updated_at DESC,s.id LIMIT 200`,
        [actor.userId, actor.tenantId, id]
      )
    ).rows.map((r) => ({
      id: text(r['id']),
      title: text(r['title']),
      lifecycle: text(r['lifecycle']),
      revision: Number(r['revision']),
      updatedAt: instant(r['updated_at'])
    }));
  }

  /**
   * Decides outside the session transaction what needs the owner binding, and
   * returns the statements that link the session inside it. Grouping does not
   * grant access to project materials or change an existing session's execution.
   */
  async admit(input: SessionProjectAdmission): Promise<
    | {
        ok: true;
        projectId?: string | null;
        statements?: { sql: string; params?: EngineValue[]; expectRows?: number }[];
      }
    | { ok: false }
  > {
    if (!(await this.available()))
      return input.requestedProjectId ? { ok: false } : { ok: true, projectId: null };
    const prior = (
      await this.engine.query(
        'SELECT project_id FROM project_sessions WHERE tenant_id=? AND session_id=?',
        [input.tenantId, input.sessionId]
      )
    ).rows[0];
    const priorId = typeof prior?.['project_id'] === 'string' ? prior['project_id'] : null;
    if (!input.requestedProjectId) return { ok: true, projectId: priorId };
    if (!input.newSession) return { ok: priorId === input.requestedProjectId, projectId: priorId };
    if (!input.userId) return { ok: false };
    const actor = { tenantId: input.tenantId, userId: input.userId };
    const owner = await this.ownership(actor);
    if (!owner) return { ok: false };
    const project = (await this.rows(this.engine, actor, owner, input.requestedProjectId))[0];
    if (!project || project['lifecycle'] !== 'active') return { ok: false };
    return {
      ok: true,
      projectId: input.requestedProjectId,
      statements: [
        ...[
          ...owner.guards,
          this.projectGuard(actor, owner, input.requestedProjectId, { writable: true })
        ].map((guard) => ({
          sql: guard.sql,
          params: [...(guard.params ?? [])],
          expectRows: guard.expectRows
        })),
        {
          sql: 'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
          params: [
            input.sessionId,
            input.tenantId,
            input.requestedProjectId,
            input.userId,
            new Date().toISOString()
          ]
        }
      ]
    };
  }

  /** The session store's view of this catalog: decided first, held and linked in its transaction. */
  sessionGate(): SessionProjectGate {
    return {
      owner: async (actor) => {
        const owner = await this.ownership(actor);
        if (!owner) return null;
        return async (tx) => {
          try {
            await tx.guard(owner.guards);
            return true;
          } catch (error) {
            if (isExpectationFailure(error)) return false;
            throw error;
          }
        };
      },
      admit: async (input): Promise<SessionProjectCommit | null> => {
        const decision = await this.admit(input);
        if (!decision.ok) return null;
        const statements = decision.statements ?? [];
        const guards: GuardStatement[] = statements.flatMap((statement) =>
          statement.expectRows === undefined
            ? []
            : [{ ...statement, expectRows: statement.expectRows }]
        );
        const writes = statements.filter((statement) => statement.expectRows === undefined);
        return async (tx) => {
          try {
            if (guards.length) await tx.guard(guards);
            if (writes.length) await tx.transaction(writes);
            return true;
          } catch (error) {
            if (isExpectationFailure(error)) return false;
            throw error;
          }
        };
      }
    };
  }

  async assign(
    actor: ProjectActor,
    sessionId: string,
    projectId: string | null,
    expectedRevision: number
  ): Promise<void> {
    await this.requireAvailable();
    const owner = await this.ownership(actor);
    if (!owner) throw new ProjectError('project_denied', '无权调整此会话的项目。');
    if (projectId && (await this.get(actor, projectId)).lifecycle !== 'active')
      throw new ProjectError('project_denied', '项目不可用，请先恢复项目。');
    const sessions = this.options.sessions ?? this.engine;
    // The session lock is shared with input admission.
    await sessions.coordinate(`session:${actor.tenantId}:${sessionId}`, () =>
      sessions.transact(async (tx) => {
        const session = (
          await tx.query(
            `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=? AND owner_type='human'
             AND owner_id=? AND lifecycle<>'tombstoned' RETURNING revision`,
            [sessionId, actor.tenantId, actor.userId]
          )
        ).rows[0];
        if (!session) throw new ProjectError('project_denied', '无权调整此会话的项目。');
        try {
          await tx.guard(owner.guards);
        } catch (error) {
          if (isExpectationFailure(error))
            throw new ProjectError('project_denied', '无权调整此会话的项目。');
          throw error;
        }
        if (Number(session['revision']) !== expectedRevision)
          throw new ProjectError('project_conflict', '会话已变化，请刷新后重试。');
        if (
          (await tx.query(sessionBusySql, sessionBusyParams(sessionId, actor.tenantId))).rows.length
        )
          throw new ProjectError('project_busy', '请等待当前任务与排队输入结束后再调整项目。');
        const now = new Date().toISOString();
        if (projectId) {
          try {
            await tx.guard([this.projectGuard(actor, owner, projectId, { writable: true })]);
          } catch (error) {
            if (isExpectationFailure(error))
              throw new ProjectError('project_denied', '项目不可用，请先恢复项目。');
            throw error;
          }
          await tx.query(
            `INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)
             ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id,linked_by=excluded.linked_by,linked_at=excluded.linked_at`,
            [sessionId, actor.tenantId, projectId, actor.userId, now]
          );
        } else
          await tx.query('DELETE FROM project_sessions WHERE session_id=? AND tenant_id=?', [
            sessionId,
            actor.tenantId
          ]);
        await tx.query(
          'UPDATE sessions SET revision=revision+1,updated_at=? WHERE id=? AND tenant_id=?',
          [now, sessionId, actor.tenantId]
        );
      })
    );
  }
}

const busy = () =>
  new ProjectError('project_busy', '项目已变化或仍有未完成任务，请在任务结束后刷新重试。');

export const projectsTable = defineTable({
  name: 'projects',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_account_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    name: { type: 'text' },
    description: { type: 'text' },
    lifecycle: { type: 'text' },
    revision: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    repository_link: { type: 'text', nullable: true },
    appearance: { type: 'json', nullable: true },
    local_path: { type: 'text', nullable: true },
    local_device: { type: 'text', nullable: true },
    local_inode: { type: 'text', nullable: true },
    auxiliary_folders: { type: 'json', nullable: true },
    folder_revision: { type: 'integer' },
    external_history: { type: 'boolean' },
    /** Provenance of the desktop working folder; deployments without it stay NULL. */
    workspace_source: { type: 'text', nullable: true }
  }
});

export const projectCommandsTable = defineTable({
  name: 'project_commands',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    command_key: { type: 'text' },
    digest: { type: 'text' },
    project_id: { type: 'text' }
  }
});

export const projectSessionsTable = defineTable({
  name: 'project_sessions',
  columns: {
    session_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    project_id: { type: 'text' },
    linked_by: { type: 'text' },
    linked_at: { type: 'timestamp' }
  }
});
