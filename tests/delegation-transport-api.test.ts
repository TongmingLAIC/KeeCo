import { openTestLocalOwner } from './helpers/local-owner.js';
import type { InjectOptions } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import { delegationReceiveOrderResponseSchema } from '@keeco/contracts';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  RemoteDelegationService,
  SqlDelegationInboxStore,
  openSqliteDelegationInboxStore,
  type DelegationOrderIdentity,
  type DelegationOrderPayload,
  type RemoteDelegationExecutionPort
} from '@keeco/session';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';
import {
  createDelegationTargetResolver,
  createHttpDelegationTransport,
  DelegationTransportError,
  DelegationVersionUnsupportedError,
  registerDelegationTransportRoutes,
  type DelegationTargetDirectory
} from '../apps/api/src/delegation-transport.js';
import type { FastifyInstance } from 'fastify';

/**
 * EC-06a delegation transport routes + initiator wire (interfaces.md §9.6) —
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 *
 * The route layer is tested over A04's REAL RemoteDelegationService and the
 * REAL durable SqlDelegationInboxStore ('delegations' domain v1); only the
 * execution port is scripted — that is exactly the seam the host injects
 * (A04's AgentRun binding), so no facade behavior is faked. The H09 version
 * gate, R01 same-key replay, R07 divergent digest, R17 cancel barrier, R18
 * closed watermark and the R20 retention window are all driven through the
 * HTTP surface exactly as a remote initiator would. The R15 renewal face and
 * the R13 bounded pause (maxLiveOrders-capped store) are covered the same way.
 */

const HOST = '127.0.0.1';
const ORIGIN = `http://${HOST}`;
const COOKIE = 'keeco_session';
let TOKEN = 'tok-deleg-0123456789abcdef';
let TENANT = 'tenant-local';
const AUTH = { host: HOST, origin: ORIGIN, cookie: `${COOKIE}=${TOKEN}` };

/** The scripted host seam: only submit/cancel/inspect/loadResult are fake. */
function scriptedExecution() {
  let submitCount = 0;
  let cancelCount = 0;
  const results = new Map<string, unknown>();
  const inspectStates = new Map<
    string,
    | { status: 'live'; phase: string }
    | { status: 'succeeded'; outputDigest: string | null }
    | { status: 'failed' | 'canceled'; failureDigest: string | null }
  >();
  return {
    get submitCount(): number {
      return submitCount;
    },
    get cancelCount(): number {
      return cancelCount;
    },
    setResult(runId: string, value: unknown): void {
      results.set(runId, value);
    },
    setInspect(
      runId: string,
      facts:
        | { status: 'live'; phase: string }
        | { status: 'succeeded'; outputDigest: string | null }
        | { status: 'failed' | 'canceled'; failureDigest: string | null }
    ): void {
      inspectStates.set(runId, facts);
    },
    port: {
      submit: async (
        order: Parameters<RemoteDelegationExecutionPort['submit']>[0]
      ): Promise<
        | { outcome: 'submitted'; runId: string }
        | { outcome: 'unavailable' }
        | {
            outcome: 'refused';
            reason:
              'budget_unprepared' | 'authority_ceiling' | 'materials_missing' | 'order_conflict';
          }
      > => {
        submitCount += 1;
        if (order.hardDeadline <= order.receivedAt) {
          return { outcome: 'refused', reason: 'authority_ceiling' };
        }
        const runId = `run-${order.orderKey}`;
        inspectStates.set(runId, { status: 'live', phase: 'dispatch' });
        return { outcome: 'submitted', runId };
      },
      cancel: async (
        runId: string
      ): Promise<{ outcome: 'requested' } | { outcome: 'terminal'; status: string }> => {
        cancelCount += 1;
        const facts = inspectStates.get(runId);
        if (facts && facts.status !== 'live') {
          return { outcome: 'terminal', status: facts.status };
        }
        inspectStates.set(runId, { status: 'canceled', failureDigest: 'cancel' });
        return { outcome: 'requested' };
      },
      inspect: async (runId: string) => inspectStates.get(runId) ?? null,
      loadResult: async (runId: string) => results.get(runId) ?? null
    } satisfies RemoteDelegationExecutionPort
  };
}

const identity = (orderKey: string, seq: number, digest = 'digest-a'): DelegationOrderIdentity => ({
  orderKey,
  initiatorScope: 'edge:device-3',
  initiatorSeq: seq,
  orderDigest: digest
});

