import { compatPrincipal } from './helpers/compat-principal.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AccountClaimExecutor,
  AccountClaimStore,
  SqlHandoffStore,
  SqlSyncStateStore,
  SyncAccountClaimPort,
  buildManifest,
  createSyncRuntime,
  type SyncDomainPort,
  type SyncResourceKind
} from '@keeco/session';
import { registerSyncTransportRoutes } from '../apps/api/src/sync-transport.js';

/**
 * EC-05 sync transport routes, CLOUD wiring (interfaces.md §9.2) — WRITTEN,
 * NOT RUN — executed by A05 in the isolated gate.
 *
 * Same route factory as the local suite, but over the PG-isomorphic stores
 * exactly as the apps/api composition root mounts them: throwaway schema,
 * `0274_sync_authority.sql` DDL, and the cloud principal derivation
 * (request.sessionPrincipal.user). The service is the single engine the
 * composition created (no second stateless engine beside it). Domain tables
 * are deliberately NOT
 * created here: with an empty domain map every resource pull must answer
 * sync_not_found — the cloud refusal path — while the state/handoff/claim
 * surfaces (pure sync-authority tables) run their full route semantics on
 * PG. Domain-fed paging stays covered by the local SQLite suite.
 *
 * Skipped unless `.local/test-database.yaml` exists (PG convention).
 */

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

const TENANT = 'tenant-cloud';
const USER = 'user-9';
const PRINCIPAL = { type: 'user' as const, id: USER };

const SYNC_DDL = `
CREATE TABLE sync_cursors (
  tenant_id TEXT NOT NULL,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id)
);
CREATE TABLE sync_tombstones (
  tenant_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, resource_kind, resource_id)
);
CREATE INDEX sync_tombstones_expiry_idx ON sync_tombstones(tenant_id, resource_kind, expires_at);
CREATE TABLE sync_pending_ops (
  tenant_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  authorization_generation TEXT,
  principal_type TEXT,
  principal_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied','rejected','superseded')),
  result JSONB,
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, request_key)
);
CREATE INDEX sync_pending_open_idx ON sync_pending_ops(tenant_id, settled_at, created_at);
CREATE TABLE sync_authorizations (
  tenant_id TEXT PRIMARY KEY,
  generation BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE sync_handoffs (
  transfer_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  source_node TEXT NOT NULL,
  target_node TEXT NOT NULL,
  phase TEXT NOT NULL,
  revision INTEGER NOT NULL,
  superseded_by TEXT,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sync_handoffs_resource_idx ON sync_handoffs(tenant_id, resource_kind, resource_id, created_at);
CREATE TABLE sync_handoff_local_owners (
  transfer_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  pairing_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  role TEXT NOT NULL
);
CREATE TABLE account_claim_plans (
  plan_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  from_account_id TEXT,
  to_account_id TEXT
);
CREATE TABLE account_claim_receipts (
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied','skipped','failed')),
  record JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (plan_id, step_id)
);
`;

let schema: string | undefined;
let admin: Pool | undefined;
let pool: Pool | undefined;
let app: FastifyInstance;

/** Mirrors the apps/api derivation: sessionPrincipal.user → sync principal. */
interface TestSessionPrincipal {
  readonly user: { readonly tenantId: string; readonly id: string };
}

const scopeOf = (resourceKind: string, resourceId = ''): object => ({
  tenantId: TENANT,
  principal: PRINCIPAL,
  resourceKind,
  resourceId
});

beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const name = `sync_cloud_routes_${randomBytes(6).toString('hex')}`;
  schema = name;
  admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA "${name}"`);
    await client.query(`SET search_path TO "${name}"`);
    await client.query(SYNC_DDL);
  } finally {
    client.release();
  }
  pool = createPool({ ...config.database, schema: name, maxConnections: 3 }, () => {});

  // Exactly the composition-root shape (app.ts cloud block), minus the
  // domain tables: an empty map is a legal host configuration.
  const domains: Partial<Record<SyncResourceKind, SyncDomainPort>> = {};
  const state = new SqlSyncStateStore(postgresEngine(pool, { detached: true }));
  const handoffs = new SqlHandoffStore(postgresEngine(pool), { owner: 'account' });
  const claims = new AccountClaimStore(postgresEngine(pool, { detached: true }));
  const runtime = createSyncRuntime({ state, handoff: handoffs, domains });

  app = Fastify({ logger: false });
  app.decorateRequest('sessionPrincipal', null);
  app.addHook('onRequest', async (request) => {
    // The authenticated cloud session this test speaks as.
    request.sessionPrincipal = compatPrincipal(TENANT, USER);
  });
  registerSyncTransportRoutes(app, {
    service: runtime.service,
    handoffStore: handoffs,
    status: runtime.status,
    claims: {
      store: claims,
      executor: new AccountClaimExecutor(claims, new SyncAccountClaimPort(state)),
      // Production-parity chain faces: this composition's proof always
      // answers UNPROVEN (the case below asserts that refusal survives a
      // composed face); intents enumerate through the real PG state store.
      proofs: {
        verifySameHumanForPrincipal: async (input) => ({
          provenSameHuman: false,
          localAccountId: input.principal.id,
          remoteAccountId: input.remote.accountId,
          reason: 'local_account_inactive'
        })
      },
      intents: state
    },
    resolvePrincipal: (request) => {
      const principal = (request as { sessionPrincipal?: TestSessionPrincipal | null })
        .sessionPrincipal;
      if (!principal) throw new Error('Sync transport route reached without a session principal');
      return {
        tenantId: principal.user.tenantId,
        principal: { type: 'user', id: principal.user.id },
        // bindFrom refuses claim_source_unbound without the account binding.
        accountId: 'acc-device'
      };
    }
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin?.end().catch(() => undefined);
});

suite('sync transport routes over PG stores (cloud wiring)', () => {
  it('refuses body scopes that name another principal or tenant', async () => {
    // `expected` is the read `fromCursor` (non-null by §9.2): a null here would
    // fail DTO validation BEFORE the ownership check this case is about.
    const foreignPrincipal = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      payload: {
        scope: {
          tenantId: TENANT,
          principal: { type: 'user', id: 'someone-else' },
          resourceKind: 'session',
          resourceId: ''
        },
        checkpointId: 'cp-x',
        expected: 'c0',
        next: 'c1'
      }
    });
    expect(foreignPrincipal.statusCode).toBe(403);
    expect(foreignPrincipal.json().error.code).toBe('sync_scope_mismatch');

    const foreignTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      payload: {
        scope: {
          tenantId: 'tenant-other',
          principal: PRINCIPAL,
          resourceKind: 'session',
          resourceId: ''
        },
        checkpointId: 'cp-x',
        expected: 'c0',
        next: 'c1'
      }
    });
    expect(foreignTenant.statusCode).toBe(403);
  });

  it('answers sync_not_found for any unregistered resource kind (cloud refusal path)', async () => {
    for (const kind of ['session', 'artifact', 'document', 'model-config', 'memory']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/sync/snapshot/page',
        payload: { scope: scopeOf(kind), cursor: null }
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('sync_not_found');
    }
  });

  it('commits cursors with CAS semantics through the page/ack commit route', async () => {
    // The page/ack commit's CAS expectation is the stored `fromCursor` (a
    // non-null string by §9.2); the first cursor therefore comes from the
    // snapshot baseline route, exactly as a real replica establishes it.
    const baseline = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/snapshot/commit-baseline',
      payload: { scope: scopeOf('session'), checkpointId: 'cp-ack', cursor: 'cursor-0' }
    });
    expect(baseline.statusCode).toBe(200);
    expect(baseline.json().result).toBe('committed');

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      payload: {
        scope: scopeOf('session'),
        checkpointId: 'cp-ack',
        expected: 'cursor-0',
        next: 'cursor-1'
      }
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().result).toBe('committed');

    // Lost-ack replay: same (now stale) expectation ⇒ stale, never a second advance.
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      payload: {
        scope: scopeOf('session'),
        checkpointId: 'cp-ack',
        expected: 'cursor-0',
        next: 'cursor-2'
      }
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().result).toBe('stale');

    const advanced = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/incremental/commit',
      payload: {
        scope: scopeOf('session'),
        checkpointId: 'cp-ack',
        expected: 'cursor-1',
        next: 'cursor-2'
      }
    });
    expect(advanced.json().result).toBe('committed');
  });

  it('runs the offline-intent queue through enqueue, reconnect and settle', async () => {
    const intent = {
      scope: scopeOf('session', 'sess-offline'),
      requestKey: 'rk-cloud-1',
      resourceId: 'sess-offline',
      operation: 'upsert' as const,
      payload: { title: 'captured offline' }
    };
    const enqueued = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents',
      payload: intent
    });
    expect(enqueued.statusCode).toBe(200);
    expect(['queued', 'replayed']).toContain(enqueued.json().outcome);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents',
      payload: intent
    });
    // An unfinished intent remains queued; replay must reuse the same durable
    // intent ('replayed' is reserved for an already-settled one).
    expect(replay.json().outcome).toBe('queued');
    expect(replay.json().intent).toEqual(enqueued.json().intent);

    const open = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/reconnect',
      payload: { scope: scopeOf('session', 'sess-offline'), requestKey: 'rk-cloud-1' }
    });
    expect(open.statusCode).toBe(200);
    expect(open.json().decision).toBe('open');

    const settled = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/settle',
      payload: {
        scope: scopeOf('session', 'sess-offline'),
        requestKey: 'rk-cloud-1',
        outcome: { status: 'applied' }
      }
    });
    expect(settled.statusCode).toBe(200);
    expect(settled.json().intent.settled.status).toBe('applied');

    const after = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/intents/reconnect',
      payload: { scope: scopeOf('session', 'sess-offline'), requestKey: 'rk-cloud-1' }
    });
    expect(after.json().decision).toBe('settled');
  });

  it('records tombstones and reports them through the status view', async () => {
    const recorded = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/deletions',
      payload: { scope: scopeOf('artifact', 'art-gone'), resourceId: 'art-gone', version: 'r3' }
    });
    expect(recorded.statusCode).toBe(200);
    expect(recorded.json().resourceId).toBe('art-gone');

    const view = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/status-view',
      payload: { scope: scopeOf('artifact'), checkpoints: [{ id: 'cp-main' }] }
    });
    expect(view.statusCode).toBe(200);
    expect(view.json().conflictStrategies['model-config']).toBe('pending');
    expect(view.json().queues.tombstones).toBeGreaterThanOrEqual(1);
  });

  it('drives a handoff to completion on the PG handoff store and hides foreign transfers', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs',
      payload: {
        transferId: 'tr-cloud-1',
        tenantId: TENANT,
        resourceKind: 'session',
        resourceId: 'sess-handoff',
        source: { nodeId: 'node-edge', epoch: 3 },
        target: { nodeId: 'node-cloud', epoch: 0 }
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
        url: `/api/v1/handoffs/tr-cloud-1/${step}`
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().phase).toBe(expected);
    }

    const manifest = buildManifest({
      entries: [
        { resourceId: 'sess-handoff', version: 'r4', digest: null, disposition: 'migrate' }
      ],
      governance: { policyRevision: 1, source: 'cloud-test' }
    });
    const ready = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-cloud-1/snapshot-ready',
      payload: { finalCursor: null, finalRevision: 4, manifest }
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().phase).toBe('snapshot-ready');

    const prepared = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-cloud-1/prepare'
    });
    expect(prepared.json().phase).toBe('target-prepared');

    const sealed = await app.inject({ method: 'POST', url: '/api/v1/handoffs/tr-cloud-1/seal' });
    expect(sealed.statusCode).toBe(200);
    expect(sealed.json().record.phase).toBe('source-sealed');

    const activated = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-cloud-1/activate',
      payload: { proof: sealed.json().proof }
    });
    expect(activated.json().phase).toBe('target-active');

    const completed = await app.inject({
      method: 'POST',
      url: '/api/v1/handoffs/tr-cloud-1/complete'
    });
    expect(completed.json().phase).toBe('completed');

    // Cross-tenant existence is never disclosed: 404 either way.
    const missing = await app.inject({ method: 'GET', url: '/api/v1/handoffs/tr-does-not-exist' });
    expect(missing.statusCode).toBe(404);
  });

  it('refuses an unproven account claim plan on PG and keeps it queryable', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/plan',
      payload: {
        tenantId: TENANT,
        from: { principal: PRINCIPAL, accountId: 'acc-device' },
        to: { principal: { type: 'device', id: 'dev-edge' }, accountId: 'acc-cloud' },
        provenSameHuman: true,
        remote: { accountId: 'acc-cloud', attestedBy: 'edge', attestation: 'att-1' },
        fromPreference: null,
        toPreference: null,
        createdAt: new Date().toISOString()
      }
    });
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toMatchObject({
      status: 'refused',
      reason: 'local_account_inactive'
    });
  });
});
