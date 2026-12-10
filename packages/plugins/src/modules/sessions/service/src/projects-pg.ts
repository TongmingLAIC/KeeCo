import type { Pool, PoolClient } from 'pg';
import { sessionPolicyEngine } from './commit-policy-pg.js';
import { postgresCommitFence, postgresEngine } from '@keeco/storage';
import type { ProjectActor } from './project-store.js';
import { SqlProjects } from './projects-store.js';
export type { ProjectActor } from './project-store.js';
type Query = Pick<Pool, 'query'>;
// Same class object as before — moved to the neutral `project-errors.ts` so a
// SQLite-only (portable) closure does not drag `pg`/`node:crypto` in.
import { ProjectError } from './project-errors.js';
import type { SessionProjectGate } from './session-store.js';
export { ProjectError };
type Row = {
  id: string;
  lifecycle: 'active' | 'archived';
};

/** Project ownership uses verified identity facts, independently of space type. */
async function projectOwnerAccount(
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
async function projectsReady(db: Query): Promise<boolean> {
  const result = await db.query<{ ready: boolean }>(
    "SELECT to_regclass('projects') IS NOT NULL AND to_regclass('project_sessions') IS NOT NULL AS ready"
  );
  return result.rows[0]?.ready === true;
}
async function readOwnedProject(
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

/** The Web host's projects: account-owned, joined to the request's transaction. */
export function pgProjects(pool: Pool): SqlProjects {
  return new SqlProjects(postgresEngine(pool), {
    owner: 'account',
    fence: postgresCommitFence(pool),
    sessions: sessionPolicyEngine(pool, postgresEngine(pool))
  });
}

/** The session store's view of the Web host's project catalog. */
export function pgSessionProjects(pool: Pool): SessionProjectGate {
  return pgProjects(pool).sessionGate();
}