const payload = (over: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
  taskPrompt: 'Summarize the staged material',
  resultSchema: { type: 'object' },
  context: { workspace: 'ws-1' },
  authorityCeiling: { tools: ['read'] },
  hardDeadline: Date.now() + 60_000,
  budgetReference: null,
  materials: null,
  materialsDigest: 'mat-digest-1',
  sessionRef: 'ses-9',
  delegationRef: 'dlg-9',
  ...over
});

describe('delegation transport routes (target side)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let execution: ReturnType<typeof scriptedExecution>;
  let service: RemoteDelegationService;
  let currentTime: number;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-deleg-transport-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);
    const inbox = await openSqliteDelegationInboxStore(database);
    execution = scriptedExecution();
    currentTime = Date.now();
    service = new RemoteDelegationService({
      inbox,
      execution: execution.port,
      retentionMs: 1_000,
      now: () => new Date(currentTime)
    });
    const owners = await openTestLocalOwner(database);
    const bootstrap = await owners.bootstrap({ ip: HOST, userAgent: 'isolated-transport' });
    TOKEN = bootstrap.token;
    TENANT = bootstrap.owner.tenantId;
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
    registerDelegationTransportRoutes(app, {
      service,
      // Mirrors the real composition resolver: no local session ⇒ throws
      // (the route maps that to its honest 401 — see the device-path describe
      // for the Bearer path this host cannot judge).
      resolvePrincipal: (request) => {
        if (!request.localActor) {
          throw new Error('Delegation transport reached without a local session');
        }
        return { tenantId: TENANT };
      }
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const receive = (
    body: NonNullable<InjectOptions['payload']>,
    headers: NonNullable<InjectOptions['headers']> = AUTH
  ) => app.inject({ method: 'POST', url: '/api/v1/delegation-orders', headers, payload: body });

  const order = (
    over: {
      protocolVersion?: number;
      tenantId?: string;
      identity?: DelegationOrderIdentity;
      payload?: DelegationOrderPayload;
    } = {}
  ) => ({
    protocolVersion: over.protocolVersion ?? 1,
    tenantId: over.tenantId ?? TENANT,
    identity: over.identity ?? identity('order-1', 1),
    payload: over.payload ?? payload()
  });

  it('gates on the local session, validates the body and owns the tenant', async () => {
    const anonymous = await receive(order(), { host: HOST, origin: ORIGIN });
    expect(anonymous.statusCode).toBe(401);

    const malformed = await receive({ protocolVersion: 1, tenantId: TENANT });
    expect(malformed.statusCode).toBe(400);

    const foreign = await receive(order({ tenantId: 'tenant-someone-else' }));
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('delegation_scope_mismatch');
  });

  it('rejects an unlisted protocol version visibly with the supported list (H09)', async () => {
    const response = await receive(order({ protocolVersion: 2 }));
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error.code).toBe('delegation_version_unsupported');
    expect(body.error.supportedProtocolVersions).toEqual([1]);
    // Nothing was admitted behind the rejected envelope.
    expect(execution.submitCount).toBe(0);
  });

  it('admits an order durably and answers through the frozen DTO (R01 base)', async () => {
    const response = await receive(order());
    expect(response.statusCode).toBe(200);
    const parsed = delegationReceiveOrderResponseSchema.safeParse(response.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.kind).toBe('created');
    if (parsed.data.kind !== 'created') throw new Error('Expected accepted order receipt');
    expect(parsed.data.receipt.state).toBe('accepted');
    expect(parsed.data.receipt.runId).toBe('run-order-1');
    // R15 widening: store twins always set the effective deadline — a receipt
    // WITHOUT it would no longer parse (strict schema), so pin its presence.
    expect(typeof parsed.data.receipt.hardDeadline).toBe('number');
    expect(execution.submitCount).toBe(1);
  });

  it('replays the standing receipt on the same key + digest without a second run (R01)', async () => {
    const response = await receive(order());
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('receipt');
    expect(body.receipt.state).toBe('accepted');
    expect(body.receipt.runId).toBe('run-order-1');
    expect(execution.submitCount).toBe(1);
  });

  it('surfaces a divergent replay as the standing receipt, never a second execution (R07)', async () => {
    const response = await receive(
      order({
        identity: identity('order-1', 1, 'digest-b'),
        payload: payload({ taskPrompt: 'Divergent' })
      })
    );
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.receipt.state).toBe('accepted');
    expect(body.receipt.runId).toBe('run-order-1');
    expect(execution.submitCount).toBe(1);
  });

  it('rejects an order whose initiator sequence is at or below the closed watermark (R18)', async () => {
    // Receiving live work does not close its window. Only retained terminal
    // orders advance the watermark when collected.
    const closedScope = 'edge:closed-device';
    await receive(
      order({
        identity: { ...identity('order-collected', 1), initiatorScope: closedScope },
        payload: payload({ hardDeadline: currentTime - 1000 })
      })
    );
    const inbox = new SqlDelegationInboxStore(sqliteEngine(database));
    await inbox.collectRetained(TENANT, new Date(currentTime + 2000), 100);
    const response = await receive(
      order({ identity: { ...identity('order-stale', 1), initiatorScope: closedScope } })
    );
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('rejected');
    expect(body.receipt.rejectReason).toBe('window_closed');
    // Watermark rejections have no durable row — the receipt answers.
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-stale/receipt',
      headers: AUTH
    });
    expect(missing.statusCode).toBe(404);
  });

  it('durably rejects an order whose hard deadline already passed (R06)', async () => {
    const response = await receive(
      order({
        identity: identity('order-late', 2),
        payload: payload({ hardDeadline: currentTime - 1_000 })
      })
    );
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('rejected');
    expect(body.receipt.rejectReason).toBe('hard_deadline_passed');
  });

  it('enforces the cancel barrier and reports canceling with the run attached (R17)', async () => {
    const cancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      headers: AUTH,
      payload: { protocolVersion: 1, tenantId: TENANT, orderKey: 'order-1' }
    });
    expect(cancel.statusCode).toBe(200);
    const body = cancel.json();
    expect(body.outcome).toBe('canceling');
    expect(body.receipt.state).toBe('canceling');
    expect(body.receipt.runId).toBe('run-order-1');
    expect(execution.cancelCount).toBe(1);
  });

  it('answers unknown-order cancels with 404, a fact rather than an error body (R19)', async () => {
    const cancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-never/cancel',
      headers: AUTH,
      payload: { protocolVersion: 1, tenantId: TENANT, orderKey: 'order-never' }
    });
    expect(cancel.statusCode).toBe(404);
  });

  it('refuses a cancel whose body and path name different orders', async () => {
    const cancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      headers: AUTH,
      payload: { protocolVersion: 1, tenantId: TENANT, orderKey: 'order-other' }
    });
    expect(cancel.statusCode).toBe(400);
  });

  it('serves receipts, results inside retention and result_expired after it (R20)', async () => {
    // A fresh completed order via the target-side convergence pass.
    const accepted = await receive(order({ identity: identity('order-ok', 3) }));
    expect(accepted.json().receipt.runId).toBe('run-order-ok');
    execution.setResult('run-order-ok', { summary: 'done' });
    execution.setInspect('run-order-ok', { status: 'succeeded', outputDigest: 'sha256:out' });
    const converged = await service.converge(TENANT, 10);
    expect(converged.some((r) => r.orderKey === 'order-ok' && r.outcome === 'settled')).toBe(true);

    const receipt = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-ok/receipt',
      headers: AUTH
    });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json().receipt.state).toBe('completed');

    const inside = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-ok/result',
      headers: AUTH
    });
    expect(inside.statusCode).toBe(200);
    expect(inside.json()).toEqual({ status: 'loaded', value: { summary: 'done' } });

    // Past the retention window the receipt expires lazily and the payload
    // is gone — the digest remains as the honest record.
    currentTime += 2_000;
    const expired = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-ok/receipt',
      headers: AUTH
    });
    expect(expired.json().receipt.state).toBe('result_expired');
    const outside = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-ok/result',
      headers: AUTH
    });
    expect(outside.json()).toEqual({ status: 'unavailable' });
  });

  it('renews an admitted order over the wire: applied carries the extended deadline, replays and conflicts stay honest (R15)', async () => {
    // A fresh accepted order — renewal's own key, far above every seq used so
    // far, so the case never depends on the ones above it.
    const admitted = await receive(order({ identity: identity('order-renew-1', 20) }));
    expect(admitted.json().receipt.state).toBe('accepted');

    const extended = currentTime + 120_000;
    const renew = (
      over: Partial<{ orderKey: string; renewalSeq: number; extendedDeadline: number }> = {}
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/delegation-orders/order-renew-1/renew',
        headers: AUTH,
        payload: {
          protocolVersion: 1,
          tenantId: TENANT,
          orderKey: 'order-renew-1',
          renewalSeq: 1,
          extendedDeadline: extended,
          requestedAt: currentTime,
          ...over
        }
      });

    const applied = await renew();
    expect(applied.statusCode).toBe(200);
    const appliedBody = applied.json();
    expect(appliedBody.outcome).toBe('applied');
    // R15: the receipt's EFFECTIVE deadline is the extended one — the exact
    // field the wire DTO was widened to carry.
    expect(appliedBody.receipt.hardDeadline).toBe(extended);

    // Same (orderKey, renewalSeq) + same deadline ⇒ the standing verdict.
    const replay = await renew();
    expect(replay.statusCode).toBe(200);
    expect(replay.json().outcome).toBe('replay');

    // Same seq with a divergent deadline ⇒ R07's rule at the renewal boundary.
    const conflict = await renew({ extendedDeadline: extended + 60_000 });
    expect(conflict.statusCode).toBe(200);
    expect(conflict.json().outcome).toBe('conflict');
    expect(conflict.json().receipt.hardDeadline).toBe(extended);

    // Unknown order (post-GC) is a 404 fact, not a rejected body.
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-never/renew',
      headers: AUTH,
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        orderKey: 'order-never',
        renewalSeq: 1,
        extendedDeadline: extended,
        requestedAt: currentTime
      }
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('delegation_order_not_found');

    // The renew face enforces the same gates as receive: body/path agreement
    // and the H09 version check come before the facade.
    const mismatch = await renew({ orderKey: 'order-other', renewalSeq: 2 });
    expect(mismatch.statusCode).toBe(400);
    const badVersion = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-renew-1/renew',
      headers: AUTH,
      payload: {
        protocolVersion: 9,
        tenantId: TENANT,
        orderKey: 'order-renew-1',
        renewalSeq: 2,
        extendedDeadline: extended,
        requestedAt: currentTime
      }
    });
    expect(badVersion.statusCode).toBe(400);
    expect(badVersion.json().error.code).toBe('delegation_version_unsupported');
  });
});

