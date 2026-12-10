import { openTestLocalOwner } from './helpers/local-owner.js';
import type { InjectOptions } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage/local';
import { cloudExitPlanResponseSchema } from '@keeco/contracts';
import {
  CloudExitService,
  SqliteHandoffStore,
  SqliteSyncStateStore,
  type ExitResourceInput,
  type HandoffRecord
} from '@keeco/session';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';
import { registerCloudExitPlanRoute } from '../apps/api/src/sync-transport.js';
import type { FastifyInstance } from 'fastify';

/**
 * Cloud-exit plan route (interfaces.md §9.5) — WRITTEN, NOT RUN — executed in
 * the unified verification phase. The route layer is tested ahead of the
 * A03 resource-listing deliverable by composing CloudExitService directly over
 * the real SQLite state/handoff stores with a scripted facts port: every
 * blocker the planner can emit is driven through the HTTP surface exactly as
 * the composed host will produce it, never by faking a plan object.
 */

const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}`;
const COOKIE = 'keeco_session';
let TOKEN = 'tok-exit-0123456789abcdef';
let TENANT = 'tenant-local';
let USER = 'user-1';
const AUTH = { host: HOST, origin: ORIGIN, cookie: `${COOKIE}=${TOKEN}` };

/** Scripted facts port: the composite A01 will mount behaves the same way. */
function scriptedFacts() {
  let resources: readonly ExitResourceInput[] = [];
  let failListing = false;
  const running = new Map<string, number | null>();
  return {
    setResources(next: readonly ExitResourceInput[]): void {
      resources = next;
    },
    setRunning(kind: string, id: string, value: number | null): void {
      running.set(`${kind}:${id}`, value);
    },
    failNextListing(): void {
      failListing = true;
    },
    listResources: async (): Promise<readonly ExitResourceInput[]> => {
      if (failListing) {
        failListing = false;
        throw new Error('identity facts unavailable');
      }
      return resources;
    },
    runningWork: async (
      _tenantId: string,
      resourceKind: ExitResourceInput['resourceKind'],
      resourceId: string
    ): Promise<number | null> => {
      // `null` is a recorded FACT (ledger unreadable) and must survive as such;
      // `?? 0` here would silently turn "unverified" into "nothing running" —
      // the exact assumption the plan exists to refuse.
      const key = `${resourceKind}:${resourceId}`;
      return running.has(key) ? (running.get(key) as number | null) : 0;
    }
  };
}

const handoffRecord = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  transferId: 'tr-exit-1',
  tenantId: TENANT,
  resourceKind: 'session',
  resourceId: 'ses-1',
  source: { nodeId: 'cloud-1', epoch: 3 },
  target: { nodeId: 'local-1', epoch: 4 },
  epoch: 4,
  phase: 'requested',
  revision: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  freezingSince: null,
  finalCursor: null,
  finalRevision: null,
  manifest: null,
  snapshotDigest: null,
  prepared: null,
  sealed: null,
  activation: null,
  aborted: null,
  supersededBy: null,
  ...over
});

describe('cloud-exit plan route', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let facts: ReturnType<typeof scriptedFacts>;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-cloud-exit-'));
    database = await SqliteDatabase.open(join(directory, 'data', 'keeco.sqlite3'));
    const syncState = new SqliteSyncStateStore(database);
    await syncState.initialize();
    const handoffs = new SqliteHandoffStore(database);
    await handoffs.initialize();

    facts = scriptedFacts();
    const service = new CloudExitService({ state: syncState, handoffs, facts });

    const owners = await openTestLocalOwner(database);
    const bootstrap = await owners.bootstrap({ ip: HOST, userAgent: 'isolated-transport' });
    TOKEN = bootstrap.token;
    TENANT = bootstrap.owner.tenantId;
    USER = bootstrap.owner.userId;
    AUTH.cookie = `${COOKIE}=${TOKEN}`;
    app = await createLocalHttpApp({
      loggingLevel: 'silent',
      host: HOST,
      origin: ORIGIN,
      cookie: { name: COOKIE, secure: false },
      status: () => ({
        mode: 'personal-local',
        stage: 'data',
        capabilities: [{ domain: 'sessions', state: 'available' }]
      }),
      owners,
      resolveActor: async () => bootstrap.owner
    });
    registerCloudExitPlanRoute(app, {
      service,
      resolvePrincipal: () => ({ tenantId: TENANT, principal: { type: 'user', id: USER } })
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const plan = (
    payload: NonNullable<InjectOptions['payload']>,
    headers: NonNullable<InjectOptions['headers']> = AUTH
  ) => app.inject({ method: 'POST', url: '/api/v1/sync/exit-plan', headers, payload });

  it('gates on the local session, validates the body and owns the tenant', async () => {
    const anonymous = await plan({ tenantId: TENANT }, { host: HOST, origin: ORIGIN });
    expect(anonymous.statusCode).toBe(401);

    const malformed = await plan({ tenantId: '' });
    expect(malformed.statusCode).toBe(400);

    const foreign = await plan({ tenantId: 'tenant-someone-else' });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('sync_scope_mismatch');
  });

  it('enforces the H09 protocol version envelope (shared with the sync face): unlisted is refused, listed is indistinguishable from absent', async () => {
    facts.setResources([
      { resourceKind: 'session', resourceId: 'ses-1', authority: 'local', governance: 'none' }
    ]);

    const listed = await plan({ tenantId: TENANT, protocolVersion: 1 });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().plan.ready).toBe(true);

    // The exit-plan face shares the sync transport envelope and its code —
    // it is the same /api/v1/sync/* family.
    const refused = await plan({ tenantId: TENANT, protocolVersion: 9 });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('sync_version_unsupported');
    expect(refused.json().error.supportedProtocolVersions).toEqual([1]);
  });

  it('returns a ready plan for clean local resources through the frozen DTO', async () => {
    facts.setResources([
      { resourceKind: 'session', resourceId: 'ses-1', authority: 'local', governance: 'none' },
      { resourceKind: 'artifact', resourceId: 'art-1', authority: 'local', governance: 'none' }
    ]);
    const response = await plan({ tenantId: TENANT });
    expect(response.statusCode).toBe(200);
    const parsed = cloudExitPlanResponseSchema.safeParse(response.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const { plan: body } = parsed.data;
    expect(body.ready).toBe(true);
    expect(body.blockers).toEqual([]);
    expect(body.resources).toHaveLength(2);
    expect(body.resources.every((resource) => resource.disposition === 'export')).toBe(true);
    expect(body.totals.export).toBe(2);
    expect(body.planId).toMatch(/^sha256:/);
  });

  it('blocks on unreadable running work instead of assuming zero', async () => {
    facts.setResources([
      { resourceKind: 'session', resourceId: 'ses-1', authority: 'local', governance: 'none' }
    ]);
    facts.setRunning('session', 'ses-1', null);
    const response = await plan({ tenantId: TENANT });
    expect(response.statusCode).toBe(200);
    const body = response.json().plan;
    expect(body.ready).toBe(false);
    expect(body.blockers).toEqual([
      {
        kind: 'running_work_unverified',
        resourceKind: 'session',
        resourceId: 'ses-1',
        detail: 'The execution ledger could not report running work for this resource'
      }
    ]);
  });

  it('requires a handoff before a cloud-authoritative copy is trusted', async () => {
    facts.setResources([
      { resourceKind: 'session', resourceId: 'ses-2', authority: 'cloud', governance: 'none' }
    ]);
    const response = await plan({ tenantId: TENANT });
    expect(response.statusCode).toBe(200);
    const body = response.json().plan;
    expect(body.ready).toBe(false);
    expect(body.blockers.map((blocker: { kind: string }) => blocker.kind)).toEqual([
      'handoff_not_started'
    ]);
    expect(body.resources[0].requiresHandoff).toBe(true);
    expect(body.deletion).toEqual([
      { resourceKind: 'session', resourceId: 'ses-2', action: 'delete-after-handoff' }
    ]);
  });

  it('treats a sealed handoff as authority already moved', async () => {
    facts.setResources([
      { resourceKind: 'session', resourceId: 'ses-3', authority: 'cloud', governance: 'none' }
    ]);
    // The handoff store is seeded through its own create(), never faked.
    const seeded = new SqliteHandoffStore(database);
    await seeded.create(
      handoffRecord({
        transferId: 'tr-exit-sealed',
        resourceId: 'ses-3',
        phase: 'target-active',
        activation: { at: new Date().toISOString(), epoch: 4, proofDigest: 'sha256:proof' }
      })
    );
    const response = await plan({ tenantId: TENANT });
    expect(response.statusCode).toBe(200);
    const body = response.json().plan;
    expect(body.blockers).toEqual([]);
    expect(body.resources[0].requiresHandoff).toBe(true);
    expect(body.resources[0].reason).toContain('tr-exit-sealed');
  });

  it('lists unsettled intents as unsynced writes that block the exit', async () => {
    const state = new SqliteSyncStateStore(database);
    await state.initialize();
    facts.setResources([
      { resourceKind: 'artifact', resourceId: 'art-9', authority: 'local', governance: 'none' }
    ]);
    const saved = await state.saveIntent(TENANT, {
      requestKey: 'rk-exit-1',
      digest: 'sha256:intent',
      resourceKind: 'artifact',
      resourceId: 'art-9',
      operation: 'upsert',
      payload: {},
      createdAt: new Date().toISOString()
    });
    expect(saved).toBe('saved');
    try {
      const response = await plan({ tenantId: TENANT });
      const body = response.json().plan;
      expect(body.ready).toBe(false);
      expect(body.unsynced).toEqual([
        { requestKey: 'rk-exit-1', resourceId: 'art-9', operation: 'upsert' }
      ]);
      expect(
        body.blockers.some((blocker: { kind: string }) => blocker.kind === 'unsynced_writes')
      ).toBe(true);
    } finally {
      await state.settleIntent(TENANT, 'rk-exit-1', {
        status: 'applied',
        settledAt: new Date().toISOString()
      });
    }
  });

  it('refuses the whole plan when the facts cannot be read', async () => {
    facts.setResources([]);
    facts.failNextListing();
    const response = await plan({ tenantId: TENANT });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('exit_facts_unreadable');
    // The refusal is not sticky: readable facts plan again.
    const recovered = await plan({ tenantId: TENANT });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().plan.ready).toBe(true);
  });
});
