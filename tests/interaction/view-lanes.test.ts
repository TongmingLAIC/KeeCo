import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  ClientPortService,
  ControlChannel,
  FrameHub,
  ViewGateway,
  ViewLaneSession,
  type ControlExecutor,
  type LaneSink,
  type TransformLookup,
  type ScreenFrame
} from '@keeco/interaction-view';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager,
  type InteractionStore
} from '@keeco/interaction-runtime';
import type {
  ActionReceipt,
  CoordinateTransform,
  SemanticAction
} from '@keeco/interaction-contracts';
import { DeterministicProvider } from './helpers/deterministic.js';
import { activateAction, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP06 live lanes — the transport-neutral session + frame hub
 * behind the WSS route: watch admission from an HTTP-negotiated ticket, the
 * A27 resume marker, ack/backpressure with keep-latest drops, the control
 * lane's CAS boundary as requestKey-correlated results, proactive fence-move
 * disconnect, and protocol-violation closes.
 */

const ACCOUNT_A = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';
const ACCOUNT_B = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7b8393';

function receipt(): ActionReceipt {
  return {
    operationId: newEntityId(),
    execution: 'completed',
    effect: 'confirmed',
    verification: 'passed',
    attachmentIds: []
  };
}

class ScriptedExecutor implements ControlExecutor {
  public calls = 0;

  async execute(): Promise<{ receipt: ActionReceipt }> {
    this.calls += 1;
    return { receipt: receipt() };
  }
}

const transforms: TransformLookup = { currentTransformRevision: () => 7 };

/** Recording sink: what a socket would have sent/closed. */
class RecordingSink implements LaneSink {
  readonly sent: Array<Record<string, unknown>> = [];
  closed: { code: number; reason: string } | null = null;

  send(message: Parameters<LaneSink['send']>[0]): void {
    this.sent.push(JSON.parse(JSON.stringify(message)) as Record<string, unknown>);
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }

  lane(lane: string): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message['lane'] === lane);
  }
}

const FRAME_TRANSFORM: CoordinateTransform = {
  transformRevision: 7,
  origin: { x: 0, y: 0 },
  scale: 1,
  rotation: '0',
  capturedWidthPx: 800,
  capturedHeightPx: 600,
  logicalWidth: 800,
  logicalHeight: 600
};

function frame(revision: number): Omit<ScreenFrame, 'frameId'> {
  return {
    revision,
    frameRef: `frame-${revision}`,
    mimeType: 'image/png',
    byteSize: 128,
    dataRef: `att-frame-${revision}`,
    transform: FRAME_TRANSFORM,
    capturedAt: new Date().toISOString()
  };
}

async function setup() {
  const store: InteractionStore = new InMemoryInteractionStore();
  const provider = new DeterministicProvider();
  const resources = new ResourceManager({ store, provider });
  const leases = new LeaseManager({ store });
  const gateway = new ViewGateway();
  const hub = new FrameHub();
  const executor = new ScriptedExecutor();
  const control = new ControlChannel(store, executor, transforms);
  const provisioned = await resources.provision({
    scope: testScope(),
    // The client-port tests bind ACCOUNT_A: the resource must be theirs.
    ownerSubjectId: ACCOUNT_A,
    spec: makeSpec(),
    exclusivityKey: null
  });
  if (provisioned.status !== 'ready') throw new Error('provision failed');

  const fenceOf = async (resourceId: string): Promise<number> => {
    const resource = await store.getResource(resourceId);
    return resource ? Number(resource.fence) : -1;
  };
  const session = (subjectId: string): { session: ViewLaneSession; sink: RecordingSink } => {
    const sink = new RecordingSink();
    return {
      session: new ViewLaneSession({ gateway, control, hub, fenceOf, subjectId, sink }),
      sink
    };
  };
  const ticket = async (resourceId: string, subjectId: string) => {
    const record = gateway.issueTicket({
      subjectId,
      resourceId,
      audience: 'account',
      fence: await fenceOf(resourceId),
      ttlMs: 60_000,
      now: Date.now()
    });
    return record.ticketRef;
  };
  const watchMessage = (resourceId: string, ticketRef: string, cursor?: number | null) => ({
    wireVersion: 1,
    lane: 'watch',
    resourceId,
    ticketRef,
    ...(cursor === undefined ? {} : { cursor })
  });

  return {
    store,
    leases,
    gateway,
    hub,
    control,
    executor,
    resource: provisioned.resource,
    session,
    ticket,
    watchMessage,
    fenceOf
  };
}