describe('delegation transport bounded pause (R13, A04 round 16)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let execution: ReturnType<typeof scriptedExecution>;
  let service: RemoteDelegationService;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-deleg-pause-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);
    // THE capacity is the story: one live order — the store's construction
    // option, exactly as the host would configure a bounded queue.
    const inbox = await openSqliteDelegationInboxStore(database, { maxLiveOrders: 1 });
    execution = scriptedExecution();
    const frozen = Date.now();
    service = new RemoteDelegationService({
      inbox,
      execution: execution.port,
      retentionMs: 60_000,
      now: () => new Date(frozen)
    });
    const owners = await openTestLocalOwner(database);
    const bootstrap = await owners.bootstrap({ ip: HOST, userAgent: 'isolated-transport' });
    TOKEN = bootstrap.token;
    TENANT = bootstrap.owner.tenantId;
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
    registerDelegationTransportRoutes(app, {
      service,
      resolvePrincipal: (request) => {
        if (!request.localActor) {
          throw new Error('Delegation transport reached without a local session');
        }
        return { tenantId: TENANT };
      }
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const receiveAtCapacity = (key: string, seq: number) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: AUTH,
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        identity: identity(key, seq),
        payload: payload()
      }
    });

  it('pauses a FRESH order at capacity with zero durable trace; known keys still answer; a drained queue admits the retry', async () => {
    // The one live slot is taken.
    const first = await receiveAtCapacity('order-p1', 1);
    expect(first.json().kind).toBe('created');

    // A fresh key at capacity: transient pause — 200, reason, NO receipt.
    const paused = await receiveAtCapacity('order-p2', 2);
    expect(paused.statusCode).toBe(200);
    const pausedBody = paused.json();
    expect(pausedBody).toEqual({ kind: 'paused', reason: 'queue_full' });
    // The paused shape is a first-class DTO member, not an ad-hoc body.
    expect(delegationReceiveOrderResponseSchema.safeParse(pausedBody).success).toBe(true);
    // Zero durable trace: no row, no watermark — the key simply never landed.
    const ghost = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-p2/receipt',
      headers: AUTH
    });
    expect(ghost.statusCode).toBe(404);
    expect(execution.submitCount).toBe(1);

    // A KNOWN key is never paused — the capacity probe is for fresh keys only;
    // the standing receipt answers from the durable row.
    const replay = await receiveAtCapacity('order-p1', 1);
    expect(replay.json().kind).toBe('receipt');
    expect(replay.json().receipt.state).toBe('accepted');

    // Once the live order settles, the same fresh key retries through the
    // normal pipeline — the pause left nothing behind to conflict with.
    execution.setResult('run-order-p1', { summary: 'done' });
    execution.setInspect('run-order-p1', { status: 'succeeded', outputDigest: 'sha256:out' });
    const converged = await service.converge(TENANT, 10);
    expect(converged.some((r) => r.orderKey === 'order-p1' && r.outcome === 'settled')).toBe(true);
    const retried = await receiveAtCapacity('order-p2', 2);
    expect(retried.json().kind).toBe('created');
    expect(retried.json().receipt.runId).toBe('run-order-p2');
  });
});

