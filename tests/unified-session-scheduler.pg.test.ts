/**
 * US04 (docs/runtime/HARNESS-EXECUTION-CONTRACTS.md): the session convergence lane
 * end-to-end against a throwaway schema with 0164 applied — the scheduler
 * scan, the advance pass and the run projection all driven by REAL agent_runs
 * rows. The in-memory twin is tests/unified-session-scheduler.test.ts.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the suite skips silently without .local/test-database.yaml.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import {
  SessionAdvance,
  SessionScheduler,
  type RunFacts,
  type SteerDeliveryPort
} from '@keeco/execution-plane';
import {
  PgSessionAdmission,
  SessionService,
  type SessionActorRef,
  type SessionExecutionPort,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

/** Minimal agent_runs ledger row (schema from 0002 + later ALTERs). */
async function insertRun(
  pool: Pool,
  runId: string,
  status: string,
  tenantId = 'tenant-a',
  workspaceId = 'ws-1'
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'test', $4, $5, $6, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, tenantId, workspaceId, `key-${runId}`, `digest-${runId}`, status]
  );
}

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};
const digestOf = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Production-shaped run facts port: the ledger row plus its binding role. */
function runFactsPort(pool: Pool): {
  getRun(tenantId: string, runId: string): Promise<RunFacts | null>;
} {
  return {
    getRun: async (tenantId, runId) => {
      const result = await pool.query<{
        status: string;
        execution_kind: string | null;
        run_role: string | null;
        output: string | null;
        failure: { code: string; message: string } | null;
      }>(
        `SELECT status, execution_kind, run_role, output, failure FROM agent_runs
         WHERE id = $1 AND tenant_id = $2`,
        [runId, tenantId]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        runId,
        status: row.status,
        executionKind: row.execution_kind,
        runRole: row.run_role ?? 'unbound',
        output: row.output,
        failure: row.failure ?? null
      };
    }
  };
}

