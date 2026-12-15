import { compatPrincipal } from './helpers/compat-principal.js';
/**
 * US11 slice (a): the legacy /api/self/v1 collaboration read models served
 * THROUGH the session-backed compat layer, against real PG twins. Pins the
 * translated projections (view shapes the old parser accepts), the readonly
 * verbatim service, the rename CAS, the synthesized membership writes, and
 * the durable-answer projection on both dispositions.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase; the
 * PG describes skip silently without .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Context } from '@keeco/cordis';
import { MonitorService } from '@keeco/monitor';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { CollaborationCompat } from './helpers/retired-api/collaboration-compat.js';
import { registerCollaborationLegacyRoutes } from './helpers/retired-api/collaboration-legacy.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-collab-legacy';
const WORKSPACE = 'default';
const OWNER = 'usr-legacy-owner';

interface Harness {
  pool: Pool;
  store: SqlSessionStore;
  compat: CollaborationCompat;
  app: FastifyInstance;
}

async function harness(): Promise<Harness> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `collab_legacy_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  // Replay the historical contract before migration 0203 archives its tables and aliases.
  await migrate(pool, resolve('migrations'), schema, { throughVersion: '0202' });
  // The current store reads every session column; the legacy schema predates
  // the agent draft targets and import origin, which no legacy row carries.
  await pool.query(`ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS import_origin jsonb,
    ADD COLUMN IF NOT EXISTS authoring_agent_id text,
    ADD COLUMN IF NOT EXISTS authoring_draft_version bigint`);
  const store = pgSessionStore(pool);
  const compat = new CollaborationCompat({ store, pool });
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    request.sessionPrincipal = compatPrincipal(TENANT, OWNER);
  });
  registerCollaborationLegacyRoutes(app, {
    compat: () => compat,
    monitor: new MonitorService(new Context(), { capacity: 32 }),
    guard: null,
    workspaceId: WORKSPACE,
    defaultTenantId: TENANT
  });
  cleanup.push(() => app.close());
  return { pool, store, compat, app };
}

/** A ledger run, session-bound when sessionId is given (null = a historical
 *  pre-unification run: agent_runs.session_id stays NULL, exactly the shape
 *  the FK on session binding demands for rows no session owns). */
async function seedLedgerRun(
  pool: Pool,
  input: { id: string; sessionId: string | null; status?: string; output?: string; prompt?: string }
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, output, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'legacy-route-test', $4, 'd', $5, $6::jsonb, $7, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [
      input.id,
      TENANT,
      WORKSPACE,
      `lr:${input.id}`,
      input.status ?? 'succeeded',
      JSON.stringify({ prompt: input.prompt ?? 'summarize the backlog' }),
      input.output ?? null
    ]
  );
  if (input.sessionId !== null)
    await pool.query(`UPDATE agent_runs SET session_id = $2 WHERE id = $1`, [
      input.id,
      input.sessionId
    ]);
}