describe('delegation transport device-credential path (03b, §9.6 amendment)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let execution: ReturnType<typeof scriptedExecution>;
  /** Scripted judge standing in for A02's DeviceSubjectAuthorizer seam. */
  let judgeCalls: Array<{ deviceKey: string; tenantId?: string }>;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-deleg-device-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);
    const inbox = await openSqliteDelegationInboxStore(database);
    execution = scriptedExecution();
    const service = new RemoteDelegationService({
      inbox,
      execution: execution.port,
      retentionMs: 60_000
    });
    judgeCalls = [];
    const owners = await openTestLocalOwner(database);
    const bootstrap = await owners.bootstrap({ ip: HOST, userAgent: 'isolated-transport' });
    TOKEN = bootstrap.token;
    TENANT = bootstrap.owner.tenantId;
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
    registerDelegationTransportRoutes(app, {
      service,
      deviceSubjects: {
        judge: async (input) => {
          judgeCalls.push(input);
          if (input.deviceKey === 'devkey-good')
            return { allowed: true, reason: 'allowed', tenantId: input.tenantId ?? TENANT };
          if (input.deviceKey === 'devkey-other-tenant')
            return { allowed: true, reason: 'allowed', tenantId: 'tenant-not-yours' };
          return { allowed: false, reason: 'credential_blocked' };
        }
      },
      resolvePrincipal: (request) => {
        if (!request.localActor) {
          throw new Error('Delegation transport reached without a local session');
        }
        return { tenantId: TENANT };
      }
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const bearer = (key: string): NonNullable<InjectOptions['headers']> => ({
    host: HOST,
    origin: ORIGIN,
    authorization: `Bearer ${key}`
  });

  it('admits a Bearer-authenticated order through the device judge (no cookie)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: bearer('devkey-good'),
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        identity: identity('device-order-1', 1, 'digest-device-1'),
        payload: payload()
      }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('created');
    expect(body.receipt.state).toBe('accepted');
    expect(body.receipt.runId).toBe('run-device-order-1');
    // The judge saw the body tenant — the scope the verdict was given in.
    expect(judgeCalls.at(-1)).toEqual({ deviceKey: 'devkey-good', tenantId: TENANT });
  });

  it('answers a typed 403 with the reason when the judge denies the credential', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: bearer('devkey-dead'),
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        identity: identity('device-order-2', 2, 'digest-device-2'),
        payload: payload()
      }
    });
    expect(response.statusCode).toBe(403);
    const body = response.json();
    expect(body.error.code).toBe('delegation_principal_denied');
    expect(body.error.reason).toBe('credential_blocked');
    expect(execution.submitCount).toBe(1); // only the admitted order above
  });

  it('still refuses a judge tenant that is not the body tenant (scope check is real)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: bearer('devkey-other-tenant'),
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        identity: identity('device-order-3', 3, 'digest-device-3'),
        payload: payload()
      }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('delegation_scope_mismatch');
    expect(execution.submitCount).toBe(1);
  });

  it('polls receipts with a Bearer credential and no body (tenant derived by the judge)', async () => {
    const receipt = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/device-order-1/receipt',
      headers: bearer('devkey-good')
    });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json().receipt.state).toBe('accepted');
    // No body ⇒ the judge was asked without a tenantId.
    expect(judgeCalls.at(-1)).toEqual({ deviceKey: 'devkey-good' });

    const result = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/device-order-1/result',
      headers: bearer('devkey-good')
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ status: 'unavailable' });
  });

  it('falls back fail-closed: a Bearer key this host cannot judge finds no session either', async () => {
    // The FIRST app's stack has no deviceSubjects — exercised here on this
    // stack by calling with a Bearer key while the judge rejects it is the
    // typed path above; the no-judge-configured case is the composition
    // default and is pinned by personal-local-composition (Bearer unknown
    // credential → 403). Here: anonymous, no Bearer at all ⇒ honest 401.
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: { host: HOST, origin: ORIGIN },
      payload: {
        protocolVersion: 1,
        tenantId: TENANT,
        identity: identity('device-order-4', 4, 'digest-device-4'),
        payload: payload()
      }
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('delegation_authentication_required');
  });
});

