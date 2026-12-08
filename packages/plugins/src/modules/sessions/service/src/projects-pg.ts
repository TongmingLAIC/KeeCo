import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { newEntityId } from '@keeco/ids';
import { checkSessionCommitPolicy } from './commit-policy-pg.js';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import {
  projectCreateSchema,
  projectSessionBatchSchema,
  type ProjectSessionQuery,
  type projectUpdateSchema,
  projectIdSchema,
  projectRepositorySetSchema,
  projectAppearanceSchema,
  workspaceRootSourceSchema,
  type ProjectAppearance,
  type ProjectView,
  type ProjectCatalogView,
  type ProjectRepositoryLink
} from '@keeco/contracts';
import { PgProjectFileTree } from './project-file-tree-pg.js';
import {
  projectSessionPages,
  projectSessionPageSize,
  type ProjectSessionBatchRow
} from './project-session-pages.js';
import type { ProjectTreeTransfer } from './project-tree-transfer.js';

import type { ProjectActor, ProjectRepository } from './project-store.js';
export type { ProjectActor } from './project-store.js';
type Query = Pick<Pool, 'query'>;
// Same class object as before — moved to the neutral `project-errors.ts` so a
// SQLite-only (portable) closure does not drag `pg`/`node:crypto` in.
import { ProjectError } from './project-errors.js';
export { ProjectError };
type Row = {
  id: string;
  name: string;
  description: string;
  appearance?: ProjectAppearance | null;
  lifecycle: 'active' | 'archived';
  revision: number;
  session_count?: string;
  repository_link?: string | null;
  /** Provenance of the desktop working folder; deployments without it stay NULL. */
  workspace_source?: string | null;
  created_at: Date;
  updated_at: Date;
};
const view = (row: Row): ProjectView => ({
  ...(row.repository_link
    ? { repository: JSON.parse(row.repository_link) as ProjectRepositoryLink }
    : {}),
  id: row.id,
  name: row.name,
  description: row.description,
  ...(row.appearance ? { appearance: projectAppearanceSchema.parse(row.appearance) } : {}),
  lifecycle: row.lifecycle,
  revision: row.revision,
  sessionCount: Number(row.session_count ?? 0),
  ...(row.workspace_source
    ? { workspaceSource: workspaceRootSourceSchema.parse(row.workspace_source) }
    : {}),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString()
});

/** Project ownership uses verified identity facts, independently of space type. */
export async function projectOwnerAccount(
  db: Query,
  actor: ProjectActor,
  lock = false
): Promise<string | null> {
  const result = await db.query<{ account_id: string }>(
    `SELECT a.id AS account_id FROM identity_accounts a
     JOIN identity_tenants t ON t.id=$1 AND t.status='active'
     JOIN identity_account_memberships m ON m.account_id=a.id AND m.tenant_id=t.id AND m.status='linked'
     JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
     WHERE a.status='active' AND u.id=$2 ${lock ? 'FOR SHARE OF a,t,m,u' : ''}`,
    [actor.tenantId, actor.userId]
  );
  return result.rows.length === 1 ? result.rows[0]!.account_id : null;
}
export async function projectsReady(db: Query): Promise<boolean> {
  const result = await db.query<{ ready: boolean }>(
    "SELECT to_regclass('projects') IS NOT NULL AND to_regclass('project_sessions') IS NOT NULL AS ready"
  );
  return result.rows[0]?.ready === true;
}
export async function readOwnedProject(
  db: Query,
  actor: ProjectActor,
  projectId: string,
  lock = false
): Promise<(Row & { owner_account_id: string }) | null> {
  const accountId = await projectOwnerAccount(db, actor, lock);
  if (!accountId) return null;
  const result = await db.query<Row & { owner_account_id: string }>(
    `SELECT p.*, (SELECT count(*) FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
       WHERE ps.project_id=p.id AND ps.tenant_id=p.tenant_id AND s.lifecycle<>'tombstoned'
         AND s.owner_type='human' AND s.owner_id=$3) AS session_count
     FROM projects p WHERE p.id=$1 AND p.tenant_id=$2 AND p.owner_user_id=$3
       AND p.owner_account_id=$4 ` + (lock ? 'FOR SHARE' : ''),
    [projectId, actor.tenantId, actor.userId, accountId]
  );
  return result.rows[0] ?? null;
}

