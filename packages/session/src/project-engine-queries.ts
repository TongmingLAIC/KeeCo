import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import {
  projectCreateSchema,
  projectIdSchema,
  projectRepositorySetSchema,
  type ProjectContextSnapshot,
  type ProjectRepositoryLink,
  type ProjectWorkspaceCommandFact,
  type ProjectWorkspaceFactsSnapshot,
  type ProjectWorkspaceStateView
} from '@keeco/contracts';
import { requireDefaultSessionsHash } from './platform-hash.js';
import { ProjectError } from './project-errors.js';
import type { SessionProjectFileTarget } from './project-file-store.js';
import { SqlProjectFileTree } from './project-file-tree-store.js';
import type { ProjectActor } from './project-store.js';
import type { ProjectTreeTransfer } from './project-tree-transfer.js';
import { isExpectationFailure, type ProjectOwner, type SqlProjects } from './projects-store.js';

/** A host's project catalog: its engine and how it resolves the actor's owner. */
export type ProjectOwners = Pick<SqlProjects, 'engine' | 'ownership'>;

type Row = Record<string, EngineValue>;
type Lifecycle = 'active' | 'archived';

const present = new WeakMap<object, Set<string>>();

/** Whether every table exists; a table once found stays found for this engine. */
async function tablesReady(
  engine: Pick<StorageEngine, 'describe'>,
  tables: readonly string[]
): Promise<boolean> {
  let known = present.get(engine);
  if (!known) present.set(engine, (known = new Set()));
  for (const table of tables) {
    if (known.has(table)) continue;
    if (!(await engine.describe(table)).length) return false;
    known.add(table);
  }
  return true;
}

export function projectsReady(engine: Pick<StorageEngine, 'describe'>): Promise<boolean> {
  return tablesReady(engine, ['projects', 'project_sessions']);
}

/** The actor's verified account; null for an unresolved actor or a local owner. */
export async function projectOwnerAccount(
  projects: ProjectOwners,
  actor: ProjectActor
): Promise<string | null> {
  const owner = await projects.ownership(actor);
  return owner?.kind === 'account' ? owner.id : null;
}

async function ownedProjectRow(
  projects: ProjectOwners,
  owner: ProjectOwner,
  actor: ProjectActor,
  projectId: string,
  columns: string
): Promise<Row | undefined> {
  return (
    await projects.engine.query(
      `SELECT ${columns} FROM projects WHERE tenant_id=? AND id=? AND owner_user_id=? AND ${owner.column}=?`,
      [actor.tenantId, projectId, actor.userId, owner.id]
    )
  ).rows[0];
}

/** The project when the actor still holds its owner; null otherwise. */
export async function readOwnedProject(
  projects: ProjectOwners,
  actor: ProjectActor,
  projectId: string
): Promise<{ id: string; lifecycle: Lifecycle; revision: number } | null> {
  const owner = await projects.ownership(actor);
  if (!owner) return null;
  const row = await ownedProjectRow(projects, owner, actor, projectId, 'id,lifecycle,revision');
  return row
    ? {
        id: String(row['id']),
        lifecycle: row['lifecycle'] as Lifecycle,
        revision: Number(row['revision'])
      }
    : null;
}

async function linkedProject(
  engine: Pick<StorageEngine, 'query'>,
  actor: ProjectActor,
  sessionId: string
): Promise<string | null> {
  const row = (
    await engine.query(
      'SELECT project_id FROM project_sessions WHERE session_id=? AND tenant_id=?',
      [sessionId, actor.tenantId]
    )
  ).rows[0];
  return row ? String(row['project_id']) : null;
}

/**
 * Publishes an imported project inside the caller's transaction, under the
 * owner the caller resolved before it: the owner's identity rows are held
 * until that transaction ends. The trusted import owner supplies an ID it
 * reserved before filesystem preparation.
 */
