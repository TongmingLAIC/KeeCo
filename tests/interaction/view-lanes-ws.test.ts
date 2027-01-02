import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { newEntityId } from '@keeco/ids';
import {
  ControlChannel,
  FrameHub,
  ViewGateway,
  type ControlExecutor,
  type TransformLookup
} from '@keeco/interaction-view';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager,
  type InteractionStore
} from '@keeco/interaction-runtime';
import type { ActionReceipt } from '@keeco/interaction-contracts';
import {
  INTERACTION_VIEW_PATH,
  INTERACTION_VIEW_PROTOCOL,
  registerInteractionViewRoute
} from '../../apps/api/src/interaction-ws.js';
import { compatPrincipal } from '../helpers/compat-principal.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { activateAction, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP06 live lanes over REAL sockets — the route binding in
 * apps/api/src/interaction-ws.ts behind a genuine upgrade: subprotocol gate,
 * JSON wire frames per transport.ts, the ack/control round-trips and the
 * violation closes. The lane RULES are pinned by view-lanes.test.ts; this
 * suite pins that the socket binding speaks the same contract.
 */

const ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';
const TENANT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8292';

class CompletingExecutor implements ControlExecutor {
  async execute(): Promise<{ receipt: ActionReceipt }> {
    return {
      receipt: {
        operationId: newEntityId(),
        execution: 'completed',
        effect: 'confirmed',
        verification: 'passed',
        attachmentIds: []
      }
    };
  }
}

const transforms: TransformLookup = { currentTransformRevision: () => 7 };

function frameOf(revision: number) {
  return {
    revision,
    frameRef: `frame-${revision}`,
    mimeType: 'image/png' as const,
    byteSize: 128,
    dataRef: `att-frame-${revision}`,
    transform: {
      transformRevision: 7,
      origin: { x: 0, y: 0 },
      scale: 1,
      rotation: '0' as const,
      capturedWidthPx: 800,
      capturedHeightPx: 600,
      logicalWidth: 800,
      logicalHeight: 600
    },
    capturedAt: new Date().toISOString()
  };
}

const cleanup: Array<() => Promise<void>> = [];

async function stack(options?: {
  verifyResourceUse?: (accountId: string, resourceId: string) => Promise<boolean>;
}) {
  const store: InteractionStore = new InMemoryInteractionStore();
  const resources = new ResourceManager({ store, provider: new DeterministicProvider() });
  const leases = new LeaseManager({ store });
  const gateway = new ViewGateway();
  const hub = new FrameHub();
  const control = new ControlChannel(store, new CompletingExecutor(), transforms);
  const provisioned = await resources.provision({
    scope: testScope(),
    ownerSubjectId: newEntityId(),
    spec: makeSpec(),
    exclusivityKey: null
  });
  if (provisioned.status !== 'ready') throw new Error('provision failed');

  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    request.raw.sessionPrincipal = compatPrincipal(TENANT, ACCOUNT);
  });
  // Same admission rule as the app.ts upgrade guard, minus the session
  // verification itself (this suite pins the lanes, not the auth).
  await app.register(websocket, {
    options: {
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(INTERACTION_VIEW_PROTOCOL) ? INTERACTION_VIEW_PROTOCOL : false
    }
  });
  registerInteractionViewRoute(app, {
    gateway,
    control,
    hub,
    fenceOf: async (resourceId) => {
      const resource = await store.getResource(resourceId);
      return resource ? Number(resource.fence) : -1;
    },
    resolveSubjectId: (request) => {
      const principal = request.raw.sessionPrincipal;
      if (!principal) throw new Error('no principal');
      return principal.user.id;
    },
    ...(options?.verifyResourceUse
      ? { verifyResourceUse: options.verifyResourceUse, useRecheckIntervalMs: 0 }
      : {})
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  cleanup.push(async () => {
    await app.close();
  });
  return {
    store,
    leases,
    gateway,
    hub,
    control,
    resource: provisioned.resource,
    url: `ws://127.0.0.1:${address.port}${INTERACTION_VIEW_PATH}`
  };
}

/** Connected client collecting server messages; firstMatch resolves on the
 * first message passing the predicate (or rejects on close/timeout). */
class LaneClient {
  readonly messages: Array<Record<string, unknown>> = [];

  private closedResolve: ((value: { code: number; reason: string }) => void) | null = null;

  private readonly closed = new Promise<{ code: number; reason: string }>((resolve) => {
    this.closedResolve = resolve;
  });

  private waiters: Array<{
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }> = [];

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data: Buffer) => {
      const message = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      this.messages.push(message);
      this.waiters = this.waiters.filter((waiter) => {
        if (waiter.predicate(message)) {
          waiter.resolve(message);
          return false;
        }
        return true;
      });
    });
    socket.on('close', (code: number, reason: Buffer) => {
      this.closedResolve?.({ code, reason: reason.toString('utf8') });
      const error = new Error(`socket closed ${code}`);
      for (const waiter of this.waiters) waiter.reject(error);
      this.waiters = [];
    });
  }

  static connect(url: string, protocols?: string[]): Promise<LaneClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, protocols);
      socket.once('open', () => resolve(new LaneClient(socket)));
      socket.once('error', reject);
      socket.once('unexpected-response', (_req, res) =>
        reject(new Error(`upgrade refused: ${res.statusCode}`))
      );
    });
  }

  send(payload: unknown): void {
    this.socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  firstMatch(
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs = 3_000
  ): Promise<Record<string, unknown>> {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for lane message')),
        timeoutMs
      );
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

  waitClose(timeoutMs = 3_000): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('close timed out')), timeoutMs);
      void this.closed.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  close(): void {
    this.socket.close(1000);
  }
}

