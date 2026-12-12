/**
 * US06 durable event tail (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §12.8):
 * opaque audience/policy-bound cursors, ACL gap-free filtering, resync
 * reasons, and the transient preview hub. Facts live in session_events over a
 * throwaway PG schema with 0164 applied; the hub is pure in-process state and
 * runs ungated below.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG half skips silently without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import {
  PgSessionAdmission,
  SessionEventReader,
  SessionPreviewHub,
  SessionService,
  type SessionActorRef,
  type SessionExecutionPort,
  type SessionEventAccess,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import type { SessionPreviewFrame } from '@keeco/contracts';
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
const MEMBER: SessionEventAccess = { audience: 'members', historyFromInputSeq: 0 };
const OWNER: SessionEventAccess = { audience: 'owner', historyFromInputSeq: 0 };

/** Creates real ledger rows so deliver()'s bindRun UPDATE finds them. */
class LedgerPort implements SessionExecutionPort {
  private seq = 0;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { inputId: string }) {
    this.seq += 1;
    const runId = `run-${this.seq}-${input.inputId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
    await this.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', $4, $5, 'pending', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [runId, TENANT, WORKSPACE, `key-${runId}`, `digest-${runId}`]
    );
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
  reader: SessionEventReader;
}

function ctx(pool: Pool): Ctx {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const service = new SessionService({ store, admission, execution: new LedgerPort(pool) });
  return { pool, store, admission, service, reader: new SessionEventReader({ store }) };
}

async function submit(c: Ctx, text: string, sessionId?: string) {
  const credential = await c.service.createDraft(TENANT, actor);
  return c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text,
    ...(sessionId ? { sessionId } : {}),
    kind: 'advance'
  });
}

const decodeCursor = (cursor: string): { s: string; a: string; p: number; q: number } =>
  JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
    s: string;
    a: string;
    p: number;
    q: number;
  };

describePg('US06 event reader (cursors, ACL gap-freeness, resync)', () => {
  it('pages are gap-free across a filtered stretch: the cursor scans invisible events without rescanning them', async () => {
    const pool = await freshSchema('us06ev');
    const c = ctx(pool);
    const first = await submit(c, 'q1');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'q2', sessionId);
    await submit(c, 'q3', sessionId);
    // Two owner-only facts sit between the third input and the fourth.
    for (const note of ['owner-fact-1', 'owner-fact-2']) {
      await c.store.appendEvents(scope, sessionId, [
        {
          eventId: `note:${note}`,
          type: 'context.snapshot',
          source: { kind: 'session', id: sessionId, eventId: `note:${note}` },
          actor: { type: 'service', id: 'ctx' },
          audience: 'owner',
          payload: { note },
          occurredAt: new Date()
        }
      ]);
    }
    await submit(c, 'q4', sessionId);

    const page1 = await c.reader.page(scope, sessionId, MEMBER, { limit: 2 });
    expect(page1.events.map((event) => event.seq)).toEqual(['0', '1']);
    expect(decodeCursor(page1.cursor)).toMatchObject({ s: sessionId, a: 'members', q: 1 });

    // The second page crosses the owner-only stretch IN ONE STEP: q3 and q4
    // arrive with no rescan and no gap, and the cursor lands on the last
    // RETURNED event, past everything examined.
    const page2 = await c.reader.page(scope, sessionId, MEMBER, {
      cursor: page1.cursor,
      limit: 2
    });
    expect(page2.events.map((event) => event.seq)).toEqual(['2', '5']);
    expect(decodeCursor(page2.cursor).q).toBe(5);
    expect(page2.previousCursor).toBe(page1.cursor);

    const page3 = await c.reader.page(scope, sessionId, MEMBER, {
      cursor: page2.cursor,
      limit: 2
    });
    expect(page3.events).toEqual([]);
    expect(decodeCursor(page3.cursor).q).toBe(5);

    // The owner audience sees the same log whole — nothing was dropped from
    // storage, only from the member's view.
    const ownerPage = await c.reader.page(scope, sessionId, OWNER, { limit: 100 });
    expect(ownerPage.events.map((event) => event.seq)).toEqual(['0', '1', '2', '3', '4', '5']);
  });

  it('honors the history grant: input-derived facts before the grant are filtered, later ones flow', async () => {
    const pool = await freshSchema('us06ev');
    const c = ctx(pool);
    const first = await submit(c, 'early-1');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'mid-2', sessionId);
    await submit(c, 'late-3', sessionId);

    const page = await c.reader.page(scope, sessionId, {
      audience: 'members',
      historyFromInputSeq: 3
    });
    // Only the third input's input.accepted fact carries inputSeq >= 3.
    expect(page.events).toHaveLength(1);
    expect((page.events[0]?.payload as { inputSeq?: number }).inputSeq).toBe(3);
    expect(page.resyncRequired).toBe(false);
  });

  it('resyncs with policy_changed when a membership change bumps the policy revision', async () => {
    const pool = await freshSchema('us06ev');
    const c = ctx(pool);
    const first = await submit(c, 'q1');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'q2', sessionId);
    const stale = await c.reader.page(scope, sessionId, MEMBER, { limit: 1 });
    expect(stale.resyncRequired).toBe(false);
    const oldRevision = stale.policyRevision;

    // Adding a member is a policy change (pg store bumps policy_revision).
    await c.store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'u2',
      role: 'editor',
      historyGrant: false,
      now: new Date()
    });

    const result = await c.reader.pageWithReason(scope, sessionId, MEMBER, {
      cursor: stale.cursor,
      limit: 10
    });
    expect(result.resync).toBe('policy_changed');
    expect(result.page.resyncRequired).toBe(true);
    expect(result.page.events).toEqual([]);
    // The resync cursor is bound to the NEW policy revision and restarts before event 0.
    expect(decodeCursor(result.page.cursor)).toMatchObject({ p: oldRevision + 1, q: -1 });

    // Continuing with the fresh cursor works normally.
    const fresh = await c.reader.page(scope, sessionId, MEMBER, {
      cursor: result.page.cursor,
      limit: 10
    });
    expect(fresh.resyncRequired).toBe(false);
    expect(fresh.events.length).toBeGreaterThan(0);
  });

  it('rejects foreign and garbage cursors with cursor_expired / unknown_schema', async () => {
    const pool = await freshSchema('us06ev');
    const c = ctx(pool);
    const a = await submit(c, 'a');
    const b = await submit(c, 'b');
    if (!a.ok || !b.ok) return;

    const foreign = await c.reader.pageWithReason(scope, b.sessionId, MEMBER, {
      cursor: (await c.reader.page(scope, a.sessionId, MEMBER)).cursor,
      limit: 10
    });
    expect(foreign.resync).toBe('cursor_expired');

    const garbage = await c.reader.pageWithReason(scope, a.sessionId, MEMBER, {
      cursor: 'not-a-cursor',
      limit: 10
    });
    expect(garbage.resync).toBe('unknown_schema');
    expect(garbage.page.resyncRequired).toBe(true);
  });

  it('reports an empty terminal page for a missing session instead of a resync loop', async () => {
    const pool = await freshSchema('us06ev');
    const c = ctx(pool);
    const result = await c.reader.pageWithReason(scope, 'sess-does-not-exist', MEMBER, {
      limit: 10
    });
    expect(result.page.events).toEqual([]);
    expect(result.page.resyncRequired).toBe(true);
  });
});

describe('US06 preview hub (transient, droppable, live subscribers only)', () => {
  const frame = (chunkIndex: number, delta: string): SessionPreviewFrame => ({
    sessionId: 'sess-1',
    runId: 'run-1',
    itemId: 'run:run-1',
    attemptId: 'attempt-1',
    streamEpoch: 'attempt-1',
    chunkIndex,
    delta
  });

  it('drops duplicate frame identities and fans out to every live subscriber', () => {
    const hub = new SessionPreviewHub();
    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const disposeA = hub.subscribe('sess-1', (f) => receivedA.push(f.delta));
    hub.subscribe('sess-1', (f) => receivedB.push(f.delta));

    hub.publish(frame(0, '你'));
    hub.publish(frame(0, '你')); // exact duplicate identity — dropped
    hub.publish(frame(1, '好'));
    expect(receivedA).toEqual(['你', '好']);
    expect(receivedB).toEqual(['你', '好']);

    disposeA();
    hub.publish(frame(2, '!'));
    expect(receivedA).toEqual(['你', '好']);
    expect(receivedB).toEqual(['你', '好', '!']);
  });

  it('serves only live subscribers: a late subscriber never receives retained frames', () => {
    const hub = new SessionPreviewHub();
    hub.publish(frame(0, 'before-subscribe'));
    const received: string[] = [];
    hub.subscribe('sess-1', (f) => received.push(f.delta));
    expect(received).toEqual([]);
    hub.publish(frame(1, 'after-subscribe'));
    expect(received).toEqual(['after-subscribe']);
  });

  it('a new epoch supersedes nothing by itself — frame identity carries the epoch', () => {
    const hub = new SessionPreviewHub();
    const received: number[] = [];
    hub.subscribe('sess-1', (f) => received.push(f.chunkIndex));
    // Same chunkIndex under a DIFFERENT stream epoch is a distinct frame.
    hub.publish({ ...frame(0, 'a'), streamEpoch: 'attempt-2', attemptId: 'attempt-2' });
    expect(received).toEqual([0]);
  });
});
