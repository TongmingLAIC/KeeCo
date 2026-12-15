/**
 * US11 collaboration retirement, slice (a): the session-backed translation
 * layer (`apps/api/src/collaboration-compat.ts`) over the REAL PG twins and
 * the REAL legacy tables. Pins the handle discipline the compat contract
 * rests on: server-minted opaque handles with kind='collaboration' aliases
 * (never a new collaborations row), alias-first resolution with session-by-id
 * fallback, historical rows enriching translated envelopes and standing
 * verbatim (read-only) when unbound, dangling aliases failing closed, tenant
 * isolation, and honest null for unknown handles.
 *
 * Slice (b) foundations: the four primitives the WS translator layer builds
 * on — mintImplicit (deterministic first-turn convergence, still no legacy
 * row), runRecord/runView (ledger projection for translated handles, the
 * observations port for readonly ones), and subscribe (the poll-based event
 * tail with clean detach).
 *
 * Historical compatibility fixture only: these writers ceased to exist at
 * migration 0203. Exercise their pre-retirement schema; the adjacent
 * collaboration-retirement.pg.test.ts verifies the full forward migration,
 * preservation and refusal of new legacy writes on the current schema.
 * PG describes skip without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresTransactionEngine } from '@keeco/storage';
import { pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { MatterService, PgMatterStore } from './helpers/retired-matter/index.js';
import { PgCollaborationResources } from './helpers/retired-execution/index.js';
import { purgePersonalBusinessData } from '../packages/identity/src/personal-space-purge.js';
import { CollaborationCompat } from './helpers/retired-api/collaboration-compat.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-collab-compat';
const WORKSPACE = 'default';
const OWNER = 'usr-compat-owner';

async function freshSchema(throughVersion = '0202'): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `collab_compat_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema, { throughVersion });
  // The current store reads every session column; the legacy schema predates
  // the agent draft targets and import origin, which no legacy row carries.
  await pool.query(`ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS import_origin jsonb,
    ADD COLUMN IF NOT EXISTS authoring_agent_id text,
    ADD COLUMN IF NOT EXISTS authoring_draft_version bigint`);
  // The current purge checks the claim columns 0480 projects from intent facts.
  await pool.query(readFileSync(resolve('migrations/0480_mcp_intent_columns.sql'), 'utf8'));
  return pool;
}

interface Harness {
  pool: Pool;
  store: SqlSessionStore;
  compat: CollaborationCompat;
}

async function harness(throughVersion?: string): Promise<Harness> {
  const pool = await freshSchema(throughVersion);
  const store = pgSessionStore(pool);
  return { pool, store, compat: new CollaborationCompat({ store, pool }) };
}

/** A pre-0164 collaboration row, exactly as the legacy writer left it. */
async function seedCollaboration(
  pool: Pool,
  input: { id: string; kind?: string; purpose?: string; title?: string }
): Promise<void> {
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now(), now())`,
    [
      input.id,
      TENANT,
      WORKSPACE,
      input.kind ?? 'task',
      input.purpose ?? 'conversion',
      input.title ?? 'Historical collaboration'
    ]
  );
}

function hasOwnerMembership(
  members: { principalType: string; principalId: string; role: string }[]
): boolean {
  return members.some(
    (m) => m.principalType === 'human' && m.principalId === OWNER && m.role === 'owner'
  );
}

describePg('US11 collaboration compat — session-backed translation (slice a)', () => {
  it('mints one Session under a server-made opaque handle; no collaborations row is ever written', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Compat-minted conversation'
    });
    // The alias the handle resolves through, with the owner membership the
    // unified surface requires — minted atomically by ensureSessionByAlias.
    const alias = await h.store.resolveAlias(TENANT, 'collaboration', minted.handle);
    expect(alias).not.toBeNull();
    const session = await h.store.getSession({ tenantId: TENANT }, alias!.sessionId);
    expect(session).toMatchObject({
      ownerType: 'human',
      ownerId: OWNER,
      title: 'Compat-minted conversation'
    });
    const members = await h.store.listMemberships({ tenantId: TENANT }, session!.id);
    expect(hasOwnerMembership(members)).toBe(true);
    // The envelope the legacy client keeps addressing: handle + neutral
    // kind/purpose (Session carries no outer-coordination facts).
    expect(minted.envelope).toMatchObject({
      collaborationId: minted.handle,
      sessionId: session!.id,
      kind: 'personal',
      purpose: 'general',
      title: 'Compat-minted conversation'
    });
    const legacyRow = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM collaborations WHERE id = $1`,
      [minted.handle]
    );
    expect(Number(legacyRow.rows[0]!.count)).toBe(0);
  });

  it('resolves historical handles alias-first and enriches the envelope read-only', async () => {
    const h = await harness();
    const handle = 'collab-historical-1';
    await seedCollaboration(h.pool, {
      id: handle,
      kind: 'task',
      purpose: 'automation',
      title: 'Quarterly automation'
    });
    // The 0164 backfill shape: an alias from the historical id to its session.
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'collaboration',
      sourceId: handle,
      ownerType: 'human',
      ownerId: OWNER,
      title: 'Backfilled session',
      now: new Date()
    });
    const resolved = await h.compat.resolve(TENANT, handle);
    expect(resolved).not.toBeNull();
    expect(resolved!.disposition).toBe('translated');
    if (resolved!.disposition !== 'translated') return;
    expect(resolved!.sessionId).toBe(session.id);
    expect(resolved!.historical).toMatchObject({ kind: 'task', purpose: 'automation' });
    const envelope = h.compat.envelope(resolved!);
    // Historical fidelity wins for display fields; the session is the
    // identity authority.
    expect(envelope).toMatchObject({
      collaborationId: handle,
      sessionId: session.id,
      kind: 'task',
      purpose: 'automation',
      title: 'Quarterly automation'
    });
  });

  it('rejects a direct unified session id without a collaboration alias', async () => {
    const h = await harness();
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'channel',
      sourceId: 'chan-1',
      ownerType: 'human',
      ownerId: OWNER,
      title: 'A channel session',
      now: new Date()
    });
    const resolved = await h.compat.resolve(TENANT, session.id);
    expect(resolved).toBeNull();
  });

  it('serves unbound historical rows verbatim and read-only', async () => {
    const h = await harness();
    const handle = 'collab-unbound-1';
    await seedCollaboration(h.pool, { id: handle });
    const resolved = await h.compat.resolve(TENANT, handle);
    expect(resolved).not.toBeNull();
    expect(resolved!.disposition).toBe('readonly');
    if (resolved!.disposition !== 'readonly') return;
    expect(h.compat.envelope(resolved!)).toMatchObject({
      collaborationId: handle,
      sessionId: null,
      kind: 'task',
      purpose: 'conversion',
      title: 'Historical collaboration'
    });
  });

  it('fails closed when a bound historical row lost its alias; honest null for unknown handles', async () => {
    const h = await harness();
    // The creatable integrity wound: a 0166-bound row (session_id set) whose
    // 0164 alias row went missing. Translation must NOT fail open onto the
    // session — the row serves read-only (with its binding still displayed),
    // and a handle with neither row nor session is an honest null.
    const orphaned = 'collab-orphaned-1';
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'collaboration',
      sourceId: orphaned,
      ownerType: 'human',
      ownerId: OWNER,
      title: 'Bound session',
      now: new Date()
    });
    await seedCollaboration(h.pool, { id: orphaned, title: 'Behind the missing alias' });
    await h.pool.query(`UPDATE collaborations SET session_id = $2 WHERE id = $1`, [
      orphaned,
      session.id
    ]);
    await h.pool.query(
      `DELETE FROM session_aliases WHERE source_kind = 'collaboration' AND source_id = $1`,
      [orphaned]
    );
    const fallenBack = await h.compat.resolve(TENANT, orphaned);
    expect(fallenBack?.disposition).toBe('readonly');
    if (fallenBack?.disposition !== 'readonly') return;
    expect(h.compat.envelope(fallenBack).sessionId).toBe(session.id);
    expect(await h.compat.resolve(TENANT, 'never-existed')).toBeNull();
  });

  it('never crosses tenants — alias, session and row lookups are all tenant-scoped', async () => {
    const h = await harness();
    const handle = 'collab-tenant-1';
    await seedCollaboration(h.pool, { id: handle });
    const other = 'tenant-collab-compat-other';
    expect(await h.compat.resolve(other, handle)).toBeNull();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Scoped mint'
    });
    expect(await h.compat.resolve(other, minted.handle)).toBeNull();
  });

  it('projects the session roster onto the legacy participant envelope, and serves readonly rosters verbatim', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Roster translation'
    });
    await h.store.addMembership({
      sessionId: minted.sessionId,
      tenantId: TENANT,
      principalType: 'agent',
      principalId: 'ag-roster',
      role: 'editor',
      historyGrant: false,
      historyFromInputSeq: 1,
      now: new Date()
    });
    const translated = await h.compat.resolve(TENANT, minted.handle);
    expect(translated!.disposition).toBe('translated');
    if (translated!.disposition !== 'translated') return;
    const roster = await h.compat.participants(translated!);
    expect(roster).toHaveLength(2);
    // Owner projects 1:1 with the derived addedBy; editor folds back to the
    // neutral inverse 'contributor'; scope collapses to 'collaboration'.
    expect(
      roster.some((p) => p.principalId === OWNER && p.role === 'owner' && p.addedBy === OWNER)
    ).toBe(true);
    expect(
      roster.some(
        (p) => p.principalId === 'ag-roster' && p.role === 'contributor' && p.status === 'active'
      )
    ).toBe(true);
    for (const participant of roster) {
      expect(participant.collaborationId).toBe(minted.handle);
      expect(participant.scope).toBe('collaboration');
      expect(participant.reason).toBeNull();
    }
    // Readonly rosters come verbatim from the legacy table.
    const legacy = 'collab-readonly-roster';
    await seedCollaboration(h.pool, { id: legacy });
    await h.pool.query(
      `INSERT INTO collaboration_participants
         (id, collaboration_id, principal_type, principal_id, role, participant_scope, status, added_by, created_at, updated_at)
       VALUES ('prt-legacy-1', $1, 'human', 'usr-legacy', 'coordinator', 'task', 'invited', 'usr-admin', now(), now())`,
      [legacy]
    );
    const readonly = await h.compat.resolve(TENANT, legacy);
    expect(readonly!.disposition).toBe('readonly');
    if (readonly!.disposition !== 'readonly') return;
    const legacyRoster = await h.compat.participants(readonly!);
    expect(legacyRoster).toHaveLength(1);
    expect(legacyRoster[0]).toMatchObject({
      participantId: 'prt-legacy-1',
      collaborationId: legacy,
      principalId: 'usr-legacy',
      role: 'coordinator',
      scope: 'task',
      status: 'invited',
      addedBy: 'usr-admin'
    });
  });

  it('projects messages from the session event log and runs from the ledger; writes refuse honestly', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Feed translation'
    });
    const resolved = await h.compat.resolve(TENANT, minted.handle);
    if (resolved!.disposition !== 'translated') throw new Error('expected translated');
    const now = new Date();
    await h.store.appendEvents({ tenantId: TENANT }, minted.sessionId, [
      {
        eventId: 'evt-compat-1',
        type: 'input.accepted',
        source: { kind: 'session', id: minted.sessionId, eventId: 'evt-compat-1' },
        actor: { type: 'human', id: OWNER },
        payload: { excerpt: 'legacy envelope text' },
        occurredAt: now
      },
      {
        eventId: 'evt-compat-2',
        type: 'question.asked',
        source: { kind: 'session', id: minted.sessionId, eventId: 'evt-compat-2' },
        actor: { type: 'agent', id: 'ag-roster' },
        payload: { question: 'approve?' },
        occurredAt: now
      }
    ]);
    const feed = await h.compat.messages(resolved!, { readerId: OWNER });
    expect(feed).toHaveLength(2);
    expect(feed[0]).toMatchObject({
      collaborationId: minted.handle,
      threadId: 'main',
      seq: 1,
      type: 'text',
      authorId: OWNER,
      content: 'legacy envelope text'
    });
    expect(feed[1]).toMatchObject({ seq: 2, type: 'question', authorId: 'ag-roster' });
    // The run list projects the REAL ledger rows bound to the session.
    await h.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ('run-compat-1', $1, $2, 'collab-compat-test', 'cc:test:1', 'd', 'running',
               '{"prompt": "translate this"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [TENANT, WORKSPACE]
    );
    await h.pool.query(`UPDATE agent_runs SET session_id = $2 WHERE id = $1`, [
      'run-compat-1',
      minted.sessionId
    ]);
    const runs = await h.compat.runs(resolved!);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId: 'run-compat-1',
      collaborationId: minted.handle,
      status: 'running',
      innerRunId: 'run-compat-1',
      attemptCount: 1,
      maxAttempts: 1,
      prompt: 'translate this'
    });
    // Without the unified submit surface the write refuses honestly, and a
    // readonly handle never gains new writes.
    expect(
      await h.compat.submitRun(resolved!, { requestKey: 'rk-123456', prompt: 'x', actorId: OWNER })
    ).toEqual({
      outcome: 'refused',
      code: 'session_surface_unavailable'
    });
    const legacy = 'collab-readonly-write';
    await seedCollaboration(h.pool, { id: legacy });
    const readonly = await h.compat.resolve(TENANT, legacy);
    expect(
      await h.compat.submitRun(readonly!, { requestKey: 'rk-123456', prompt: 'x', actorId: OWNER })
    ).toEqual({
      outcome: 'retired'
    });
  });

  // --- slice (b) foundations: the WS translator's four compat primitives ----

  it('mintImplicit converges replays on ONE deterministic session and never writes a collaborations row', async () => {
    const h = await harness();
    const input = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      identityKey: `${TENANT}:${OWNER}`,
      requestKey: 'rk-implicit-1',
      title: 'First turn'
    };
    const first = await h.compat.mintImplicit(input);
    const replay = await h.compat.mintImplicit(input);
    // Same identity+requestKey → the deterministic legacy dedup handle and the
    // ONE session behind it; created flips true → false exactly once.
    expect(replay.handle).toBe(first.handle);
    expect(replay.sessionId).toBe(first.sessionId);
    expect(first.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(first.handle).toMatch(/^colb_[0-9a-f]{24}$/);
    // The handle resolves translated through its kind='collaboration' alias.
    const resolved = await h.compat.resolve(TENANT, first.handle);
    expect(resolved?.disposition).toBe('translated');
    if (resolved?.disposition !== 'translated') return;
    expect(resolved.sessionId).toBe(first.sessionId);
    // A different requestKey is a different first turn — a different handle.
    const other = await h.compat.mintImplicit({ ...input, requestKey: 'rk-implicit-2' });
    expect(other.handle).not.toBe(first.handle);
    expect(other.created).toBe(true);
    // No collaborations row is ever written by the implicit path either.
    const legacyRows = await h.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM collaborations WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(Number(legacyRows.rows[0]!.count)).toBe(0);
  });

  it('runRecord/runView project the ledger row for translated handles and the historical row verbatim for readonly ones', async () => {
    const h = await harness();
    const observationCalls: string[] = [];
    const observed = new CollaborationCompat({
      store: h.store,
      pool: h.pool,
      observations: {
        runView: async (runId: string) => {
          observationCalls.push(runId);
          return { steps: [{ id: 'step-historical', name: 'Survey' }], usage: { modelCalls: 3 } };
        }
      }
    });
    // Translated: one ledger run bound to the minted session, terminal with a
    // durable output — the lean view comes from the record plus the answer,
    // and the observations port is NEVER consulted.
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Run view translation'
    });
    await h.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, output, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ('run-compat-view-1', $1, $2, 'collab-compat-test', 'cc:view:1', 'd', 'succeeded',
               '{"prompt": "view this"}'::jsonb, 'the durable answer'::text, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [TENANT, WORKSPACE]
    );
    await h.pool.query(`UPDATE agent_runs SET session_id = $2 WHERE id = $1`, [
      'run-compat-view-1',
      minted.sessionId
    ]);
    const translated = await h.compat.resolve(TENANT, minted.handle);
    if (translated!.disposition !== 'translated') throw new Error('expected translated');
    expect(await observed.runRecord(translated!, 'run-compat-view-1')).toMatchObject({
      id: 'run-compat-view-1',
      collaborationId: minted.handle,
      status: 'succeeded',
      prompt: 'view this',
      innerRunId: 'run-compat-view-1',
      attemptCount: 1,
      maxAttempts: 1,
      waiting: null
    });
    // A run id that belongs to no run of THIS handle is an honest null —
    // cross-session run ids never project through the translation.
    expect(await observed.runRecord(translated!, 'run-elsewhere')).toBeNull();
    expect(await observed.runView(translated!, 'run-elsewhere')).toBeNull();
    const translatedView = await observed.runView(translated!, 'run-compat-view-1');
    expect(translatedView).toMatchObject({
      collaborationId: minted.handle,
      runId: 'run-compat-view-1',
      message: 'view this',
      status: 'succeeded',
      result: { answer: 'the durable answer' },
      usage: { attempts: 1 }
    });
    expect(observationCalls).toEqual([]);
    // Readonly: the historical collaboration_runs row verbatim, enriched by
    // the observations port and the inner ledger run's durable output.
    const handle = 'collab-readonly-view';
    await seedCollaboration(h.pool, { id: handle, title: 'Historical run view' });
    await h.pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, output, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ('run-compat-inner-1', $1, $2, 'collab-compat-test', 'cc:view:2', 'd', 'succeeded',
               '{"prompt": "inner"}'::jsonb, 'historical answer'::text, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [TENANT, WORKSPACE]
    );
    await h.pool.query(
      `INSERT INTO collaboration_runs (id, collaboration_id, tenant_id, workspace_id,
                                      request_key, request_digest, status, attempt_count,
                                      max_attempts, prompt, inner_run_id, created_at, updated_at)
       VALUES ('colrun-legacy-1', $1, $2, $3, 'rk-hist', 'd', 'succeeded', 2, 3,
               'historical goal', 'run-compat-inner-1', now(), now())`,
      [handle, TENANT, WORKSPACE]
    );
    const readonly = await h.compat.resolve(TENANT, handle);
    if (readonly!.disposition !== 'readonly') throw new Error('expected readonly');
    expect(await observed.runRecord(readonly!, 'colrun-legacy-1')).toMatchObject({
      id: 'colrun-legacy-1',
      collaborationId: handle,
      status: 'succeeded',
      attemptCount: 2,
      maxAttempts: 3,
      prompt: 'historical goal',
      innerRunId: 'run-compat-inner-1'
    });
    const readonlyView = await observed.runView(readonly!, 'colrun-legacy-1');
    expect(readonlyView).toMatchObject({
      collaborationId: handle,
      runId: 'colrun-legacy-1',
      message: 'historical goal',
      status: 'succeeded',
      // The observation spreads over the base view, so its keys win verbatim
      // (the base usage's modelCalls/toolCalls/attempts give way to it).
      steps: [{ id: 'step-historical', name: 'Survey' }],
      result: { answer: 'historical answer' },
      usage: { modelCalls: 3 }
    });
    expect(observationCalls).toEqual(['colrun-legacy-1']);
  });

  it('subscribe tails translated session events in order and detaches cleanly', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Tail translation'
    });
    const resolved = await h.compat.resolve(TENANT, minted.handle);
    if (resolved!.disposition !== 'translated') throw new Error('expected translated');
    const append = (ids: string[]): Promise<unknown> =>
      h.store.appendEvents(
        { tenantId: TENANT },
        minted.sessionId,
        ids.map((eventId) => ({
          eventId,
          type: 'input.accepted',
          source: { kind: 'session', id: minted.sessionId, eventId },
          actor: { type: 'human', id: OWNER },
          payload: { excerpt: `tail ${eventId}` },
          occurredAt: new Date()
        }))
      );
    await append(['evt-tail-1', 'evt-tail-2']);
    const seen: number[] = [];
    const detach = h.compat.subscribe(
      resolved!,
      -1,
      (events) => {
        for (const event of events) seen.push(event.seq);
      },
      { pollIntervalMs: 100, readerId: OWNER }
    );
    // The initial poll replays the backlog in order on the WIRE ruler:
    // subscribe tails through events(), which renumbers translated session
    // seqs +1 onto the legacy 1-based line numbers (raw seqs 0,1 → wire 1,2)
    // — replay and live tail must share ONE ruler or the WS cursor breaks.
    await vi.waitFor(() => {
      expect(seen).toEqual([1, 2]);
    });
    // ...and live appends continue the tail on the next poll.
    await append(['evt-tail-3']);
    await vi.waitFor(() => {
      expect(seen).toEqual([1, 2, 3]);
    });
    // Detach stops delivery: a later append never reaches the listener.
    detach();
    await append(['evt-tail-4']);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(seen).toEqual([1, 2, 3]);
  });

  // --- slice (d): the retired postMessage writer's replacement ------------

  it('systemNotice lands a skill.notice session fact on translated handles and skips retired surfaces', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Skill notice lane'
    });
    // Translated handle: ONE session fact, rendered by the messages
    // projection as a legacy system_notice authored by the service actor.
    expect(
      await h.compat.systemNotice(
        TENANT,
        minted.handle,
        '技能升级建议已生成，回复“同意技能升级 sug_…”以决定。'
      )
    ).toBe('delivered');
    const resolved = await h.compat.resolve(TENANT, minted.handle);
    if (resolved!.disposition !== 'translated') throw new Error('expected translated');
    const feed = await h.compat.messages(resolved!, { readerId: OWNER });
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      collaborationId: minted.handle,
      threadId: 'main',
      type: 'system_notice',
      authorType: 'service',
      authorId: 'skills-admin'
    });
    expect(typeof feed[0]!.content).toBe('string');
    expect(feed[0]!.content).toContain('技能升级建议');

    // Readonly and unknown handles skip — notice delivery is best-effort
    // bookkeeping, never a new write onto retired surfaces.
    const legacy = 'collab-notice-readonly';
    await seedCollaboration(h.pool, { id: legacy });
    expect(await h.compat.systemNotice(TENANT, legacy, 'note')).toBe('skipped');
    expect(await h.compat.systemNotice(TENANT, 'collab-never-existed', 'note')).toBe('skipped');
    expect(await h.compat.systemNotice(TENANT, minted.handle, '')).toBe('skipped');
    const written = await h.pool.query(
      `SELECT count(*)::int AS n FROM collaboration_messages WHERE collaboration_id = $1`,
      [legacy]
    );
    expect(written.rows[0].n).toBe(0);
  });
});

