/**
 * F01: the production session-persistence backend on REAL PostgreSQL.
 * WRITTEN, NOT RUN — the unified verification phase executes these
 * against `.local/test-database.yaml` (skips silently without it, the repo
 * convention for *.pg.test.ts).
 *
 * What this proves, at the durable rows rather than in-process maps:
 * - F01.1 — the durable roundtrip AND the completion condition's core: a
 *   SECOND backend instance over the same database (a new process after a
 *   full exit) recovers the stored history through the public contract.
 * - F01.2 — ownership reuses the F02/F03 holding rights: a run-bound
 *   session's append/flush re-verify mapping parity against the handle's
 *   immutable captured fence, so a takeover, release, or dead lease kills the
 *   OLD holder's Session writes (SessionOwnershipLostError) exactly when it
 *   killed its Run writes — no second independent owner system.
 * - F01.4 — the create crash window: an empty stored row (a creator that
 *   crashed before its first event) is ADOPTED by the current live mapping
 *   fence instead of dead-locking on SessionAlreadyExistsError; a close that
 *   never materialized removes its own row.
 * - Cross-publication / cross-tenant recovery refuses with explicit errors;
 *   the stored event vocabulary is validated fail-closed on read.
 * - The plugin's live-event durability bridge: `session/event` buffers the
 *   post-publication suffix and `session/flush` commits it through the
 *   fence-verified handle.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  PgRunLedgerPort,
  SqlSessionPersistence,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
// P05: the persistence backend consumes the LOCAL session contracts now
// (@keeco/harness/runtime/session); this suite switches with it.
import { SessionId, SessionSeq, SESSION_FORMAT_VERSION } from '@keeco/harness/runtime/session';
import type { Session, SessionEvent, SessionHeader } from '@keeco/harness/runtime/session';
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError
} from '@keeco/harness/runtime/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const schema = `f01sess_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

const OWN = {
  tenantId: 'tenant-f01',
  conversationId: 'conv-f01',
  publicationId: 'sha256:' + 'a'.repeat(64),
  generationId: 'gen-f01',
  createdAt: new Date().toISOString()
};
const OTHER_PUBLICATION = 'sha256:' + 'b'.repeat(64);
const TIME_BASE = 1_800_000_000_000;

/** A minimal dsh-sealing service over the PG store (submissions stay pending). */
function makeService(store: PgRunStore): AgentRunService {
  return new AgentRunService({
    store,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'f01-reply', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'f01-test',
    scope: { tenantId: 'tenant-f01', workspaceId: 'ws-f01' },
    workerId: 'w-f01',
    leaseTtlMs: 60_000,
    defaultExecutionKind: () => 'harness'
  });
}

const headerOf = (id: string): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: SessionId(id),
  createdAt: TIME_BASE,
  isSeeded: false
});

const turnStart = (seq: number): SessionEvent => ({
  type: 'turn/start',
  seq: SessionSeq(seq),
  time: TIME_BASE + seq,
  data: { turn: seq }
});

const turnEnd = (seq: number): SessionEvent => ({
  type: 'turn/end',
  seq: SessionSeq(seq),
  time: TIME_BASE + seq,
  data: { turn: seq - 1, reason: { kind: 'completed' } }
});

