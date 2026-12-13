/**
 * US04 delivery-effect semantics (docs/runtime/HARNESS-EXECUTION-CONTRACTS.md):
 * refused and deferred deliveries leave honest evidence — never fabricated
 * completions and never lost inputs — and projections stay idempotent across
 * replays and restarts. PG twin over a throwaway schema with 0164 applied;
 * behavior twins live in tests/unified-session-scheduler*.test.ts.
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

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

async function insertRun(pool: Pool, runId: string, status: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'test', $4, $5, $6, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, TENANT, WORKSPACE, `key-${runId}`, `digest-${runId}`, status]
  );
}

/** One-shot scriptable refusal/deferral on top of real ledger rows. */
class ScriptablePort implements SessionExecutionPort {
  private seq = 0;
  nextOutcome: 'refused' | 'deferred' | null = null;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { inputId: string; kind: 'advance' | 'steer' | 'queue' | 'context' }) {
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    if (this.nextOutcome) {
      const scripted = this.nextOutcome;
      this.nextOutcome = null;
      if (scripted === 'refused') {
        return { outcome: 'refused' as const, reason: 'ledger_refused_budget' };
      }
      return { outcome: 'deferred' as const, reason: 'delivery_seam_not_ready' };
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
  port: ScriptablePort;
  store: SqlSessionStore;
  admission: PgSessionAdmission;
  service: SessionService;
  scheduler: SessionScheduler;
  steerResults: Map<string, 'delivered' | 'delivery_refused'>;
}

function ctx(pool: Pool): Ctx {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const port = new ScriptablePort(pool);
  const service = new SessionService({ store, admission, execution: port });
  const steerResults = new Map<string, 'delivered' | 'delivery_refused'>();
  const steer: SteerDeliveryPort = {
    deliver: async (input) => steerResults.get(input.runId) ?? 'delivery_refused'
  };
  const scheduler = new SessionScheduler({
    admission,
    advance: new SessionAdvance({
      service,
      admission,
      store,
      steer,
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
  return { pool, port, store, admission, service, scheduler, steerResults };
}

async function submit(
  c: Ctx,
  body: {
    text: string;
    sessionId?: string;
    kind: 'advance' | 'steer';
    targetRunId?: string;
  }
) {
  const credential = await c.service.createDraft(TENANT, actor);
  return c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text: body.text,
    ...(body.sessionId ? { sessionId: body.sessionId } : {}),
    kind: body.kind,
    ...(body.targetRunId ? { targetRunId: body.targetRunId } : {})
  });
}

const eventsOf = (c: Ctx, sessionId: string) =>
  c.store.listEvents(scope, sessionId, { afterSeq: -1 }).then((r) => r.events);

describePg('US04 delivery effects (refused/deferred honesty, idempotent projection)', () => {
  it('a refused delivery rejects exactly that input; the session stays usable', async () => {
    const pool = await freshSchema('session_fx');
    const c = ctx(pool);
    c.port.nextOutcome = 'refused';
    const first = await submit(c, { text: 'start', kind: 'advance' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const rejected = await c.admission.getInput(scope, sessionId, first.inputId);
    expect(rejected?.status).toBe('rejected');
    expect(rejected?.blockedReason).toBe('ledger_refused_budget');
    expect((await eventsOf(c, sessionId)).map((e) => e.type)).toContain('input.rejected');
    // No run was bound: the session has no mainline to falsely point at.
    expect((await c.store.getSession(scope, sessionId))?.mainRunId).toBeNull();
    // The refusal poisoned nothing: a fresh token delivers for real.
    const retry = await submit(c, { text: 'retry', sessionId, kind: 'advance' });
    expect(retry.ok).toBe(true);
    const after = await c.store.getSession(scope, sessionId);
    expect(after?.mainRunId).toBeTruthy();
    const retryInput = retry.ok
      ? await c.admission.getInput(scope, sessionId, retry.inputId)
      : null;
    expect(retryInput?.status).toBe('runtime_received');
  });

  it('a deferred steer queues on target settlement and retains honest idempotent evidence', async () => {
    const pool = await freshSchema('session_fx');
    const c = ctx(pool);
    const first = await submit(c, { text: 'start', kind: 'advance' });
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const run1 = (await c.store.getSession(scope, sessionId))?.mainRunId ?? '';
    const steer = await submit(c, { text: 'go left', sessionId, kind: 'steer', targetRunId: run1 });
    expect(steer.ok && steer.disposition).toBe('steer_pending');
    expect((await eventsOf(c, sessionId)).map((e) => e.type)).toContain('input.delivery_deferred');
    let steerInput = (await c.admission.listInputs(scope, sessionId)).find(
      (i) => i.kind === 'steer'
    );
    expect(steerInput?.status).toBe('accepted');
    expect(steerInput?.claim).toBeNull();
    // Pumps with a refusing delivery seam change nothing (no fabrication).
    await c.scheduler.pump();
    await c.scheduler.pump();
    steerInput = (await c.admission.listInputs(scope, sessionId)).find((i) => i.kind === 'steer');
    expect(steerInput?.status).toBe('accepted');
    // Pause dispatch to inspect the durable queue between settlement and
    // the next run. The failed target cannot claim an unadopted steer.
    await pool.query('UPDATE sessions SET dispatch_paused=true WHERE id=$1', [sessionId]);
    await pool.query(
      `UPDATE agent_runs SET status = 'failed',
         failure = '{"code":"model_error","message":"boom"}'::jsonb WHERE id = $1`,
      [run1]
    );
    await c.scheduler.pump();
    const finalInputs = await c.admission.listInputs(scope, sessionId);
    expect(finalInputs.find((i) => i.id === steerInput!.id)).toMatchObject({
      status: 'queued',
      kind: 'queue',
      targetRunId: null,
      claim: null,
      blockedReason: 'target_settled_queued'
    });
    expect(finalInputs.find((i) => i.inputSeq === 1)?.status).toBe('failed');
    const finalEvents = await eventsOf(c, sessionId);
    expect(finalEvents.filter((e) => e.type === 'input.rejected')).toHaveLength(0);
    expect(finalEvents.filter((e) => e.type === 'input.queued')).toHaveLength(1);
    expect(finalEvents.filter((e) => e.type === 'run.settled')).toHaveLength(1);
    await ctx(pool).scheduler.pump();
    const replayed = await eventsOf(c, sessionId);
    expect(replayed.filter((e) => e.type === 'input.queued')).toHaveLength(1);
    expect(replayed.filter((e) => e.type === 'run.settled')).toHaveLength(1);
    await pool.query('UPDATE sessions SET dispatch_paused=false WHERE id=$1', [sessionId]);
    await c.scheduler.pump();
    expect(await c.admission.getInput(scope, sessionId, steerInput!.id)).toMatchObject({
      status: 'runtime_received',
      kind: 'queue'
    });
  });

  it('projection stays idempotent across replays and a full instance restart', async () => {
    const pool = await freshSchema('session_fx');
    const c = ctx(pool);
    const first = await submit(c, { text: 'start', kind: 'advance' });
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const run1 = (await c.store.getSession(scope, sessionId))?.mainRunId ?? '';
    await pool.query(`UPDATE agent_runs SET status = 'succeeded', output = 'done' WHERE id = $1`, [
      run1
    ]);
    await c.scheduler.pump();
    await c.scheduler.pump();
    // Restart: fresh object graph over the same durable facts.
    const restarted = ctx(pool);
    await restarted.scheduler.pump();
    const events = await eventsOf(restarted, sessionId);
    expect(events.filter((e) => e.type === 'run.settled')).toHaveLength(1);
    // The evidence chain is not re-walked or duplicated either.
    expect(new Set(events.map((e) => e.eventId)).size).toBe(events.length);
    const input = (await restarted.admission.listInputs(scope, sessionId)).find(
      (i) => i.inputSeq === 1
    );
    expect(input?.status).toBe('processed');
  });
});
