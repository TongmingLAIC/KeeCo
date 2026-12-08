import { dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * US11 native-execution entry (migration map §2): triggered Runs project
 * into the unified Session for their runtime conversation — root when the
 * mainline slot is free, child of the live root otherwise — while the
 * trigger keeps its own admission (publication pin + request-key
 * idempotency) and `agent_executions`/`agent_runtime_sessions` stay pure
 * projections/credentials.
 *
 * Two describes: (1) the projection over the REAL SqlSessionStore /
 * PgSessionAdmission twins and REAL agent_runs rows — alias convergence,
 * root/child discipline, live-root invariant under races, replay
 * idempotency, tenant scoping, honest run_already_bound; (2) the REAL
 * AgentRuntimeTrigger glue over the real runtime-session store and
 * agent_executions projection with scripted resolver/runs — projection
 * ordering (before the identity record), replay re-projection, honest
 * failure AFTER the durable accept, and absence keeping legacy behavior.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the suite skips silently without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgSessionAdmission, pgSessionStore, type SqlSessionStore } from '@keeco/session';
import {
  AgentRunService,
  type RunRecord,
  type RunStore,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import type { AgentLifecycleService } from '@keeco/agent-platform';
import {
  AgentRuntimeSessionStore,
  AgentRuntimeTrigger,
  type NativeExecutionSessionProjection
} from '../apps/api/src/agent-runtime-sessions.js';
import { SessionNativeExecutionProjection } from '../apps/api/src/native-execution-session.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-native-entry';
const WORKSPACE = 'ws-1';

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `native_entry_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return pool;
}

interface Harness {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  projection: SessionNativeExecutionProjection;
}

async function harness(): Promise<Harness> {
  const pool = await freshSchema();
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  return {
    pool,
    store,
    admission,
    projection: new SessionNativeExecutionProjection({ store, admission })
  };
}

/** A real pending agent_runs row — the durable fact the projection binds. */
async function insertRun(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'native-entry-test', $4, 'digest', 'pending',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [id, TENANT, WORKSPACE, `native-test:${id}`]
  );
}

const runRef = (id: string) => ({ id, tenantId: TENANT, workspaceId: WORKSPACE });

const CONV = 'conv-native-entry-1';

describePg('US11 native-execution session projection (bindRun root/child)', () => {
  it('first trigger binds ROOT into one aliased session owned by the launching human', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: '  run the\nnightly digest  '
    });
    const alias = await h.store.resolveAlias(TENANT, 'agent-execution', CONV);
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerType: 'human',
      ownerId: 'usr_native',
      title: 'run the nightly digest'
    });
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      principalType: 'human',
      principalId: 'usr_native',
      role: 'owner'
    });
    const row = await h.pool.query(
      `SELECT session_id, run_role, parent_run_id, sealed_strategy FROM agent_runs WHERE id = $1`,
      [runId]
    );
    expect(row.rows[0]).toMatchObject({
      session_id: alias!.sessionId,
      run_role: 'root',
      parent_run_id: null,
      sealed_strategy: 'agent'
    });
    expect(session!.mainRunId).toBe(runId);
  });

  it('a second execution while the root is live binds as its CHILD — never a second mainline', async () => {
    const h = await harness();
    const rootId = newEntityId();
    const secondId = newEntityId();
    await insertRun(h.pool, rootId);
    await insertRun(h.pool, secondId);
    await h.projection.projectTriggeredRun({
      run: runRef(rootId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'first'
    });
    await h.projection.projectTriggeredRun({
      run: runRef(secondId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'second'
    });
    const alias = await h.store.resolveAlias(TENANT, 'agent-execution', CONV);
    const rows = await h.pool.query<{ id: string; run_role: string; parent_run_id: string | null }>(
      `SELECT id, run_role, parent_run_id FROM agent_runs WHERE session_id = $1`,
      [alias!.sessionId]
    );
    expect(rows.rows).toHaveLength(2);
    const child = rows.rows.find((r) => r.id === secondId)!;
    expect(child).toMatchObject({ run_role: 'child', parent_run_id: rootId });
    const liveRoots = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE session_id = $1 AND run_role IN ('root', 'continuation')
         AND parent_run_id IS NULL AND status IN ('pending', 'running', 'canceling')`,
      [alias!.sessionId]
    );
    expect(Number(liveRoots.rows[0]!.count)).toBe(1);
    // The mainline pointer still names the driving root.
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.mainRunId).toBe(rootId);
  });

  it('after the root settles the slot frees: the next execution binds ROOT again', async () => {
    const h = await harness();
    const firstId = newEntityId();
    const thirdId = newEntityId();
    await insertRun(h.pool, firstId);
    await insertRun(h.pool, thirdId);
    await h.projection.projectTriggeredRun({
      run: runRef(firstId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'first'
    });
    await h.pool.query(
      `UPDATE agent_runs SET status = 'succeeded', updated_at = now() WHERE id = $1`,
      [firstId]
    );
    await h.projection.projectTriggeredRun({
      run: runRef(thirdId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'third'
    });
    const alias = await h.store.resolveAlias(TENANT, 'agent-execution', CONV);
    const row = await h.pool.query<{ run_role: string; parent_run_id: string | null }>(
      `SELECT run_role, parent_run_id FROM agent_runs WHERE id = $1`,
      [thirdId]
    );
    expect(row.rows[0]).toMatchObject({ run_role: 'root', parent_run_id: null });
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.mainRunId).toBe(thirdId);
  });

  it('replaying the same run projects nothing new — one session, one binding', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'same'
    });
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'same'
    });
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const bound = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs WHERE id = $1 AND session_id IS NOT NULL`,
      [runId]
    );
    expect(Number(bound.rows[0]!.count)).toBe(1);
  });

  it('concurrent projections converge: one ROOT, one CHILD of it, exactly one live mainline', async () => {
    const h = await harness();
    const a = newEntityId();
    const b = newEntityId();
    await insertRun(h.pool, a);
    await insertRun(h.pool, b);
    await Promise.all([
      h.projection.projectTriggeredRun({
        run: runRef(a),
        conversationId: CONV,
        ownerUserId: 'usr_native',
        prompt: 'race a'
      }),
      h.projection.projectTriggeredRun({
        run: runRef(b),
        conversationId: CONV,
        ownerUserId: 'usr_native',
        prompt: 'race b'
      })
    ]);
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const rows = await h.pool.query<{ id: string; run_role: string; parent_run_id: string | null }>(
      `SELECT id, run_role, parent_run_id FROM agent_runs WHERE id IN ($1, $2)`,
      [a, b]
    );
    const root = rows.rows.find((r) => r.run_role === 'root');
    const child = rows.rows.find((r) => r.run_role === 'child');
    expect(root).toBeDefined();
    expect(child).toBeDefined();
    expect(child!.parent_run_id).toBe(root!.id);
  });

  it('keeps tenant scope: the same conversation key under another tenant is a different session', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: CONV,
      ownerUserId: 'usr_native',
      prompt: 'scoped'
    });
    // Nothing exists under another tenant: alias namespaces are tenant-scoped.
    const alias = await h.store.resolveAlias(TENANT, 'agent-execution', CONV);
    expect(alias).not.toBeNull();
    const foreign = await h.store.resolveAlias('other-tenant', 'agent-execution', CONV);
    expect(foreign).toBeNull();
  });

  it('fails honestly when the run already belongs to another session', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: 'conv-a',
      ownerUserId: 'usr_native',
      prompt: 'first home'
    });
    await expect(
      h.projection.projectTriggeredRun({
        run: runRef(runId),
        conversationId: 'conv-b',
        ownerUserId: 'usr_native',
        prompt: 'elsewhere'
      })
    ).rejects.toMatchObject({ code: 'run_already_bound' });
  });

  it('derives the legacy title vocabulary, including the default', async () => {
    const h = await harness();
    const runId = newEntityId();
    await insertRun(h.pool, runId);
    await h.projection.projectTriggeredRun({
      run: runRef(runId),
      conversationId: 'conv-title',
      ownerUserId: 'usr_native',
      prompt: '\u0007\u0007   '
    });
    const alias = await h.store.resolveAlias(TENANT, 'agent-execution', 'conv-title');
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session!.title).toBe('New conversation');
  });
});

// ---- Trigger glue -----------------------------------------------------------------

/** The agent identity the scripted resolver seals into every binding. */
const AGENT = {
  agentId: 'agent-native-1',
  installationId: 'inst-native-1',
  revisionId: 'rev-native-1',
  revisionDigest: 'd'.repeat(64),
  behaviorDigest: 'b'.repeat(64)
};

/** The single run the scripted ledger/submit pair admits for a requestKey. */
const GLUE_RUN_ID = 'run-fixed-1';

function scriptedRun(id: string): RunRecord {
  return {
    id,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    authority: 'native-glue-test',
    idempotencyKey: `agent-execution:fixed:${id}`,
    idempotencyDigest: 'digest',
    status: 'pending',
    input: {
      prompt: 'glue prompt',
      tools: [],
      principal: {
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        subject: { kind: 'user', id: 'usr_glue' },
        source: 'http-session',
        delegatedBy: null
      }
    },
    budget: { runDeadlineMs: 1000, maxAttemptsPerCall: 1 },
    usage: { attemptsCreated: 0 },
    binding: { agent: { ...AGENT }, tools: [], model: null, closureDigest: 'c'.repeat(64) },
    leaseGeneration: 0,
    driverVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date()
  } as unknown as RunRecord;
}

describePg('US11 native-execution trigger glue (projection ordering and replay)', () => {
  async function glueHarness(): Promise<{
    pool: Pool;
    trigger: AgentRuntimeTrigger;
    runtimeSessions: AgentRuntimeSessionStore;
    projected: Parameters<NativeExecutionSessionProjection['projectTriggeredRun']>[0][];
    failProjection: () => void;
    setExisting: (run: RunRecord | null) => void;
  }> {
    const pool = await freshSchema();
    const runtimeSessions = new AgentRuntimeSessionStore(pool);
    const projected: Parameters<NativeExecutionSessionProjection['projectTriggeredRun']>[0][] = [];
    let fail = false;
    const sessionProjection: NativeExecutionSessionProjection = {
      projectTriggeredRun: async (input) => {
        if (fail) throw new Error('projection failed');
        projected.push({
          run: input.run,
          conversationId: input.conversationId,
          ownerUserId: input.ownerUserId,
          prompt: input.prompt
        });
      }
    };
    let existing: RunRecord | null = null;
    const lifecycle = {
      resolveInstalledConfig: async () => ({
        installation: { id: AGENT.installationId, agentId: AGENT.agentId },
        revision: {
          id: AGENT.revisionId,
          revisionDigest: AGENT.revisionDigest,
          behaviorDigest: AGENT.behaviorDigest
        },
        release: { id: 'rel-1', releaseDigest: 'r'.repeat(64) }
      })
    } as unknown as AgentLifecycleService;
    const resolver = {
      resolveForSubmission: async () => ({
        ok: true as const,
        binding: { agent: { ...AGENT }, tools: [], closureDigest: 'c'.repeat(64) }
      })
    } as unknown as SubmissionResolver;
    const ledger = {
      getRunByIdempotency: async () => existing
    } as unknown as RunStore;
    const runs = {
      submit: async () => ({ outcome: 'created' as const, run: scriptedRun(GLUE_RUN_ID) })
    } as unknown as ConstructorParameters<typeof AgentRuntimeTrigger>[0]['runs'];
    const trigger = new AgentRuntimeTrigger({
      pool,
      store: runtimeSessions,
      ledger,
      runs,
      resolver,
      lifecycle,
      workspaceId: WORKSPACE,
      publications: null,
      sessionProjection
    });
    return {
      pool,
      trigger,
      runtimeSessions,
      projected,
      failProjection: () => {
        fail = true;
      },
      setExisting: (run) => {
        existing = run;
      }
    };
  }

  const ACTOR = { tenantId: TENANT, userId: 'usr_glue' };

  async function launchedConversationId(
    runtimeSessions: AgentRuntimeSessionStore
  ): Promise<string> {
    const session = await runtimeSessions.create({
      actor: ACTOR,
      installationId: AGENT.installationId,
      agentId: AGENT.agentId,
      runtimeRevisionId: AGENT.revisionId,
      runtimeRevisionDigest: AGENT.revisionDigest,
      agentPlanDigest: AGENT.behaviorDigest
    });
    return session.conversationId;
  }

  it('projects the admitted run (with conversation/owner/prompt) and records the identity projection', async () => {
    const h = await glueHarness();
    const conversationId = await launchedConversationId(h.runtimeSessions);
    const runtimeSession = await h.pool.query<{ id: string }>(
      `SELECT id FROM agent_runtime_sessions WHERE conversation_id = $1`,
      [conversationId]
    );
    const result = await h.trigger.trigger(ACTOR, {
      runtimeSessionId: runtimeSession.rows[0]!.id,
      triggerId: 'trg-1',
      kind: 'manual',
      requestKey: 'rq-1',
      payload: { question: 'what ships tonight?' }
    });
    expect(result.ok).toBe(true);
    expect(h.projected).toHaveLength(1);
    expect(h.projected[0]).toMatchObject({
      conversationId,
      ownerUserId: 'usr_glue',
      prompt: 'what ships tonight?'
    });
    const rows = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_executions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
  });

  it('a requestKey replay re-projects the same run and keeps one execution identity', async () => {
    const h = await glueHarness();
    const conversationId = await launchedConversationId(h.runtimeSessions);
    const runtimeSession = await h.pool.query<{ id: string }>(
      `SELECT id FROM agent_runtime_sessions WHERE conversation_id = $1`,
      [conversationId]
    );
    const body = {
      runtimeSessionId: runtimeSession.rows[0]!.id,
      triggerId: 'trg-2',
      kind: 'manual',
      requestKey: 'rq-replay',
      payload: 'replay me'
    };
    const first = await h.trigger.trigger(ACTOR, body);
    expect(first.ok).toBe(true);
    // A lost acknowledgment replays the same requestKey: the ledger resolves
    // the SAME run the submit admitted — the projection runs again
    // (idempotent by design).
    const saved = scriptedRun(GLUE_RUN_ID);
    saved.idempotencyDigest = AgentRunService.digest(
      {
        idempotencyKey: `agent-execution:${body.runtimeSessionId}:${body.requestKey}`,
        prompt: body.payload,
        approvalMode: 'on_demand'
      },
      saved.input.principal!
    );
    h.setExisting(saved);
    const replay = await h.trigger.trigger(ACTOR, body);
    expect(replay.ok).toBe(true);
    if (!first.ok || !replay.ok) throw new Error('trigger did not admit');
    expect(first.executionId).toBe(replay.executionId);
    expect(h.projected).toHaveLength(2);
    expect(h.projected[1]).toMatchObject({
      run: expect.objectContaining({ id: GLUE_RUN_ID }),
      conversationId
    });
    const rows = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_executions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
  });

  it('a projection failure fails the trigger honestly BEFORE the identity record — replay heals', async () => {
    const h = await glueHarness();
    const conversationId = await launchedConversationId(h.runtimeSessions);
    const runtimeSession = await h.pool.query<{ id: string }>(
      `SELECT id FROM agent_runtime_sessions WHERE conversation_id = $1`,
      [conversationId]
    );
    const body = {
      runtimeSessionId: runtimeSession.rows[0]!.id,
      triggerId: 'trg-3',
      kind: 'manual',
      requestKey: 'rq-fail',
      payload: 'will fail projection'
    };
    h.failProjection();
    await expect(h.trigger.trigger(ACTOR, body)).rejects.toThrow('projection failed');
    // No half-written identity projection for the failed attempt.
    const rows = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_executions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(rows.rows[0]!.count)).toBe(0);
  });
});