/** Called under admission's Session lock; association and input commit together. */
export async function admitProject(
  db: PoolClient,
  input: {
    tenantId: string;
    userId: string | null;
    sessionId: string;
    requestedProjectId?: string;
    newSession: boolean;
  }
): Promise<{ ok: boolean; projectId?: string | null }> {
  // Grouping does not grant access to project materials or change an existing
  // session's execution. Context composition is a separate authorization boundary.
  if (!(await projectsReady(db))) return { ok: !input.requestedProjectId, projectId: null };
  const link = await db.query<{ project_id: string }>(
    'SELECT project_id FROM project_sessions WHERE tenant_id=$1 AND session_id=$2',
    [input.tenantId, input.sessionId]
  );
  const priorId = link.rows[0]?.project_id;
  if (!input.requestedProjectId) return { ok: true, projectId: priorId ?? null };
  if (!input.newSession)
    return { ok: input.requestedProjectId === priorId, projectId: priorId ?? null };
  const projectId = input.requestedProjectId;
  if (!input.userId) return { ok: false };
  const project = await readOwnedProject(
    db,
    { tenantId: input.tenantId, userId: input.userId },
    projectId,
    true
  );
  if (!project || project.lifecycle !== 'active') return { ok: false };
  if (!priorId)
    await db.query(
      'INSERT INTO project_sessions (session_id,tenant_id,project_id,linked_by) VALUES ($1,$2,$3,$4)',
      [input.sessionId, input.tenantId, projectId, input.userId]
    );
  return { ok: true, projectId };
}

/** Trusted import owner supplies an ID reserved before filesystem preparation.
 * The caller's transaction also publishes its durable operation receipt. */