describe('delegation transport client (initiator side)', () => {
  const jsonResponse = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });

  it('maps connectivity failures to unreachable and nothing else to it', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://127.0.0.1:1',
      tenantId: TENANT,
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch
    });
    const outcome = await transport.receiveOrder(TENANT, identity('c-1', 1), payload());
    expect(outcome).toEqual({ kind: 'unreachable' });
  });

  it('throws the typed version failure instead of unreachable (H09)', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async () =>
        jsonResponse(400, {
          error: {
            code: 'delegation_version_unsupported',
            message: 'Protocol version 9 is not supported',
            supportedProtocolVersions: [1, 2]
          }
        })) as unknown as typeof fetch
    });
    await expect(
      transport.receiveOrder(TENANT, identity('c-2', 1), payload())
    ).rejects.toBeInstanceOf(DelegationVersionUnsupportedError);
    try {
      await transport.readReceipt(TENANT, 'c-2');
      expect.unreachable('readReceipt must surface version failures too');
    } catch (error) {
      expect(error).toBeInstanceOf(DelegationVersionUnsupportedError);
      expect((error as DelegationVersionUnsupportedError).supported).toEqual([1, 2]);
    }
  });

  it('surfaces other target errors as typed transport failures', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async () =>
        jsonResponse(403, {
          error: {
            code: 'delegation_scope_mismatch',
            message: 'Delegation tenant is not the caller'
          }
        })) as unknown as typeof fetch
    });
    await expect(transport.receiveCancel(TENANT, 'c-3')).rejects.toBeInstanceOf(
      DelegationTransportError
    );
  });

  it('passes order responses and result availability through verbatim', async () => {
    const receipt = {
      orderKey: 'c-4',
      state: 'accepted',
      runId: 'run-c-4',
      rejectReason: null,
      resultDigest: null,
      resultRetainedUntil: null
    };
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const url = String(_url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith('/api/v1/delegation-orders') && init?.method === 'POST') {
          expect(body.protocolVersion).toBe(1);
          expect(body.tenantId).toBe(TENANT);
          return jsonResponse(200, { kind: 'created', receipt });
        }
        if (url.endsWith('/receipt')) {
          return jsonResponse(200, { receipt });
        }
        if (url.endsWith('/result')) {
          return jsonResponse(200, { status: 'loaded', value: { ok: true } });
        }
        return jsonResponse(404, {
          error: { code: 'delegation_order_not_found', message: 'none' }
        });
      }) as unknown as typeof fetch
    });
    const orderOutcome = await transport.receiveOrder(TENANT, identity('c-4', 1), payload());
    expect(orderOutcome).toEqual({ kind: 'created', receipt });
    const receiptOutcome = await transport.readReceipt(TENANT, 'c-4');
    expect(receiptOutcome).toEqual(receipt);
    const resultOutcome = await transport.readResult(TENANT, 'c-4');
    expect(resultOutcome).toEqual({ status: 'loaded', value: { ok: true } });
  });

  it('refuses to speak for a tenant the transport is not scoped to', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async () => {
        throw new Error('must not be called');
      }) as unknown as typeof fetch
    });
    await expect(
      transport.receiveOrder('tenant-other', identity('c-5', 1), payload())
    ).rejects.toBeInstanceOf(DelegationTransportError);
  });

  it('passes the R13 paused answer through verbatim — no receipt is fabricated for it', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async () =>
        jsonResponse(200, { kind: 'paused', reason: 'queue_full' })) as unknown as typeof fetch
    });
    const outcome = await transport.receiveOrder(TENANT, identity('c-6', 1), payload());
    // Transient pause is a REAL target answer: surfaced as-is for the caller's
    // pending_admission mapping, never folded into unreachable (retryable
    // silence) and never dressed up as a receipt-shaped body.
    expect(outcome).toEqual({ kind: 'paused', reason: 'queue_full' });
  });

  it('renews through the wire: the seq-keyed body carries version and tenant; outcomes pass verbatim', async () => {
    const receipt = {
      orderKey: 'c-7',
      state: 'accepted',
      runId: 'run-c-7',
      rejectReason: null,
      resultDigest: null,
      resultRetainedUntil: null,
      hardDeadline: 123
    };
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(_url)).toBe('http://target.invalid/api/v1/delegation-orders/c-7/renew');
        expect(init?.method).toBe('POST');
        // The initiator never invents the envelope fields: version and tenant
        // are stamped by the transport, the renewal triplet rides verbatim.
        expect(JSON.parse(String(init?.body))).toEqual({
          protocolVersion: 1,
          tenantId: TENANT,
          orderKey: 'c-7',
          renewalSeq: 2,
          extendedDeadline: 123,
          requestedAt: 456
        });
        return jsonResponse(200, { outcome: 'applied', receipt });
      }) as unknown as typeof fetch
    });
    const outcome = await transport.renewOrder(TENANT, 'c-7', {
      renewalSeq: 2,
      extendedDeadline: 123,
      requestedAt: 456
    });
    expect(outcome).toEqual({ outcome: 'applied', receipt });
  });

  it('sends no Authorization header when the composition supplies no credential', async () => {
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(new Headers(init?.headers).get('authorization')).toBeNull();
        return jsonResponse(200, {
          kind: 'created',
          receipt: {
            orderKey: 'c-8',
            state: 'accepted',
            runId: 'run-c-8',
            rejectReason: null,
            resultDigest: null,
            resultRetainedUntil: null
          }
        });
      }) as unknown as typeof fetch
    });
    const outcome = await transport.receiveOrder(TENANT, identity('c-8', 1), payload());
    expect((outcome as { kind?: string }).kind).toBe('created');
    expect((outcome as { receipt?: { orderKey?: string } }).receipt?.orderKey).toBe('c-8');
  });
});