describe('WP06 live lanes (§12.1)', () => {
  it('admits a watch from an HTTP-negotiated ticket and resumes at newest', async () => {
    const { resource, session, ticket, watchMessage } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);
    const ref = await ticket(resource.id, ACCOUNT_A);

    await lane.handleInbound(watchMessage(resource.id, ref));
    expect(sink.lane('watch_result')).toEqual([
      { wireVersion: 1, lane: 'watch_result', resourceId: resource.id, admitted: true }
    ]);
    expect(lane.watching()).toEqual([resource.id]);
    // Empty ring → admission only; the first frame arrives as a live push.
    expect(sink.lane('view')).toEqual([]);
  });

  it('refuses unknown, foreign-account and fence-stale tickets', async () => {
    const { store, resource, session, ticket, watchMessage, leases } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);

    await lane.handleInbound(watchMessage(resource.id, 'view_unknown'));
    expect(sink.lane('watch_result')).toEqual([
      {
        wireVersion: 1,
        lane: 'watch_result',
        resourceId: resource.id,
        admitted: false,
        refused: 'ticket_unknown'
      }
    ]);
    expect(lane.watching()).toEqual([]);

    // Ticket bound to another account never admits for this session.
    const foreign = await ticket(resource.id, ACCOUNT_B);
    await lane.handleInbound(watchMessage(resource.id, foreign));
    expect(sink.lane('watch_result')[1]).toMatchObject({
      admitted: false,
      refused: 'ticket_account_mismatch'
    });

    // A takeover replaces the (absent) agent lease... acquire one first so
    // the fence MOVES, then the old ticket is fence-stale at admission.
    const agentLease = await leases.acquire({
      resourceId: resource.id,
      holder: { kind: 'run' as const, runId: newEntityId() },
      ttlMs: 60_000
    });
    if ('refused' in agentLease) throw new Error(agentLease.refused);
    const staleRef = await ticket(resource.id, ACCOUNT_A);
    const taken = await leases.takeover({
      resourceId: resource.id,
      subjectId: ACCOUNT_A,
      ttlMs: 60_000
    });
    if (taken.status === 'refused') throw new Error(taken.reason);
    expect(Number((await store.getResource(resource.id))!.fence)).toBeGreaterThan(0);
    await lane.handleInbound(watchMessage(resource.id, staleRef));
    expect(sink.lane('watch_result')[2]).toMatchObject({
      admitted: false,
      refused: 'ticket_fence_stale'
    });
  });

  it('enforces ack backpressure: drops at zero credit, acks skip to newest', async () => {
    const { resource, hub, session, ticket, watchMessage } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);
    const ref = await ticket(resource.id, ACCOUNT_A);

    // Six frames before the watch: admission resumes at newest (frame 6)
    // marking the skipped backlog, ring keeps 6 of them.
    for (let i = 1; i <= 6; i += 1) hub.ingest(resource.id, frame(i));
    await lane.handleInbound(watchMessage(resource.id, ref));
    const resumed = sink.lane('view')[0]!;
    expect(resumed).toMatchObject({ lane: 'view', frameId: 6, dataRef: 'att-frame-6', missed: 5 });

    // Live pushes while credit lasts (4 initial, 1 spent on resume → 3 left).
    hub.ingest(resource.id, frame(7));
    hub.ingest(resource.id, frame(8));
    hub.ingest(resource.id, frame(9));
    expect(sink.lane('view').map((m) => m['frameId'])).toEqual([6, 7, 8, 9]);

    // Zero credit: frame 10 is DROPPED for this viewer (keep-latest).
    hub.ingest(resource.id, frame(10));
    expect(sink.lane('view').map((m) => m['frameId'])).toEqual([6, 7, 8, 9]);

    // Ack through 9 frees credit: catch up straight to newest with the gap.
    await lane.handleInbound({
      wireVersion: 1,
      lane: 'ack',
      resourceId: resource.id,
      upToFrameId: 9
    });
    const caught = sink.lane('view').at(-1)!;
    // No gap this time: the catch-up frame omits `missed` (0 is the default).
    expect(caught).toMatchObject({ frameId: 10 });
    expect('missed' in caught).toBe(false);
    expect(sink.lane('view').length).toBe(5);
  });

  it('runs control input through the CAS boundary and echoes the requestKey', async () => {
    const { resource, leases, control, session } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);
    const taken = await leases.takeover({
      resourceId: resource.id,
      subjectId: ACCOUNT_A,
      ttlMs: 60_000
    });
    if (taken.status === 'refused') throw new Error(taken.reason);
    const token = control.grantToken({
      leaseId: taken.lease.id,
      subjectId: ACCOUNT_A,
      resourceId: resource.id,
      fence: Number(taken.lease.fence)
    });

    const action: SemanticAction = activateAction();
    await lane.handleInbound({
      wireVersion: 1,
      lane: 'control',
      resourceId: resource.id,
      controllerToken: token.token,
      action,
      requestKey: 'req-1'
    });
    expect(sink.lane('control_result')).toEqual([
      {
        wireVersion: 1,
        lane: 'control_result',
        resourceId: resource.id,
        requestKey: 'req-1',
        settled: true,
        execution: 'completed'
      }
    ]);

    // A boundary refusal is a SETTLED answer with the refusal code — the
    // sender correlates by requestKey and learns the lease died.
    await leases.revoke({ leaseId: taken.lease.id, reason: 'handback' });
    await lane.handleInbound({
      wireVersion: 1,
      lane: 'control',
      resourceId: resource.id,
      controllerToken: token.token,
      action,
      requestKey: 'req-2'
    });
    expect(sink.lane('control_result')[1]).toEqual({
      wireVersion: 1,
      lane: 'control_result',
      resourceId: resource.id,
      requestKey: 'req-2',
      settled: true,
      errorCode: 'lease_dead'
    });
  });

  it('closes with 1002 on undecodable wire input', async () => {
    const { session } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);
    await lane.handleInbound({ lane: 'watch', bogus: true });
    expect(sink.closed).toEqual({ code: 1002, reason: 'undecodable lane message' });
  });

  it('proactively disconnects a live viewer when the fence moves (§13.4)', async () => {
    const { resource, hub, session, ticket, watchMessage } = await setup();
    const { session: lane, sink } = session(ACCOUNT_A);
    const ref = await ticket(resource.id, ACCOUNT_A);
    await lane.handleInbound(watchMessage(resource.id, ref));
    expect(lane.watching()).toEqual([resource.id]);

    // What app.ts wires on takeover/handback/stop: tickets die AND live
    // viewers are told to renegotiate — one honest disconnect.
    hub.fenceMoved(resource.id);
    expect(sink.closed?.code).toBe(1008);
    expect(lane.watching()).toEqual([]);
    // Disposed of hub interest: further ingests reach nobody.
    hub.ingest(resource.id, frame(1));
    expect(sink.lane('view')).toEqual([]);
  });

  it('ClientPortService reports fence moves to the composition hook', async () => {
    const { store, resource, gateway, hub, leases, control, session, ticket, watchMessage } =
      await setup();
    // Mirror the app.ts composition: the hook drops tickets and live lanes.
    const { session: lane, sink } = session(ACCOUNT_A);
    const ref = await ticket(resource.id, ACCOUNT_A);
    await lane.handleInbound(watchMessage(resource.id, ref));

    const port = new ClientPortService({
      store,
      leases,
      gateway,
      control,
      subjectId: ACCOUNT_A,
      context: {
        viewFacts: async () => ({
          viewTransports: ['cdp-screencast'],
          available: true,
          grantedPresentation: new Set(['zoom']),
          fence: 0
        }),
        observeFresh: async () => ({ observationId: newEntityId() }),
        onFenceMoved: (resourceId, fence) => {
          gateway.fenceMoved(resourceId, fence);
          hub.fenceMoved(resourceId);
        }
      }
    });
    // Stop moves the fence (tombstone): the hook fires with the NEW fence and
    // the live viewer is disconnected — proactive, not pixel-drift.
    const stopped = await port.stop(resource.id, 'user');
    expect(stopped.stopped).toBe(true);
    expect(sink.closed?.code).toBe(1008);
    expect(gateway.ticketCount()).toBe(0);
  });
});

