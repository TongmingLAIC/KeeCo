/**
 * US11 channel entry (全入口收敛) over the unified session ledger — the PG
 * twin of tests/channel-conversations.test.ts plus the ledger-driven run
 * launcher that replaced the collaboration outer-run driver. One throwaway
 * schema per file with all migrations applied; the starter goes through the
 * REAL SqlSessionStore/PgSessionAdmission/SessionService with a scripted
 * ledger port that writes REAL agent_runs rows under the session-input
 * idempotency key (the seam production fills with the model-bound submit),
 * so the launcher's projections read the exact rows it will read in
 * production.
 *
 * Covers: alias find-or-create convergence (advisory-lock serialization),
 * deterministic-token replay/drift, queued-then-run outcome projection,
 * tenant/workspace-scope defense, terminal outcome vocabulary,
 * drive-loop dedupe + exactly-once completion + close abort, and the
 * honest degradation contract.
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
import { newEntityId } from '@keeco/ids';
import { ChannelError } from '@keeco/channels';
import type { RunCompletion, RunOutcome } from '@keeco/channels';
import {
  PgSessionAdmission,
  SessionService,
  type SessionExecutionPort,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { SessionChannelConversationStarter } from '../apps/api/src/channel-conversations.js';
import { SessionChannelRunLauncher } from '../apps/api/src/channel-launcher.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-channel';
const WORKSPACE = 'ws-1';
const SCOPE = { tenantId: TENANT, workspaceId: WORKSPACE };

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_channel_${randomBytes(8).toString('hex')}`;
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

const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * Scripted ledger port: fills the ONE seam production fills differently —
 * preflight returns no binding and submitRun writes a REAL pending
 * agent_runs row keyed `session-input:{inputId}` (idempotent on the unique
 * key). Everything else in the path is the production code.
 */
class PgLedgerPort implements SessionExecutionPort {
  constructor(
    private readonly pool: Pool,
    private readonly scope: { tenantId: string; workspaceId: string }
  ) {}

  async preflight() {
    return { ok: true as const };
  }

  async submitRun(input: {
    idempotencyKey: string;
    inputId: string;
    prompt: string;
  }): Promise<
    { outcome: 'created' | 'duplicate'; runId: string } | { outcome: 'refused'; reason: string }
  > {
    const runId = newEntityId();
    try {
      await this.pool.query(
        `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                                 idempotency_digest, status, input, budget, usage,
                                 lease_generation, barrier, driver_state, created_at, updated_at)
         VALUES ($1, $2, $3, 'channel-entry-test', $4, $5, 'pending',
                 $6::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
        [
          runId,
          this.scope.tenantId,
          this.scope.workspaceId,
          input.idempotencyKey,
          digestOf(input.prompt),
          JSON.stringify({ prompt: input.prompt, tools: [] })
        ]
      );
      return { outcome: 'created', runId };
    } catch {
      // Unique violation on (tenant, workspace, key): the same input's run
      // already landed — converge on it like the real ledger does.
      const existing = await this.pool.query<{ id: string }>(
        `SELECT id FROM agent_runs
         WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
        [this.scope.tenantId, this.scope.workspaceId, input.idempotencyKey]
      );
      const found = existing.rows[0]?.id;
      if (!found) return { outcome: 'refused', reason: 'ledger_write_failed' };
      return { outcome: 'duplicate', runId: found };
    }
  }

  async cancelRun(tenantId: string, runId: string) {
    const updated = await this.pool.query(
      `UPDATE agent_runs SET status = 'canceled', updated_at = now()
       WHERE id = $1 AND tenant_id = $2`,
      [runId, tenantId]
    );
    return (updated.rowCount ?? 0) === 1;
  }

  async runStatus(tenantId: string, runId: string) {
    const row = await this.pool.query<{ status: string }>(
      `SELECT status FROM agent_runs WHERE id = $1 AND tenant_id = $2`,
      [runId, tenantId]
    );
    const status = row.rows[0]?.status;
    return status === undefined ? null : { status };
  }
}

