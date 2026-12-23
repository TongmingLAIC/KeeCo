import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  InMemoryRunStore,
  remoteRunContinuationReference,
  sealRemoteRunContinuation
} from '@keeco/agent-runtime';
import { ResumableMaterialTransfer } from '@keeco/artifacts';
import { Context } from '@keeco/cordis';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PeerConnectionsService,
  PeerRelayClient,
  generatePeerCertificate
} from '@keeco/connections';
import {
  openSqliteAccountConnections,
  openSqliteDeviceTrustStore,
  openSqliteLocalOwnerStore,
  PeerAuthorizationStore,
  openSqlitePeerTrustStore,
  type PeerCertificate
} from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { PeerFiles } from '@keeco/plugins/project-files';
import { SecretsAccess } from '@keeco/secrets';
import {
  InMemorySessionStore,
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  openSqliteDelegationInboxStore,
  createMemorySessionCore,
  delegationMaterialsDigest,
  delegationOrderDigest,
  type DelegationOrderPayload
} from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { LocalPeerDelegation } from '../apps/api/src/local-peer-delegation.js';
import { LocalPeerRelay } from '../apps/api/src/local-peer-relay.js';
import { LocalPeerSync } from '../apps/api/src/local-peer-sync.js';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';
import { registerSessionEventRoutes } from '../apps/api/src/session-events.js';
import { allowedSessionApplication } from './helpers/session-application.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function tempDb(name = 'authority.sqlite') {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-thermal-loops-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(dir, name));
  cleanups.push(() => db.close());
  return { dir, db };
}