/**
 * 2026-10-16 revocation gate: an ESTABLISHED watch must stop delivering when
 * the use authority behind the resource dies — member exit, disable, endpoint
 * revocation or policy change all surface as verifyResourceUse → false. The
 * check rides the frame path (push/ack), throttled per watch; refusal drops
 * the watch and closes the lane with the same renegotiate contract as a
 * fence move. Absent dep = no enterprise overlay (behavior unchanged).
 */
describe('live lanes — continued-watch use re-verification', () => {
  async function revocableSetup(options?: { intervalMs?: number }) {
    const base = await setup();
    let clock = 1_000_000;
    let allowed = true;
    let calls = 0;
    const sink = new RecordingSink();
    const lane = new ViewLaneSession(
      {
        gateway: base.gateway,
        control: base.control,
        hub: base.hub,
        fenceOf: base.fenceOf,
        subjectId: ACCOUNT_A,
        sink,
        verifyResourceUse: async () => {
          calls += 1;
          return allowed;
        },
        useRecheckIntervalMs: options?.intervalMs ?? 2_000
      },
      () => clock
    );
    const ticket = await base.ticket(base.resource.id, ACCOUNT_A);
    await lane.handleInbound(base.watchMessage(base.resource.id, ticket));
    return {
      ...base,
      lane,
      sink,
      clockRef: () => clock,
      advance: (ms: number) => (clock += ms),
      revoke: () => (allowed = false),
      callsRef: () => calls
    };
  }

  it('drops an established watch and closes 1008 when the re-check refuses', async () => {
    const t = await revocableSetup();
    // First frame: check passes (frame still delivered — bounded staleness
    // means the in-flight frame rides, the NEXT window acts on the verdict).
    t.hub.ingest(t.resource.id, frame(1));
    expect(t.sink.lane('view').map((m) => m['frameId'])).toEqual([1]);
    await vi.waitFor(() => expect(t.callsRef()).toBe(1));

    // Authority dies; the next frame lands outside the throttle window.
    t.revoke();
    t.advance(2_500);
    t.hub.ingest(t.resource.id, frame(2));
    await vi.waitFor(() => expect(t.callsRef()).toBe(2));
    await vi.waitFor(() =>
      expect(t.sink.closed).toEqual({
        code: 1008,
        reason: 'authorization revoked; renegotiate the view ticket'
      })
    );
    expect(t.lane.watching()).toEqual([]);
    // Dead lane: further frames reach nobody even though the ring ingests.
    t.hub.ingest(t.resource.id, frame(3));
    expect(t.sink.lane('view').map((m) => m['frameId'])).toEqual([1, 2]);
  });

  it('throttles: frames inside the window do not re-check', async () => {
    const t = await revocableSetup();
    t.hub.ingest(t.resource.id, frame(1));
    t.hub.ingest(t.resource.id, frame(2));
    t.hub.ingest(t.resource.id, frame(3));
    await vi.waitFor(() => expect(t.callsRef()).toBe(1));
    expect(t.callsRef()).toBe(1);
  });

  it('survives a transient check failure, then closes on a real refusal', async () => {
    const base = await setup();
    let clock = 1_000_000;
    let mode: 'ok' | 'down' | 'refused' = 'ok';
    const sink = new RecordingSink();
    const lane = new ViewLaneSession(
      {
        gateway: base.gateway,
        control: base.control,
        hub: base.hub,
        fenceOf: base.fenceOf,
        subjectId: ACCOUNT_A,
        sink,
        verifyResourceUse: async () => {
          if (mode === 'down') throw new Error('store unreachable');
          return mode === 'ok';
        },
        useRecheckIntervalMs: 2_000
      },
      () => clock
    );
    const ticket = await base.ticket(base.resource.id, ACCOUNT_A);
    await lane.handleInbound(base.watchMessage(base.resource.id, ticket));
    mode = 'down';
    clock += 2_500;
    base.hub.ingest(base.resource.id, frame(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sink.closed).toBeNull();
    expect(lane.watching()).toEqual([base.resource.id]);
    mode = 'refused';
    clock += 2_500;
    base.hub.ingest(base.resource.id, frame(2));
    await vi.waitFor(() => expect(sink.closed?.code).toBe(1008));
  });

  it('ack alone triggers the re-check (no new frame needed)', async () => {
    const t = await revocableSetup();
    expect(t.callsRef()).toBe(0);
    t.revoke();
    t.advance(2_500);
    await t.lane.handleInbound({
      wireVersion: 1,
      lane: 'ack',
      resourceId: t.resource.id,
      upToFrameId: 0
    });
    await vi.waitFor(() => expect(t.sink.closed?.code).toBe(1008));
  });
});

it('retains the latest static frame on control transfer but purges it on stop/revocation', () => {
  const hub = new FrameHub();
  hub.ingest('surface', frame(1));
  expect(hub.ring('surface')?.hasDataRef('att-frame-1')).toBe(true);
  hub.fenceMoved('surface');
  expect(hub.ring('surface')?.hasDataRef('att-frame-1')).toBe(true);
  hub.fenceMoved('surface', true);
  expect(hub.ring('surface')?.hasDataRef('att-frame-1')).toBe(false);
});

it('tracks viewerCount and emits onViewerChange across unique register/unregister transitions', () => {
  const hub = new FrameHub();
  const changes: Array<{ resourceId: string; viewers: number }> = [];
  const off = hub.onViewerChange((event) => changes.push(event));
  const s1 = new ViewLaneSession({
    gateway: new ViewGateway(),
    control: {} as ControlChannel,
    hub,
    fenceOf: async () => 1,
    subjectId: ACCOUNT_A,
    sink: new RecordingSink()
  });
  const s2 = new ViewLaneSession({
    gateway: new ViewGateway(),
    control: {} as ControlChannel,
    hub,
    fenceOf: async () => 1,
    subjectId: ACCOUNT_B,
    sink: new RecordingSink()
  });

  expect(hub.viewerCount('res-1')).toBe(0);
  hub.register(s1, 'res-1');
  hub.register(s1, 'res-1'); // idempotent
  hub.register(s2, 'res-1');
  expect(hub.viewerCount('res-1')).toBe(2);
  hub.unregister(s1, 'res-1');
  hub.unregister(s1, 'res-1'); // idempotent
  hub.unregister(s2, 'res-1');
  expect(hub.viewerCount('res-1')).toBe(0);
  expect(changes).toEqual([
    { resourceId: 'res-1', viewers: 1 },
    { resourceId: 'res-1', viewers: 2 },
    { resourceId: 'res-1', viewers: 1 },
    { resourceId: 'res-1', viewers: 0 }
  ]);
  off();
});

it('does not leak a viewer registration if ViewLaneSession disposes while fenceOf is pending', async () => {
  const hub = new FrameHub();
  let resolveFence!: (fence: number) => void;
  const gateway = new ViewGateway();
  const ticket = gateway.issueTicket({
    subjectId: ACCOUNT_A,
    resourceId: 'res-race',
    audience: 'account',
    fence: 1,
    ttlMs: 60_000,
    now: Date.now()
  });
  const session = new ViewLaneSession({
    gateway,
    control: {} as ControlChannel,
    hub,
    fenceOf: () =>
      new Promise<number>((resolve) => {
        resolveFence = resolve;
      }),
    subjectId: ACCOUNT_A,
    sink: new RecordingSink()
  });

  const pendingWatch = session.handleInbound({
    wireVersion: 1,
    lane: 'watch',
    resourceId: 'res-race',
    ticketRef: ticket.ticketRef
  });
  session.dispose();
  resolveFence(1);
  await pendingWatch;

  expect(hub.viewerCount('res-race')).toBe(0);
  expect(session.watching()).toEqual([]);
});

it('native desktop watches fences without starting capture; web viewers still receive frames', async () => {
  const world = await setup();
  const resourceId = world.resource.id;
  const native = world.session(ACCOUNT_A);
  const web = world.session(ACCOUNT_A);
  await native.session.handleInbound({
    ...world.watchMessage(resourceId, await world.ticket(resourceId, ACCOUNT_A)),
    frames: false
  });
  expect(native.session.watching()).toEqual([resourceId]);
  expect(world.hub.viewerCount(resourceId)).toBe(0);
  await web.session.handleInbound(
    world.watchMessage(resourceId, await world.ticket(resourceId, ACCOUNT_A))
  );
  expect(world.hub.viewerCount(resourceId)).toBe(1);
  world.hub.ingest(resourceId, frame(1));
  expect(native.sink.lane('view')).toHaveLength(0);
  expect(web.sink.lane('view')).toHaveLength(1);
  world.hub.fenceMoved(resourceId);
  expect(native.sink.closed?.code).toBe(1008);
  expect(web.sink.closed?.code).toBe(1008);
  expect(world.hub.viewerCount(resourceId)).toBe(0);
});

it('refuses control messages whose controllerToken belongs to another account or resource', async () => {
  const { resource, leases, control, session } = await setup();
  const taken = await leases.takeover({
    resourceId: resource.id,
    subjectId: ACCOUNT_A,
    ttlMs: 60_000
  });
  if (taken.status === 'refused') throw new Error(taken.reason);
  const token = control.grantToken({
    leaseId: taken.lease.id,
    subjectId: ACCOUNT_A,
    resourceId: resource.id,
    fence: Number(taken.lease.fence)
  });

  const otherAccount = session(ACCOUNT_B);
  await otherAccount.session.handleInbound({
    wireVersion: 1,
    lane: 'control',
    resourceId: resource.id,
    controllerToken: token.token,
    action: activateAction(),
    requestKey: 'req-other-account'
  });
  expect(otherAccount.sink.lane('control_result')).toEqual([
    {
      wireVersion: 1,
      lane: 'control_result',
      resourceId: resource.id,
      requestKey: 'req-other-account',
      settled: true,
      errorCode: 'not_controller'
    }
  ]);

  const wrongResource = session(ACCOUNT_A);
  await wrongResource.session.handleInbound({
    wireVersion: 1,
    lane: 'control',
    resourceId: 'res-different',
    controllerToken: token.token,
    action: activateAction(),
    requestKey: 'req-wrong-resource'
  });
  expect(wrongResource.sink.lane('control_result')).toEqual([
    {
      wireVersion: 1,
      lane: 'control_result',
      resourceId: 'res-different',
      requestKey: 'req-wrong-resource',
      settled: true,
      errorCode: 'resource_mismatch'
    }
  ]);
  expect(control.inputLog()).toHaveLength(0);
});

it('fails closed in ControlChannel.authorize when lease deadlineAt is unparseable or expired in non-UTC offset', async () => {
  const { store, resource, leases, executor } = await setup();
  const taken = await leases.takeover({
    resourceId: resource.id,
    subjectId: ACCOUNT_A,
    ttlMs: 60_000
  });
  if (taken.status === 'refused') throw new Error(taken.reason);

  let overrideDeadline = 'not-a-date';
  const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
    async getLease(id: string) {
      const lease = await store.getLease(id);
      return lease ? { ...lease, deadlineAt: overrideDeadline } : null;
    }
  });
  const fixedNow = new Date('2026-12-11T05:00:00.000Z');
  const control = new ControlChannel(wrappedStore, executor, transforms, () => fixedNow);
  const token = control.grantToken({
    leaseId: taken.lease.id,
    subjectId: ACCOUNT_A,
    resourceId: resource.id,
    fence: Number(taken.lease.fence)
  });

  const malformed = await control.authorize(token.token);
  expect('refused' in malformed && malformed.refused.code).toBe('lease_expired');

  // 2026-12-11T08:00:00+08:00 is 2026-12-11T00:00:00Z, 5 hours before fixedNow.
  overrideDeadline = '2026-12-11T08:00:00+08:00';
  const offsetExpired = await control.authorize(token.token);
  expect('refused' in offsetExpired && offsetExpired.refused.code).toBe('lease_expired');
});

