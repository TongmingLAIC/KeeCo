/**
 * US04 recovery (docs/runtime/HARNESS-EXECUTION-CONTRACTS.md R01/R02/R04/R05):
 * instance-restart durability over a throwaway schema with 0164 applied.
 * "Restart" here = dropping every in-process object (store, admission,
 * service, scheduler, port) and rebuilding them over the same database —
 * all convergence must come from durable facts alone. Real different-PID
 * crash drills run in the US14 verification phase; this is the schema-level
 * twin of those drills.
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
import { SessionAdvance, SessionScheduler, type RunFacts } from '@keeco/execution-plane';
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

async function insertRun(
  pool: Pool,
  runId: string,
  status: string,
  idempotencyKey: string,
  tenantId = TENANT,
  workspaceId = WORKSPACE
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'test', $4, $5, $6, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, tenantId, workspaceId, idempotencyKey, `digest-${runId}`, status]
  );
}

/**
 * Ledger-faithful port: idempotency lives in agent_runs.idempotency_key, so
 * a re-driven input converges onto the SAME run even across "restarts" —
 * exactly what AgentRunService.submit's generation idempotency guarantees.
 */
class LedgerBackedPort implements SessionExecutionPort {
  private seq = 0;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: {
    idempotencyKey: string;
    inputId: string;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }) {
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    const existing = await this.pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE idempotency_key = $1 ORDER BY created_at LIMIT 1`,
      [input.idempotencyKey]
    );
    if (existing.rows[0]) {
      return { outcome: 'duplicate' as const, runId: existing.rows[0].id };
    }
    this.seq += 1;
    const runId = `run-${this.seq}-${input.inputId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
    await insertRun(this.pool, runId, 'pending', input.idempotencyKey);
    return { outcome: 'created' as const, runId };
  }
  async cancelRun() {
    return true;
  }
}

interface Instances {
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  service: SessionService;
  scheduler: SessionScheduler;
}

