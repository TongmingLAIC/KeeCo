import { allowedSessionApplication } from './helpers/session-application.js';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  syncEnqueueIntentResponseSchema,
  syncReconnectResponseSchema,
  syncSettleIntentResponseSchema
} from '@keeco/contracts';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import {
  AccountClaimExecutor,
  ArtifactSyncDomain,
  SessionSyncDomain,
  openSqliteAccountClaimStore,
  openSqliteHandoffStore,
  openSqliteSyncStateStore,
  SyncAccountClaimPort,
  buildManifest,
  createSyncRuntime,
  type SyncDomainPort,
  type SyncResourceKind,
  openSqliteSessionStore
} from '@keeco/session';
import { unavailableSessionRunPorts } from '@keeco/plugins';
import { ArtifactService, InMemoryBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';
import { createSessionService, sessionRouteOptions } from '../apps/api/src/session-host.js';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import { registerSyncTransportRoutes } from '../apps/api/src/sync-transport.js';
import type { FastifyInstance } from 'fastify';
import { localSessionAdmission } from './helpers/local-stores.js';

/**
 * EC-05 sync transport routes (interfaces.md §9.2) — WRITTEN, NOT RUN —
 * executed in the unified verification phase. Fastify inject against a
 * fresh OS-temp SQLite database wired exactly like the personal-local entry:
 * real session/artifact stores, real sync stores, page + ack delivery with
 * pageLimit 1 so multi-page snapshots and CAS acks are forced, and the
 * ownership rule that a body scope naming another principal is refused.
 */

const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}`;
const COOKIE = 'keeco_session';
let TOKEN = 'tok-sync-0123456789abcdef';
let TENANT = 'tenant-local';
let USER = 'user-1';
/** The authenticated caller every scope must name. */
const SCOPE_PRINCIPAL = { type: 'user' as const, id: USER };
const AUTH = { host: HOST, origin: ORIGIN, cookie: `${COOKIE}=${TOKEN}` };

const scopeOf = (resourceKind: SyncResourceKind, resourceId = ''): object => ({
  tenantId: TENANT,
  principal: SCOPE_PRINCIPAL,
  resourceKind,
  resourceId
});

const stage = async (artifacts: ArtifactService, name: string): Promise<void> => {
  const content = `${name}-content`;
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  await artifacts.put({
    tenantId: TENANT,
    name,
    mediaType: 'application/octet-stream',
    content: (async function* () {
      yield Buffer.from(content);
    })(),
    createdBy: USER,
    expectedDigest: digest
  });
};

describe('sync transport routes (local wiring)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let artifacts: ArtifactService;
  let app: FastifyInstance;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-sync-transport-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);

    const runPorts = unavailableSessionRunPorts();
    const sessions = await openSqliteSessionStore(database);
    const admission = localSessionAdmission(database, runPorts.admission);

    const meta = await openSqliteArtifactMetaStore(database);
    artifacts = new ArtifactService(meta, new InMemoryBlobStore());

    const syncState = await openSqliteSyncStateStore(database);
    const handoffs = await openSqliteHandoffStore(database);
    const claims = await openSqliteAccountClaimStore(database);

    const placeholder = (): string => '?';
    const query = async (sql: string, params: readonly (string | number | null)[]) =>
      (await database.query(sql, [...params])).rows;
    // S16: the desktop host has one synchronous SQLite writer, so the horizon
    // is provably 0 (D = 0). Without this the default 60s lag would hide the
    // rows this test just wrote.
    const horizon = { maxTransactionDurationMs: 0 };
    // The host registers ONLY the domains whose business stores exist here
    // (§9.1): document/memory stay unregistered ⇒ explicit refusal.
    const domains: Partial<Record<SyncResourceKind, SyncDomainPort>> = {
      session: new SessionSyncDomain(query, { placeholder, ...horizon }),
      artifact: new ArtifactSyncDomain(query, { placeholder, ...horizon })
    };
    const runtime = createSyncRuntime({
      state: syncState,
      handoff: handoffs,
      domains,
      pageLimit: 1
    });

    const owners = await openTestLocalOwner(database);
    const bootstrap = await owners.bootstrap({ ip: HOST, userAgent: 'isolated-transport' });
    TOKEN = bootstrap.token;
    TENANT = bootstrap.owner.tenantId;
    USER = bootstrap.owner.userId;
    AUTH.cookie = `${COOKIE}=${TOKEN}`;
    SCOPE_PRINCIPAL.id = USER;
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
    registerSessionRoutes(
      app,
      sessionRouteOptions(
        { workspaceId: 'ws-1', actor: (request) => request.localActor ?? null },
        {
          service: createSessionService(app, {
            application: allowedSessionApplication,
            store: sessions,
            admission
          }),
          application: allowedSessionApplication,
          store: sessions,
          admission
        }
      )
    );
    registerSyncTransportRoutes(app, {
      service: runtime.service,
      handoffStore: handoffs,
      status: runtime.status,
      claims: {
        store: claims,
        executor: new AccountClaimExecutor(claims, new SyncAccountClaimPort(syncState)),
        // §10 chain faces: the proof is a structural stand-in that always
        // verifies the caller's own principal (route policy is under test,
        // not A02's verification); the intent enumeration goes through the
        // REAL sqlite state store, principal filter included.
        proofs: {
          verifySameHumanForPrincipal: async (input) => ({
            provenSameHuman: true,
            localAccountId: input.principal.id,
            remoteAccountId: input.remote.accountId
          })
        },
        intents: syncState
      },
      resolvePrincipal: () => ({
        tenantId: TENANT,
        principal: { type: 'user', id: USER },
        // Both production hosts bind the caller's account; bindFrom refuses
        // `claim_source_unbound` without it, so the test resolves one too.
        accountId: 'acc-device'
      })
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('gates on the local session and refuses scopes naming another principal', async () => {
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      headers: { host: HOST },
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-auth' }
    });
    expect(anonymous.statusCode).toBe(401);

    const foreign = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      headers: AUTH,
      payload: {
        scope: {
          tenantId: TENANT,
          principal: { type: 'user', id: 'someone-else' },
          resourceKind: 'artifact',
          resourceId: ''
        },
        checkpointId: 'cp-auth'
      }
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('sync_scope_mismatch');

    const crossTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      headers: AUTH,
      payload: {
        scope: {
          tenantId: 'tenant-other',
          principal: SCOPE_PRINCIPAL,
          resourceKind: 'artifact',
          resourceId: ''
        },
        checkpointId: 'cp-auth'
      }
    });
    expect(crossTenant.statusCode).toBe(403);
  });

  it('refuses an unregistered domain explicitly, never with an empty stream', async () => {
    const page = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/page',
      headers: AUTH,
      payload: { scope: scopeOf('document'), cursor: null }
    });
    expect(page.statusCode).toBe(404);
    expect(page.json().error.code).toBe('sync_not_found');
  });

  it('walks a paged snapshot, commits the baseline, and acks incrementals with CAS', async () => {
    await stage(artifacts, 'a1');
    await stage(artifacts, 'a2');

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/page',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), cursor: null }
    });
    expect(first.statusCode).toBe(200);
    const page1 = first.json();
    // pageLimit 1 over two artifacts: exactly one item, the chain continues.
    expect(page1.items).toHaveLength(1);
    expect(page1.complete).toBe(false);
    expect(typeof page1.nextCursor).toBe('string');

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/page',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), cursor: page1.nextCursor }
    });
    expect(second.statusCode).toBe(200);
    const page2 = second.json();
    expect(page2.items).toHaveLength(1);
    expect(page2.complete).toBe(true);
    const baseline = page2.nextCursor as string;
    expect(typeof baseline).toBe('string');

    // Baseline commit is a fresh-checkpoint CAS; replaying it goes stale.
    const commit = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/commit-baseline',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-main', cursor: baseline }
    });
    expect(commit.statusCode).toBe(200);
    expect(commit.json().result).toBe('committed');
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/commit-baseline',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-main', cursor: baseline }
    });
    expect(replay.json().result).toBe('stale');

    // Two more artifacts after the baseline; pageLimit 1 forces a real ack.
    await stage(artifacts, 'a3');
    await stage(artifacts, 'a4');
    const inc1 = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/page',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-main' }
    });
    expect(inc1.statusCode).toBe(200);
    const delta1 = inc1.json();
    expect(delta1.changes).toHaveLength(1);
    expect(delta1.fromCursor).toBe(baseline);
    expect(delta1.hasMore).toBe(true);

    const ack = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact'),
        checkpointId: 'cp-main',
        expected: delta1.fromCursor,
        next: delta1.nextCursor
      }
    });
    expect(ack.statusCode).toBe(200);
    expect(ack.json().result).toBe('committed');
    // The same CAS expectation cannot advance twice: a lost-ack retry of the
    // OLD expectation is stale, and the replica must re-read instead.
    const ackReplay = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact'),
        checkpointId: 'cp-main',
        expected: delta1.fromCursor,
        next: delta1.nextCursor
      }
    });
    expect(ackReplay.json().result).toBe('stale');

    const inc2 = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/page',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-main' }
    });
    expect(inc2.statusCode).toBe(200);
    expect(inc2.json().changes).toHaveLength(1);

    const status = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-main' }
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().hasCursor).toBe(true);
  });

  it('replays one offline intent by requestKey and settles it once', async () => {
    const enqueue = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact', 'art-x'),
        requestKey: 'rk-1',
        resourceId: 'art-x',
        operation: 'upsert',
        payload: { note: 'offline write' }
      }
    });
    expect(enqueue.statusCode).toBe(200);
    const initial = syncEnqueueIntentResponseSchema.parse(enqueue.json());
    expect(initial.outcome).toBe('queued');

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact', 'art-x'),
        requestKey: 'rk-1',
        resourceId: 'art-x',
        operation: 'upsert',
        payload: { note: 'offline write' }
      }
    });
    // An unfinished intent remains queued; replay must reuse the same durable intent.
    expect(syncEnqueueIntentResponseSchema.parse(replay.json())).toEqual(initial);

    const open = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/reconnect',
      headers: AUTH,
      payload: { scope: scopeOf('artifact', 'art-x'), requestKey: 'rk-1' }
    });
    expect(syncReconnectResponseSchema.parse(open.json())).toEqual({
      decision: 'open',
      intent: initial.intent
    });

    const settle = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/settle',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact', 'art-x'),
        requestKey: 'rk-1',
        outcome: { status: 'applied' }
      }
    });
    expect(settle.statusCode).toBe(200);
    const settled = syncSettleIntentResponseSchema.parse(settle.json());
    expect(settled.intent?.settled?.status).toBe('applied');

    const after = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/reconnect',
      headers: AUTH,
      payload: { scope: scopeOf('artifact', 'art-x'), requestKey: 'rk-1' }
    });
    expect(syncReconnectResponseSchema.parse(after.json())).toEqual({
      decision: 'settled',
      intent: settled.intent
    });
  });

  it('records a tombstone and projects the frozen conflict strategies', async () => {
    const deletion = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/deletions',
      headers: AUTH,
      payload: { scope: scopeOf('artifact', 'art-gone'), resourceId: 'art-gone', version: 'v3' }
    });
    expect(deletion.statusCode).toBe(200);
    expect(deletion.json().resourceId).toBe('art-gone');

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/conflicts/resolve',
      headers: AUTH,
      payload: {
        resourceKind: 'artifact',
        resourceId: 'art-gone',
        baseVersion: 'v1',
        localVersion: 'v2',
        remoteVersion: 'v3'
      }
    });
    expect(conflict.statusCode).toBe(200);
    // artifact ⇒ branch (§9.1 frozen strategies), never device-time-wins.
    expect(conflict.json().strategy).toBe('branch');

    const view = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status-view',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpoints: [{ id: 'cp-main' }] }
    });
    expect(view.statusCode).toBe(200);
    expect(view.json().conflictStrategies['model-config']).toBe('pending');
    expect(view.json().queues.tombstones).toBeGreaterThanOrEqual(1);
  });

  it('walks the handoff state machine to completion and seals a proof', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs',
      headers: AUTH,
      payload: {
        transferId: 'tr-1',
        tenantId: TENANT,
        resourceKind: 'artifact',
        resourceId: 'art-handoff',
        source: { nodeId: 'node-a', epoch: 3 },
        target: { nodeId: 'node-b', epoch: 0 }
      }
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().phase).toBe('requested');
    expect(created.json().epoch).toBe(4);

    for (const [step, expected] of [
      ['validate', 'validated'],
      ['freeze', 'freezing']
    ] as const) {
      const moved = await app.inject({
        method: 'POST',
        url: `/api/v1/handoffs/tr-1/${step}`,
        headers: AUTH
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().phase).toBe(expected);
    }

    const manifest = buildManifest({
      entries: [{ resourceId: 'art-handoff', version: 'v9', digest: null, disposition: 'migrate' }],
      governance: { policyRevision: 1, source: 'test-policy' }
    });
    const ready = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-1/snapshot-ready',
      headers: AUTH,
      payload: { finalCursor: null, finalRevision: 9, manifest }
    });
    expect(ready.json().phase).toBe('snapshot-ready');

    const prepared = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-1/prepare',
      headers: AUTH
    });
    expect(prepared.json().phase).toBe('target-prepared');

    const sealed = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-1/seal',
      headers: AUTH
    });
    expect(sealed.statusCode).toBe(200);
    expect(sealed.json().record.phase).toBe('source-sealed');
    const proof = sealed.json().proof;

    const proofRead = await app.inject({
      method: 'GET',
      url: '/api/v1/handoffs/tr-1/proof',
      headers: AUTH
    });
    expect(proofRead.statusCode).toBe(200);
    expect(proofRead.json().digest).toBe(proof.digest);

    const activated = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-1/activate',
      headers: AUTH,
      payload: { proof }
    });
    expect(activated.json().phase).toBe('target-active');

    const completed = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-1/complete',
      headers: AUTH
    });
    expect(completed.json().phase).toBe('completed');

    // A sealed chain keeps restored backups read-only.
    const inspection = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/restore-inspection',
      headers: AUTH,
      payload: { resourceKind: 'artifact', resourceId: 'art-handoff' }
    });
    expect(inspection.statusCode).toBe(200);
    expect(inspection.json().mode).toBe('read-only');

    // Another tenant's transfer existence is never disclosed.
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v1/handoffs/tr-elsewhere',
      headers: AUTH
    });
    expect(missing.statusCode).toBe(404);
  });

  it('aborts an in-flight transfer and keeps it terminal', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs',
      headers: AUTH,
      payload: {
        transferId: 'tr-2',
        tenantId: TENANT,
        resourceKind: 'session',
        resourceId: 'ses-abort',
        source: { nodeId: 'node-a', epoch: 0 },
        target: { nodeId: 'node-c', epoch: 0 }
      }
    });
    expect(created.json().phase).toBe('requested');

    const aborted = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-2/abort',
      headers: AUTH,
      payload: { reason: 'operator cancelled' }
    });
    expect(aborted.statusCode).toBe(200);
    expect(aborted.json().phase).toBe('aborted');
    expect(aborted.json().aborted.reason).toBe('operator cancelled');

    // Terminal states do not accept further phase moves.
    const late = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-2/validate',
      headers: AUTH
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('sync_phase_invalid');
  });

  it('plans and idempotently executes an account claim', async () => {
    // No `remote` attestation ⇒ the route refuses before planning (the
    // body's provenSameHuman flag is server-verified, never trusted).
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/plan',
      headers: AUTH,
      payload: {
        tenantId: TENANT,
        from: { principal: SCOPE_PRINCIPAL, accountId: 'acc-device' },
        to: { principal: { type: 'device', id: 'dev-1' }, accountId: 'acc-1' },
        provenSameHuman: false,
        fromPreference: null,
        toPreference: null,
        createdAt: new Date().toISOString()
      }
    });
    expect(refused.statusCode).toBe(200);
    expect(refused.json().status).toBe('refused');

    const planned = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/plan',
      headers: AUTH,
      payload: {
        tenantId: TENANT,
        from: { principal: SCOPE_PRINCIPAL, accountId: 'acc-device' },
        to: { principal: { type: 'device', id: 'dev-1' }, accountId: 'acc-1' },
        provenSameHuman: false,
        remote: { accountId: 'acc-1', attestedBy: 'cloud', attestation: 'att-1' },
        fromPreference: null,
        toPreference: null,
        createdAt: new Date().toISOString()
      }
    });
    expect(planned.statusCode).toBe(200);
    expect(planned.json().status).toBe('planned');
    const plan = planned.json().plan;

    // A client-fabricated plan never executes: unknown planId ⇒ 404, and a
    // tampered echo (digest mismatch) ⇒ 409 — only the STORED server plan
    // reaches the executor.
    const fabricated = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/execute',
      headers: AUTH,
      payload: { plan: { ...plan, planId: 'account-claim:doesnotexist000000' } }
    });
    expect(fabricated.statusCode).toBe(404);

    const tampered = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/execute',
      headers: AUTH,
      payload: { plan: { ...plan, digest: 'sha256:not-the-planned-digest' } }
    });
    expect(tampered.statusCode).toBe(409);
    expect(tampered.json().error.code).toBe('claim_plan_shape_mismatch');

    const run1 = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/execute',
      headers: AUTH,
      payload: { plan }
    });
    expect(run1.statusCode).toBe(200);
    expect(['completed', 'partial']).toContain(run1.json().status);

    // Re-running the same plan forward-completes without new side effects.
    const run2 = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/execute',
      headers: AUTH,
      payload: { plan }
    });
    expect(run2.json().status).toBe(run1.json().status);
    expect(run2.json().receipts).toHaveLength(run1.json().receipts.length);

    const read = await app.inject({
      method: 'GET',
      url: `/api/v1/account-claims/${plan.planId}`,
      headers: AUTH
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().plan.planId).toBe(plan.planId);

    const foreignTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/plan',
      headers: AUTH,
      payload: {
        tenantId: 'tenant-other',
        from: { principal: SCOPE_PRINCIPAL, accountId: 'acc-device' },
        to: { principal: { type: 'device', id: 'dev-1' }, accountId: 'acc-1' },
        provenSameHuman: true,
        remote: { accountId: 'acc-1', attestedBy: 'cloud', attestation: 'att-1' },
        fromPreference: null,
        toPreference: null,
        createdAt: new Date().toISOString()
      }
    });
    expect(foreignTenant.statusCode).toBe(403);
  });

  it('rejects malformed bodies with the shared 400 envelope', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/page',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), cursor: 42 }
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_REQUEST');
  });

  it('enforces the H09 protocol version envelope: explicit unlisted is refused with the supported list before any admission; absent and listed values pass', async () => {
    // Absent protocolVersion means v1 — every earlier test in this file
    // already exercises that path; an explicitly declared 1 must be
    // indistinguishable from absent.
    const listed = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status',
      headers: AUTH,
      payload: { scope: scopeOf('artifact'), checkpointId: 'cp-ver', protocolVersion: 1 }
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().hasCursor).toBe(false);

    // An unlisted version is refused at the parse gate — typed code, the
    // supported list, and NOTHING admitted.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents',
      headers: AUTH,
      payload: {
        scope: scopeOf('artifact', 'art-ver'),
        requestKey: 'rk-version-gate',
        resourceId: 'art-ver',
        operation: 'upsert',
        payload: { v: 1 },
        protocolVersion: 9
      }
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('sync_version_unsupported');
    expect(refused.json().error.supportedProtocolVersions).toEqual([1]);

    // Zero admission: the server holds nothing for that key afterwards.
    const reconnect = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/reconnect',
      headers: AUTH,
      payload: { scope: scopeOf('artifact', 'art-ver'), requestKey: 'rk-version-gate' }
    });
    expect(reconnect.statusCode).toBe(200);
    expect(reconnect.json().decision).toBe('missing');
  });
});