/** A pre-0164 readonly collaboration with one outer run and its inner answer. */
async function seedReadonlyCollaboration(
  pool: Pool,
  input: { id: string; runId?: string; innerRunId?: string }
): Promise<void> {
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title, created_at, updated_at)
     VALUES ($1, $2, $3, 'task', 'conversion', 'Frozen history', now(), now())`,
    [input.id, TENANT, WORKSPACE]
  );
  await pool.query(
    `INSERT INTO collaboration_participants
       (id, collaboration_id, principal_type, principal_id, role, participant_scope, status, added_by, created_at, updated_at)
     VALUES ('prt-hist-owner', $1, 'human', $2, 'owner', 'collaboration', 'active', $2, now(), now())`,
    [input.id, OWNER]
  );
  await pool.query(
    `INSERT INTO collaboration_events VALUES($1,1,'collaboration.created',$2::jsonb,now())`,
    [input.id, JSON.stringify({ ownerId: OWNER })]
  );
  if (input.runId) {
    await pool.query(
      `INSERT INTO collaboration_runs
         (id, collaboration_id, tenant_id, workspace_id, request_key, request_digest,
          status, attempt_count, max_attempts, prompt, inner_run_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'seed-digest', 'succeeded', 1, 1, 'historical prompt', $6, now(), now())`,
      [input.runId, input.id, TENANT, WORKSPACE, `rk:${input.runId}`, input.innerRunId ?? null]
    );
  }
}

describePg('legacy self/v1 read models over the compat layer', () => {
  it('serves list and detail in the legacy view shape on both dispositions', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Translated conversation'
    });
    await seedReadonlyCollaboration(h.pool, { id: 'collab-readonly-1' });

    const list = await h.app.inject({ url: '/api/self/v1/collaborations' });
    expect(list.statusCode).toBe(200);
    const data = list.json().data as Record<string, unknown>[];
    expect(data).toHaveLength(2);
    const translated = data.find((c) => c['collaborationId'] === minted.handle);
    expect(translated).toMatchObject({
      kind: 'personal',
      name: 'Translated conversation',
      status: 'active',
      purpose: 'general',
      // Translated handles project the session revision (0-based, 0164); the
      // CAS contract is self-consistent because clients echo what they read.
      version: 0,
      createdBy: { type: 'human', id: OWNER }
    });
    const readonly = data.find((c) => c['collaborationId'] === 'collab-readonly-1');
    expect(readonly).toMatchObject({
      kind: 'task',
      purpose: 'conversion',
      name: 'Frozen history',
      createdBy: { type: 'human', id: OWNER }
    });

    const detail = await h.app.inject({
      url: '/api/self/v1/collaboration',
      query: { collaborationId: minted.handle }
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      collaborationId: minted.handle,
      name: 'Translated conversation'
    });

    const missing = await h.app.inject({
      url: '/api/self/v1/collaboration',
      query: { collaborationId: 'never-existed' }
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('collaboration_not_found');
  });

  it('serves collaborators and the synthesized main thread', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Roster surface'
    });
    await seedReadonlyCollaboration(h.pool, { id: 'collab-readonly-2' });

    for (const collaborationId of [minted.handle, 'collab-readonly-2']) {
      const collaborators = await h.app.inject({
        url: '/api/self/v1/collaborators',
        query: { collaborationId }
      });
      expect(collaborators.statusCode, collaborationId).toBe(200);
      const roster = collaborators.json().data as Record<string, unknown>[];
      expect(roster).toHaveLength(1);
      expect(roster[0]).toMatchObject({
        collaborationId,
        principal: { type: 'human', id: OWNER },
        role: 'owner',
        status: 'active',
        joinedAt: expect.any(String) as unknown
      });

      const threads = await h.app.inject({
        url: '/api/self/v1/collaboration-threads',
        query: { collaborationId }
      });
      expect(threads.statusCode, collaborationId).toBe(200);
      const threadList = threads.json().data as Record<string, unknown>[];
      expect(threadList).toHaveLength(1);
      expect(threadList[0]).toMatchObject({
        threadId: ':main',
        collaborationId,
        type: 'main',
        status: 'active'
      });
    }
  });

  it('serves the synthesized membership writes: add, join discipline, remove', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Membership writes'
    });
    const add = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators',
      payload: {
        collaborationId: minted.handle,
        principalType: 'human',
        principalId: 'usr-invited',
        role: 'reviewer'
      }
    });
    expect(add.statusCode).toBe(201);
    expect(add.json().collaborator).toMatchObject({
      principal: { type: 'human', id: 'usr-invited' },
      role: 'reviewer',
      status: 'active'
    });
    // Idempotent re-add answers 200 with the same row, not a duplicate.
    const again = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators',
      payload: {
        collaborationId: minted.handle,
        principalType: 'human',
        principalId: 'usr-invited',
        role: 'reviewer'
      }
    });
    expect(again.statusCode).toBe(200);

    // Owner-add still refuses (ownership is minted at creation only).
    const ownerAdd = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators',
      payload: {
        collaborationId: minted.handle,
        principalType: 'human',
        principalId: 'usr-second',
        role: 'owner'
      }
    });
    expect(ownerAdd.statusCode).toBe(403);
    expect(ownerAdd.json().error.code).toBe('participant_refused');

    // The verified owner joins its existing membership; no new identity is minted.
    const join = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators/join',
      payload: { collaborationId: minted.handle }
    });
    expect(join.statusCode).toBe(200);
    expect(join.json().collaborator).toMatchObject({
      principal: { type: 'human', id: OWNER },
      role: 'owner',
      status: 'active'
    });

    const remove = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators/remove',
      payload: {
        collaborationId: minted.handle,
        principalType: 'human',
        principalId: 'usr-invited'
      }
    });
    expect(remove.statusCode).toBe(200);
    expect(remove.json().collaborator).toMatchObject({ status: 'removed' });

    // Historical rosters are frozen: every membership write retires.
    await seedReadonlyCollaboration(h.pool, { id: 'collab-readonly-3' });
    const readonlyAdd = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborators',
      payload: {
        collaborationId: 'collab-readonly-3',
        principalType: 'human',
        principalId: 'usr-anyone',
        role: 'contributor'
      }
    });
    expect(readonlyAdd.statusCode).toBe(410);
    expect(readonlyAdd.json().error.code).toBe('collaboration_retired');
  });

  it('serves message and event history with the legacy cursors', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Feed surface'
    });
    const now = new Date();
    await h.store.appendEvents({ tenantId: TENANT }, minted.sessionId, [
      {
        eventId: 'evt-feed-1',
        type: 'input.accepted',
        source: { kind: 'session', id: minted.sessionId, eventId: 'evt-feed-1' },
        actor: { type: 'human', id: OWNER },
        payload: { excerpt: 'first legacy message' },
        occurredAt: now
      },
      {
        eventId: 'evt-feed-2',
        type: 'question.asked',
        source: { kind: 'session', id: minted.sessionId, eventId: 'evt-feed-2' },
        actor: { type: 'agent', id: 'ag-feed' },
        payload: { question: 'continue?' },
        occurredAt: now
      }
    ]);
    const messages = await h.app.inject({
      url: '/api/self/v1/collaboration-messages',
      query: { collaborationId: minted.handle, threadId: 'main' }
    });
    expect(messages.statusCode).toBe(200);
    const feed = messages.json().data as Record<string, unknown>[];
    expect(feed).toHaveLength(2);
    expect(feed[0]).toMatchObject({
      collaborationId: minted.handle,
      threadId: 'main',
      sequence: 1,
      type: 'text',
      author: { type: 'human', id: OWNER },
      content: 'first legacy message'
    });
    expect(feed[1]).toMatchObject({ sequence: 2, type: 'question', content: 'continue?' });
    // The afterSequence cursor keeps the "messages after N" contract.
    const tail = await h.app.inject({
      url: '/api/self/v1/collaboration-messages',
      query: { collaborationId: minted.handle, threadId: 'main', afterSequence: '1' }
    });
    expect(tail.statusCode).toBe(200);
    expect(tail.json().data as Record<string, unknown>[]).toHaveLength(1);

    const events = await h.app.inject({
      url: '/api/self/v1/collaboration-events',
      query: { collaborationId: minted.handle, afterSequence: '0' }
    });
    expect(events.statusCode).toBe(200);
    const page = events.json().data as Record<string, unknown>[];
    expect(page).toHaveLength(2);
    expect(page[0]).toMatchObject({
      collaborationId: minted.handle,
      sequence: 1,
      type: 'input.accepted'
    });
  });

  it('serves run summaries, state history and run detail with the durable answer', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Runs surface'
    });
    await seedLedgerRun(h.pool, {
      id: 'run-ledger-1',
      sessionId: minted.sessionId,
      status: 'succeeded',
      output: 'the translated answer'
    });
    const readonlyId = 'collab-readonly-runs';
    await seedLedgerRun(h.pool, {
      id: 'run-inner-legacy',
      sessionId: null,
      status: 'succeeded',
      output: 'the historical answer'
    });
    await seedReadonlyCollaboration(h.pool, {
      id: readonlyId,
      runId: 'run-outer-legacy',
      innerRunId: 'run-inner-legacy'
    });

    // Summaries list only handles that have runs, newest first by updatedAt.
    const summaries = await h.app.inject({ url: '/api/self/v1/collaboration-runs' });
    expect(summaries.statusCode).toBe(200);
    const summaryData = summaries.json().data as Record<string, unknown>[];
    expect(summaryData).toHaveLength(2);
    const translatedSummary = summaryData.find((s) => s['collaborationId'] === minted.handle);
    expect(translatedSummary).toMatchObject({
      mainThreadId: ':main',
      message: 'summarize the backlog',
      status: 'succeeded',
      latestRunId: 'run-ledger-1'
    });

    // State history: the paginated run page with the next-run cursor.
    const state = await h.app.inject({
      url: '/api/self/v1/collaboration-state',
      query: { collaborationId: readonlyId }
    });
    expect(state.statusCode).toBe(200);
    const stateBody = state.json() as Record<string, unknown>;
    expect(stateBody['title']).toBe('Frozen history');
    const stateRuns = stateBody['runs'] as Record<string, unknown>[];
    expect(stateRuns).toHaveLength(1);
    expect(stateRuns[0]).toMatchObject({ runId: 'run-outer-legacy', message: 'historical prompt' });
    expect(stateBody['hasMoreRuns']).toBe(false);

    // Run detail: the durable answer projects on BOTH dispositions.
    const readonlyDetail = await h.app.inject({
      url: '/api/self/v1/collaboration-run',
      query: { collaborationId: readonlyId, runId: 'run-outer-legacy' }
    });
    expect(readonlyDetail.statusCode).toBe(200);
    expect(readonlyDetail.json()).toMatchObject({
      runId: 'run-outer-legacy',
      collaborationId: readonlyId,
      status: 'succeeded',
      message: 'historical prompt',
      presentation: expect.any(Object) as unknown,
      result: { answer: 'the historical answer' }
    });
    const translatedDetail = await h.app.inject({
      url: '/api/self/v1/collaboration-run',
      query: { collaborationId: minted.handle, runId: 'run-ledger-1' }
    });
    expect(translatedDetail.statusCode).toBe(200);
    expect(translatedDetail.json()).toMatchObject({
      runId: 'run-ledger-1',
      collaborationId: minted.handle,
      status: 'succeeded',
      result: { answer: 'the translated answer' }
    });

    const unknownRun = await h.app.inject({
      url: '/api/self/v1/collaboration-run',
      query: { collaborationId: readonlyId, runId: 'run-never' }
    });
    expect(unknownRun.statusCode).toBe(404);
    expect(unknownRun.json().error.code).toBe('run_not_found');
  });

  it('renames through the session CAS; historical rows refuse with the retirement notice', async () => {
    const h = await harness();
    const minted = await h.compat.mint({
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      ownerId: OWNER,
      title: 'Before rename'
    });
    const renamed = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborations/rename',
      payload: { collaborationId: minted.handle, name: 'After rename', expectedVersion: 0 }
    });
    expect(renamed.statusCode).toBe(200);
    const body = renamed.json() as Record<string, unknown>;
    expect(body['collaboration']).toMatchObject({
      collaborationId: minted.handle,
      name: 'After rename',
      version: 1
    });
    expect(body['event']).toMatchObject({
      collaborationId: minted.handle,
      type: 'collaboration.renamed',
      payload: { title: 'After rename' }
    });

    // Stale CAS conflicts honestly, without mutation.
    const stale = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborations/rename',
      payload: { collaborationId: minted.handle, name: 'Must not apply', expectedVersion: 0 }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('version_conflict');

    // Malformed input and unknown handles stay honest.
    const malformed = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborations/rename',
      payload: { collaborationId: minted.handle, name: 'x' }
    });
    expect(malformed.statusCode).toBe(400);
    const unknown = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborations/rename',
      payload: { collaborationId: 'never-existed', name: 'x', expectedVersion: 1 }
    });
    expect(unknown.statusCode).toBe(404);

    await seedReadonlyCollaboration(h.pool, { id: 'collab-readonly-rename' });
    const retired = await h.app.inject({
      method: 'POST',
      url: '/api/self/v1/collaborations/rename',
      payload: {
        collaborationId: 'collab-readonly-rename',
        name: 'Frozen no more',
        expectedVersion: 1
      }
    });
    expect(retired.statusCode).toBe(410);
    expect(retired.json().error.code).toBe('collaboration_retired');
  });
});
