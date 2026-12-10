/** Prepared for US14; the same lifecycle drives the memory and real PG twins. */
import { randomBytes } from 'node:crypto';
import { afterEach } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate } from '@keeco/storage';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  PgSessionAdmission,
  SessionDelegation,
  SessionService,
  type SessionActorRef,
  type SessionExecutionPort,
  PgSessionDelegationStore
} from '@keeco/session';

export const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
export const owner: SessionActorRef = { type: 'human', id: 'owner', authorityCeiling: scope };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

export async function fixture(
  pg: boolean,
  principal = 'owner',
  runRole: 'root' | 'child' = 'root',
  migrationThroughVersion?: string
) {
  let clock = new Date('2026-10-01T00:00:00Z');
  const now = () => clock;
  const core = createMemorySessionCore();
  let pool: Pool | null = null;
  if (pg) {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('test database required');
    const schema = `question_lifecycle_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    const database = pool;
    cleanup.push(async () => {
      try {
        await database.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await database.end();
      }
    });
    await migrate(
      pool,
      'migrations',
      schema,
      migrationThroughVersion ? { throughVersion: migrationThroughVersion } : {}
    );
  }
  const store = pool ? new PgSessionDelegationStore(pool) : new InMemorySessionStore(core);
  const admission = pool ? new PgSessionAdmission(pool) : new InMemorySessionAdmission(core);
  const sessionId = newEntityId();
  const sourceRunId = newEntityId();
  const statuses = new Map<string, string>();
  await store.createSession({
    sessionId,
    ...scope,
    ownerType: 'human',
    ownerId: owner.id,
    title: '',
    now: now()
  });
  if (principal !== owner.id)
    await store.addMembership({
      sessionId,
      tenantId: scope.tenantId,
      principalType: 'human',
      principalId: principal,
      role: 'editor',
      historyGrant: true,
      now: now()
    });
  async function ledgerRun(runId: string, status: string, principalId: string) {
    statuses.set(runId, status);
    if (pool)
      await pool.query(
        `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
        status, input, budget, usage, lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1,$2,$3,'test',$1,$1,$4,$5::jsonb,'{}','{}',1,'null','null',now(),now())`,
        [
          runId,
          scope.tenantId,
          scope.workspaceId,
          status,
          JSON.stringify({ principal: { subject: { kind: 'user', id: principalId } } })
        ]
      );
  }
  async function setStatus(runId: string, status: string) {
    statuses.set(runId, status);
    if (pool) await pool.query('UPDATE agent_runs SET status=$2 WHERE id=$1', [runId, status]);
    else core.runs.observe(runId, status);
  }
  await ledgerRun(sourceRunId, 'running', principal);
  await store.bindRun(
    scope,
    {
      sessionId,
      runId: sourceRunId,
      runRole,
      ...(runRole === 'child' ? { parentRunId: newEntityId() } : {}),
      stopEpoch: 0
    },
    now()
  );
  await setStatus(sourceRunId, 'running');
  if (runRole === 'root') await store.setMainRun(scope, sessionId, sourceRunId);
  const submitted: Parameters<SessionExecutionPort['submitRun']>[0][] = [];
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async (input) => {
      submitted.push(input);
      const runId = newEntityId();
      await ledgerRun(
        runId,
        'pending',
        (input.actor.authorityCeiling as { onBehalfOf?: { userId?: string } })?.onBehalfOf
          ?.userId ?? input.actor.id
      );
      return { outcome: 'created', runId };
    },
    cancelRun: async (_tenant, runId) => {
      await setStatus(runId, 'canceled');
      return true;
    },
    runStatus: async (_tenant, runId) =>
      statuses.has(runId)
        ? { status: statuses.get(runId)!, sessionId, sourceInputSeq: 1, principalId: principal }
        : null
  };
  const sessions = new SessionService({ store, admission, execution, now });
  const questions = () =>
    new SessionDelegation({ store, delegations: store, sessions, execution, now });
  const asker = { ...owner, id: principal };
  await questions().ask(scope, asker, sessionId, {
    questionId: 'q',
    question: '包含附录吗？',
    options: ['包含', '不包含'],
    askedByRun: sourceRunId,
    blocking: 'run'
  });
  async function send(text: string) {
    const credential = await sessions.createDraft(scope.tenantId, owner);
    return sessions.submit(scope, owner, {
      submissionToken: credential.submissionToken,
      sessionId,
      kind: 'advance',
      text
    });
  }
  return {
    pool,
    core,
    execution,
    ledgerRun,
    store,
    admission,
    sessions,
    questions,
    sourceRunId,
    sessionId,
    submitted,
    send,
    setStatus,
    now,
    advanceClock: (ms = 31_000) => {
      clock = new Date(clock.getTime() + ms);
    }
  };
}