describe('Phase 2 SQLite trust and idle runtime loops', () => {
  it('skips SQLite queries and trustFloorBump writes in LocalPeerRelay while idle and refreshes on writeRevision changes', async () => {
    const { db } = await tempDb('identity.sqlite');
    const key = randomBytes(32);
    const secrets = new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'test-key', key }),
      historical: async () => null
    });
    const sealer = new SecretsAccessOutboundSealer(secrets);
    const accounts = await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 86400000,
      deviceName: 'local',
      sealer
    });
    await accounts.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
    const credentials = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
    const links = openSqliteAccountConnections(db, sealer);
    const clock = Date.now();
    const trust = await openSqlitePeerTrustStore(db, sealer, () => new Date(clock), {
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    });
    const service = new PeerConnectionsService(trust, { addresses: () => [] });
    const relay = new LocalPeerRelay({ peer: service, credentials, links, database: db });
    cleanups.push(() => relay.close());
    cleanups.push(() => service.close());

    await relay.refresh();
    const initialRev = db.writeRevision();
    const querySpy = vi.spyOn(db, 'query');
    const txSpy = vi.spyOn(db, 'transaction');

    await new Promise((resolve) => setTimeout(resolve, 1250));
    expect(querySpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(db.writeRevision()).toBe(initialRev);

    await db.query('CREATE TABLE IF NOT EXISTS _probe_rev (id TEXT PRIMARY KEY)');
    await db.query("INSERT INTO _probe_rev VALUES ('x')");
    expect(db.writeRevision()).toBeGreaterThan(initialRev);
    querySpy.mockClear();

    await vi.waitFor(() => expect(querySpy).toHaveBeenCalled(), { timeout: 2500 });
    expect(txSpy).not.toHaveBeenCalled();
  });

  it('does not cache a stale writeRevision in LocalPeerRelay when a write commits mid-refresh', async () => {
    const { db } = await tempDb('identity-toctou.sqlite');
    const key = randomBytes(32);
    const secrets = new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'test-key', key }),
      historical: async () => null
    });
    const sealer = new SecretsAccessOutboundSealer(secrets);
    const accounts = await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 86400000,
      deviceName: 'local',
      sealer
    });
    await accounts.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
    const credentials = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
    const links = openSqliteAccountConnections(db, sealer);
    const trust = await openSqlitePeerTrustStore(db, sealer, () => new Date(), {
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    });
    const service = new PeerConnectionsService(trust, { addresses: () => [] });
    const relay = new LocalPeerRelay({ peer: service, credentials, links, database: db });
    cleanups.push(() => relay.close());
    cleanups.push(() => service.close());

    await relay.refresh();

    const entered = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const origRemoteWindows = trust.remoteWindows.bind(trust);
    const remoteWindowsSpy = vi.spyOn(trust, 'remoteWindows').mockImplementationOnce(async () => {
      entered.resolve();
      await releaseRefresh.promise;
      return origRemoteWindows();
    });

    const refreshing = relay.refresh();
    try {
      await entered.promise;
      await db.query('CREATE TABLE IF NOT EXISTS _mid_refresh_rev (id TEXT PRIMARY KEY)');
      await db.query("INSERT INTO _mid_refresh_rev VALUES ('x')");
      releaseRefresh.resolve();
      await refreshing;
    } finally {
      releaseRefresh.resolve();
      await Promise.allSettled([refreshing]);
    }

    expect(remoteWindowsSpy).toHaveBeenCalledTimes(1);
    const querySpy = vi.spyOn(db, 'query');
    await vi.waitFor(() => expect(remoteWindowsSpy).toHaveBeenCalledTimes(2), { timeout: 2500 });
    expect(querySpy).toHaveBeenCalled();

    querySpy.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 1250));
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('skips periodic idle SSE pageWithReason reads and double accessFor calls while preserving delivery and revocation', async () => {
    const store = new InMemorySessionStore(createMemorySessionCore());
    const scope = { tenantId: 'tenant-sse' };
    await store.createSession({
      ...scope,
      sessionId: 's1',
      workspaceId: 'ws',
      ownerType: 'human',
      ownerId: 'owner',
      title: 'sse',
      now: new Date()
    });
    await store.addMembership({
      ...scope,
      sessionId: 's1',
      principalType: 'human',
      principalId: 'viewer',
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const reader = new SessionEventReader({ store });
    const pageSpy = vi.spyOn(reader, 'pageWithReason');
    const memberSpy = vi.spyOn(store, 'listMemberships');
    const app = Fastify();
    cleanups.push(() => app.close());
    registerSessionEventRoutes(app, {
      application: allowedSessionApplication,
      store,
      reader,
      projection: new SessionItemProjection({ store }),
      hub: new SessionPreviewHub(),
      resolveActor: () => ({ ...scope, userId: 'viewer' }),
      pollIntervalMs: 250
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    cleanups.push(async () => abort.abort());
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const response = await fetch(`${address}/api/v1/sessions/s1/events?stream=1&from=head`, {
      signal: abort.signal
    });
    const stream = response.body!.getReader();
    let wire = '';
    const reading = (async () => {
      try {
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          wire += new TextDecoder().decode(chunk.value);
        }
      } catch {
        /* aborted */
      }
    })();

    await vi.advanceTimersByTimeAsync(15_250);
    await vi.waitFor(() => expect(wire).toContain('"heartbeat"'));
    expect(memberSpy.mock.calls.length).toBeGreaterThanOrEqual(60);
    // Initial Poll 1 checks pageWithReason once; with 0 events, confirmed accessFor is NOT called a second time.
    expect(pageSpy).toHaveBeenCalledTimes(1);
    const membershipCountAfterFirstWait = memberSpy.mock.calls.length;

    await store.appendEvents(scope, 's1', [
      {
        eventId: 'ev-1',
        type: 'session.renamed',
        actor: { type: 'human', id: 'owner' },
        source: { kind: 'session', id: 's1', eventId: 'ev-1' },
        payload: { title: 'Updated title', revision: 1 },
        occurredAt: new Date()
      }
    ]);
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(wire).toContain('Updated title'), { timeout: 2000 });
    expect(pageSpy).toHaveBeenCalledTimes(2);
    expect(memberSpy.mock.calls.length).toBeGreaterThan(membershipCountAfterFirstWait);

    await store.removeMembership(scope, 's1', 'human', 'viewer', new Date());
    await vi.advanceTimersByTimeAsync(250);
    await reading;
  });

  it('keeps PeerTrustStore.time() read-only while advancing identity_trust_clock inside writes', async () => {
    const { db } = await tempDb('trust-clock.sqlite');
    let clock = Date.parse('2026-10-17T10:00:00.000Z');
    const key = randomBytes(32);
    const secrets = new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'test-key', key }),
      historical: async () => null
    });
    const sealer = new SecretsAccessOutboundSealer(secrets);
    const accounts = await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 86400000,
      deviceName: 'local',
      sealer,
      // Bootstrap ratchets the trust floor; it must share the clock the trust store samples.
      now: () => new Date(clock)
    });
    const booted = await accounts.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
    const trust = await openSqlitePeerTrustStore(db, sealer, () => new Date(clock), {
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    });
    const service = new PeerConnectionsService(trust, { addresses: () => [] });
    cleanups.push(() => service.close());

    const revBeforeReads = db.writeRevision();
    const txSpy = vi.spyOn(db, 'transaction');
    expect(await trust.time()).toBe('2026-10-17T10:00:00.000Z');
    clock -= 60_000;
    expect(await trust.time()).toBe('2026-10-17T10:00:00.000Z');
    clock += 60_000;
    expect(await trust.remoteWindows()).toEqual([]);
    expect(txSpy).not.toHaveBeenCalled();
    expect(db.writeRevision()).toBe(revBeforeReads);

    clock += 5 * 60_000;
    await service.ensureIdentity(booted.token, 'local');
    expect(txSpy).toHaveBeenCalled();
    const floorRow = (await db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1'))
      .rows[0];
    expect(String(floorRow?.['floor'])).toBe('2026-10-17T10:05:00.000Z');

    clock -= 4 * 60_000;
    txSpy.mockClear();
    const revAfterWrite = db.writeRevision();
    expect(await trust.time()).toBe('2026-10-17T10:05:00.000Z');
    expect(txSpy).not.toHaveBeenCalled();
    expect(db.writeRevision()).toBe(revAfterWrite);
  });

  async function openPeerTrustHarness(initialIso = '2026-10-17T10:00:00.000Z') {
    const { db } = await tempDb('peer-trust-h14.sqlite');
    const key = randomBytes(32);
    const secrets = new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'test-key', key }),
      historical: async () => null
    });
    const sealer = new SecretsAccessOutboundSealer(secrets);
    let clock = Date.parse(initialIso);
    const accounts = await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 86_400_000,
      deviceName: 'local',
      sealer,
      now: () => new Date(clock)
    });
    const boot = await accounts.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
    const credentials = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
    const links = openSqliteAccountConnections(db, sealer);
    const trust = await openSqlitePeerTrustStore(db, sealer, () => new Date(clock), {
      sha256Hex: (text) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    });
    const auth = new PeerAuthorizationStore(trust);
    const local = await trust.ensureLocal(boot.token, 'Device A', (id) =>
      generatePeerCertificate(id)
    );
    const floor = async () => {
      const row = (await db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1'))
        .rows[0];
      return row?.['floor'] == null ? null : String(row['floor']);
    };
    const peerId = newEntityId();
    const peerRaw = await generatePeerCertificate(peerId);
    const peer: PeerCertificate = {
      deviceId: peerId,
      certificate: peerRaw.certificate,
      fingerprint: peerRaw.fingerprint
    };
    const receivePair = async () => {
      const invitation = await trust.invite(boot.token, 'https://127.0.0.1:4443');
      const id = newEntityId();
      await trust.receive(
        local.deviceId,
        peer,
        {
          version: 1,
          pairingId: id,
          invitationId: invitation.invitationId,
          secret: invitation.secret,
          label: 'Peer',
          replyPort: null,
          purpose: 'device-connect'
        },
        'https://127.0.0.1:4444'
      );
      return { id, expiresAt: invitation.expiresAt };
    };
    const pairPeer = async () => {
      const { id } = await receivePair();
      await trust.decide(boot.token, id, true);
      return trust.pair(id);
    };
    const addConnectedLink = async () => {
      await links.list(boot.owner.ownerId);
      const connectionId = newEntityId();
      const instanceId = newEntityId();
      const deviceId = newEntityId();
      const baseUrl = `https://127.0.0.1:${19000 + Math.floor(Math.random() * 1000)}`;
      const nowIso = new Date(clock).toISOString();
      await db.query(
        `INSERT INTO identity_account_connections
          (id,owner_id,remote_account_id,device_id,base_url,target_scope,state,created_at,updated_at,instance_id)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          connectionId,
          boot.owner.ownerId,
          newEntityId(),
          deviceId,
          baseUrl,
          `scope:${connectionId}`,
          'connected',
          nowIso,
          nowIso,
          instanceId
        ]
      );
      return { connectionId, instanceId, deviceId, baseUrl };
    };
    return {
      db,
      accounts,
      sealer,
      boot,
      credentials,
      links,
      trust,
      auth,
      local,
      peer,
      floor,
      addConnectedLink,
      receivePair,
      pairPeer,
      getClock: () => clock,
      setClock: (ms: number) => {
        clock = ms;
      }
    };
  }

  function peerService(h: Awaited<ReturnType<typeof openPeerTrustHarness>>) {
    const peer = new PeerConnectionsService(h.trust, { addresses: () => [] });
    cleanups.push(() => peer.close());
    return peer;
  }

  async function openDelegationHarness(
    options: Pick<
      ConstructorParameters<typeof LocalPeerDelegation>[0],
      'files' | 'readMaterial'
    > = {}
  ) {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const peer = peerService(h);
    await peer.ensureIdentity(h.boot.token);
    const inbox = await openSqliteDelegationInboxStore(h.db, { maxLiveOrders: 1 });
    const runs = new InMemoryRunStore();
    const actor = {
      ownerId: h.boot.owner.ownerId,
      tenantId: newEntityId(),
      userId: newEntityId()
    };
    const reserve = vi.fn(async () => true);
    const listByResource = vi.fn(async () => []);
    const delegation = new LocalPeerDelegation({
      peer,
      inbox,
      runs,
      handoffs: { listByResource },
      budget: {
        reserve,
        settle: async () => {},
        confirmEnded: async () => {},
        pending: async () => [],
        findPending: async () => null
      },
      base: {
        submit: async () => ({ outcome: 'unavailable' }),
        cancel: async () => ({ outcome: 'terminal', status: 'canceled' }),
        inspect: async () => ({ status: 'live', phase: 'running' }),
        loadResult: async () => null
      },
      agent: async () => null,
      actor: async () => actor,
      workspaceId: newEntityId(),
      kick: () => {},
      convergeStop: async () => {},
      ...options
    });
    const ctx = new Context({ label: 'peer-delegation-trust-test' });
    ctx.provide('peerConnections', { service: peer });
    cleanups.push(async () => ctx.fiber.dispose());
    delegation.plugin().apply(ctx, {});

    const grant = await h.auth.approve(h.boot.token, {
      pairingId: pair.id,
      resourceId: h.local.deviceId,
      action: 'task.execute',
      purpose: 'Delegation deadline test',
      ttlSeconds: 120,
      execution: { maxCalls: 1, runDeadlineMs: 60_000, budgetCents: 1 }
    });
    const payload: DelegationOrderPayload = {
      taskPrompt: 'Read the material',
      resultSchema: null,
      context: null,
      authorityCeiling: {
        capabilities: [],
        budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 30_000 }
      },
      hardDeadline: h.getClock() + 30_000,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: newEntityId(),
      delegationRef: newEntityId()
    };
    const identity = {
      orderKey: newEntityId(),
      initiatorScope: `device:${h.peer.deviceId}`,
      initiatorSeq: 1,
      orderDigest: delegationOrderDigest(payload)
    };
    return {
      h,
      peer,
      pair,
      actor,
      inbox,
      runs,
      reserve,
      listByResource,
      delegation,
      grant,
      payload,
      identity
    };
  }

  it('checkpoints an order that expires during the authority check even when the inbox is full', async () => {
    const { h, pair, actor, inbox, reserve, listByResource, delegation, grant, payload, identity } =
      await openDelegationHarness();
    const before = h.getClock();
    const occupyingKey = newEntityId();
    expect(
      await inbox.receiveOrder(
        actor.tenantId,
        { ...identity, orderKey: occupyingKey },
        payload,
        new Date(before)
      )
    ).toMatchObject({ outcome: 'created' });
    const credential = await h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id);
    listByResource.mockImplementationOnce(async () => {
      h.setClock(payload.hardDeadline + 1000);
      return [];
    });
    const intake = () =>
      delegation.remote(
        h.local.deviceId,
        h.peer,
        '/v1/tasks/submit',
        {
          pairingId: pair.id,
          grantId: grant.id,
          request: { protocolVersion: 1, identity, payload }
        },
        credential.token
      );

    expect(await intake()).toEqual({ kind: 'paused', reason: 'queue_full' });
    expect(await h.floor()).toBe(new Date(payload.hardDeadline).toISOString());
    h.setClock(before);
    expect(await intake()).toEqual({ kind: 'paused', reason: 'queue_full' });
    expect(
      await inbox.getOrder(actor.tenantId, `peer:${h.peer.deviceId}:${identity.orderKey}`)
    ).toBeNull();

    await inbox.receiveCancel(actor.tenantId, occupyingKey, new Date(before));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(before);
    expect(await intake()).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'hard_deadline_passed' }
    });
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'checkpoints intake expiry during budget reservation across a clock rollback (queue full: %s)',
    async (queueFull) => {
      const { h, pair, actor, inbox, reserve, delegation, grant, payload, identity } =
        await openDelegationHarness();
      const before = h.getClock();
      const credential = await h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id);
      const receiveOrder = inbox.receiveOrder.bind(inbox);
      const occupyingKey = newEntityId();
      reserve.mockImplementationOnce(async () => {
        if (queueFull)
          await receiveOrder(
            actor.tenantId,
            { ...identity, orderKey: occupyingKey },
            payload,
            new Date(before)
          );
        h.setClock(payload.hardDeadline + 1000);
        return true;
      });
      vi.spyOn(inbox, 'receiveOrder').mockImplementationOnce((...args) => {
        h.setClock(before);
        return receiveOrder(...args);
      });
      const intake = () =>
        delegation.remote(
          h.local.deviceId,
          h.peer,
          '/v1/tasks/submit',
          {
            pairingId: pair.id,
            grantId: grant.id,
            request: { protocolVersion: 1, identity, payload }
          },
          credential.token
        );

      expect(await intake()).toMatchObject(
        queueFull
          ? { kind: 'paused', reason: 'queue_full' }
          : { kind: 'rejected', receipt: { rejectReason: 'hard_deadline_passed' } }
      );
      expect(await h.floor()).toBe(new Date(payload.hardDeadline).toISOString());
      if (queueFull) await inbox.receiveCancel(actor.tenantId, occupyingKey, new Date(before));
      expect(await intake()).toMatchObject({ receipt: { rejectReason: 'hard_deadline_passed' } });
      expect(reserve).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['wall sample', 'persisted floor'] as const)(
    'rejects expired renewals using the %s without changing replay or conflict precedence',
    async (source) => {
      const { h, pair, actor, inbox, delegation, grant, payload, identity } =
        await openDelegationHarness();
      const before = h.getClock();
      const credential = await h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id);
      await inbox.receiveOrder(
        actor.tenantId,
        { ...identity, orderKey: `peer:${h.peer.deviceId}:${identity.orderKey}` },
        payload,
        new Date(before)
      );
      const renew = (renewalSeq: number, extendedDeadline: number) =>
        delegation.remote(
          h.local.deviceId,
          h.peer,
          '/v1/tasks/renew',
          {
            pairingId: pair.id,
            grantId: grant.id,
            request: {
              protocolVersion: 1,
              orderKey: identity.orderKey,
              renewalSeq,
              extendedDeadline,
              requestedAt: before
            }
          },
          credential.token
        );
      const renewedDeadline = payload.hardDeadline + 5000;
      const expiresAt = new Date(renewedDeadline).toISOString();
      expect(await renew(1, renewedDeadline)).toMatchObject({ outcome: 'applied' });

      const getOrder = inbox.getOrder.bind(inbox);
      const trustTime = h.trust.trustTime.bind(h.trust);
      vi.spyOn(inbox, 'getOrder').mockImplementationOnce(async (...args) => {
        const order = await getOrder(...args);
        if (source === 'persisted floor') {
          await h.db.query('UPDATE identity_trust_clock SET floor=? WHERE singleton=1', [
            expiresAt
          ]);
        } else {
          vi.spyOn(h.trust, 'trustTime').mockImplementationOnce(async () => {
            const sample = await trustTime();
            h.setClock(renewedDeadline + 1000);
            return sample;
          });
        }
        return order;
      });
      const renewOrder = inbox.renewOrder.bind(inbox);
      vi.spyOn(inbox, 'renewOrder').mockImplementationOnce((...args) => {
        h.setClock(before);
        return renewOrder(...args);
      });

      expect(await renew(2, renewedDeadline + 5000)).toMatchObject({
        outcome: 'rejected',
        reason: 'expired',
        receipt: { hardDeadline: renewedDeadline }
      });
      expect(await h.floor()).toBe(expiresAt);
      expect(await renew(1, renewedDeadline)).toMatchObject({ outcome: 'replay' });
      expect(await renew(1, renewedDeadline + 5000)).toMatchObject({ outcome: 'conflict' });
      expect(await renew(2, renewedDeadline + 5000)).toMatchObject({
        outcome: 'rejected',
        reason: 'expired'
      });
    }
  );

  it('revokes delegation material access and checkpoints the order deadline after rollback', async () => {
    const receiveDelegation = vi.fn<PeerFiles['receiveDelegation']>();
    const readMaterial = vi.fn();
    const { h, actor, inbox, delegation, grant, payload, identity } = await openDelegationHarness({
      files: () => ({ receiveDelegation }) as unknown as PeerFiles,
      readMaterial
    });
    const before = h.getClock();
    const materials = [
      {
        grantId: newEntityId(),
        transferId: newEntityId(),
        digest: `sha256:${'0'.repeat(64)}`,
        version: 1
      }
    ];
    const boundPayload = {
      ...payload,
      materials,
      materialsDigest: delegationMaterialsDigest(materials),
      authorityCeiling: {
        peerDelegation: {
          pairingId: grant.pairingId,
          grantId: grant.id,
          revision: grant.revision,
          deviceId: h.peer.deviceId,
          ownerId: actor.ownerId,
          sourceDigest: identity.orderDigest,
          sourceCeiling: payload.authorityCeiling,
          sourceBudget: null,
          limits: grant.execution
        }
      }
    };
    await inbox.receiveOrder(actor.tenantId, identity, boundPayload, new Date(before));
    const order = (await inbox.getOrder(actor.tenantId, identity.orderKey))!;
    receiveDelegation.mockImplementation(async ({ assert }: { assert: () => Promise<void> }) => {
      h.setClock(payload.hardDeadline + 1000);
      await h.trust.time();
      h.setClock(before);
      await assert();
      throw new Error('Unexpected material authorization');
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(before);

    await expect(
      delegation.execution.submit({ ...order, tenantId: actor.tenantId })
    ).rejects.toThrow('peer_task_authority_revoked');
    expect(receiveDelegation).toHaveBeenCalledTimes(1);
    expect(readMaterial).not.toHaveBeenCalled();
    expect(await h.floor()).toBe(new Date(payload.hardDeadline).toISOString());
  });

  it('rejects continuation history after rollback and checkpoints its expired grant', async () => {
    const { h, peer, pair, actor, runs, delegation, grant, payload, identity } =
      await openDelegationHarness();
    const historyGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: pair.id,
        resourceId: h.local.deviceId,
        action: 'resource.sync',
        purpose: 'Continuation history',
        ttlSeconds: 60,
        sync: {
          resourceKind: 'session',
          resourceIds: [payload.sessionRef],
          includeContent: true,
          allowImport: false,
          retentionSeconds: 60
        }
      },
      async () => {}
    );
    const before = h.getClock();
    const target = `device:${h.peer.deviceId}:${grant.id}`;
    const snapshot = sealRemoteRunContinuation({
      version: 'sealed-remote-continuation-v1',
      checkpointId: newEntityId(),
      sourceRunId: newEntityId(),
      sourceSessionId: payload.sessionRef,
      sourceGrantId: historyGrant.id,
      sourceDeviceId: h.local.deviceId,
      targetDeviceId: h.peer.deviceId,
      targetScope: target,
      delegationId: payload.delegationRef,
      sealedAt: new Date(before).toISOString(),
      prompt: payload.taskPrompt,
      history: [],
      receipts: [],
      adoptedInputs: [],
      capabilities: [],
      maxCalls: 1,
      maxAttemptsPerCall: 1,
      deadlineAt: payload.hardDeadline
    });
    vi.spyOn(runs, 'getCheckpoint').mockResolvedValue({
      id: snapshot.checkpointId,
      runId: snapshot.sourceRunId,
      generation: 1,
      state: snapshot,
      reason: 'test',
      createdAt: new Date(before)
    });
    const call = vi.spyOn(peer, 'call').mockResolvedValueOnce({
      version: 1,
      action: 'task.execute',
      token: 't'.repeat(43),
      grantId: grant.id,
      resourceId: h.peer.deviceId,
      expiresAt: grant.expiresAt
    });
    h.setClock(Date.parse(historyGrant.expiresAt) + 1000);
    await h.trust.time();
    h.setClock(before);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(before);
    const transport = delegation.resolver(() => {
      throw new Error('Unexpected fallback transport');
    })(target);
    const continuation = {
      ...payload,
      context: { inputs: { sealedRunContinuation: remoteRunContinuationReference(snapshot) } }
    };

    await expect(transport.receiveOrder(actor.tenantId, identity, continuation)).rejects.toThrow(
      'run_continuation_history_not_authorized'
    );
    expect(call).toHaveBeenCalledTimes(1);
    expect(await h.floor()).toBe(historyGrant.expiresAt);
  });

  it.each([false, true])(
    'checkpoints matching attachment grant expiries after rollback (live alternative: %s)',
    async (hasLiveGrant) => {
      const h = await openPeerTrustHarness();
      const pair = await h.pairPeer();
      const peer = peerService(h);
      const before = h.getClock();
      const ref = {
        resourceId: newEntityId(),
        resourceVersion: 1 as const,
        digest: `sha256:${'0'.repeat(64)}`,
        name: 'history.txt',
        mediaType: 'text/plain'
      };
      const grant = {
        id: newEntityId(),
        pairingId: pair.id,
        resourceId: h.peer.deviceId,
        action: 'resource.sync',
        purpose: 'Attachment bytes',
        expiresAt: new Date(before + 1000).toISOString(),
        revision: 1,
        revoked: false,
        sync: {
          resourceKind: 'artifact',
          resourceIds: [ref.resourceId],
          includeContent: true,
          allowImport: true,
          retentionSeconds: 60
        }
      };
      const lastExpiredGrant = {
        ...grant,
        id: newEntityId(),
        expiresAt: new Date(before + 2000).toISOString()
      };
      const liveGrant = {
        ...grant,
        id: newEntityId(),
        expiresAt: new Date(before + 60_000).toISOString()
      };
      const grants = [
        ...(hasLiveGrant ? [liveGrant] : []),
        grant,
        lastExpiredGrant,
        {
          ...grant,
          id: newEntityId(),
          expiresAt: new Date(before + 3000).toISOString(),
          sync: { ...grant.sync, allowImport: false }
        }
      ];
      const call = vi.spyOn(peer, 'call').mockResolvedValueOnce(grants);
      const token = 't'.repeat(43);
      if (hasLiveGrant)
        call
          .mockResolvedValueOnce({
            version: 1,
            deviceId: h.peer.deviceId,
            transport: 'TLSv1.3',
            capabilities: ['resource.sync'],
            limits: { requestBytes: 32768, responseBytes: 65536, concurrency: 4 }
          })
          .mockResolvedValueOnce(grants)
          .mockResolvedValueOnce({
            version: 1,
            action: 'resource.sync',
            token,
            grantId: liveGrant.id,
            resourceId: h.peer.deviceId,
            expiresAt: liveGrant.expiresAt
          });
      const actor = {
        ownerId: h.boot.owner.ownerId,
        tenantId: newEntityId(),
        userId: newEntityId()
      };
      const attachmentId = newEntityId();
      const receive = vi.fn(async () => ({ attachmentId }));
      const sync = new LocalPeerSync({
        peer,
        actor: async () => actor,
        content: { receive } as never,
        replicas: {} as never,
        catalog: () => {
          throw new Error('Unexpected catalog lookup');
        },
        service: () => {
          throw new Error('Unexpected sync service lookup');
        },
        reset: async () => {
          throw new Error('Unexpected sync reset');
        }
      });
      h.setClock(before + 3000);
      await h.trust.time();
      h.setClock(before);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(before);
      const checkpoint = vi.spyOn(h.trust, 'checkpointExpiries');

      expect(
        await sync['attachmentMaterials'](actor, pair, [ref], true, async () => {})
      ).toMatchObject(
        hasLiveGrant
          ? {
              materials: [{ sourceResourceId: ref.resourceId, attachmentId, digest: ref.digest }],
              missing: []
            }
          : { materials: [], missing: [ref] }
      );
      expect(call).toHaveBeenCalledTimes(hasLiveGrant ? 4 : 1);
      expect(receive).toHaveBeenCalledTimes(hasLiveGrant ? 1 : 0);
      expect(checkpoint).toHaveBeenCalledWith(
        [grant.expiresAt, lastExpiredGrant.expiresAt],
        expect.objectContaining({ effective: grants.at(-1)!.expiresAt })
      );
      expect(await h.floor()).toBe(lastExpiredGrant.expiresAt);
    }
  );

  it.each(['receipt', 'status'] as const)(
    'expires legacy pending pair timestamps in %s at the exact deadline',
    async (entry) => {
      const h = await openPeerTrustHarness();
      const pair = await h.receivePair();
      const service = peerService(h);
      await h.db.query('UPDATE identity_peer_pairings SET expires_at=? WHERE id=?', [
        pair.expiresAt.replace('.000Z', 'Z'),
        pair.id
      ]);
      const read = async () =>
        entry === 'receipt'
          ? (await h.trust.receipt(h.local.deviceId, h.peer, pair.id)).state
          : ((await service.command(h.boot.token, 'status')) as PeerConnectionsStatus).pairs.find(
              ({ id }) => id === pair.id
            )?.state;

      const before = h.getClock();
      expect(await read()).toBe('pending');
      h.setClock(Date.parse(pair.expiresAt));
      expect(await read()).toBe('expired');
      expect(await h.floor()).toBe(pair.expiresAt);
      h.setClock(before);
      expect(await read()).toBe('expired');
    }
  );

  it('denies a verified file snapshot replay at its own expiry while the grant is still live', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const peer = peerService(h);
    const actor = { ownerId: h.boot.owner.ownerId, tenantId: newEntityId(), userId: newEntityId() };
    const projectId = newEntityId();
    const grant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: pair.id,
        resourceId: h.local.deviceId,
        action: 'project.files.read',
        purpose: 'Read shared files',
        ttlSeconds: 120,
        scope: { projectId, pathPrefix: 'shared' }
      },
      async () => {}
    );
    const credential = await h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id);
    const before = h.getClock();
    const expiresAt = new Date(before + 5000).toISOString();
    const path = 'shared/readme.txt';
    const requestKey = newEntityId();
    const transferId = newEntityId();
    const manifest = ResumableMaterialTransfer.manifest(
      {
        sourceDeviceId: h.local.deviceId,
        resourceId: projectId,
        path,
        version: 1,
        name: 'readme.txt',
        mediaType: 'text/plain'
      },
      Buffer.from('content')
    );
    const files = new PeerFiles({
      peer,
      actor: async () => actor,
      files: () =>
        ({ validateAccess: async () => {}, ownerId: async () => actor.ownerId }) as never,
      projects: {
        get: async () => ({ lifecycle: 'active', localFolder: {} }) as never,
        list: async () => {
          throw new Error('Unexpected project listing');
        }
      },
      policy: { review: async () => ({ allowed: true, disposition: 'fixed-copy' }) } as never,
      transfers: {
        find: async () => ({
          id: transferId,
          manifest,
          expiresAt,
          grantId: grant.id,
          state: 'verified'
        })
      } as never
    });
    const replay = () =>
      files.remote(
        h.local.deviceId,
        h.peer,
        '/v1/files/snapshot',
        {
          version: 1,
          pairingId: pair.id,
          resourceId: h.local.deviceId,
          grantId: grant.id,
          path,
          requestKey
        },
        credential.token
      );

    expect(await replay()).toEqual({ transferId, manifest, expiresAt });
    h.setClock(Date.parse(expiresAt));
    await expect(replay()).rejects.toThrow('peer_resource_denied');
    expect(await h.floor()).toBe(expiresAt);
    h.setClock(before);
    await expect(replay()).rejects.toThrow('peer_resource_denied');
  });

  it('keeps a session grant denied after observing expiry under query_only and rolling back', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const sessionId = newEntityId();
    const grant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: pair.id,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [sessionId], actions: ['read', 'input.submit'] },
        purpose: 'session check',
        ttlSeconds: 60
      },
      async () => {}
    );
    const binding = {
      pairingId: pair.id,
      grantId: grant.id,
      revision: grant.revision,
      deviceId: h.peer.deviceId,
      sessionId
    };
    const beforeExpiry = h.getClock();
    const persisted = await h.floor();
    await h.db.query('PRAGMA query_only = 1');
    expect(await h.auth.permitsSession(binding)).toBe(true);
    h.setClock(Date.parse(grant.expiresAt));
    expect(await h.auth.permitsSession(binding)).toBe(false);
    h.setClock(beforeExpiry);
    expect(await h.auth.permitsSession(binding)).toBe(false);
    expect(await h.trust.time()).toBe(grant.expiresAt);
    expect(await h.floor()).toBe(persisted);
  });

  it('retries a pending expiry checkpoint even when the caller observes no new deadline', async () => {
    const h = await openPeerTrustHarness();
    const before = h.getClock();
    const deadline = new Date(before + 1000).toISOString();
    const persisted = await h.floor();
    h.setClock(before + 2000);
    const sample = await h.trust.trustTime();
    await h.db.query('PRAGMA query_only = 1');
    await expect(h.trust.checkpointExpiries([deadline], sample)).rejects.toThrow();
    expect(h.trust.hasPendingFloorCheckpoint()).toBe(true);
    expect(await h.floor()).toBe(persisted);

    h.setClock(before);
    await h.db.query('PRAGMA query_only = 0');
    expect(h.trust.observedFloorMs()).toBe(before + 2000);
    expect(await h.trust.checkpointExpiries([])).toBe(1);
    expect(await h.floor()).toBe(deadline);
    expect(h.trust.hasPendingFloorCheckpoint()).toBe(false);
  });

  it('reports an expired remote invitation before the route mismatch and checkpoints the latest expiry', async () => {
    const h = await openPeerTrustHarness();
    const link = await h.addConnectedLink();
    const invitation = await h.trust.inviteRemote(h.boot.token, link, 900);
    const routeExpiry = h.getClock() + 900_000;
    const route = {
      ...link,
      instanceId: newEntityId(),
      remoteDeviceId: h.peer.deviceId,
      expiresAt: new Date(routeExpiry).toISOString()
    };
    const request = {
      version: 1 as const,
      pairingId: newEntityId(),
      invitationId: invitation.invitationId,
      secret: invitation.secret,
      label: 'Peer',
      replyPort: null,
      purpose: 'device-connect' as const
    };
    h.setClock(routeExpiry - 60_000);
    await expect(h.trust.receive(h.local.deviceId, h.peer, request, null, route)).rejects.toThrow(
      'peer_invitation_unavailable'
    );
    expect(await h.floor()).toBe(invitation.expiresAt);
    h.setClock(routeExpiry + 30_000);
    expect(await h.trust.remoteWindows()).toEqual([]);
    expect(await h.floor()).toBe(route.expiresAt);
  });

  it('bounds a credential by a grant that expires between credential admission and the guarded insert', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const grant = await h.auth.approve(h.boot.token, {
      pairingId: pair.id,
      resourceId: h.local.deviceId,
      action: 'device.status.read',
      purpose: 'credential admission check',
      ttlSeconds: 60
    });
    const beforeExpiry = h.getClock();
    const trustTime = h.trust.trustTime.bind(h.trust);
    vi.spyOn(h.trust, 'trustTime').mockImplementationOnce(async (...args) => {
      const sampled = await trustTime(...args);
      h.setClock(Date.parse(grant.expiresAt) + 30_000);
      return sampled;
    });
    // Admission sampled the trust time before the expiry; the credential never outlives the grant.
    const issued = await h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id);
    expect(issued.expiresAt).toBe(grant.expiresAt);
    expect((await h.db.query('SELECT expires_at FROM identity_peer_use_credentials')).rows).toEqual(
      [{ expires_at: grant.expiresAt }]
    );
    await expect(h.auth.issue(h.local.deviceId, h.peer, pair.id, grant.id)).rejects.toThrow(
      'peer_grant_unavailable'
    );
    expect(await h.floor()).toBe(grant.expiresAt);
    h.setClock(beforeExpiry);
    expect(await h.auth.visible(h.local.deviceId, h.peer, pair.id)).toEqual([]);
  });

  it('checkpoints a noncanonical WebRTC consent expiry when the transport rejects it', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const beforeExpiry = h.getClock();
    const deadline = new Date(beforeExpiry + 60_000).toISOString();
    await h.trust.configureWebRtc(h.boot.token, pair.id, deadline.replace('.000Z', 'Z'));
    const keySpy = vi.spyOn(h.trust, 'key');
    const service = new PeerConnectionsService(h.trust, { addresses: () => [] });
    cleanups.push(() => service.close());

    // The wire spelling has no milliseconds; it still denotes exactly this instant.
    h.setClock(Date.parse(deadline));
    const expired = new PassThrough();
    await service.acceptTransport(pair, expired, 'webrtc');
    expect(expired.destroyed).toBe(true);
    expect(await h.floor()).toBe(deadline);

    h.setClock(beforeExpiry);
    const afterRollback = new PassThrough();
    await service.acceptTransport(pair, afterRollback, 'webrtc');
    expect(afterRollback.destroyed).toBe(true);
    expect(keySpy).not.toHaveBeenCalled();
  });

  it('keeps Option A observed-expiry checkpoints across clock rollback with zero intervening writes', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const T0 = Date.parse('2026-10-17T10:00:00.000Z');

    // 1. resolveInvitation expires without writes -> checkpoints exact invitation expiry, not wall clock
    const inv1 = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');
    h.setClock(T0 + 15 * 60_000);
    await expect(
      h.trust.resolveInvitation(h.local.deviceId, h.peer, inv1.secret, 'https://127.0.0.1:4443')
    ).rejects.toThrow('peer_invitation_unavailable');
    expect(await h.floor()).toBe(inv1.expiresAt);
    h.setClock(T0 + 5 * 60_000);
    await expect(
      h.trust.resolveInvitation(h.local.deviceId, h.peer, inv1.secret, 'https://127.0.0.1:4443')
    ).rejects.toThrow('peer_invitation_unavailable');

    // 2. remoteWindows checkpoints exact routeExpiresAt
    const link = await h.addConnectedLink();
    h.setClock(T0 + 15 * 60_000);
    await h.trust.inviteRemote(h.boot.token, link, 60);
    h.setClock(T0 + 18 * 60_000);
    expect(await h.trust.remoteWindows()).toEqual([]);
    expect(await h.floor()).toBe('2026-10-17T10:16:00.000Z');
    h.setClock(T0 + 15 * 60_000 + 30_000);
    expect(await h.trust.remoteWindows()).toEqual([]);

    // 3. receipt and decide checkpoint exact pending pairing expiry
    h.setClock(T0 + 18 * 60_000);
    const invRec = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');
    const pairRecId = newEntityId();
    await h.trust.receive(
      h.local.deviceId,
      h.peer,
      {
        version: 1,
        pairingId: pairRecId,
        invitationId: invRec.invitationId,
        secret: invRec.secret,
        label: 'Peer',
        replyPort: null,
        purpose: 'device-connect'
      },
      'https://127.0.0.1:4444'
    );
    h.setClock(T0 + 31 * 60_000);
    expect((await h.trust.receipt(h.local.deviceId, h.peer, pairRecId)).state).toBe('expired');
    expect(await h.floor()).toBe(invRec.expiresAt);
    h.setClock(T0 + 25 * 60_000);
    expect((await h.trust.receipt(h.local.deviceId, h.peer, pairRecId)).state).toBe('expired');

    h.setClock(T0 + 31 * 60_000);
    const invDecide = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');
    const pairDecideId = newEntityId();
    await h.trust.receive(
      h.local.deviceId,
      h.peer,
      {
        version: 1,
        pairingId: pairDecideId,
        invitationId: invDecide.invitationId,
        secret: invDecide.secret,
        label: 'Peer Decide',
        replyPort: null,
        purpose: 'device-connect'
      },
      'https://127.0.0.1:4444'
    );
    h.setClock(T0 + 45 * 60_000);
    await expect(h.trust.decide(h.boot.token, pairDecideId, true)).rejects.toThrow(
      'peer_pair_not_pending'
    );
    expect(await h.floor()).toBe(invDecide.expiresAt);
    h.setClock(T0 + 36 * 60_000);
    await expect(h.trust.decide(h.boot.token, pairDecideId, true)).rejects.toThrow(
      'peer_pair_not_pending'
    );

    // 4. PeerAuthorizationStore: permitsSession, visible, authorize post-audit
    h.setClock(T0 + 45 * 60_000);
    const invPaired = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');
    const pairPairedId = newEntityId();
    await h.trust.receive(
      h.local.deviceId,
      h.peer,
      {
        version: 1,
        pairingId: pairPairedId,
        invitationId: invPaired.invitationId,
        secret: invPaired.secret,
        label: 'Peer Paired',
        replyPort: null,
        purpose: 'device-connect'
      },
      'https://127.0.0.1:4444'
    );
    await h.trust.decide(h.boot.token, pairPairedId, true);

    const sessId = newEntityId();
    const sessGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: pairPairedId,
        resourceId: h.local.deviceId,
        action: 'session.access',
        session: { sessionIds: [sessId], actions: ['read', 'input.submit'] },
        purpose: 'session check',
        ttlSeconds: 60
      },
      async () => {}
    );
    h.setClock(Date.parse(sessGrant.expiresAt) + 30_000);
    expect(
      await h.auth.permitsSession({
        pairingId: pairPairedId,
        grantId: sessGrant.id,
        revision: sessGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: sessId
      })
    ).toBe(false);
    expect(await h.floor()).toBe(sessGrant.expiresAt);
    h.setClock(Date.parse(sessGrant.expiresAt) - 15_000);
    expect(
      await h.auth.permitsSession({
        pairingId: pairPairedId,
        grantId: sessGrant.id,
        revision: sessGrant.revision,
        deviceId: h.peer.deviceId,
        sessionId: sessId
      })
    ).toBe(false);

    h.setClock(Date.parse(sessGrant.expiresAt));
    const visGrant = await h.auth.approve(h.boot.token, {
      pairingId: pairPairedId,
      resourceId: h.local.deviceId,
      action: 'device.status.read',
      purpose: 'visible check',
      ttlSeconds: 60
    });
    h.setClock(Date.parse(visGrant.expiresAt) + 30_000);
    expect(
      (await h.auth.visible(h.local.deviceId, h.peer, pairPairedId)).some(
        (g) => g.id === visGrant.id
      )
    ).toBe(false);
    expect(await h.floor()).toBe(visGrant.expiresAt);
    h.setClock(Date.parse(visGrant.expiresAt) - 15_000);
    expect(
      (await h.auth.visible(h.local.deviceId, h.peer, pairPairedId)).some(
        (g) => g.id === visGrant.id
      )
    ).toBe(false);
    await expect(h.auth.issue(h.local.deviceId, h.peer, pairPairedId, visGrant.id)).rejects.toThrow(
      'peer_grant_unavailable'
    );

    h.setClock(Date.parse(visGrant.expiresAt));
    const authGrant = await h.auth.approve(
      h.boot.token,
      {
        pairingId: pairPairedId,
        resourceId: h.local.deviceId,
        action: 'project.files.read',
        scope: { projectId: newEntityId(), pathPrefix: '' },
        purpose: 'authorize post-audit check',
        ttlSeconds: 60
      },
      async () => {}
    );
    const issued = await h.auth.issue(h.local.deviceId, h.peer, pairPairedId, authGrant.id);
    const origTx = h.db.transaction.bind(h.db);
    h.setClock(Date.parse(authGrant.expiresAt) - 10_000);
    vi.spyOn(h.db, 'transaction').mockImplementationOnce(async (stmts) => {
      h.setClock(Date.parse(authGrant.expiresAt) + 20_000);
      return origTx(stmts);
    });
    await expect(
      h.auth.authorize(
        h.local.deviceId,
        h.peer,
        issued.token,
        h.local.deviceId,
        'project.files.read'
      )
    ).rejects.toThrow('peer_resource_denied');
    expect(await h.floor()).toBe(authGrant.expiresAt);
    h.setClock(Date.parse(authGrant.expiresAt) - 20_000);
    await expect(
      h.auth.authorize(
        h.local.deviceId,
        h.peer,
        issued.token,
        h.local.deviceId,
        'project.files.read'
      )
    ).rejects.toThrow('peer_resource_denied');
  });

  it('advances identity_trust_clock.floor across all six peer mutations including CAS refreshInterfaceAddress', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const stepClock = async (minutes: number) => {
      const next = h.getClock() + minutes * 60_000;
      h.setClock(next);
      return new Date(next).toISOString();
    };

    // Setup paired relationship at T0
    const inv = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');
    const pairId = newEntityId();
    await h.trust.receive(
      h.local.deviceId,
      h.peer,
      {
        version: 1,
        pairingId: pairId,
        invitationId: inv.invitationId,
        secret: inv.secret,
        label: 'Peer',
        replyPort: null,
        purpose: 'device-connect'
      },
      'https://127.0.0.1:4444'
    );
    await h.trust.decide(h.boot.token, pairId, true);

    // 1. ensureLocal label update
    const tEnsure = await stepClock(1);
    const updatedLocal = await h.trust.ensureLocal(h.boot.token, 'Device A Renamed', (id) =>
      generatePeerCertificate(id)
    );
    expect(updatedLocal.label).toBe('Device A Renamed');
    expect(await h.floor()).toBe(tEnsure);

    // 2. configure listener settings
    const tConfigure = await stepClock(1);
    const initialSettings = {
      interfaceName: 'eth0',
      address: '127.0.0.1',
      port: 9443,
      enabled: true
    };
    await h.trust.configure(h.boot.token, initialSettings);
    expect(await h.floor()).toBe(tConfigure);

    // 3. refreshInterfaceAddress CAS success + stale mismatch does NOT advance floor
    const tCasOk = await stepClock(1);
    expect(
      await h.trust.refreshInterfaceAddress(h.local.deviceId, initialSettings, '10.0.0.5')
    ).toBe(true);
    expect(await h.floor()).toBe(tCasOk);
    await stepClock(1);
    expect(
      await h.trust.refreshInterfaceAddress(h.local.deviceId, initialSettings, '10.0.0.6')
    ).toBe(false);
    expect(await h.floor()).toBe(tCasOk);

    // 4. acknowledge
    const tAck = await stepClock(1);
    const ackRec = await h.trust.acknowledge(h.local.deviceId, h.peer, pairId);
    expect(ackRec.acknowledged).toBe(true);
    expect(await h.floor()).toBe(tAck);

    // 5. markAcknowledged
    const tMarkAck = await stepClock(1);
    await h.trust.markAcknowledged(h.boot.token, pairId);
    expect(await h.floor()).toBe(tMarkAck);

    // 6. revocationDelivered
    await h.trust.revoke(h.boot.token, pairId);
    const tRevDeliv = await stepClock(1);
    await h.trust.revocationDelivered(h.boot.token, pairId);
    expect(await h.floor()).toBe(tRevDeliv);
  });

  it('allows read-only queries under PRAGMA query_only=1 without expiry while failing closed on checkpoints', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const T0 = Date.parse('2026-10-17T10:00:00.000Z');
    const link = await h.addConnectedLink();
    await h.trust.inviteRemote(h.boot.token, link, 60);
    const inv = await h.trust.invite(h.boot.token, 'https://127.0.0.1:4443');

    const service = new PeerConnectionsService(h.trust, { addresses: () => [] });
    const relay = new LocalPeerRelay({
      peer: service,
      credentials: h.credentials,
      links: h.links,
      database: h.db
    });
    cleanups.push(() => relay.close());
    cleanups.push(() => service.close());
    vi.spyOn(PeerRelayClient.prototype, 'start').mockResolvedValue(undefined);

    await relay.refresh();
    await h.db.query('PRAGMA query_only = 1');
    cleanups.push(() => h.db.query('PRAGMA query_only = 0').catch(() => undefined));

    // Before expiry, read-only calls succeed without touching identity_trust_clock
    expect(await h.trust.time()).toBe('2026-10-17T10:00:00.000Z');
    expect(await h.trust.remoteWindows()).toHaveLength(0);

    // Advance past invitation expiry: authoritative checkpoint MUST fail closed (not publish snapshot)
    h.setClock(T0 + 11 * 60_000);
    await expect(
      h.trust.resolveInvitation(h.local.deviceId, h.peer, inv.secret, 'https://127.0.0.1:4443')
    ).rejects.toThrow();

    // Re-seed an expired remote window directly isn't needed; re-enable query_only=0, add a fresh 60s window, lock query_only=1 again and test LocalPeerRelay fail-closed
    await h.db.query('PRAGMA query_only = 0');
    h.setClock(T0 + 12 * 60_000);
    const inv2 = await h.trust.inviteRemote(h.boot.token, link, 60);
    const routeDeadline = new Date(T0 + 13 * 60_000).toISOString();
    expect(inv2.expiresAt).toBe(new Date(T0 + 22 * 60_000).toISOString());
    await relay.refresh();

    await h.db.query('PRAGMA query_only = 1');
    h.setClock(T0 + 14 * 60_000);
    await expect(relay.refresh()).rejects.toThrow();

    // No data write invalidates the snapshot when writes are restored and the wall rolls back.
    const revision = h.db.writeRevision();
    h.setClock(T0 + 12 * 60_000);
    await h.db.query('PRAGMA query_only = 0');
    expect(h.db.writeRevision()).toBe(revision);
    await vi.waitFor(async () => expect(await h.floor()).toBe(routeDeadline), { timeout: 2500 });
  });

  it('checkpoints exact deadline once on LocalPeerRelay expiry crossing and separates refresh() from reconnectWork', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const T0 = Date.parse('2026-10-17T10:00:00.000Z');
    const link = await h.addConnectedLink();
    await h.trust.inviteRemote(h.boot.token, link, 60);

    const service = new PeerConnectionsService(h.trust, { addresses: () => [] });
    const relay = new LocalPeerRelay({
      peer: service,
      credentials: h.credentials,
      links: h.links,
      database: h.db
    });
    cleanups.push(() => relay.close());
    cleanups.push(() => service.close());

    const startSpy = vi.spyOn(PeerRelayClient.prototype, 'start').mockResolvedValue(undefined);
    await relay.refresh();

    const querySpy = vi.spyOn(h.db, 'query');
    const txSpy = vi.spyOn(h.db, 'transaction');

    // Cross the 60s route expiry at T0 + 120s via interval tick
    h.setClock(T0 + 120_000);
    await vi.waitFor(async () => expect(await h.floor()).toBe('2026-10-17T10:01:00.000Z'), {
      timeout: 2500
    });
    // Allow the interval refreshOnce tail to finish publishing idleSnapshot
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Roll wall clock back before expiry and confirm idle state with 0 queries / 0 writes
    h.setClock(T0 + 30_000);
    expect(await h.trust.remoteWindows()).toEqual([]);
    const revAfterExpiry = h.db.writeRevision();
    querySpy.mockClear();
    txSpy.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 1250));
    expect(querySpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(h.db.writeRevision()).toBe(revAfterExpiry);

    // Re-arm a live window so relay maintains 1 active client, then test refresh() while reconnectWork is blocked
    h.setClock(T0 + 120_000);
    await h.trust.inviteRemote(h.boot.token, link, 120);
    await relay.refresh();

    const handshake = Promise.withResolvers<void>();
    const onReconnect = Promise.withResolvers<void>();
    startSpy.mockImplementation(() => {
      onReconnect.resolve();
      return handshake.promise;
    });
    const rwSpy = vi.spyOn(h.trust, 'remoteWindows');
    let explicitDuringReconnect: Promise<void> | undefined;
    try {
      await onReconnect.promise;
      rwSpy.mockClear();
      let refreshed = false;
      explicitDuringReconnect = relay.refresh().then(() => {
        refreshed = true;
      });
      await vi.waitFor(() => expect(refreshed).toBe(true));
      expect(rwSpy).toHaveBeenCalledTimes(1);
    } finally {
      handshake.resolve();
      await Promise.allSettled([explicitDuringReconnect]);
      startSpy.mockResolvedValue(undefined);
    }

    // Test refresh() arriving mid-flight after facts() queues a follow-up scan
    const releaseCheckpoint = Promise.withResolvers<void>();
    const checkpointStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const origCheckpoint = h.trust.checkpointExpiries.bind(h.trust);
    const checkpoint = vi
      .spyOn(h.trust, 'checkpointExpiries')
      .mockImplementationOnce(async (deadlines, trustTime) => {
        checkpointStarted.resolve();
        await releaseCheckpoint.promise;
        return origCheckpoint(deadlines, trustTime);
      });
    const firstRefresh = relay.refresh();
    let queuedRefresh: Promise<void> | undefined;
    let sharedRefresh: Promise<void> | undefined;
    try {
      await checkpointStarted.promise;
      checkpoint.mockImplementationOnce(async (deadlines, trustTime) => {
        secondStarted.resolve();
        await releaseSecond.promise;
        return origCheckpoint(deadlines, trustTime);
      });
      const rwMidFlight = rwSpy.mock.calls.length;
      queuedRefresh = relay.refresh();
      let lastCallerDone = false;
      sharedRefresh = relay.refresh().then(() => {
        lastCallerDone = true;
      });
      expect(rwSpy.mock.calls.length).toBe(rwMidFlight);
      releaseCheckpoint.resolve();
      await Promise.all([firstRefresh, secondStarted.promise]);
      expect(lastCallerDone).toBe(false);
      releaseSecond.resolve();
      await Promise.all([queuedRefresh, sharedRefresh]);
      expect(rwSpy.mock.calls.length).toBe(rwMidFlight + 1);
    } finally {
      releaseCheckpoint.resolve();
      releaseSecond.resolve();
      await Promise.allSettled([firstRefresh, queuedRefresh, sharedRefresh]);
    }
  });

  it('rechecks a previously live relay window against the refresh timestamp and stores its canonical expiry', async () => {
    const h = await openPeerTrustHarness();
    const link = await h.addConnectedLink();
    await h.trust.inviteRemote(h.boot.token, link, 60);
    const firstSample = await h.trust.trustTime();
    const [live] = await h.trust.remoteWindows({ trustTime: firstSample });
    const deadline = live!.routeExpiresAt;
    const priorWindow = { ...live!, routeExpiresAt: deadline.replace('.000Z', 'Z') };
    h.setClock(Date.parse(deadline));

    const service = new PeerConnectionsService(h.trust, { addresses: () => [] });
    const relay = new LocalPeerRelay({
      peer: service,
      credentials: h.credentials,
      links: h.links,
      database: h.db
    });
    cleanups.push(() => service.close());
    cleanups.push(() => relay.close());
    const start = vi.spyOn(PeerRelayClient.prototype, 'start').mockResolvedValue(undefined);
    const windows = vi.spyOn(h.trust, 'remoteWindows').mockResolvedValueOnce([priorWindow]);
    const sample = vi.spyOn(h.trust, 'trustTime');
    const checkpoint = vi.spyOn(h.trust, 'checkpointExpiries');

    await relay.refresh();
    expect(sample).toHaveBeenCalledTimes(1);
    expect(windows).toHaveBeenCalledWith({
      collectExpired: expect.any(Array),
      trustTime: expect.objectContaining({ effective: deadline })
    });
    expect(checkpoint).toHaveBeenCalledWith(
      [deadline],
      expect.objectContaining({ effective: deadline })
    );
    expect(start).not.toHaveBeenCalled();
    expect(await h.floor()).toBe(deadline);
  });

  it('latches an interval expiry before waiting for the host device', async () => {
    const h = await openPeerTrustHarness();
    const link = await h.addConnectedLink();
    const before = h.getClock();
    await h.trust.inviteRemote(h.boot.token, link, 60);
    const relay = new LocalPeerRelay({
      peer: peerService(h),
      credentials: h.credentials,
      links: h.links,
      database: h.db
    });
    cleanups.push(() => relay.close());
    vi.spyOn(PeerRelayClient.prototype, 'start').mockResolvedValue(undefined);
    await relay.refresh();

    const readHostDevice = h.trust.hostDevice.bind(h.trust);
    const entered = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    vi.spyOn(h.trust, 'hostDevice').mockImplementationOnce(async () => {
      entered.resolve();
      await releaseRefresh.promise;
      return readHostDevice();
    });
    const expiry = before + 60_000;
    h.setClock(expiry);
    const refreshing = relay['refreshOnInterval']();
    try {
      await Promise.race([entered.promise, refreshing]);
      h.setClock(before);
      releaseRefresh.resolve();
      await refreshing;
      expect(await h.floor()).toBe(new Date(expiry).toISOString());
      expect(await h.trust.remoteWindows()).toEqual([]);
    } finally {
      releaseRefresh.resolve();
      await Promise.allSettled([refreshing]);
    }
  });

  it('retries an early relay scan failure even if the database revision did not change', async () => {
    const h = await openPeerTrustHarness();
    const relay = new LocalPeerRelay({
      peer: peerService(h),
      credentials: h.credentials,
      links: h.links,
      database: h.db
    });
    cleanups.push(() => relay.close());
    await relay.refresh();
    const revision = h.db.writeRevision();
    const hostDevice = vi
      .spyOn(h.trust, 'hostDevice')
      .mockRejectedValueOnce(new Error('scan failed'));

    await expect(relay.refresh()).rejects.toThrow('scan failed');
    expect(h.db.writeRevision()).toBe(revision);
    await relay['refreshOnInterval']();
    expect(hostDevice).toHaveBeenCalledTimes(2);
  });

  it('resets lastHead on SSE resync so the next poll drains catch-up without an external head change', async () => {
    const store = new InMemorySessionStore(createMemorySessionCore());
    const scope = { tenantId: 'tenant-sse-resync' };
    await store.createSession({
      ...scope,
      sessionId: 's-resync',
      workspaceId: 'ws',
      ownerType: 'human',
      ownerId: 'owner',
      title: 'resync-stream',
      now: new Date()
    });
    await store.addMembership({
      ...scope,
      sessionId: 's-resync',
      principalType: 'human',
      principalId: 'viewer',
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const reader = new SessionEventReader({ store });
    const origPageWithReason = reader.pageWithReason.bind(reader);
    let initialEmptyCursor: string | undefined;
    let forceResyncNextNonEmpty = false;
    const pageSpy = vi
      .spyOn(reader, 'pageWithReason')
      .mockImplementation(async (s, id, access, opts) => {
        const result = await origPageWithReason(s, id, access, opts);
        if (!initialEmptyCursor && result.page.events.length === 0) {
          initialEmptyCursor = result.page.cursor;
          forceResyncNextNonEmpty = true;
          return result;
        }
        if (forceResyncNextNonEmpty && result.page.events.length > 0) {
          forceResyncNextNonEmpty = false;
          return {
            page: { ...result.page, events: [], cursor: initialEmptyCursor! },
            resync: 'cursor_expired'
          };
        }
        return result;
      });

    const app = Fastify();
    cleanups.push(() => app.close());
    registerSessionEventRoutes(app, {
      application: allowedSessionApplication,
      store,
      reader,
      projection: new SessionItemProjection({ store }),
      hub: new SessionPreviewHub(),
      resolveActor: () => ({ ...scope, userId: 'viewer' }),
      pollIntervalMs: 15,
      heartbeatMs: 30
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    cleanups.push(async () => abort.abort());
    const response = await fetch(`${address}/api/v1/sessions/s-resync/events?stream=1&from=head`, {
      signal: abort.signal
    });
    const stream = response.body!.getReader();
    let wire = '';
    const reading = (async () => {
      try {
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          wire += new TextDecoder().decode(chunk.value);
        }
      } catch {
        /* aborted */
      }
    })();

    await vi.waitFor(() => expect(wire).toContain('"heartbeat"'), { timeout: 2000 });
    await store.appendEvents(scope, 's-resync', [
      {
        eventId: 'ev-resync-1',
        type: 'session.renamed',
        actor: { type: 'human', id: 'owner' },
        source: { kind: 'session', id: 's-resync', eventId: 'ev-resync-1' },
        payload: { title: 'Resynced catchup', revision: 1 },
        occurredAt: new Date()
      }
    ]);
    await vi.waitFor(() => expect(wire).toContain('"resync_required"'), { timeout: 2000 });
    // No external write arrives after resync_required; clearing lastHead allows immediate recovery
    await vi.waitFor(() => expect(wire).toContain('Resynced catchup'), { timeout: 2000 });
    expect(pageSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

    abort.abort();
    await reading;
  });

  it('rejects deciding an expired legacy :00Z pairing at the exact deadline', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.receivePair();
    await h.db.query('UPDATE identity_peer_pairings SET expires_at=? WHERE id=?', [
      pair.expiresAt.replace('.000Z', 'Z'),
      pair.id
    ]);
    h.setClock(Date.parse(pair.expiresAt));
    await expect(h.trust.decide(h.boot.token, pair.id, true)).rejects.toThrow(
      'peer_pair_not_pending'
    );
    expect(await h.floor()).toBe(pair.expiresAt);
  });

  it('samples trust time at relay interval entry before a dirty hostDevice rollback', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.receivePair();
    const links = openSqliteAccountConnections(h.db, h.sealer);
    const relay = new LocalPeerRelay({
      peer: peerService(h),
      links,
      credentials: h.credentials,
      database: h.db
    });
    cleanups.push(() => relay.close());
    await relay.refresh();

    const before = h.getClock();
    const hostDevice = h.trust.hostDevice.bind(h.trust);
    vi.spyOn(h.trust, 'hostDevice').mockImplementationOnce(async () => {
      // Simulate clock rolling back while hostDevice() is awaiting.
      h.setClock(before);
      return hostDevice();
    });
    // Trigger writeRevision increment so refreshOnInterval treats the tick as dirty.
    await h.db.query('UPDATE identity_peer_pairings SET acknowledged=acknowledged WHERE id=?', [
      pair.id
    ]);
    h.setClock(Date.parse(pair.expiresAt));
    await (relay as unknown as { refreshOnInterval(): Promise<void> }).refreshOnInterval();
    expect(await h.floor()).toBe(pair.expiresAt);
  });

  it('checkpoints expired outbound credentials when outboundCredentialOf rejects at deadline', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const credentials = await openSqliteDeviceTrustStore(h.db, {
      outboundSealer: h.sealer,
      now: () => new Date(h.getClock())
    });
    const deadline = '2026-10-17T10:05:00.000Z';
    const targetScope = 'scope:outbound-expiry';
    await credentials.recordOutboundCredential({
      targetScope,
      deviceKey: randomBytes(32).toString('base64'),
      generation: 1,
      expiresAt: deadline,
      baseUrl: 'https://peer.example.test',
      targetTenantId: 'tenant-peer'
    });
    h.setClock(Date.parse(deadline));
    expect(await credentials.outboundCredentialOf(targetScope)).toMatchObject({
      kind: 'unavailable'
    });
    expect(await h.floor()).toBe(deadline);

    // Roll back the wall clock and reopen with a fresh trust-clock handle: persisted floor still rejects.
    const reopenedClock = Date.parse('2026-10-17T10:01:00.000Z');
    const reopened = await openSqliteDeviceTrustStore(h.db, {
      outboundSealer: h.sealer,
      now: () => new Date(reopenedClock)
    });
    expect(await reopened.outboundCredentialOf(targetScope)).toMatchObject({
      kind: 'unavailable'
    });
  });

  it('checkpoints expired remote grants before remoteGrant reuses or issues credentials', async () => {
    const h = await openPeerTrustHarness();
    const pair = await h.pairPeer();
    const peer = peerService(h);
    const before = h.getClock();
    const expiredAt = new Date(before + 5000).toISOString();
    const grantId = newEntityId();
    const callSpy = vi.spyOn(peer, 'call').mockImplementation(async (_pair, path) => {
      if (path === '/v1/hello') {
        return {
          version: 1,
          deviceId: h.peer.deviceId,
          transport: 'TLSv1.3',
          capabilities: ['resource.sync'],
          limits: { requestBytes: 32768, responseBytes: 65536, concurrency: 4 }
        };
      }
      if (path === '/v1/grants') {
        return [
          {
            id: grantId,
            pairingId: pair.id,
            resourceId: h.peer.deviceId,
            action: 'resource.sync',
            purpose: 'Sync sessions',
            expiresAt: expiredAt,
            revision: 1,
            revoked: false,
            sync: {
              resourceKind: 'session',
              resourceIds: [newEntityId()],
              includeContent: true,
              allowImport: false,
              retentionSeconds: 60
            }
          }
        ];
      }
      throw new Error(`Unexpected call to ${path}`);
    });
    const sync = new LocalPeerSync({
      peer,
      replicas: { engine: h.db } as never,
      content: {} as never,
      actor: async () => ({
        ownerId: h.boot.owner.ownerId,
        tenantId: newEntityId(),
        userId: newEntityId()
      }),
      catalog: (() => {
        throw new Error('unused');
      }) as never,
      reset: (async () => undefined) as never,
      service: (() => {
        throw new Error('unused');
      }) as never
    });
    h.setClock(Date.parse(expiredAt));
    await expect(
      (sync as unknown as { remoteGrant(p: unknown, id: string): Promise<unknown> }).remoteGrant(
        pair,
        grantId
      )
    ).rejects.toThrow('peer_grant_unavailable');
    expect(await h.floor()).toBe(expiredAt);
    expect(callSpy.mock.calls.some(([, path]) => path === '/v1/credentials')).toBe(false);
  });

  it('rejects millisecond-vs-Z WebRTC, relay, and network-offer expiry ordering bugs when saving consent', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.500Z');
    const pair = await h.pairPeer();
    const link = await h.addConnectedLink();

    await expect(
      h.trust.configureWebRtc(h.boot.token, pair.id, '2026-10-17T10:05:00Z')
    ).resolves.toBeUndefined();
    await expect(
      h.trust.configureNetworkOffer(h.boot.token, pair.id, {
        connectionId: link.connectionId,
        instanceId: link.instanceId,
        deviceId: link.deviceId,
        baseUrl: link.baseUrl,
        expiresAt: '2026-10-17T10:05:00Z'
      })
    ).resolves.toBeUndefined();
    await expect(
      h.trust.configureRelay(h.boot.token, pair.id, [
        {
          connectionId: link.connectionId,
          instanceId: link.instanceId,
          remoteDeviceId: pair.peerDeviceId,
          expiresAt: '2026-10-17T10:05:00Z'
        }
      ])
    ).resolves.toBeUndefined();

    // DB clock ends in .500Z and deadline ends in :00Z; instant comparison rejects expired Z timestamps.
    await expect(
      h.trust.configureWebRtc(h.boot.token, pair.id, '2026-10-17T10:00:00Z')
    ).rejects.toMatchObject({ code: 'peer_webrtc_policy_invalid' });
    await expect(
      h.trust.configureRelay(h.boot.token, pair.id, [
        {
          connectionId: link.connectionId,
          instanceId: link.instanceId,
          remoteDeviceId: pair.peerDeviceId,
          expiresAt: '2026-10-17T10:00:00Z'
        }
      ])
    ).rejects.toMatchObject({ code: 'peer_relay_policy_invalid' });
    await expect(
      h.trust.configureNetworkOffer(h.boot.token, pair.id, {
        connectionId: link.connectionId,
        instanceId: link.instanceId,
        deviceId: link.deviceId,
        baseUrl: link.baseUrl,
        expiresAt: '2026-10-17T10:00:00Z'
      })
    ).rejects.toMatchObject({ code: 'peer_relay_policy_invalid' });
  });

  it('keeps cached lifetimeMs credential deadline fixed across hits and independent of lagging remote expiresAt', async () => {
    const h = await openPeerTrustHarness('2026-10-17T10:00:00.000Z');
    const pair = await h.pairPeer();
    const grantId = newEntityId();
    let credentialCount = 0;
    const sync = new LocalPeerSync({
      peer: {
        trust: h.trust,
        async call(_pair: unknown, path: string) {
          if (path === '/v1/hello') {
            return {
              version: 1,
              deviceId: pair.peerDeviceId,
              transport: 'TLSv1.3',
              capabilities: ['resource.sync'],
              limits: { requestBytes: 32768, responseBytes: 65536, concurrency: 4 }
            };
          }
          if (path === '/v1/grants') {
            return [
              {
                id: grantId,
                pairingId: pair.id,
                resourceId: pair.peerDeviceId,
                action: 'resource.sync',
                purpose: 'Sync sessions',
                revision: 1,
                revoked: false,
                expiresAt: '2026-10-17T10:30:00.000Z',
                sync: {
                  resourceKind: 'session',
                  resourceIds: [newEntityId()],
                  includeContent: true,
                  allowImport: false,
                  retentionSeconds: 60
                }
              }
            ];
          }
          if (path === '/v1/credentials') {
            credentialCount++;
            const fill = credentialCount === 1 ? 'A' : 'B';
            return {
              version: 1,
              token: fill.repeat(43),
              grantId,
              resourceId: pair.peerDeviceId,
              action: 'resource.sync',
              // Remote wall clock appears 10s behind local clock, but lifetimeMs is 5000ms.
              expiresAt: '2026-10-17T09:59:50.000Z',
              lifetimeMs: 5000
            };
          }
          throw new Error(`unexpected ${path}`);
        }
      } as never,
      replicas: { engine: h.db } as never,
      content: {} as never,
      actor: async () => ({
        ownerId: h.boot.owner.ownerId,
        tenantId: newEntityId(),
        userId: newEntityId()
      }),
      catalog: (() => {
        throw new Error('unused');
      }) as never,
      reset: (async () => undefined) as never,
      service: (() => {
        throw new Error('unused');
      }) as never
    });

    const remoteGrant = () =>
      (
        sync as unknown as { remoteGrant(p: unknown, id: string): Promise<{ token: string }> }
      ).remoteGrant(pair, grantId);

    // First call issues token 1 with deadline 10:00:05.000Z.
    expect((await remoteGrant()).token).toBe('A'.repeat(43));
    // At +3s (< 5s lifetimeMs), cache hit reuses token 1 even though remote expiresAt is 09:59:50Z.
    h.setClock(Date.parse('2026-10-17T10:00:03.000Z'));
    expect((await remoteGrant()).token).toBe('A'.repeat(43));
    expect(credentialCount).toBe(1);

    // At +6s (> 5s lifetimeMs), deadline has expired and must not slide forward; re-issues token 2.
    h.setClock(Date.parse('2026-10-17T10:00:06.000Z'));
    expect((await remoteGrant()).token).toBe('B'.repeat(43));
    expect(credentialCount).toBe(2);
  });
});