/** Watch ticket bound like the HTTP negotiation would issue it. */
function ticketFor(gateway: ViewGateway, resourceId: string, fence: number): string {
  return gateway.issueTicket({
    subjectId: ACCOUNT,
    resourceId,
    audience: 'account',
    fence,
    ttlMs: 60_000,
    now: Date.now()
  }).ticketRef;
}

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

describe('WP06 live lanes over real sockets', () => {
  it('refuses connections without the interaction subprotocol', async () => {
    const { url } = await stack();
    const client = await LaneClient.connect(url);
    const closed = await client.waitClose();
    expect(closed.code).toBe(1002);
    expect(closed.reason).toContain('子协议');
  });

  it('runs watch → view frames → ack → control over the wire', async () => {
    const { store, leases, gateway, hub, control, resource, url } = await stack();
    const fence = Number((await store.getResource(resource.id))!.fence);
    const ticketRef = ticketFor(gateway, resource.id, fence);
    hub.ingest(resource.id, frameOf(1));

    const client = await LaneClient.connect(url, [INTERACTION_VIEW_PROTOCOL]);
    client.send({
      wireVersion: 1,
      lane: 'watch',
      resourceId: resource.id,
      ticketRef
    });
    const admitted = await client.firstMatch((m) => m['lane'] === 'watch_result');
    expect(admitted).toMatchObject({ admitted: true, resourceId: resource.id });

    // Resume frame from the pre-watch ring (newest, no backlog here).
    const resumed = await client.firstMatch((m) => m['lane'] === 'view');
    expect(resumed).toMatchObject({ frameId: 1, dataRef: 'att-frame-1' });

    // Live push: a new ingest reaches the admitted viewer as JSON metadata.
    hub.ingest(resource.id, frameOf(2));
    const pushed = await client.firstMatch((m) => m['lane'] === 'view' && m['frameId'] === 2);
    expect(pushed).toMatchObject({ revision: 2 });

    // Ack through frame 2 (credit bookkeeping; no answer expected).
    client.send({ wireVersion: 1, lane: 'ack', resourceId: resource.id, upToFrameId: 2 });

    // Control lane: a real takeover mints the lease, the channel the token.
    const taken = await leases.takeover({
      resourceId: resource.id,
      subjectId: ACCOUNT,
      ttlMs: 60_000
    });
    if (taken.status === 'refused') throw new Error(taken.reason);
    const token = control.grantToken({
      leaseId: taken.lease.id,
      subjectId: ACCOUNT,
      resourceId: resource.id,
      fence: Number(taken.lease.fence)
    });
    client.send({
      wireVersion: 1,
      lane: 'control',
      resourceId: resource.id,
      controllerToken: token.token,
      action: activateAction(),
      requestKey: 'wire-1'
    });
    const result = await client.firstMatch((m) => m['lane'] === 'control_result');
    expect(result).toEqual({
      wireVersion: 1,
      lane: 'control_result',
      resourceId: resource.id,
      requestKey: 'wire-1',
      settled: true,
      execution: 'completed'
    });
    client.close();
  });

  it('refuses a watch whose ticket the fence already killed', async () => {
    const { store, gateway, resource, url } = await stack();
    const fence = Number((await store.getResource(resource.id))!.fence);
    const ticketRef = ticketFor(gateway, resource.id, fence);
    // A stop (tombstone) moves the fence → the ticket is dead on arrival.
    await store.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: resource.id,
      reason: 'stop:test',
      now: new Date()
    });

    const client = await LaneClient.connect(url, [INTERACTION_VIEW_PROTOCOL]);
    client.send({ wireVersion: 1, lane: 'watch', resourceId: resource.id, ticketRef });
    const refused = await client.firstMatch((m) => m['lane'] === 'watch_result');
    expect(refused).toMatchObject({ admitted: false, refused: 'ticket_fence_stale' });
    client.close();
  });

  it('closes an established watch when the use re-check refuses (revocation gate)', async () => {
    let allowed = true;
    const verifiedAs: Array<{ accountId: string; resourceId: string }> = [];
    const { store, gateway, hub, resource, url } = await stack({
      verifyResourceUse: async (accountId, resourceId) => {
        verifiedAs.push({ accountId, resourceId });
        return allowed;
      }
    });
    const fence = Number((await store.getResource(resource.id))!.fence);
    const ticketRef = ticketFor(gateway, resource.id, fence);

    const client = await LaneClient.connect(url, [INTERACTION_VIEW_PROTOCOL]);
    client.send({ wireVersion: 1, lane: 'watch', resourceId: resource.id, ticketRef });
    const admitted = await client.firstMatch((m) => m['lane'] === 'watch_result');
    expect(admitted).toMatchObject({ admitted: true });

    // Frame flows while the authority holds — and the re-check saw the
    // connection's resolved account, never a wire-supplied one.
    hub.ingest(resource.id, frameOf(1));
    const viewed = await client.firstMatch((m) => m['lane'] === 'view');
    expect(viewed).toMatchObject({ frameId: 1 });
    expect(verifiedAs.length).toBeGreaterThan(0);
    expect(verifiedAs.every((entry) => entry.accountId === ACCOUNT)).toBe(true);

    // Authority dies: the next frame path re-check closes the socket with the
    // renegotiate contract — the established watch does not ride on.
    allowed = false;
    hub.ingest(resource.id, frameOf(2));
    const closed = await client.waitClose();
    expect(closed.code).toBe(1008);
    expect(closed.reason).toContain('授权已撤销');
    // No frame-3 delivery after the close.
    hub.ingest(resource.id, frameOf(3));
    expect(client.messages.some((m) => m['frameId'] === 3)).toBe(false);
  });

  it('closes with 1002 on undecodable JSON and 1009 on oversized input', async () => {
    const { url } = await stack();
    const client = await LaneClient.connect(url, [INTERACTION_VIEW_PROTOCOL]);
    client.send('this is not lane JSON');
    const violation = await client.waitClose();
    expect(violation.code).toBe(1002);

    const big = await LaneClient.connect(url, [INTERACTION_VIEW_PROTOCOL]);
    big.send('x'.repeat(65 * 1024));
    const oversized = await big.waitClose();
    expect(oversized.code).toBe(1009);
  });
});
