import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { isExpectationFailure, type ProjectOwner, type SqlProjects } from './projects-store.js';

/** The project catalog a session admission links a new session through. */
export type SessionAdmissionProjectPort = Pick<SqlProjects, 'ownership' | 'projectGuard'>;

export interface ProjectAdmissionInput {
  tenantId: string;
  sessionId: string;
  userId: string | null;
  requestedProjectId?: string;
  newSession: boolean;
}

/** What `admitProject` needs that may not be read inside the transaction. */
export interface PreparedProjectAdmission {
  readonly available: boolean;
  readonly owner: ProjectOwner | null;
}

const ready = new WeakMap<StorageEngine, true>();

async function projectsAvailable(engine: StorageEngine): Promise<boolean> {
  if (ready.has(engine)) return true;
  const available =
    (await engine.describe('projects')).length > 0 &&
    (await engine.describe('project_sessions')).length > 0;
  if (available) ready.set(engine, true);
  return available;
}

export async function prepareProjectAdmission(
  engine: StorageEngine,
  port: SessionAdmissionProjectPort,
  input: ProjectAdmissionInput
): Promise<PreparedProjectAdmission> {
  const available = await projectsAvailable(engine);
  const owner =
    available && input.requestedProjectId && input.newSession && input.userId
      ? await port.ownership({ tenantId: input.tenantId, userId: input.userId })
      : null;
  return { available, owner };
}

/**
 * Joins the session to the project it names, inside the admitting
 * transaction: an existing session keeps its own project, and a new one is
 * linked only to an active project the human owns, held until the commit.
 */
export async function admitProject(
  tx: StorageTransaction,
  port: SessionAdmissionProjectPort,
  input: ProjectAdmissionInput,
  prepared: PreparedProjectAdmission
): Promise<{ ok: true; projectId: string | null } | { ok: false }> {
  const requested = input.requestedProjectId;
  if (!prepared.available) return requested ? { ok: false } : { ok: true, projectId: null };
  const prior = (
    await tx.query('SELECT project_id FROM project_sessions WHERE tenant_id=? AND session_id=?', [
      input.tenantId,
      input.sessionId
    ])
  ).rows[0];
  const priorId = typeof prior?.['project_id'] === 'string' ? prior['project_id'] : null;
  if (!requested) return { ok: true, projectId: priorId };
  if (!input.newSession)
    return priorId === requested ? { ok: true, projectId: priorId } : { ok: false };
  if (!input.userId || !prepared.owner) return { ok: false };
  const actor = { tenantId: input.tenantId, userId: input.userId };
  try {
    await tx.guard([
      ...prepared.owner.guards,
      port.projectGuard(actor, prepared.owner, requested, { writable: true })
    ]);
  } catch (error) {
    if (isExpectationFailure(error)) return { ok: false };
    throw error;
  }
  if (priorId === null)
    await tx.query(
      'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
      [input.sessionId, input.tenantId, requested, input.userId, await tx.now()]
    );
  return { ok: true, projectId: requested };
}