/** Scripted port that lands REAL ledger rows (pending = live, PG-faithful). */
class PgScriptedPort implements SessionExecutionPort {
  private seq = 0;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: {
    inputId: string;
    actor: SessionActorRef;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }) {
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    this.seq += 1;
    const runId = `run-${this.seq}-${input.inputId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
    await insertRun(this.pool, runId, 'pending');
    return { outcome: 'created' as const, runId };
  }
  async cancelRun() {
    return true;
  }
}

interface Ctx {
  pool: Pool;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  service: SessionService;
  scheduler: SessionScheduler;
  steerResults: Map<string, 'delivered' | 'delivery_refused'>;
}

function ctx(pool: Pool, steerEnabled = true): Ctx {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const service = new SessionService({ store, admission, execution: new PgScriptedPort(pool) });
  const steerResults = new Map<string, 'delivered' | 'delivery_refused'>();
  const steer: SteerDeliveryPort | undefined = steerEnabled
    ? { deliver: async (input) => steerResults.get(input.runId) ?? 'delivery_refused' }
    : undefined;
  const scheduler = new SessionScheduler({
    admission,
    advance: new SessionAdvance({
      service,
      admission,
      store,
      runs: runFactsPort(pool),
      ...(steer ? { steer } : {}),
      requeueGraceMs: 0
    }),
    onError: (sessionId, error) => {
      throw new Error(`advance failed for ${sessionId}: ${String(error)}`);
    }
  });
  return { pool, store, admission, service, scheduler, steerResults };
}

async function startSession(c: Ctx): Promise<string> {
  const credential = await c.service.createDraft(TENANT, actor);
  const result = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`submit failed: ${result.code}`);
  return result.sessionId;
}

const settle = (pool: Pool, runId: string, status: string, output?: string): Promise<unknown> =>
  pool.query(`UPDATE agent_runs SET status = $2, output = COALESCE($3, output) WHERE id = $1`, [
    runId,
    status,
    output ?? null
  ]);

describePg('SessionScheduler (US04 PG twin: scan → advance → project)', () => {
  it('projects a settled mainline once, walks the full evidence chain', async () => {
    const pool = await freshSchema('session_sched');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const session = await c.store.getSession(scope, sessionId);
    const run1 = session?.mainRunId ?? '';
    await settle(pool, run1, 'succeeded', 'done');
    const first = await c.scheduler.pump();
    expect(first.projected).toBe(1);
    const inputs = await c.admission.listInputs(scope, sessionId);
    expect(inputs.find((i) => i.inputSeq === 1)?.status).toBe('processed');
    const events = await c.store.listEvents(scope, sessionId, { afterSeq: -1 });
    expect(events.events.filter((e) => e.type === 'run.settled')).toHaveLength(1);
    // Idempotent: the second pass projects nothing new.
    const second = await c.scheduler.pump();
    expect(second.projected).toBe(0);
    const eventsAfter = await c.store.listEvents(scope, sessionId, { afterSeq: -1 });
    expect(eventsAfter.events.filter((e) => e.type === 'run.settled')).toHaveLength(1);
  });

  it('resumes the queue as a continuation once the mainline settles', async () => {
    const pool = await freshSchema('session_sched');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const credential = await c.service.createDraft(TENANT, actor);
    const queued = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: credential.submissionToken,
      text: 'follow-up',
      sessionId,
      kind: 'advance'
    });
    expect(queued.ok && queued.disposition).toBe('queued');
    if (!queued.ok) return;
    const session = await c.store.getSession(scope, sessionId);
    await settle(pool, session?.mainRunId ?? '', 'succeeded', 'done');
    const pass = await c.scheduler.pump();
    expect(pass.resumed).toBe(1);
    const after = await c.store.getSession(scope, sessionId);
    expect(after?.mainRunId).toBeTruthy();
    expect(after?.mainRunId).not.toBe(session?.mainRunId);
    const recovered = await c.admission.getInput(scope, sessionId, queued.inputId);
    expect(recovered?.status).toBe('runtime_received');
    expect(recovered?.claim).toMatchObject({ claimedByRun: after?.mainRunId });
    // The continuation holds the live slot: a third input queues again.
    const third = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: (await c.service.createDraft(TENANT, actor)).submissionToken,
      text: 'third',
      sessionId,
      kind: 'advance'
    });
    expect(third.ok && third.disposition).toBe('queued');
  });

  it('delivers steer onto a live bridged run and converges it on settle', async () => {
    const pool = await freshSchema('session_sched');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const session = await c.store.getSession(scope, sessionId);
    const run1 = session?.mainRunId ?? '';
    c.steerResults.set(run1, 'delivered');
    const credential = await c.service.createDraft(TENANT, actor);
    const steer = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: credential.submissionToken,
      text: 'go left',
      sessionId,
      kind: 'steer',
      targetRunId: run1
    });
    expect(steer.ok && steer.disposition).toBe('steer_pending');
    const delivered = await c.scheduler.pump();
    expect(delivered.steersDelivered).toBe(1);
    const inputs = await c.admission.listInputs(scope, sessionId);
    const steerInput = inputs.find((i) => i.kind === 'steer');
    expect(steerInput?.status).toBe('runtime_received');
    expect(steerInput?.claim).toMatchObject({ adoptedByRun: run1 });
    // Settle the target: the adopted steer completes with the run (the
    // settlement accounts for every input it adopted), and the settled run
    // projects exactly once.
    await settle(pool, run1, 'succeeded', 'done');
    await c.scheduler.pump();
    const finalInput = await c.admission.getInput(scope, sessionId, steerInput?.id ?? '');
    expect(finalInput?.status).toBe('processed');
  });

  it('re-queues a crashed scheduled delivery (R05: durable accept, dead deliver)', async () => {
    const pool = await freshSchema('session_sched');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const session = await c.store.getSession(scope, sessionId);
    await settle(pool, session?.mainRunId ?? '', 'succeeded');
    // The durable accept survived; the delivery process died before submit.
    const credential = await c.service.createDraft(TENANT, actor);
    const accepted = await c.admission.accept({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      actor,
      submissionToken: credential.submissionToken,
      payloadDigest: digestOf({ token: credential.submissionToken, content: 'lost' }),
      sessionId,
      kind: 'advance',
      content: 'lost delivery',
      attachmentVersionIds: [],
      now: new Date(Date.now() - 60_000)
    });
    expect(accepted.outcome).toBe('accepted');
    if (accepted.outcome !== 'accepted') return;
    const pass = await c.scheduler.pump();
    expect(pass.resumed).toBe(1);
    const recovered = await c.admission.getInput(scope, sessionId, accepted.inputId);
    expect(recovered?.status).toBe('runtime_received');
    const after = await c.store.getSession(scope, sessionId);
    expect(after?.mainRunId).toBeTruthy();
  });
});