describe.skipIf(!existsSync(configPath))('F01 session persistence (PostgreSQL)', () => {
  let pool: Pool;
  let store: PgRunStore;
  let ledger: PgRunLedgerPort;
  const contexts: Context[] = [];

  const sessionLogs = () =>
    ({ engine: postgresEngine(pool, { detached: true }), ownership: 'mapping-lease' }) as const;

  /** One backend instance = one process's view of the same durable rows. */
  const backend = (): SqlSessionPersistence => {
    const ctx = new Context();
    contexts.push(ctx);
    const instance = new SqlSessionPersistence(ctx, sessionLogs());
    return instance;
  };

  /** Submit a pending dsh-sealed run and return its ids. */
  const submitDsh = async (key: string): Promise<{ runId: string; sessionId: string }> => {
    const submitted = await makeService(store).submit({
      prompt: `f01 ${key}`,
      idempotencyKey: key
    });
    if (submitted.outcome !== 'created') throw new Error(`f01: submit ${key} failed`);
    return { runId: submitted.run.id, sessionId: `sess-f01-${key}` };
  };

  /** Claim the run (mints the mapping fence — the F02/F03 holding right). */
  const claim = (runId: string, sessionId: string) =>
    ledger.claimQueuedRun({ ...OWN, runId, runtimeSessionId: sessionId }, { leaseMs: 30_000 });

  /**
   * The stored row's CURRENT fence. SessionHandle no longer exposes its
   * captured fence (P05 keeps it internal so a stale process can never read
   * the new holder's); the row is the durable observable of handle binding.
   */
  const rowFenceOf = async (sessionId: string): Promise<string | null> => {
    const row = await pool.query<{ writer_fence: string }>(
      'SELECT writer_fence FROM agent_session_logs WHERE runtime_session_id = $1',
      [sessionId]
    );
    return row.rows[0]?.writer_fence ?? null;
  };

  beforeAll(async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrateTestSchema(pool, schema);
    store = new PgRunStore(pool);
    ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
  });

  afterAll(async () => {
    await dropTestSchema(pool, schema).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose().catch(() => undefined);
  });

  beforeEach(async () => {
    // The pool targets this suite's freshly migrated, private schema. Include
    // dependent projections as migrations add new run-linked tables.
    await pool.query(
      `TRUNCATE workflow_runtime_waits, workflow_effect_resolutions, agent_executions, agent_execution_plugin_pins, agent_runs, agent_tasks,
       agent_calls, agent_attempts, agent_checkpoints, agent_run_events, agent_outbox,
       agent_session_mappings, agent_call_correlations, agent_run_inputs, agent_import_records,
       agent_working_checkpoints, agent_session_logs, agent_session_events CASCADE`
    );
  });

  it('replays an append whose commit acknowledgement was lost, but rejects altered events and an old fence', async () => {
    const { runId, sessionId } = await submitDsh('lost-append-ack');
    const owner = await claim(runId, sessionId);
    if (!owner.claimed) throw new Error('writer claim failed');
    const service = backend();
    const handle = await service.create(headerOf(sessionId));
    const append = service.appendUnderFence.bind(service);
    vi.spyOn(service, 'appendUnderFence').mockImplementationOnce(async (...args) => {
      await append(...args);
      throw Object.assign(new Error('commit acknowledgement lost'), { code: 'ECONNRESET' });
    });
    await expect(handle.append([turnStart(0)])).rejects.toThrow('acknowledgement lost');
    await handle.append([turnStart(0), turnEnd(1)]);
    expect((await handle.read()).events).toEqual([turnStart(0), turnEnd(1)]);
    await expect(handle.append([{ ...turnStart(0), time: TIME_BASE + 99 }])).rejects.toThrow(
      'session_append_replay_conflict'
    );
    await ledger.releaseWriter({ runId, runtimeSessionId: sessionId, writerFence: owner.fence });
    const next = await ledger.claimWriter({ ...OWN, runId, runtimeSessionId: sessionId });
    expect(next.claimed).toBe(true);
    expect(next.fence).not.toBe(owner.fence);
    await expect(handle.append([turnStart(0)])).rejects.toBeInstanceOf(SessionOwnershipLostError);
    expect((await handle.read()).events).toHaveLength(2);
    await handle.close();
  });

  it('retains events arriving while a committed flush acknowledgement is pending', async () => {
    const { runId, sessionId } = await submitDsh('flush-tail-ack');
    await claim(runId, sessionId);
    const ctx = new Context();
    contexts.push(ctx);
    const fiber = ctx.plugin(createSessionPersistencePlugin(sessionLogs()));
    await fiber;
    const service = ctx.get('sessionPersistence') as SqlSessionPersistence;
    const handle = await service.create(headerOf(sessionId));
    const session = { id: SessionId(sessionId) } as Session;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notify!: () => void;
    const committed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const append = service.appendUnderFence.bind(service);
    vi.spyOn(service, 'appendUnderFence').mockImplementationOnce(async (...args) => {
      const result = await append(...args);
      notify();
      await gate;
      return result;
    });
    ctx.emit('session/event', session, turnStart(0));
    const flushing = ctx.parallel('session/flush', session);
    await committed;
    ctx.emit('session/event', session, turnEnd(1));
    let secondFlushed = false;
    const secondFlush = ctx.parallel('session/flush', session).then(() => {
      secondFlushed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondFlushed).toBe(false);
    release();
    await flushing;
    await secondFlush;
    expect((await handle.read()).events).toEqual([turnStart(0), turnEnd(1)]);
    await handle.close();
  });

  it('F01.1: run-bound create/append roundtrip, and a SECOND process recovers the history', async () => {
    const { runId, sessionId } = await submitDsh('roundtrip');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    const first = backend();
    const handle = await first.create(headerOf(sessionId));
    expect(await rowFenceOf(sessionId)).toBe(claimA.fence);
    await handle.append([turnStart(0), turnEnd(1)]);
    const snapshot = await first.stat(SessionId(sessionId));
    expect(snapshot?.eventCount).toBe(2);
    expect(String(snapshot?.revision)).toMatch(/^pg:/);
    // The completion condition's core: a NEW backend over the same database —
    // a different process after a full exit — reads the stored log intact.
    const second = backend();
    const recovered = await second.open(SessionId(sessionId), 'read');
    const read = await recovered.read();
    expect(read.events.map((event) => ({ type: event.type, seq: Number(event.seq) }))).toEqual([
      { type: 'turn/start', seq: 0 },
      { type: 'turn/end', seq: 1 }
    ]);
    await handle.close();
  });

  it('F01.2: takeover kills the old holder Session writes; the new holder rebinds and continues', async () => {
    const { runId, sessionId } = await submitDsh('takeover');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: first claim failed');
    const first = backend();
    const oldHandle = await first.create(headerOf(sessionId));
    await oldHandle.append([turnStart(0)]);
    // The holder releases; the next claimant adopts the running run.
    await ledger.releaseWriter({ runId, runtimeSessionId: sessionId, writerFence: claimA.fence });
    const claimB = await claim(runId, sessionId);
    if (!claimB.claimed) throw new Error('f01: takeover claim failed');
    expect(claimB.fence).not.toBe(claimA.fence);
    // The stale process's still-open handle loses BOTH write paths.
    await expect(oldHandle.append([turnEnd(1)])).rejects.toThrow(SessionOwnershipLostError);
    await expect(oldHandle.flush()).rejects.toThrow(SessionOwnershipLostError);
    // The new holder opens write — the row rebinds to the CURRENT mapping
    // fence — and continues the SAME log (no torn tail, no re-created history).
    const second = backend();
    const newHandle = await second.open(SessionId(sessionId), 'write');
    expect(await rowFenceOf(sessionId)).toBe(claimB.fence);
    await newHandle.append([turnEnd(1)]);
    const read = await (await second.open(SessionId(sessionId), 'read')).read();
    expect(read.events.map((event) => event.type)).toEqual(['turn/start', 'turn/end']);
    const row = await pool.query<{ writer_fence: string; event_count: number }>(
      'SELECT writer_fence, event_count FROM agent_session_logs WHERE runtime_session_id = $1',
      [sessionId]
    );
    expect(row.rows[0]?.writer_fence).toBe(claimB.fence);
    expect(row.rows[0]?.event_count).toBe(2);
    await oldHandle.close();
    await newHandle.close();
  });

  it('F01.2: a run-bound append dies with a dead mapping lease (the Run writer is gone)', async () => {
    const { runId, sessionId } = await submitDsh('deadlease');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    const first = backend();
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    // The lease lapses without a takeover: the mapping row is still THIS
    // fence's, but no live hold backs the write anymore.
    await pool.query(
      `UPDATE agent_session_mappings SET lease_expires_at = now() - interval '1 second'
       WHERE run_id = $1 AND runtime_session_id = $2`,
      [runId, sessionId]
    );
    await expect(handle.append([turnEnd(1)])).rejects.toThrow(SessionOwnershipLostError);
    await expect(handle.flush()).rejects.toThrow(SessionOwnershipLostError);
    await handle.close();
  });

  it('F01.4: the create crash window — an empty stored row adopts under the live mapping fence', async () => {
    const { runId, sessionId } = await submitDsh('crashwindow');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    // Simulate a creator that committed the mapping claim and an empty log
    // row, then died before its first event: stale fence, event_count 0.
    await pool.query(
      `INSERT INTO agent_session_logs
         (runtime_session_id, tenant_id, run_id, publication_id, writer_fence,
          header, inherited_event_count, event_count, revision, lease_expires_at)
       VALUES ($1, $2, $3, $4, 'fence:crashed-creator', $5, 0, 0, 0, NULL)`,
      [sessionId, OWN.tenantId, runId, OWN.publicationId, JSON.stringify(headerOf(sessionId))]
    );
    const first = backend();
    // The CURRENT live holder's create CONVERGES instead of dead-locking.
    const handle = await first.create(headerOf(sessionId));
    expect(await rowFenceOf(sessionId)).toBe(claimA.fence);
    const row = await pool.query<{ writer_fence: string }>(
      'SELECT writer_fence FROM agent_session_logs WHERE runtime_session_id = $1',
      [sessionId]
    );
    expect(row.rows[0]?.writer_fence).toBe(claimA.fence);
    await handle.append([turnStart(0)]);
    await handle.close();
  });

  it('F01.4: a MATERIALIZED log refuses a second create; an unmaterialized close removes its row', async () => {
    const { runId, sessionId } = await submitDsh('exists');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    const first = backend();
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    await handle.close();
    await expect(first.create(headerOf(sessionId))).rejects.toThrow(SessionAlreadyExistsError);
    // The unmaterialized twin: create, close without a single event or flush —
    // "never materialized ⇒ never existed", the id is re-creatable.
    const twin = 'sess-f01-unmaterialized';
    const created = await first.create(headerOf(twin));
    await created.close();
    expect(await first.stat(SessionId(twin))).toBeUndefined();
    const recreated = await first.create(headerOf(twin));
    await recreated.close();
    // A FLUSHED empty session stays stored (durability was confirmed once).
    const flushed = await first.create(headerOf(twin));
    await flushed.flush();
    await flushed.close();
    expect((await first.stat(SessionId(twin)))?.eventCount).toBe(0);
  });

  it('F01.2: cross-publication and cross-tenant recovery refuse explicitly', async () => {
    const { runId, sessionId } = await submitDsh('lineage');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    const first = backend();
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    // The mapping is re-pointed at a FOREIGN publication (a wrong-generation
    // claim of the same session): serving the stored log through it refuses.
    await pool.query(
      'UPDATE agent_session_mappings SET publication_id = $3 WHERE runtime_session_id = $1 AND run_id = $2',
      [sessionId, runId, OTHER_PUBLICATION]
    );
    const second = backend();
    await expect(second.open(SessionId(sessionId), 'write')).rejects.toThrow(
      /cross-publication recovery refused/
    );
    await pool.query(
      'UPDATE agent_session_mappings SET publication_id = $3, tenant_id = $4 WHERE runtime_session_id = $1 AND run_id = $2',
      [sessionId, runId, OWN.publicationId, 'tenant-foreign']
    );
    await expect(second.open(SessionId(sessionId), 'write')).rejects.toThrow(
      /cross-tenant recovery refused/
    );
    await handle.close();
  });

  it('standalone sessions: row-local lease, owned-refusal, steal after expiry', async () => {
    const first = backend();
    const sessionId = 'sess-f01-standalone';
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    // A live row lease (or an in-process write handle) refuses a second owner.
    const second = backend();
    await expect(second.open(SessionId(sessionId), 'write')).rejects.toThrow(
      SessionAlreadyOwnedError
    );
    await expect(first.open(SessionId(sessionId), 'write')).rejects.toThrow(
      SessionAlreadyOwnedError
    );
    // The lease dies: the next open steals under a fresh row-local fence, and
    // the stale handle's append refuses.
    await pool.query(
      "UPDATE agent_session_logs SET lease_expires_at = now() - interval '1 second' WHERE runtime_session_id = $1",
      [sessionId]
    );
    const staleFence = await rowFenceOf(sessionId);
    const stolen = await second.open(SessionId(sessionId), 'write');
    expect(await rowFenceOf(sessionId)).not.toBe(staleFence);
    await expect(handle.append([turnEnd(1)])).rejects.toThrow(SessionOwnershipLostError);
    await stolen.append([turnEnd(1)]);
    await handle.close();
    await stolen.close();
  });

  it('contiguity is enforced and the stored vocabulary validates fail-closed', async () => {
    const { runId, sessionId } = await submitDsh('contiguity');
    const claimA = await claim(runId, sessionId);
    if (!claimA.claimed) throw new Error('f01: claim failed');
    const first = backend();
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    // A gap in the batch refuses — no torn tail is ever stored.
    await expect(handle.append([turnEnd(2)])).rejects.toThrow();
    // An unknown REQUIRED event type in a stored row refuses reconstruction.
    await pool.query(
      `UPDATE agent_session_events
       SET event = jsonb_set(event::jsonb, '{type}', '"bogus/future-type"')::json
       WHERE runtime_session_id = $1 AND seq = 0`,
      [sessionId]
    );
    const reader = await first.open(SessionId(sessionId), 'read');
    await expect(reader.read()).rejects.toThrow(SessionFormatUnsupportedError);
    await handle.close();
  });

  it('read-only handles refuse writes; missing sessions refuse opens', async () => {
    const first = backend();
    const sessionId = 'sess-f01-readonly';
    const handle = await first.create(headerOf(sessionId));
    await handle.append([turnStart(0)]);
    await handle.close();
    const reader = await first.open(SessionId(sessionId), 'read');
    await expect(reader.append([turnEnd(1)])).rejects.toThrow(SessionReadOnlyError);
    await expect(first.open(SessionId('sess-f01-never'), 'read')).rejects.toThrow(
      SessionPersistenceNotFoundError
    );
  });

  it('the plugin bridges live events: session/event buffers, session/flush commits under the fence', async () => {
    const ctx = new Context();
    contexts.push(ctx);
    const fiber = ctx.plugin(createSessionPersistencePlugin(sessionLogs()));
    await fiber;
    const service = ctx.get('sessionPersistence') as SqlSessionPersistence;
    expect(service).toBeDefined();
    const sessionId = 'sess-f01-plugin';
    const handle = await service.create(headerOf(sessionId));
    // The live session object only needs an id for the bridge contract; the
    // events are the post-publication suffix the loop does NOT append itself.
    // The Events declaration types the carrier as the full Session, while the
    // plugin's listener reads only `session.id` (its buffering key) — drive the
    // bridge with that minimal carrier.
    const session = { id: SessionId(sessionId) } as unknown as Session;
    ctx.emit('session/event', session, turnStart(0));
    ctx.emit('session/event', session, turnEnd(1));
    // Nothing is durable before the barrier.
    expect((await service.stat(SessionId(sessionId)))?.eventCount ?? 0).toBe(0);
    await ctx.parallel('session/flush', session);
    expect((await service.stat(SessionId(sessionId)))?.eventCount).toBe(2);
    // A second process reads exactly the committed suffix.
    const other = backend();
    const read = await (await other.open(SessionId(sessionId), 'read')).read();
    expect(read.events.map((event) => event.type)).toEqual(['turn/start', 'turn/end']);
    await handle.close();
  });
});