export async function createImportedProject(
  tx: StorageTransaction,
  owner: ProjectOwner,
  actor: ProjectActor,
  input: {
    id: string;
    name: string;
    description: string;
    commandKey: string;
    repository: ProjectRepositoryLink;
    snapshot: ProjectTreeTransfer;
  }
): Promise<void> {
  const id = projectIdSchema.parse(input.id);
  const fields = projectCreateSchema.parse({
    name: input.name,
    description: input.description,
    commandKey: input.commandKey
  });
  const repository = projectRepositorySetSchema.shape.repository.parse(input.repository);
  try {
    await tx.guard(owner.guards);
  } catch (error) {
    if (isExpectationFailure(error))
      throw new ProjectError('project_denied', '当前账号不可创建项目。');
    throw error;
  }
  const now = new Date().toISOString();
  await tx.query(
    `INSERT INTO projects(id,tenant_id,${owner.column},owner_user_id,name,description,revision,created_at,updated_at,repository_link)
     VALUES(?,?,?,?,?,?,1,?,?,?)`,
    [
      id,
      actor.tenantId,
      owner.id,
      actor.userId,
      fields.name,
      fields.description,
      now,
      now,
      JSON.stringify(repository)
    ]
  );
  await tx.transact((inner) =>
    new SqlProjectFileTree(inner, actor, id, now).importRoot(input.snapshot)
  );
  await tx.query(
    'INSERT INTO project_commands(tenant_id,owner_user_id,command_key,digest,project_id) VALUES(?,?,?,?,?)',
    [
      actor.tenantId,
      actor.userId,
      fields.commandKey,
      requireDefaultSessionsHash().sha256Hex(JSON.stringify([fields.name, fields.description])),
      id
    ]
  );
}

/**
 * The bounded project context: description plus a material index. Bodies are
 * never inlined here; the project tools read them on demand and recheck
 * ownership and source state at call time.
 */
export async function projectContextSnapshot(
  projects: ProjectOwners,
  actor: ProjectActor,
  sessionId: string
): Promise<ProjectContextSnapshot | null> {
  const engine = projects.engine;
  const projectId = await linkedProject(engine, actor, sessionId);
  if (!projectId) return null;
  const owner = await projects.ownership(actor);
  if (!owner) return null;
  const row = await ownedProjectRow(
    projects,
    owner,
    actor,
    projectId,
    'id,name,description,lifecycle'
  );
  if (!row) return null;
  const materials: ProjectContextSnapshot['materials'] = (await tablesReady(engine, [
    'project_materials'
  ]))
    ? (
        await engine.query(
          `SELECT pm.id,pm.kind,pm.title,pm.format,pm.pinned_version,
             (SELECT max(dr.version) FROM document_revisions dr
               JOIN projects po ON po.id=pm.project_id AND po.tenant_id=pm.tenant_id
               WHERE dr.tenant_id=pm.tenant_id AND dr.document_id=pm.document_id
                 AND dr.owner_user_id=po.owner_user_id) AS head_version
           FROM project_materials pm
           WHERE pm.tenant_id=? AND pm.project_id=? AND pm.removed_at IS NULL
           ORDER BY pm.added_at DESC,pm.id LIMIT 100`,
          [actor.tenantId, String(row['id'])]
        )
      ).rows.map((material) => ({
        id: String(material['id']),
        kind: 'document' as const,
        title: String(material['title']),
        format: String(material['format']),
        pinnedVersion: Number(material['pinned_version']),
        source:
          material['head_version'] === null
            ? ('missing' as const)
            : Number(material['head_version']) > Number(material['pinned_version'])
              ? ('revised' as const)
              : ('current' as const)
      }))
    : [];
  return {
    format: 'keeco.project-context.v1',
    projectId: String(row['id']),
    name: String(row['name']),
    description: String(row['description']),
    lifecycle: row['lifecycle'] as Lifecycle,
    materials
  };
}

/**
 * Resolves the file workspace a run may touch: session → owned project. The
 * result is rechecked on every tool call; participants of a shared session
 * without the owner identity resolve null and get nothing.
 */
export async function ownedSessionProjectFile(
  projects: ProjectOwners,
  actor: ProjectActor,
  sessionId: string
): Promise<SessionProjectFileTarget> {
  if (
    !(await projectsReady(projects.engine)) ||
    !(await tablesReady(projects.engine, ['project_files']))
  )
    return { unavailable: 'projects_unavailable' };
  const owner = await projects.ownership(actor);
  if (!owner) return null;
  const projectId = await linkedProject(projects.engine, actor, sessionId);
  if (!projectId) return null;
  const row = await ownedProjectRow(projects, owner, actor, projectId, 'id,lifecycle');
  return row ? { projectId: String(row['id']), lifecycle: row['lifecycle'] as Lifecycle } : null;
}

