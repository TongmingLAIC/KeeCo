import { describe, expect, it } from 'vitest';
import {
  FrameRing,
  SubscriberCredit,
  ViewGateway,
  parseInbound,
  viewFrameMessageSchema
} from '@keeco/interaction-view';
import type { CoordinateTransform, SemanticAction } from '@keeco/interaction-contracts';
import { newEntityId } from '@keeco/ids';

/**
 * WP06 view authorization and live frames —
 * watching is NOT input: a watch ticket admits FRAMES to one audience and
 * dies with its fence or expiry; the frame channel is bounded (ring, ack
 * credit, keep-latest drops) and reconnects by cursor with a missed marker,
 * never a replay backlog.
 */

const ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8495';
const OTHER_ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8596';

function frameTransform(revision: number): CoordinateTransform {
  return {
    transformRevision: revision,
    origin: { x: 0, y: 0 },
    scale: 2,
    rotation: '0',
    capturedWidthPx: 800,
    capturedHeightPx: 600,
    logicalWidth: 400,
    logicalHeight: 300
  };
}

function frame(dataRef: string, revision: number) {
  return {
    revision,
    frameRef: `fr_${dataRef}`,
    mimeType: 'image/jpeg' as const,
    byteSize: 4096,
    dataRef,
    transform: frameTransform(revision),
    capturedAt: new Date().toISOString()
  };
}

describe('WP06 frame ring: bounded, keep-latest, cursor-resumable (A27)', () => {
  it('keeps only the newest frames and assigns monotonic ids', () => {
    const ring = new FrameRing(8);
    for (let i = 1; i <= 12; i += 1) ring.ingest(frame(`d${i}`, 1));
    expect(ring.size()).toBe(8);
    const latest = ring.latest();
    if (!latest) throw new Error('no latest frame');
    expect(latest.frameId).toBe(12);
    // Oldest retained is 5; 1–4 are gone.
    expect(ring.atOrBefore(5)?.frameId).toBe(5);
    expect(ring.atOrBefore(4)).toBeNull();
  });

  it('refuses to ingest a frame without bytes', () => {
    const ring = new FrameRing();
    expect(() => ring.ingest(frame('', 1))).toThrow('不含字节的帧不是有效帧');
    expect(() => ring.ingest(frame(undefined as unknown as string, 1))).toThrow(
      '不含字节的帧不是有效帧'
    );
    expect(ring.size()).toBe(0);
  });

  it('resumes by cursor: newest frame plus a missed marker, never a backlog', () => {
    const ring = new FrameRing(8);
    for (let i = 1; i <= 12; i += 1) ring.ingest(frame(`d${i}`, 1));
    const current = ring.resume(12);
    if (!current) throw new Error('no snapshot');
    expect(current.frame.frameId).toBe(12);
    expect(current.missed).toBe(0);
    // Cursor 10 consumed frame 10; frame 11 was produced and dropped —
    // exactly one missed, the newest frame delivered now, no backlog replay.
    const oneBehind = ring.resume(10);
    if (!oneBehind) throw new Error('no snapshot');
    expect(oneBehind.frame.frameId).toBe(12);
    expect(oneBehind.missed).toBe(1);
    // A cursor older than the ring reports the ring bound, not the true gap.
    const farBehind = ring.resume(2);
    if (!farBehind) throw new Error('no snapshot');
    expect(farBehind.missed).toBe(8);
    // First-ever resume: everything in the ring was "missed".
    const fresh = ring.resume(null);
    if (!fresh) throw new Error('no snapshot');
    expect(fresh.frame.frameId).toBe(12);
    expect(fresh.missed).toBe(7);
  });
});

describe('WP06 subscriber credit: ack backpressure, drop-lag-keep-latest (§12.1)', () => {
  it('withholds frames at zero credit and restores on ack', () => {
    const credit = new SubscriberCredit(4);
    for (let id = 1; id <= 4; id += 1) expect(credit.offer(id)).toBe(true);
    expect(credit.lagging()).toBe(true);
    expect(credit.offer(5)).toBe(false);
    expect(credit.offer(6)).toBe(false);
    credit.ack(6);
    expect(credit.lagging()).toBe(false);
    // After ack the subscriber gets the NEWEST frame, skipping the backlog.
    expect(credit.offer(7)).toBe(true);
    expect(credit.lastOfferedFrame()).toBe(7);
    expect(credit.lastAck()).toBe(6);
  });
});