interface Harness {
  pool: Pool;
  starter: SessionChannelConversationStarter;
  launcher: SessionChannelRunLauncher;
  store: SqlSessionStore;
}

async function harness(): Promise<Harness> {
  const pool = await freshSchema();
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const sessions = new SessionService({
    store,
    admission,
    execution: new PgLedgerPort(pool, SCOPE)
  });
  return {
    pool,
    starter: new SessionChannelConversationStarter({ sessions, store, scope: SCOPE }),
    launcher: new SessionChannelRunLauncher({ pool, scope: SCOPE }),
    store
  };
}

const CHANNEL_EVENT = {
  actor: { tenantId: TENANT, userId: 'usr_channel' },
  commandId: 'channel-event-pg-1',
  requestKey: 'channel-event-pg-1',
  sessionId: 'channel-session-pg',
  triggerId: 'channel-event-pg-1',
  message: 'hello from the channel entry suite'
};

interface LaunchContext {
  actor: { tenantId: string; userId: string };
  collaborationId: string;
  runId: string;
  provider: 'telegram';
  accountId: string;
  providerConversation: string;
}

function launchOf(conversationId: string): LaunchContext {
  return {
    actor: { tenantId: TENANT, userId: 'usr_channel' },
    collaborationId: CHANNEL_EVENT.sessionId,
    runId: conversationId,
    provider: 'telegram',
    accountId: 'acc-1',
    providerConversation: 'conv-1'
  };
}

/** Terminal transition on the per-message run row, straight in the ledger. */
async function settleRun(
  pool: Pool,
  inputId: string,
  status: 'succeeded' | 'failed' | 'canceled',
  extra: { output?: string; failure?: { code: string; message: string } } = {}
): Promise<void> {
  await pool.query(
    `UPDATE agent_runs SET status = $3, output = $4, failure = $5::jsonb, updated_at = now()
     WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $6`,
    [
      TENANT,
      WORKSPACE,
      status,
      extra.output ?? null,
      extra.failure === undefined ? null : JSON.stringify(extra.failure),
      `session-input:${inputId}`
    ]
  );
}

/** Completion collector: records outcomes, never sends. */
function collector(): { completion: RunCompletion; outcomes: RunOutcome[] } {
  const outcomes: RunOutcome[] = [];
  return {
    outcomes,
    completion: {
      runFinished: async (_request, outcome) => {
        outcomes.push(outcome);
      }
    }
  };
}