export async function createImportedProject(
  db: PoolClient,
  actor: ProjectActor,
  input: {
    id: string;
    name: string;
    description: string;
    commandKey: string;
    repository: ProjectRepositoryLink;
    snapshot: ProjectTreeTransfer;
  }
): Promise<ProjectView> {
  const id = projectIdSchema.parse(input.id);
  const fields = projectCreateSchema.parse({
    name: input.name,
    description: input.description,
    commandKey: input.commandKey
  });
  const repository = projectRepositorySetSchema.shape.repository.parse(input.repository);
  const account = await projectOwnerAccount(db, actor);
  if (!account) throw new ProjectError('project_denied', '当前账号不可创建项目。');
  const created = await db.query<Row>(
    `INSERT INTO projects(id,tenant_id,owner_account_id,owner_user_id,name,description,repository_link)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      id,
      actor.tenantId,
      account,
      actor.userId,
      fields.name,
      fields.description,
      JSON.stringify(repository)
    ]
  );
  await new PgProjectFileTree(db, actor, id).importRoot(input.snapshot);
  const digest = createHash('sha256')
    .update(JSON.stringify([fields.name, fields.description]))
    .digest('hex');
  await db.query(
    `INSERT INTO project_commands(tenant_id,owner_user_id,command_key,digest,project_id)
     VALUES($1,$2,$3,$4,$5)`,
    [actor.tenantId, actor.userId, fields.commandKey, digest, id]
  );
  return view(created.rows[0]!);
}

export class PgProjects implements ProjectRepository {
  constructor(private readonly pool: Pool) {}
  async withActiveProject<T>(actor: ProjectActor, id: string, work: () => Promise<T>) {
    return pgTransaction(this.pool, async (client) => {
      const project = await readOwnedProject(client, actor, id, true);
      if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      if (project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档。');
      return work();
    });
  }
  async list(actor: ProjectActor): Promise<ProjectCatalogView> {
    if (!(await projectsReady(pgExecutor(this.pool))))
      return { available: false, unavailableReason: 'service_unavailable', projects: [] };
    const account = await projectOwnerAccount(pgExecutor(this.pool), actor);
    if (!account)
      return { available: false, unavailableReason: 'identity_unavailable', projects: [] };
    const result = await pgExecutor(this.pool).query<Row>(
      `SELECT p.*, (SELECT count(*) FROM project_sessions ps JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
         WHERE ps.project_id=p.id AND ps.tenant_id=p.tenant_id AND s.lifecycle<>'tombstoned'
           AND s.owner_type='human' AND s.owner_id=$2) AS session_count
       FROM projects p WHERE p.tenant_id=$1 AND p.owner_user_id=$2 AND p.owner_account_id=$3
       ORDER BY p.updated_at DESC,p.id LIMIT 200`,
      [actor.tenantId, actor.userId, account]
    );
    return { available: true, projects: result.rows.map(view) };
  }
  async get(actor: ProjectActor, id: string): Promise<ProjectView> {
    if (!(await projectsReady(pgExecutor(this.pool))))
      throw new ProjectError('project_unavailable', '项目功能等待服务更新。');
    const row = await readOwnedProject(pgExecutor(this.pool), actor, id);
    if (!row) throw new ProjectError('project_denied', '项目不存在或不可访问。');
    return view(row);
  }
  async create(
    actor: ProjectActor,
    input: ReturnType<typeof projectCreateSchema.parse>
  ): Promise<ProjectView> {
    return this.transaction(async (db) => {
      const account = await projectOwnerAccount(db, actor);
      if (!account)
        throw new ProjectError('project_denied', '当前账号不可创建项目，请检查登录状态。');
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            input.name,
            input.description,
            ...(input.appearance ? [projectAppearanceSchema.parse(input.appearance)] : [])
          ])
        )
        .digest('hex');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        JSON.stringify([actor, input.commandKey])
      ]);
      const prior = await db.query<{ digest: string; project_id: string }>(
        'SELECT digest,project_id FROM project_commands WHERE tenant_id=$1 AND owner_user_id=$2 AND command_key=$3',
        [actor.tenantId, actor.userId, input.commandKey]
      );
      if (prior.rows[0]) {
        if (prior.rows[0].digest !== digest)
          throw new ProjectError('project_conflict', '这次创建请求的内容已变化。');
        const project = await readOwnedProject(db, actor, prior.rows[0].project_id);
        if (!project) throw new ProjectError('project_denied', '项目不可访问。');
        return view(project);
      }
      const id = newEntityId();
      const created = await db.query<Row>(
        'INSERT INTO projects(id,tenant_id,owner_account_id,owner_user_id,name,description,appearance) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [
          id,
          actor.tenantId,
          account,
          actor.userId,
          input.name,
          input.description,
          input.appearance ? JSON.stringify(projectAppearanceSchema.parse(input.appearance)) : null
        ]
      );
      await db.query(
        'INSERT INTO project_commands(tenant_id,owner_user_id,command_key,digest,project_id) VALUES ($1,$2,$3,$4,$5)',
        [actor.tenantId, actor.userId, input.commandKey, digest, id]
      );
      return view(created.rows[0]!);
    });
  }
  /** Saved target is metadata, never an access grant or a Git configuration write. */
  async setRepository(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    repository: ProjectRepositoryLink | null
  ): Promise<ProjectView> {
    return this.transaction(async (db) => {
      const project = await readOwnedProject(db, actor, id);
      if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      if (project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档，请先恢复项目。');
      const changed = await db.query<Row>(
        `UPDATE projects SET repository_link=$4,revision=revision+1,updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND owner_user_id=$3 AND revision=$5 AND lifecycle='active' RETURNING *`,
        [
          id,
          actor.tenantId,
          actor.userId,
          repository ? JSON.stringify(repository) : null,
          expectedRevision
        ]
      );
      if (!changed.rows[0])
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      return view({ ...changed.rows[0], session_count: project.session_count ?? '0' });
    });
  }
  async update(
    actor: ProjectActor,
    id: string,
    input: ReturnType<typeof projectUpdateSchema.parse>
  ): Promise<ProjectView> {
    return this.transaction(async (db) => {
      const project = await readOwnedProject(db, actor, id);
      if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      const changed = await db.query<Row>(
        `UPDATE projects SET name=$4,description=$5,lifecycle=$6,appearance=COALESCE($8::jsonb,appearance),revision=revision+1,updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND owner_user_id=$3 AND revision=$7 RETURNING *`,
        [
          id,
          actor.tenantId,
          actor.userId,
          input.name,
          input.description,
          input.lifecycle,
          input.expectedRevision,
          input.appearance ? JSON.stringify(projectAppearanceSchema.parse(input.appearance)) : null
        ]
      );
      if (!changed.rows[0])
        throw new ProjectError('project_conflict', '项目已变化，请刷新后重试。');
      return view({ ...changed.rows[0], session_count: project.session_count ?? '0' });
    });
  }
  async sessionProjects(
    actor: ProjectActor,
    ids: readonly string[]
  ): Promise<Record<string, string>> {
    if (!ids.length || !(await projectsReady(pgExecutor(this.pool)))) return {};
    const account = await projectOwnerAccount(pgExecutor(this.pool), actor);
    if (!account) return {};
    const rows = await pgExecutor(this.pool).query<{ session_id: string; project_id: string }>(
      `SELECT ps.session_id,ps.project_id FROM project_sessions ps JOIN projects p ON p.id=ps.project_id
       WHERE ps.tenant_id=$1 AND p.owner_user_id=$2 AND ps.session_id=ANY($3::text[]) AND p.owner_account_id=$4`,
      [actor.tenantId, actor.userId, ids, account]
    );
    return Object.fromEntries(rows.rows.map((row) => [row.session_id, row.project_id]));
  }
  async sessionPages(actor: ProjectActor, queries: readonly ProjectSessionQuery[]) {
    const request = projectSessionBatchSchema.parse({ queries });
    if (!(await projectsReady(pgExecutor(this.pool))))
      throw new ProjectError('project_unavailable', '项目功能等待服务更新。');
    const account = await projectOwnerAccount(pgExecutor(this.pool), actor);
    if (!account) throw new ProjectError('project_denied', '当前账号不可访问项目。');
    const result = await pgExecutor(this.pool).query<ProjectSessionBatchRow>(
      `
      WITH requested AS (
        SELECT j.ordinality-1 AS group_index, j.value AS request, e.project_id
        FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY j
        CROSS JOIN LATERAL jsonb_array_elements_text(j.value->'projectIds') e(project_id)
      ), owned AS (
        SELECT r.* FROM requested r JOIN projects p ON p.id=r.project_id
        WHERE p.tenant_id=$1 AND p.owner_user_id=$2 AND p.owner_account_id=$3
      ), allowed AS (
        SELECT r.group_index FROM requested r LEFT JOIN owned o ON o.group_index=r.group_index AND o.project_id=r.project_id
        GROUP BY r.group_index HAVING COUNT(r.project_id)=COUNT(o.project_id)
      ), ranked AS (
        SELECT o.group_index,ps.project_id,s.id,s.title,s.lifecycle,s.revision,s.updated_at,
          to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
          ROW_NUMBER() OVER(PARTITION BY o.group_index ORDER BY s.updated_at DESC,s.id DESC) AS position
        FROM owned o JOIN allowed a ON a.group_index=o.group_index
        JOIN project_sessions ps ON ps.project_id=o.project_id AND ps.tenant_id=$1
        JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
        JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
          AND m.principal_type='human' AND m.principal_id=$2 AND m.status='active'
        WHERE s.lifecycle<>'tombstoned' AND (o.request->'before' IS NULL OR
          s.updated_at<(o.request->'before'->>'updatedAt')::timestamptz OR
          (s.updated_at=(o.request->'before'->>'updatedAt')::timestamptz AND s.id<o.request->'before'->>'id'))
      ) SELECT q.group_index,a.group_index AS allowed,r.id,r.project_id,r.title,r.lifecycle,r.revision,r.updated_at,r.cursor_at
        FROM (SELECT DISTINCT group_index FROM requested) q LEFT JOIN allowed a ON a.group_index=q.group_index
        LEFT JOIN ranked r ON r.group_index=q.group_index AND r.position<=$5
        ORDER BY q.group_index,r.position`,
      [
        actor.tenantId,
        actor.userId,
        account,
        JSON.stringify(request.queries),
        projectSessionPageSize + 1
      ]
    );
    return projectSessionPages(result.rows, request.queries.length);
  }
  async sessions(actor: ProjectActor, id: string) {
    await this.get(actor, id);
    const result = await pgExecutor(this.pool).query<{
      id: string;
      title: string;
      lifecycle: string;
      revision: number;
      updated_at: Date;
    }>(
      `SELECT s.id,s.title,s.lifecycle,s.revision,s.updated_at FROM project_sessions ps
       JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
       JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human'
         AND m.principal_id=$3 AND m.status='active'
       WHERE ps.tenant_id=$1 AND ps.project_id=$2 AND s.lifecycle<>'tombstoned'
       ORDER BY s.updated_at DESC,s.id LIMIT 200`,
      [actor.tenantId, id, actor.userId]
    );
    return result.rows.map((row) => ({
      id: row.id,
      title: row.title,
      lifecycle: row.lifecycle,
      revision: Number(row.revision),
      updatedAt: row.updated_at.toISOString()
    }));
  }
  async assign(
    actor: ProjectActor,
    sessionId: string,
    projectId: string | null,
    expectedRevision: number
  ): Promise<void> {
    await this.transaction(async (db) => {
      const sessions = await db.query<{ revision: string }>(
        `SELECT revision FROM sessions WHERE id=$1 AND tenant_id=$2 AND owner_type='human'
         AND owner_id=$3 AND lifecycle<>'tombstoned' FOR UPDATE`,
        [sessionId, actor.tenantId, actor.userId]
      );
      if (!sessions.rows[0] || !(await projectOwnerAccount(db, actor)))
        throw new ProjectError('project_denied', '无权调整此会话的项目。');
      if (Number(sessions.rows[0].revision) !== expectedRevision)
        throw new ProjectError('project_conflict', '会话已变化，请刷新后重试。');
      const busy = await db.query(
        `SELECT 1 FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND status IN ('pending','running','canceling')
         UNION ALL SELECT 1 FROM session_inputs WHERE session_id=$1 AND tenant_id=$2 AND kind<>'context'
         AND (status IN ('accepted','queued','steer_pending','attached') OR
           (status IN ('runtime_received','applied') AND NOT EXISTS (
             SELECT 1 FROM agent_runs settled WHERE settled.tenant_id=$2
               AND settled.id IN (session_inputs.claim->>'claimedByRun',session_inputs.claim->>'adoptedByRun')
               AND settled.status IN ('succeeded','failed','canceled'))))
         UNION ALL SELECT 1 FROM session_goals WHERE session_id=$1 AND tenant_id=$2 AND status IN ('active','paused')
         UNION ALL SELECT 1 FROM session_delegations WHERE session_id=$1 AND tenant_id=$2 AND state IN ('pending','dispatched')
         UNION ALL SELECT 1 WHERE session_has_blocking_question($1,$2) LIMIT 1`,
        [sessionId, actor.tenantId]
      );
      if (busy.rowCount)
        throw new ProjectError('project_busy', '请等待当前任务与排队输入结束后再调整项目。');
      if (projectId) {
        const project = await readOwnedProject(db, actor, projectId, true);
        if (!project || project.lifecycle !== 'active')
          throw new ProjectError('project_denied', '项目不可用，请先恢复项目。');
        await db.query(
          `INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by) VALUES ($1,$2,$3,$4)
           ON CONFLICT(session_id) DO UPDATE SET project_id=EXCLUDED.project_id,linked_by=EXCLUDED.linked_by,linked_at=now()`,
          [sessionId, actor.tenantId, projectId, actor.userId]
        );
      } else
        await db.query('DELETE FROM project_sessions WHERE session_id=$1 AND tenant_id=$2', [
          sessionId,
          actor.tenantId
        ]);
      await db.query(
        'UPDATE sessions SET revision=revision+1,updated_at=now() WHERE id=$1 AND tenant_id=$2',
        [sessionId, actor.tenantId]
      );
      await checkSessionCommitPolicy(this.pool, db);
    });
  }
  private transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    return pgTransaction(this.pool, async (db) => {
      if (!(await projectsReady(db)))
        throw new ProjectError('project_unavailable', '项目功能等待服务更新。');
      return work(db);
    });
  }
}