describe('WP06 watch admission: frames only, scoped and mortal (A19/§13.4)', () => {
  it('admits a valid ticket and grants NO input authority', () => {
    const gateway = new ViewGateway();
    const ticket = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    const admitted = gateway.admit({
      ticketRef: ticket.ticketRef,
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      now: 2_000,
      currentFence: 3
    });
    if (!('admitted' in admitted)) throw new Error(admitted.refused);
    // Watching grants a subscriber identity only — scope fields, no token,
    // no control capability of any kind.
    expect(Object.keys(admitted.subscriber).sort()).toEqual([
      'resourceId',
      'subjectId',
      'subscriberId',
      'ticketRef'
    ]);
    expect(gateway.subscriberCount()).toBe(1);
  });

  it('refuses each violation with its exact code (A28)', () => {
    const gateway = new ViewGateway();
    const ticket = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    expect(
      gateway.admit({
        ticketRef: 'view_missing',
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 2_000,
        currentFence: 3
      })
    ).toEqual({ refused: 'ticket_unknown' });
    expect(
      gateway.admit({
        ticketRef: ticket.ticketRef,
        subjectId: OTHER_ACCOUNT,
        resourceId: 'res-1',
        now: 2_000,
        currentFence: 3
      })
    ).toEqual({ refused: 'ticket_account_mismatch' });
    expect(
      gateway.admit({
        ticketRef: ticket.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-2',
        now: 2_000,
        currentFence: 3
      })
    ).toEqual({ refused: 'ticket_resource_mismatch' });
    expect(
      gateway.admit({
        ticketRef: ticket.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 2_000,
        currentFence: 4
      })
    ).toEqual({ refused: 'ticket_fence_stale' });
    expect(
      gateway.admit({
        ticketRef: ticket.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 61_001,
        currentFence: 3
      })
    ).toEqual({ refused: 'ticket_expired' });
    expect(gateway.subscriberCount()).toBe(0);
  });

  it('a fence bump kills old-fence tickets; both audiences stay distinct', () => {
    const gateway = new ViewGateway();
    const accountTicket = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    const shareTicket = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'session_share',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    expect(gateway.ticketCount()).toBe(2);
    // Control transfer on the resource bumps the fence: every viewer must
    // renegotiate — watching does not survive a takeover.
    gateway.fenceMoved('res-1', 4);
    expect(
      gateway.admit({
        ticketRef: accountTicket.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 2_000,
        currentFence: 4
      })
    ).toEqual({ refused: 'ticket_unknown' });
    expect(
      gateway.admit({
        ticketRef: shareTicket.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 2_000,
        currentFence: 4
      })
    ).toEqual({ refused: 'ticket_unknown' });
    // Explicit revocation (user stopped sharing) works the same way.
    const renewed = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 4,
      ttlMs: 60_000,
      now: 2_000
    });
    gateway.revokeTicket(renewed.ticketRef);
    expect(
      gateway.admit({
        ticketRef: renewed.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 3_000,
        currentFence: 4
      })
    ).toEqual({ refused: 'ticket_unknown' });
  });

  it('evicts stale subscribers on fenceMoved, revokeTicket, and releaseSubscriber, and prunes expired tickets', () => {
    const gateway = new ViewGateway();
    const t1 = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    const t2 = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-2',
      audience: 'session_share',
      fence: 3,
      ttlMs: 60_000,
      now: 1_000
    });
    const sub1 = gateway.admit({
      ticketRef: t1.ticketRef,
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      now: 2_000,
      currentFence: 3
    });
    const sub2 = gateway.admit({
      ticketRef: t2.ticketRef,
      subjectId: ACCOUNT,
      resourceId: 'res-2',
      now: 2_000,
      currentFence: 3
    });
    if (!('admitted' in sub1) || !('admitted' in sub2)) throw new Error('expected admission');
    expect(gateway.subscriberCount()).toBe(2);

    // fenceMoved drops res-1 subscribers at the old fence while keeping res-2 intact.
    gateway.fenceMoved('res-1', 4);
    expect(gateway.subscriberCount()).toBe(1);
    expect(gateway.ticketCount()).toBe(1);

    // revokeTicket drops subscribers admitted under that ticket.
    gateway.revokeTicket(t2.ticketRef);
    expect(gateway.subscriberCount()).toBe(0);
    expect(gateway.ticketCount()).toBe(0);

    // Expired tickets are pruned on admit and when new tickets are issued.
    const expiringA = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 4,
      ttlMs: 1_000,
      now: 10_000
    });
    gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 4,
      ttlMs: 1_000,
      now: 10_000
    });
    expect(
      gateway.admit({
        ticketRef: expiringA.ticketRef,
        subjectId: ACCOUNT,
        resourceId: 'res-1',
        now: 12_000,
        currentFence: 4
      })
    ).toEqual({ refused: 'ticket_expired' });
    expect(gateway.ticketCount()).toBe(1);

    const fresh = gateway.issueTicket({
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      audience: 'account',
      fence: 4,
      ttlMs: 60_000,
      now: 12_000
    });
    expect(gateway.ticketCount()).toBe(1);

    const freshSub = gateway.admit({
      ticketRef: fresh.ticketRef,
      subjectId: ACCOUNT,
      resourceId: 'res-1',
      now: 12_500,
      currentFence: 4
    });
    if (!('admitted' in freshSub)) throw new Error('expected admission');
    expect(gateway.subscriberCount()).toBe(1);
    gateway.releaseSubscriber(freshSub.subscriber.subscriberId);
    expect(gateway.subscriberCount()).toBe(0);
  });
});