describe('delegation transport initiator credentials (A04 request 13, resume item 2)', () => {
  const jsonResponse = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });

  const receiptOf = (orderKey: string) => ({
    orderKey,
    state: 'accepted',
    runId: `run-${orderKey}`,
    rejectReason: null,
    resultDigest: null,
    resultRetainedUntil: null
  });

  it('carries the live credential as a Bearer header on every request', async () => {
    let calls = 0;
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      credential: { credential: async () => ({ kind: 'ok', deviceKey: 'dev-key-1' }) },
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer dev-key-1');
        const orderKey = `k-${calls}`;
        return jsonResponse(200, { kind: 'created', receipt: receiptOf(orderKey) });
      }) as unknown as typeof fetch
    });
    // Three different entries — every one must leave with the header, including
    // the bodyless GETs (receipt/result polling is where a missing header is
    // easiest to overlook).
    await transport.receiveOrder(TENANT, identity('k-1', 1), payload());
    await transport.readReceipt(TENANT, 'k-1');
    await transport.readResult(TENANT, 'k-1');
    expect(calls).toBe(3);
  });

  it('picks up a rotated key on the very next call — no construction-time capture', async () => {
    let current = 'dev-key-old';
    const seen: string[] = [];
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      // LIVE source: whatever the provider holds NOW is what goes on the wire.
      credential: { credential: async () => ({ kind: 'ok', deviceKey: current }) },
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get('authorization') ?? '');
        return jsonResponse(200, { kind: 'created', receipt: receiptOf('k-2') });
      }) as unknown as typeof fetch
    });
    await transport.receiveOrder(TENANT, identity('k-2', 1), payload());
    current = 'dev-key-new';
    await transport.receiveCancel(TENANT, 'k-2');
    expect(seen).toEqual(['Bearer dev-key-old', 'Bearer dev-key-new']);
  });

  it('refuses locally and sends NOTHING when the credential is revoked', async () => {
    let fetchCalls = 0;
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      credential: {
        credential: async () => ({ kind: 'unavailable', reason: 'credential revoked on target' })
      },
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse(200, {});
      }) as unknown as typeof fetch
    });
    // A local refusal is a typed failure — NOT 'unreachable' (connectivity
    // stays fetch-only) and NOT a doomed request the target would only deny.
    try {
      await transport.receiveOrder(TENANT, identity('k-3', 1), payload());
      expect.unreachable('a revoked credential must refuse before any request');
    } catch (error) {
      expect(error).toBeInstanceOf(DelegationTransportError);
      expect((error as DelegationTransportError).code).toBe('delegation_credential_unavailable');
      expect((error as DelegationTransportError).status).toBe(0);
    }
    expect(fetchCalls).toBe(0);
  });

  it('classifies a THROWING credential source as the typed local refusal — never unreachable', async () => {
    let fetchCalls = 0;
    const sourceFailure = Object.assign(new Error('vault locked'), {
      code: 'OUTBOUND_SECRETS_UNAVAILABLE'
    });
    const transport = createHttpDelegationTransport({
      baseUrl: 'http://target.invalid',
      tenantId: TENANT,
      credential: {
        // 03b sealed storage: a row the store cannot open (locked vault,
        // tampered ciphertext, missing key) surfaces as a THROW, not as the
        // 'unavailable' answer. It is still "no usable credential", so it
        // must refuse locally — falling through to the fetch-level catch
        // would report a credential failure as network unreachable and the
        // initiator would keep re-driving instead of surfacing the refusal.
        credential: async () => {
          throw sourceFailure;
        }
      },
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse(200, {});
      }) as unknown as typeof fetch
    });
    try {
      await transport.receiveOrder(TENANT, identity('k-4', 1), payload());
      expect.unreachable('a throwing credential source must refuse before any request');
    } catch (error) {
      expect(error).toBeInstanceOf(DelegationTransportError);
      expect((error as DelegationTransportError).code).toBe('delegation_credential_unavailable');
      expect((error as DelegationTransportError).status).toBe(0);
      expect((error as DelegationTransportError).message).toContain('vault locked');
      // The typed source failure rides along as `cause`, so a locked vault
      // (OUTBOUND_SECRETS_UNAVAILABLE) stays distinguishable from a tampered
      // ciphertext without adding a wire code.
      expect((error as DelegationTransportError).cause).toBe(sourceFailure);
    }
    expect(fetchCalls).toBe(0);
  });
});