describePg('US11 channel entry over the unified session ledger', () => {
  it('concurrent webhooks converge on ONE session; both inputs land, exactly one live mainline', async () => {
    const h = await harness();
    const [a, b] = await Promise.all([
      h.starter.startConversation({ ...CHANNEL_EVENT }),
      h.starter.startConversation({
        ...CHANNEL_EVENT,
        commandId: 'channel-event-pg-race',
        requestKey: 'channel-event-pg-race',
        triggerId: 'channel-event-pg-race',
        message: 'race turn'
      })
    ]);
    expect(a.sessionId).toBe(CHANNEL_EVENT.sessionId);
    expect(b.sessionId).toBe(CHANNEL_EVENT.sessionId);
    const alias = await h.store.resolveAlias(TENANT, 'channel', CHANNEL_EVENT.sessionId);
    expect(alias).not.toBeNull();
    const sessions = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM sessions WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(sessions.rows[0]!.count)).toBe(1);
    const members = await h.store.listMemberships({ tenantId: TENANT }, alias!.sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ principalType: 'human', principalId: 'usr_channel' });
    expect(a.conversationId).not.toBe(b.conversationId);
    const inputs = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM session_inputs WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(inputs.rows[0]!.count)).toBe(2);
    // However the race interleaves — both scheduled with one re-queued at
    // deliver, or the second queued at accept — the F03 invariant holds:
    // every landed run sits under its own session-input key (no duplicates),
    // and exactly ONE live mainline run exists for the session.
    const runs = await h.pool.query<{ idempotency_key: string }>(
      `SELECT idempotency_key FROM agent_runs WHERE tenant_id = $1`,
      [TENANT]
    );
    const keys = runs.rows.map((r) => r.idempotency_key);
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(keys.length).toBeLessThanOrEqual(2);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect([`session-input:${a.conversationId}`, `session-input:${b.conversationId}`]).toContain(
        key
      );
    }
    const liveRoots = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = $1 AND run_role IN ('root', 'continuation')
         AND parent_run_id IS NULL AND status IN ('pending', 'running', 'canceling')`,
      [TENANT]
    );
    expect(Number(liveRoots.rows[0]!.count)).toBe(1);
  });

  it('replays the deterministic token exactly and refuses a drifted body', async () => {
    const h = await harness();
    const first = await h.starter.startConversation({ ...CHANNEL_EVENT });
    const replay = await h.starter.startConversation({ ...CHANNEL_EVENT });
    expect(replay.created).toBe(false);
    expect(replay.conversationId).toBe(first.conversationId);
    const runs = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_runs WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(runs.rows[0]!.count)).toBe(1);
    await expect(
      h.starter.startConversation({ ...CHANNEL_EVENT, message: 'drifted body' })
    ).rejects.toMatchObject({ code: 'channel_invalid' });
  });

  it('projects the outcome vocabulary straight from the ledger', async () => {
    const h = await harness();
    const admitted = await h.starter.startConversation({ ...CHANNEL_EVENT });
    const inputId = admitted.conversationId;
    // Pending run: honest unresolved state.
    await expect(h.launcher.outcome(launchOf(inputId))).resolves.toMatchObject({
      state: 'pending'
    });
    // Succeeded with an answer.
    await settleRun(h.pool, inputId, 'succeeded', { output: 'the final reply' });
    await expect(h.launcher.outcome(launchOf(inputId))).resolves.toMatchObject({
      state: 'succeeded',
      answer: 'the final reply',
      failureCode: ''
    });
    // Root settled → the next message schedules its OWN run.
    const failed = await h.starter.startConversation({
      ...CHANNEL_EVENT,
      commandId: 'channel-event-pg-fail',
      requestKey: 'channel-event-pg-fail',
      triggerId: 'channel-event-pg-fail',
      message: 'will fail'
    });
    await settleRun(h.pool, failed.conversationId, 'failed', {
      failure: { code: 'model_error', message: 'boom' }
    });
    await expect(h.launcher.outcome(launchOf(failed.conversationId))).resolves.toMatchObject({
      state: 'failed',
      answer: '',
      failureCode: 'model_error'
    });
    const cancelled = await h.starter.startConversation({
      ...CHANNEL_EVENT,
      commandId: 'channel-event-pg-cancel',
      requestKey: 'channel-event-pg-cancel',
      triggerId: 'channel-event-pg-cancel',
      message: 'will cancel'
    });
    await settleRun(h.pool, cancelled.conversationId, 'canceled');
    await expect(h.launcher.outcome(launchOf(cancelled.conversationId))).resolves.toMatchObject({
      state: 'cancelled'
    });
  });

  it('a queued input projects as still driving; its later run projects terminal', async () => {
    const h = await harness();
    const first = await h.starter.startConversation({ ...CHANNEL_EVENT });
    // Live root busy → the second message queues (no run row yet).
    const queued = await h.starter.startConversation({
      ...CHANNEL_EVENT,
      commandId: 'channel-event-pg-q',
      requestKey: 'channel-event-pg-q',
      triggerId: 'channel-event-pg-q',
      message: 'second turn while busy'
    });
    await expect(h.launcher.outcome(launchOf(queued.conversationId))).resolves.toMatchObject({
      state: 'queued'
    });
    // The scheduler's claim lands the run under the SAME key; the launcher
    // needs no in-process state to see it.
    await settleRun(h.pool, first.conversationId, 'succeeded', { output: 'done' });
    await h.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, output, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'channel-entry-test', $4, 'claimed', 'succeeded', 'queued turn reply',
               '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [newEntityId(), TENANT, WORKSPACE, `session-input:${queued.conversationId}`]
    );
    await h.pool.query(
      `UPDATE session_inputs SET status = 'attached' WHERE id = $1 AND tenant_id = $2`,
      [queued.conversationId, TENANT]
    );
    await expect(h.launcher.outcome(launchOf(queued.conversationId))).resolves.toMatchObject({
      state: 'succeeded',
      answer: 'queued turn reply'
    });
  });

  it('a withdrawn input resolves silently; an unknown input refuses so the route retries', async () => {
    const h = await harness();
    const admitted = await h.starter.startConversation({ ...CHANNEL_EVENT });
    await h.pool.query(
      `UPDATE session_inputs SET status = 'withdrawn' WHERE id = $1 AND tenant_id = $2`,
      [admitted.conversationId, TENANT]
    );
    await expect(h.launcher.outcome(launchOf(admitted.conversationId))).resolves.toMatchObject({
      state: 'cancelled',
      answer: '',
      failureCode: ''
    });
    await expect(h.launcher.outcome(launchOf('input-that-never-was'))).rejects.toBeInstanceOf(
      ChannelError
    );
  });

  it('defends the tenant/workspace scope: foreign rows never project, foreign actors never launch', async () => {
    const h = await harness();
    const admitted = await h.starter.startConversation({ ...CHANNEL_EVENT });
    // Same idempotency key under ANOTHER tenant+workspace: invisible here.
    await h.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, output, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, 'other-tenant', 'other-ws', 'foreign', $2, 'foreign', 'succeeded',
               'leaked answer', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 'null'::jsonb,
               'null'::jsonb, now(), now())`,
      [newEntityId(), `session-input:${admitted.conversationId}`]
    );
    await expect(h.launcher.outcome(launchOf(admitted.conversationId))).resolves.toMatchObject({
      state: 'pending'
    });
    const { completion } = collector();
    await expect(
      h.launcher.launch(
        { ...launchOf(admitted.conversationId), actor: { tenantId: 'other-tenant', userId: 'x' } },
        completion
      )
    ).rejects.toMatchObject({ code: 'channel_unavailable' });
  });

  it('launch drives to exactly one completion; duplicates and settled runs are no-ops', async () => {
    const h = await harness();
    const admitted = await h.starter.startConversation({ ...CHANNEL_EVENT });
    const { completion, outcomes } = collector();
    await h.launcher.launch(launchOf(admitted.conversationId), completion);
    // Nothing terminal yet: the drive loop is converging, no completion fired.
    expect(outcomes).toHaveLength(0);
    await settleRun(h.pool, admitted.conversationId, 'succeeded', { output: 'driven reply' });
    // A duplicate launch while the first drive holds the input: silent no-op.
    await h.launcher.launch(launchOf(admitted.conversationId), completion);
    await new Promise((resolve) => setImmediate(resolve));
    // Wait for the in-process drive loop to observe the terminal row.
    for (let i = 0; i < 100 && outcomes.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ state: 'succeeded', answer: 'driven reply' });
    // After settlement a fresh launch is a settled no-op — still one completion.
    await h.launcher.launch(launchOf(admitted.conversationId), completion);
    await new Promise((resolve) => setImmediate(resolve));
    expect(outcomes).toHaveLength(1);
    await h.launcher.close();
  });

  it('close aborts the drive loop: no completion fires for a never-settling run', async () => {
    const h = await harness();
    const admitted = await h.starter.startConversation({ ...CHANNEL_EVENT });
    const { completion, outcomes } = collector();
    await h.launcher.launch(launchOf(admitted.conversationId), completion);
    await h.launcher.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outcomes).toHaveLength(0);
  });
});