it('releases ViewGateway subscribers on re-watch, fence drop, revocation, and session dispose', async () => {
  const { resource, gateway, hub, control, fenceOf, ticket, watchMessage } = await setup();
  let allowed = true;
  const sink = new RecordingSink();
  const lane = new ViewLaneSession({
    gateway,
    control,
    hub,
    fenceOf,
    verifyResourceUse: async () => allowed,
    useRecheckIntervalMs: 0,
    subjectId: ACCOUNT_A,
    sink
  });

  const t1 = await ticket(resource.id, ACCOUNT_A);
  await lane.handleInbound(watchMessage(resource.id, t1));
  expect(gateway.subscriberCount()).toBe(1);

  // Re-watching the same resource replaces the previous subscriber instead of leaking it.
  const t2 = await ticket(resource.id, ACCOUNT_A);
  await lane.handleInbound(watchMessage(resource.id, t2));
  expect(gateway.subscriberCount()).toBe(1);

  // Revocation via verifyResourceUse drops the watch and releases the subscriber.
  allowed = false;
  hub.ingest(resource.id, frame(1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(lane.watching()).toEqual([]);
  expect(gateway.subscriberCount()).toBe(0);

  // A new session that disposes cleanly leaves zero subscribers in the gateway.
  const sink2 = new RecordingSink();
  const lane2 = new ViewLaneSession({
    gateway,
    control,
    hub,
    fenceOf,
    subjectId: ACCOUNT_A,
    sink: sink2
  });
  const t3 = await ticket(resource.id, ACCOUNT_A);
  await lane2.handleInbound(watchMessage(resource.id, t3));
  expect(gateway.subscriberCount()).toBe(1);
  lane2.dispose();
  expect(gateway.subscriberCount()).toBe(0);
});