describe('delegation target resolver (multi-target initiator routing)', () => {
  const jsonResponse = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });

  const receiptOf = (orderKey: string) => ({
    orderKey,
    state: 'accepted',
    runId: `run-${orderKey}`,
    rejectReason: null,
    resultDigest: null,
    resultRetainedUntil: null
  });

  it('answers unreachable for every entry of an unrouted target — no fabricated denial', async () => {
    const directory: DelegationTargetDirectory = { resolve: async () => null };
    const resolver = createDelegationTargetResolver(directory);
    const port = resolver('edge:unknown-host');
    await expect(port.receiveOrder(TENANT, identity('r-1', 1), payload())).resolves.toEqual({
      kind: 'unreachable'
    });
    await expect(port.receiveCancel(TENANT, 'r-1')).resolves.toEqual({ outcome: 'unreachable' });
    await expect(
      port.renewOrder(TENANT, 'r-1', { renewalSeq: 1, extendedDeadline: 10, requestedAt: 1 })
    ).resolves.toEqual({ outcome: 'unreachable' });
    await expect(port.readReceipt(TENANT, 'r-1')).resolves.toBe('unreachable');
    await expect(port.readResult(TENANT, 'r-1')).resolves.toBe('unreachable');
  });

  it('routes each targetScope to its own endpoint with its own credential', async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(url),
        auth: new Headers(init?.headers).get('authorization') ?? ''
      });
      return jsonResponse(200, { kind: 'created', receipt: receiptOf('r-2') });
    }) as unknown as typeof fetch;
    const directory: DelegationTargetDirectory = {
      resolve: async (targetScope) =>
        targetScope === 'edge:alpha'
          ? {
              baseUrl: 'http://alpha.invalid',
              tenantId: TENANT,
              credential: { credential: async () => ({ kind: 'ok', deviceKey: 'key-alpha' }) }
            }
          : {
              baseUrl: 'http://beta.invalid',
              tenantId: TENANT,
              credential: { credential: async () => ({ kind: 'ok', deviceKey: 'key-beta' }) }
            }
    };
    const resolver = createDelegationTargetResolver(directory, { fetchImpl });
    await resolver('edge:alpha').receiveOrder(TENANT, identity('r-2', 1), payload());
    await resolver('edge:beta').receiveOrder(TENANT, identity('r-3', 1), payload());
    expect(seen.map((entry) => [entry.url, entry.auth])).toEqual([
      ['http://alpha.invalid/api/v1/delegation-orders', 'Bearer key-alpha'],
      ['http://beta.invalid/api/v1/delegation-orders', 'Bearer key-beta']
    ]);
  });

  it('re-resolves the directory per dispatch — an endpoint move takes effect immediately', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      seen.push(String(url));
      return jsonResponse(200, { kind: 'created', receipt: receiptOf('r-4') });
    }) as unknown as typeof fetch;
    let baseUrl = 'http://old-endpoint.invalid';
    const directory: DelegationTargetDirectory = {
      resolve: async () => ({ baseUrl, tenantId: TENANT })
    };
    const resolver = createDelegationTargetResolver(directory, { fetchImpl });
    const port = resolver('edge:mobile-1');
    await port.receiveOrder(TENANT, identity('r-4', 1), payload());
    baseUrl = 'http://new-endpoint.invalid';
    await port.readReceipt(TENANT, 'r-4');
    // The SAME port object follows the durable row's targetScope through the
    // live directory — the endpoint is never a static table captured at boot.
    expect(seen).toEqual([
      'http://old-endpoint.invalid/api/v1/delegation-orders',
      'http://new-endpoint.invalid/api/v1/delegation-orders/r-4/receipt'
    ]);
  });
});