describePg('C retirement authorization and preservation', () => {
  it('filters private/pre-invitation events and messages, including full hidden pages', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'ACL'
    });
    const resolved = (await h.compat.resolve(TENANT, minted.handle))!;
    await h.store.addMembership({
      tenantId: TENANT,
      sessionId: minted.sessionId,
      principalType: 'human',
      principalId: 'viewer',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: 3,
      now: new Date()
    });
    await h.store.appendEvents(
      { tenantId: TENANT },
      minted.sessionId,
      Array.from({ length: 205 }, (_, i) => ({
        eventId: `acl:${i}`,
        type: 'input.accepted',
        source: { kind: 'session', id: minted.sessionId, eventId: `acl:${i}` },
        actor: { type: 'human' as const, id: OWNER },
        audience: i === 203 ? ('owner' as const) : ('members' as const),
        payload: { sourceInputSeq: i < 203 ? 1 : 3, excerpt: i === 204 ? 'visible' : 'secret' },
        occurredAt: new Date()
      }))
    );
    const events = await h.compat.events(resolved, { readerId: 'viewer', limit: 1 });
    const messages = await h.compat.messages(resolved, { readerId: 'viewer', limit: 1 });
    expect(events.events.map((e) => e.payload['excerpt'])).toEqual(['visible']);
    expect(messages.map((e) => e.content)).toEqual(['visible']);
    expect((await h.compat.events(resolved)).events).toEqual([]);
    await h.store.removeMembership(
      { tenantId: TENANT },
      minted.sessionId,
      'human',
      'viewer',
      new Date()
    );
    expect((await h.compat.events(resolved, { readerId: 'viewer' })).events).toEqual([]);
  });

  it('filters membership before list limits and audits compatibility invitations/revocation', async () => {
    const h = await harness();
    const own = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'own'
    });
    for (let i = 0; i < 3; i++)
      await h.compat.mint({
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        ownerId: `other-${i}`,
        title: 'private'
      });
    expect(
      (await h.compat.list(TENANT, { memberId: OWNER, limit: 1 })).map((r) => r.handle)
    ).toEqual([own.handle]);
    const resolved = (await h.compat.resolve(TENANT, own.handle))!;
    expect(
      await h.compat.addParticipant(resolved, {
        actorId: 'stranger',
        principalType: 'human',
        principalId: 'viewer',
        role: 'observer'
      })
    ).toMatchObject({ outcome: 'refused' });
    expect(
      await h.compat.addParticipant(resolved, {
        actorId: OWNER,
        principalType: 'human',
        principalId: 'viewer',
        role: 'observer'
      })
    ).toMatchObject({ outcome: 'added' });
    expect(
      await h.compat.removeParticipant(resolved, {
        actorId: 'viewer',
        principalType: 'human',
        principalId: OWNER
      })
    ).toMatchObject({ outcome: 'refused' });
    expect(
      await h.compat.removeParticipant(resolved, {
        actorId: OWNER,
        principalType: 'human',
        principalId: 'viewer'
      })
    ).toMatchObject({ outcome: 'removed' });
    expect(
      (
        await h.pool.query('SELECT count(*) AS n FROM session_events WHERE session_id=$1', [
          own.sessionId
        ])
      ).rows[0].n
    ).toBe('2');
    await h.pool.query("UPDATE sessions SET lifecycle='archived' WHERE id=$1", [own.sessionId]);
    expect(
      await h.compat.addParticipant(resolved, {
        actorId: OWNER,
        principalType: 'human',
        principalId: 'later',
        role: 'observer'
      })
    ).toMatchObject({ outcome: 'refused', code: 'session_not_writable' });
  });

  it('before Matter retirement, creates and reuses a Session after Collaboration retirement', async () => {
    const h = await harness('0254');
    let seq = 0;
    const service = new MatterService({
      store: PgMatterStore.forPool(h.pool),
      ids: (prefix) => `${prefix}-${++seq}`,
      now: () => new Date(),
      workspaceId: WORKSPACE
    });
    const actor = { tenantId: TENANT, userId: OWNER };
    const matter = await service.create(actor, {
      kind: '',
      title: 'Session matter',
      description: '',
      businessObjectRefs: [],
      policyRefs: [],
      closurePolicyRef: '',
      state: 'active'
    });
    const entry = await service.openCollaboration(actor, matter.id);
    expect(await h.store.getSession({ tenantId: TENANT }, entry.collaborationId)).toMatchObject({
      ownerId: OWNER
    });
    expect(
      (await h.pool.query("SELECT to_regclass(current_schema() || '.collaborations') AS retired"))
        .rows
    ).toEqual([{ retired: null }]);
    expect((await service.openCollaboration(actor, matter.id)).collaborationId).toBe(
      entry.collaborationId
    );
    expect((await h.pool.query('SELECT session_id FROM session_matter_bindings')).rows).toEqual([
      { session_id: entry.collaborationId }
    ]);
  });

  it('denies legacy resource reads after Session revocation even when legacy membership remains active', async () => {
    const h = await harness();
    await seedCollaboration(h.pool, { id: 'legacy-resources' });
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'collaboration',
      sourceId: 'legacy-resources',
      ownerType: 'human',
      ownerId: OWNER,
      title: '',
      now: new Date()
    });
    await h.pool.query(
      "INSERT INTO collaboration_participants(id,collaboration_id,principal_type,principal_id,role,participant_scope,status,added_by,created_at,updated_at) VALUES('legacy-reader','legacy-resources','human','reader','observer','collaboration','active',$1,now(),now())",
      [OWNER]
    );
    await h.store.addMembership({
      tenantId: TENANT,
      sessionId: session.id,
      principalType: 'human',
      principalId: 'reader',
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const resources = new PgCollaborationResources(h.pool);
    const query = {
      collaborationId: 'legacy-resources',
      kind: '' as const,
      query: '',
      offset: 0,
      limit: 10
    };
    expect((await resources.list({ tenantId: TENANT, userId: 'reader' }, query)).data).toEqual([]);
    await h.store.removeMembership({ tenantId: TENANT }, session.id, 'human', 'reader', new Date());
    await expect(
      resources.list({ tenantId: TENANT, userId: 'reader' }, query)
    ).rejects.toMatchObject({ code: 'collaboration_access_denied' });
  });

  it('migrates historical participants without restoring an existing revoked membership', async () => {
    const h = await harness();
    await seedCollaboration(h.pool, { id: 'historical-members' });
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'collaboration',
      sourceId: 'historical-members',
      ownerType: 'human',
      ownerId: OWNER,
      title: '',
      now: new Date()
    });
    for (const id of ['old-viewer', 'revoked']) {
      await h.pool.query(
        "INSERT INTO collaboration_participants(id,collaboration_id,principal_type,principal_id,role,participant_scope,status,added_by,created_at,updated_at) VALUES($1,'historical-members','human',$1,'observer','collaboration','active',$2,now(),now())",
        [id, OWNER]
      );
    }
    await h.store.addMembership({
      tenantId: TENANT,
      sessionId: session.id,
      principalType: 'human',
      principalId: 'revoked',
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    await h.store.removeMembership(
      { tenantId: TENANT },
      session.id,
      'human',
      'revoked',
      new Date()
    );
    await h.pool.query(
      readFileSync(resolve('migrations/0193_historical_session_members.sql'), 'utf8')
    );
    const members = await h.store.listMemberships({ tenantId: TENANT }, session.id);
    expect(members.find((m) => m.principalId === 'old-viewer')).toMatchObject({
      role: 'viewer',
      status: 'active',
      historyGrant: false
    });
    expect(members.find((m) => m.principalId === 'revoked')).toMatchObject({ status: 'removed' });
  });

  it('allows purge of historical assistant rows while ordinary writes and deletes remain guarded', async () => {
    const h = await harness();
    // Seed genuine historical evidence before re-enabling the retirement guard.
    await h.pool.query('ALTER TABLE assistant_drafts DISABLE TRIGGER retired_product_write_guard');
    await h.pool.query(
      "INSERT INTO assistant_drafts(id,tenant_id,user_id,submission_token,expires_at) VALUES ('old-draft',$1,$2,'old-token',now()+interval '1 day')",
      [TENANT, OWNER]
    );
    await h.pool.query('ALTER TABLE assistant_drafts ENABLE TRIGGER retired_product_write_guard');
    const { session } = await h.store.ensureSessionByAlias({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      sourceKind: 'channel',
      sourceId: 'purge-session',
      ownerType: 'human',
      ownerId: OWNER,
      title: '',
      now: new Date()
    });
    await h.pool.query('ALTER TABLE session_aliases DISABLE TRIGGER session_retired_alias_guard');
    await h.pool.query(
      "INSERT INTO session_aliases(tenant_id,source_kind,source_id,session_id) VALUES($1,'assistant','old-assistant',$2)",
      [TENANT, session.id]
    );
    await h.pool.query('ALTER TABLE session_aliases ENABLE TRIGGER session_retired_alias_guard');
    await expect(
      h.pool.query("DELETE FROM session_aliases WHERE source_kind='assistant'")
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      h.pool.query("DELETE FROM assistant_drafts WHERE id='old-draft'")
    ).rejects.toMatchObject({ code: '55000' });
    const client = await h.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL keeco.purge = 'on'");
      await expect(
        client.query("UPDATE assistant_drafts SET user_id='not-allowed' WHERE id='old-draft'")
      ).rejects.toMatchObject({ code: '55000' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await postgresTransactionEngine(client).transact((tx) =>
        purgePersonalBusinessData(tx, TENANT, null)
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    expect((await h.pool.query('SELECT id FROM assistant_drafts')).rows).toEqual([]);
    await expect(
      h.pool.query(
        "INSERT INTO assistant_drafts(id,tenant_id,user_id,submission_token,expires_at) VALUES ('forbidden',$1,$2,'forbidden',now())",
        [TENANT, OWNER]
      )
    ).rejects.toMatchObject({ code: '55000' });
  });
});