describe('WP06 wire contract: versioned lanes, bytes never inline (§12.1)', () => {
  const baseFrame = {
    wireVersion: 1,
    lane: 'view' as const,
    resourceId: 'res-1',
    frameId: 12,
    revision: 4,
    frameRef: 'fr_a',
    mimeType: 'image/jpeg' as const,
    byteSize: 4096,
    dataRef: 'blob:sha256-abc',
    transform: frameTransform(4),
    capturedAt: new Date().toISOString(),
    missed: 3
  };

  it('parses a valid view frame and rejects inline bytes', () => {
    expect(viewFrameMessageSchema.safeParse(baseFrame).success).toBe(true);
    const inline = { ...baseFrame, data: new Uint8Array(64) };
    expect(viewFrameMessageSchema.safeParse(inline).success).toBe(false);
    const wrongWire = { ...baseFrame, wireVersion: 2 };
    expect(viewFrameMessageSchema.safeParse(wrongWire).success).toBe(false);
  });

  it('parseInbound accepts watch, ack and control lanes, rejects everything else', () => {
    const watch = parseInbound({
      wireVersion: 1,
      lane: 'watch',
      resourceId: 'res-1',
      ticketRef: 'view_ticket-1',
      cursor: null
    });
    expect(watch).toMatchObject({ lane: 'watch', ticketRef: 'view_ticket-1' });
    const ack = parseInbound({
      wireVersion: 1,
      lane: 'ack',
      resourceId: 'res-1',
      upToFrameId: 12
    });
    expect(ack).toMatchObject({ lane: 'ack', upToFrameId: 12 });
    const action: SemanticAction = {
      kind: 'pointer',
      target: { observationId: newEntityId(), targetRef: 'dom:btn', revision: 1 },
      frameRef: 'fr_a',
      transformRevision: 4,
      x: 10,
      y: 20,
      action: 'click'
    };
    const control = parseInbound({
      wireVersion: 1,
      lane: 'control',
      resourceId: 'res-1',
      controllerToken: 'ctl_token',
      action,
      requestKey: 'req-1'
    });
    expect(control).toMatchObject({ lane: 'control', controllerToken: 'ctl_token' });
    // Server→client lanes and garbage are not inbound.
    expect(parseInbound(baseFrame)).toBeNull();
    expect(parseInbound({ hello: 'world' })).toBeNull();
    expect(parseInbound(null)).toBeNull();
    // Control without a controller token does not parse — a session cookie
    // can never ride this lane.
    expect(
      parseInbound({
        wireVersion: 1,
        lane: 'control',
        resourceId: 'res-1',
        action,
        requestKey: 'req-1'
      })
    ).toBeNull();
    // Control without a requestKey does not parse either — the correlated
    // result message needs its echo handle on the wire.
    expect(
      parseInbound({
        wireVersion: 1,
        lane: 'control',
        resourceId: 'res-1',
        controllerToken: 'ctl_token',
        action
      })
    ).toBeNull();
  });
});