/** Build a fresh object graph over the same durable schema ("a restart"). */
function buildInstances(pool: Pool): Instances {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const service = new SessionService({ store, admission, execution: new LedgerBackedPort(pool) });
  const scheduler = new SessionScheduler({
    admission,
    advance: new SessionAdvance({
      service,
      admission,
      store,
      runs: {
        getRun: async (tenantId, runId): Promise<RunFacts | null> => {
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
      },
      requeueGraceMs: 0
    }),
    onError: (sessionId, error) => {
      throw new Error(`advance failed for ${sessionId}: ${String(error)}`);
    }
  });
  return { store, admission, service, scheduler };
}

async function startSession(c: Instances): Promise<string> {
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

const countRuns = (pool: Pool): Promise<number> =>
  pool
    .query<{ n: string }>(`SELECT count(*)::text AS n FROM agent_runs`)
    .then((r) => Number(r.rows[0]?.n ?? 0));

describePg('US04 restart durability (R01/R02/R04/R05)', () => {
  it('R01/R02: a restart converges a settled mainline exactly once from durable facts', async () => {
    const pool = await freshSchema('session_recov');
    const first = buildInstances(pool);
    const sessionId = await startSession(first);
    const run1 = (await first.store.getSession(scope, sessionId))?.mainRunId ?? '';
    expect(run1).toBeTruthy();
    // "Process death": drop every instance; only the database remains.
    const restarted = buildInstances(pool);
    await settle(pool, run1, 'succeeded', 'done');
    const pass = await restarted.scheduler.pump();
    expect(pass.projected).toBe(1);
    const inputs = await restarted.admission.listInputs(scope, sessionId);
    expect(inputs.find((i) => i.inputSeq === 1)?.status).toBe('processed');
    const settledEvents = async (c: Instances) =>
      (await c.store.listEvents(scope, sessionId, { afterSeq: -1 })).events.filter(
        (e) => e.type === 'run.settled'
      );
    expect(await settledEvents(restarted)).toHaveLength(1);
    // R02: replays (double pump, another restart) project nothing new.
    await restarted.scheduler.pump();
    const third = buildInstances(pool);
    await third.scheduler.pump();
    expect(await settledEvents(third)).toHaveLength(1);
  });

  it('R04: queue and control facts survive a restart and still converge', async () => {
    const pool = await freshSchema('session_recov');
    const first = buildInstances(pool);
    const sessionId = await startSession(first);
    const run1 = (await first.store.getSession(scope, sessionId))?.mainRunId ?? '';
    const queuedCred = await first.service.createDraft(TENANT, actor);
    const queued = await first.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: queuedCred.submissionToken,
      text: 'after stop',
      sessionId,
      kind: 'advance'
    });
    expect(queued.ok && queued.disposition).toBe('queued');
    const stopped = await first.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-1',
      action: 'stop'
    });
    expect(stopped.ok && stopped.outcome).toBe('stopping');
    // Restart: the control row is durable — replaying the token stays ok.
    const restarted = buildInstances(pool);
    const replay = await restarted.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-1',
      action: 'stop'
    });
    expect(replay.ok).toBe(true);
    // The canceled ledger run is the durable truth: a fresh stop settles.
    await settle(pool, run1, 'canceled');
    const settled = await restarted.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-stop-2',
      action: 'stop'
    });
    expect(settled.ok && settled.outcome).toBe('target_settled');
    // continue re-arms work across the restart: the never-withdrawn queued
    // input is claimed as the next continuation.
    const before = await restarted.store.getSession(scope, sessionId);
    const continued = await restarted.service.control({ tenantId: TENANT }, actor, sessionId, {
      controlToken: 'ctl-continue-1',
      action: 'continue',
      expectedControlRevision: before?.controlRevision
    });
    expect(continued.ok && continued.outcome).toBe('continued');
    const after = await restarted.store.getSession(scope, sessionId);
    expect(after?.stopEpoch).toBe((before?.stopEpoch ?? 0) + 1);
    expect(after?.mainRunId).toBeTruthy();
    expect(after?.mainRunId).not.toBe(run1);
    const recovered = queued.ok
      ? await restarted.admission.getInput(scope, sessionId, queued.inputId)
      : null;
    expect(recovered?.status).toBe('runtime_received');
  });

  it('R05: a crash between durable accept and bind converges onto the SAME run', async () => {
    const pool = await freshSchema('session_recov');
    const first = buildInstances(pool);
    const sessionId = await startSession(first);
    const run1 = (await first.store.getSession(scope, sessionId))?.mainRunId ?? '';
    await settle(pool, run1, 'succeeded', 'done');
    // Crash window: the durable accept committed, the ledger run row was
    // created under the input's idempotency key, but the binding and the
    // input evidence never landed (no session_id on the run row, no claim).
    const credential = await first.service.createDraft(TENANT, actor);
    const accepted = await first.admission.accept({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      actor,
      submissionToken: credential.submissionToken,
      payloadDigest: digestOf({ token: credential.submissionToken, content: 'crash window' }),
      sessionId,
      kind: 'advance',
      content: 'crash window',
      attachmentVersionIds: [],
      now: new Date(Date.now() - 60_000)
    });
    expect(accepted.outcome).toBe('accepted');
    if (accepted.outcome !== 'accepted') return;
    const crashedRunId = 'run-crash-1';
    await insertRun(pool, crashedRunId, 'pending', `session-input:${accepted.inputId}`);
    expect(await countRuns(pool)).toBe(2);
    // Restart: requeue → resume → submitRun hits the idempotency key →
    // duplicate, SAME runId → bound as continuation. No second run appears.
    const restarted = buildInstances(pool);
    const pass = await restarted.scheduler.pump();
    expect(pass.resumed).toBe(1);
    expect(await countRuns(pool)).toBe(2);
    const recovered = await restarted.admission.getInput(scope, sessionId, accepted.inputId);
    expect(recovered?.status).toBe('runtime_received');
    expect(recovered?.claim).toMatchObject({ claimedByRun: crashedRunId });
    const session = await restarted.store.getSession(scope, sessionId);
    expect(session?.mainRunId).toBe(crashedRunId);
  });
});