const workspaceStateReady = (engine: Pick<StorageEngine, 'describe'>) =>
  tablesReady(engine, ['project_workspace_state']);

function workspaceState(row: Row) {
  return {
    branch: row['branch'] === null ? null : String(row['branch']),
    dirtyFiles: Number(row['dirty_files']),
    lastCommand:
      row['last_command'] === null
        ? null
        : (JSON.parse(String(row['last_command'])) as ProjectWorkspaceCommandFact),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

async function readWorkspaceState(
  engine: Pick<StorageEngine, 'query'>,
  actor: ProjectActor,
  projectId: string
) {
  const row = (
    await engine.query(
      'SELECT branch,dirty_files,last_command,updated_at FROM project_workspace_state WHERE tenant_id=? AND project_id=?',
      [actor.tenantId, projectId]
    )
  ).rows[0];
  return row ? workspaceState(row) : null;
}

/** Upserts the per-project workspace facts after each workspace-touching command. */
export async function recordProjectWorkspaceState(
  engine: Pick<StorageEngine, 'describe' | 'query'>,
  actor: ProjectActor,
  projectId: string,
  state: {
    branch: string | null;
    dirtyFiles: number;
    lastCommand: { command: string; exitCode: number | null } | null;
  }
): Promise<void> {
  if (!(await workspaceStateReady(engine))) return;
  const now = new Date().toISOString();
  await engine.query(
    `INSERT INTO project_workspace_state(tenant_id,project_id,branch,dirty_files,last_command,updated_at,updated_by)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id,project_id) DO UPDATE SET
       branch=excluded.branch,dirty_files=excluded.dirty_files,last_command=excluded.last_command,
       updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
    [
      actor.tenantId,
      projectId,
      state.branch,
      state.dirtyFiles,
      state.lastCommand === null ? null : JSON.stringify({ ...state.lastCommand, at: now }),
      now,
      actor.userId
    ]
  );
}

/** Owner-facing projection of the recorded workspace state row. */
export async function readProjectWorkspaceState(
  projects: ProjectOwners,
  actor: ProjectActor,
  projectId: string
): Promise<ProjectWorkspaceStateView | null> {
  if (!(await readOwnedProject(projects, actor, projectId)))
    throw new ProjectError('project_denied', '项目不存在或不可访问。');
  if (!(await workspaceStateReady(projects.engine))) return null;
  return readWorkspaceState(projects.engine, actor, projectId);
}

/**
 * Bounded workspace facts for a session's owned project, resolved as
 * `ownedSessionProjectFile` resolves it. AGENTS.md files come from the
 * project's files whether or not a command has run; branch and dirty facts
 * from the recorded workspace state when it exists.
 */
export async function projectWorkspaceFacts(
  projects: ProjectOwners,
  actor: ProjectActor,
  sessionId: string
): Promise<ProjectWorkspaceFactsSnapshot | { unavailable: 'projects_unavailable' } | null> {
  const resolved = await ownedSessionProjectFile(projects, actor, sessionId);
  if (!resolved || 'unavailable' in resolved) return resolved;
  const agents = await projects.engine.query(
    `SELECT path FROM project_files
     WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL AND (path='AGENTS.md' OR path LIKE '%/AGENTS.md')
     ORDER BY path LIMIT 11`,
    [actor.tenantId, resolved.projectId]
  );
  const state = (await workspaceStateReady(projects.engine))
    ? await readWorkspaceState(projects.engine, actor, resolved.projectId)
    : null;
  return {
    format: 'keeco.project-workspace.v1',
    projectId: resolved.projectId,
    branch: state?.branch ?? null,
    dirtyFiles: state?.dirtyFiles ?? 0,
    lastCommand: state?.lastCommand ?? null,
    updatedAt: state?.updatedAt ?? null,
    agentsFiles: agents.rows.slice(0, 10).map((row) => String(row['path']))
  };
}
