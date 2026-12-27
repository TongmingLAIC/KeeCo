import { mkdtemp, rm, stat } from 'node:fs/promises';
import { connect as connectSocket, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  attachDeviceEventIngress,
  attachGatewayLink,
  DeviceEventSequencer,
  DeviceSession,
  DeviceSessionError,
  DeviceHostServer,
  assertDeviceCapabilities,
  normalizeCapabilities,
  parseDeviceLine,
  DEVICE_EVENT_MAX_SEQUENCE,
  type DeviceActionPort,
  type DeviceCapabilities,
  type DeviceEventSequencerOptions,
  type DeviceHostAddress,
  type DevicePairingPort,
  type DeviceReply,
  type DeviceRequest,
  type DeviceSample,
  type DeviceSensorPort,
  type ReleasedDeviceEvent
} from '../apps/device-host/src/index.js';

const CAPABILITIES: DeviceCapabilities = {
  collect: ['heart_rate', 'temperature'],
  actions: ['buzzer', 'display'],
  streams: ['heart_rate'],
  limits: {
    maxCollectWindowMs: 10_000,
    maxSamples: 32,
    maxBufferedEvents: 4,
    maxBufferTtlMs: 60_000,
    maxActionsPerMinute: 3
  }
};

function request<T extends DeviceRequest['op']>(
  op: T,
  fields: Record<string, unknown> = {}
): DeviceRequest {
  return { v: 1, id: `req-${op.replace('.', '-')}`, op, ...fields } as unknown as DeviceRequest;
}

function hello(deviceId = 'band-001', token = 'pairing-token-0123456789'): DeviceRequest {
  return request('hello', { deviceId, token, device: { model: 'KeeCo Band', firmware: '1.2.3' } });
}

interface Harness {
  session: DeviceSession;
  pairing: DevicePairingPort & { calls: Array<[string, string]> };
  clock: { value: number };
  executed: Array<{ action: string; params: Record<string, string | number | boolean> }>;
}

function harness(overrides: Partial<DeviceCapabilities> = {}): Harness {
  const clock = { value: 1_000_000 };
  const calls: Array<[string, string]> = [];
  const executed: Harness['executed'] = [];
  const pairing: DevicePairingPort & { calls: typeof calls } = {
    calls,
    verify(deviceId, token) {
      calls.push([deviceId, token]);
      return deviceId === 'band-001' && token === 'pairing-token-0123456789';
    }
  };
  const sensors: DeviceSensorPort = {
    async read(_sensor, windowMs, maxSamples) {
      return Array.from({ length: maxSamples + 3 }, (_, index) => ({
        at: new Date(clock.value - index * windowMs).toISOString(),
        value: 60 + index,
        unit: 'bpm'
      }));
    }
  };
  const actions: DeviceActionPort = {
    async execute(action, params) {
      executed.push({ action, params });
      return { ok: true };
    }
  };
  return {
    session: new DeviceSession({
      capabilities: { ...CAPABILITIES, ...overrides },
      pairing,
      sensors,
      actions,
      now: () => clock.value
    }),
    pairing,
    clock,
    executed
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ name: 'DeviceSessionError', code });
}

async function ready(h: Harness, limits?: Record<string, number>): Promise<void> {
  await h.session.handle(hello());
  await h.session.handle(request('negotiate', limits === undefined ? {} : { limits }));
}

describe('device session handshake', () => {
  it('refuses collect and action before hello and negotiate', async () => {
    const h = harness();
    await expectCode(
      h.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 1000 })),
      'device_not_negotiated'
    );
    await h.session.handle(hello());
    await expectCode(
      h.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 1000 })),
      'device_not_negotiated'
    );
    await h.session.handle(request('negotiate'));
    await expect(
      h.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 1000 }))
    ).resolves.toMatchObject({ sensor: 'heart_rate' });
  });

  it('rejects a pairing credential without retaining it', async () => {
    const h = harness();
    await expectCode(
      h.session.handle(hello('band-001', 'wrong-token-00000000')),
      'device_pairing_rejected'
    );
    expect(h.pairing.calls).toEqual([['band-001', 'wrong-token-00000000']]);
    expect(h.session.deviceId).toBeNull();
    // A rejected handshake is terminal for this session.
    await expectCode(h.session.handle(hello()), 'device_session_revoked');
  });

  it('rejects a duplicate hello and malformed identity', async () => {
    const h = harness();
    await expectCode(h.session.handle(hello('Band 001')), 'device_request_invalid');
    await h.session.handle(hello());
    await expectCode(h.session.handle(hello()), 'device_request_invalid');
  });

  it('negotiates limits that can only narrow the host declaration', async () => {
    const h = harness();
    await h.session.handle(hello());
    const negotiated = await h.session.handle(
      request('negotiate', {
        limits: {
          maxCollectWindowMs: 999_999,
          maxSamples: 999,
          maxBufferedEvents: 999,
          maxBufferTtlMs: 999_999,
          maxActionsPerMinute: 999
        }
      })
    );
    expect(negotiated).toMatchObject({
      sessionId: 'dev_band-001',
      deviceId: 'band-001',
      capabilities: { limits: CAPABILITIES.limits }
    });

    const narrowed = harness();
    await narrowed.session.handle(hello());
    const result = await narrowed.session.handle(
      request('negotiate', { limits: { maxSamples: 2 } })
    );
    expect(result).toMatchObject({
      capabilities: { limits: { maxSamples: 2, maxCollectWindowMs: 10_000 } }
    });
  });

  it('rejects duplicate negotiate so narrowed limits cannot be widened', async () => {
    const h = harness();
    await h.session.handle(hello());
    await h.session.handle(request('negotiate', { limits: { maxActionsPerMinute: 1 } }));
    await expectCode(
      h.session.handle(request('negotiate', { limits: { maxActionsPerMinute: 10 } })),
      'device_request_invalid'
    );
    // Previously negotiated throttle remains in effect.
    await expect(h.session.handle(request('action', { action: 'buzzer' }))).resolves.toMatchObject({
      accepted: true
    });
    await expectCode(
      h.session.handle(request('action', { action: 'buzzer' })),
      'device_action_throttled'
    );
  });
});

describe('device session collection and actions', () => {
  it('truncates a collect request at the negotiated ceiling', async () => {
    const h = harness();
    await ready(h);
    const result = (await h.session.handle(
      request('collect', { sensor: 'heart_rate', windowMs: 120_000, maxSamples: 10_000 })
    )) as { samples: DeviceSample[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.samples).toHaveLength(32);
  });

  it('refuses undeclared sensors and invalid windows', async () => {
    const h = harness();
    await ready(h);
    await expectCode(
      h.session.handle(request('collect', { sensor: 'camera', windowMs: 1000 })),
      'device_sensor_unknown'
    );
    await expectCode(
      h.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 0 })),
      'device_request_invalid'
    );
    await expectCode(
      h.session.handle(
        request('collect', { sensor: 'heart_rate', windowMs: 1000, maxSamples: -1 })
      ),
      'device_request_invalid'
    );
  });

  it('allowlists actions and validates parameters', async () => {
    const h = harness();
    await ready(h);
    const receipt = await h.session.handle(
      request('action', { action: 'buzzer', params: { duration: 2 } })
    );
    expect(receipt).toMatchObject({ action: 'buzzer', accepted: true, code: 'ok' });
    expect(h.executed).toEqual([{ action: 'buzzer', params: { duration: 2 } }]);

    await expectCode(
      h.session.handle(request('action', { action: 'reboot' })),
      'device_action_unknown'
    );
    await expectCode(
      h.session.handle(request('action', { action: 'buzzer', params: { ['bad key']: 1 } })),
      'device_request_invalid'
    );
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`p${index}`, index]));
    await expectCode(
      h.session.handle(request('action', { action: 'buzzer', params: many })),
      'device_limit_exceeded'
    );
  });

  it('rejects non-primitive action parameter values (objects, arrays, null)', async () => {
    const h = harness();
    await ready(h);
    for (const badParams of [
      { payload: { nested: 'x'.repeat(1024) } },
      { items: [1, 2, 3] },
      { flag: null }
    ]) {
      await expectCode(
        h.session.handle(
          request('action', {
            action: 'buzzer',
            params: badParams as unknown as Record<string, string | number | boolean>
          })
        ),
        'device_request_invalid'
      );
    }
    expect(h.executed).toEqual([]);
  });

  it('throttles actions per minute and recovers as the window slides', async () => {
    const h = harness();
    await ready(h);
    for (let index = 0; index < 3; index += 1) {
      await h.session.handle(request('action', { action: 'buzzer' }));
    }
    await expectCode(
      h.session.handle(request('action', { action: 'buzzer' })),
      'device_action_throttled'
    );
    h.clock.value += 60_001;
    await expect(h.session.handle(request('action', { action: 'buzzer' }))).resolves.toMatchObject({
      accepted: true
    });
  });
});

describe('device buffering', () => {
  it('buffers only declared streams after negotiation', async () => {
    const h = harness();
    expect(h.session.pushEvent('heart_rate', '{"bpm":61}')).toMatchObject({
      accepted: false,
      code: 'device_not_negotiated'
    });
    await ready(h);
    expect(h.session.pushEvent('heart_rate', '{"bpm":61}')).toEqual({ accepted: true, code: null });
    expect(h.session.pushEvent('camera', 'x')).toMatchObject({
      accepted: false,
      code: 'device_event_kind_unknown'
    });
    expect(h.session.pushEvent('heart_rate', 'x'.repeat(9 * 1024))).toMatchObject({
      accepted: false,
      code: 'device_limit_exceeded'
    });
    expect(h.session.bufferStatus()).toMatchObject({ buffered: 1, capacity: 4, expired: 0 });
  });

  it('keeps the buffer bounded and counts dropped events', async () => {
    const h = harness();
    await ready(h);
    for (let index = 0; index < 6; index += 1) h.session.pushEvent('heart_rate', String(index));
    const status = h.session.bufferStatus();
    expect(status.buffered).toBe(4);
    expect(status.expired).toBe(2);
    const flushed = (await h.session.handle(request('buffer.flush'))) as {
      events: Array<{ seq: number; payload: string }>;
      remaining: number;
    };
    expect(flushed.events.map((event) => event.payload)).toEqual(['2', '3', '4', '5']);
    expect(flushed.events[0]).not.toHaveProperty('expiresAt');
    expect(flushed.remaining).toBe(0);
  });

  it('expires buffered events instead of delivering them late', async () => {
    const h = harness();
    await ready(h);
    h.session.pushEvent('heart_rate', 'old');
    h.clock.value += 60_001;
    h.session.pushEvent('heart_rate', 'new');
    const status = h.session.bufferStatus();
    expect(status).toMatchObject({ buffered: 1, expired: 1 });
    const flushed = (await h.session.handle(request('buffer.flush', { max: 10 }))) as {
      events: Array<{ payload: string }>;
    };
    expect(flushed.events.map((event) => event.payload)).toEqual(['new']);
  });

  it('caps a flush at the protocol maximum and rejects an invalid max', async () => {
    const h = harness({ limits: { ...CAPABILITIES.limits, maxBufferedEvents: 1024 } });
    await ready(h);
    for (let index = 0; index < 300; index += 1) h.session.pushEvent('heart_rate', String(index));
    const flushed = (await h.session.handle(request('buffer.flush', { max: 10_000 }))) as {
      events: unknown[];
      remaining: number;
    };
    expect(flushed.events).toHaveLength(256);
    expect(flushed.remaining).toBe(44);
    await expectCode(
      h.session.handle(request('buffer.flush', { max: 0 })),
      'device_request_invalid'
    );
  });
});

describe('device event sequencing', () => {
  interface Rig {
    clock: { value: number };
    released: ReleasedDeviceEvent[];
    sequencer: DeviceEventSequencer;
  }

  function rig(
    options: Partial<
      Pick<DeviceEventSequencerOptions, 'maxDelayMs' | 'maxPendingPerStream' | 'maxAhead'>
    > = {}
  ): Rig {
    const clock = { value: 1_000_000 };
    const released: ReleasedDeviceEvent[] = [];
    const sequencer = new DeviceEventSequencer({
      maxDelayMs: 250,
      now: () => clock.value,
      release: (event) => {
        released.push(event);
      },
      ...options
    });
    return { clock, released, sequencer };
  }

  it('reorders out-of-order readings and dedups retransmissions', () => {
    const { released, sequencer } = rig();
    expect(sequencer.push({ kind: 'heart_rate', seq: 2, payload: 'b' })).toEqual({
      accepted: true,
      code: null
    });
    expect(released).toEqual([]);
    expect(sequencer.push({ kind: 'heart_rate', seq: 1, payload: 'a' })).toEqual({
      accepted: true,
      code: null
    });
    expect(released.map((event) => event.payload)).toEqual(['a', 'b']);
    // A retransmission of a delivered and of a held seq is dropped, never
    // re-delivered and never used to reopen the stream.
    expect(sequencer.push({ kind: 'heart_rate', seq: 1, payload: 'a' })).toEqual({
      accepted: false,
      code: 'device_event_duplicate'
    });
    expect(sequencer.push({ kind: 'heart_rate', seq: 4, payload: 'd' })).toEqual({
      accepted: true,
      code: null
    });
    expect(sequencer.push({ kind: 'heart_rate', seq: 4, payload: 'd' })).toEqual({
      accepted: false,
      code: 'device_event_duplicate'
    });
    expect(sequencer.push({ kind: 'heart_rate', seq: 3, payload: 'c' })).toEqual({
      accepted: true,
      code: null
    });
    expect(released.map((event) => event.payload)).toEqual(['a', 'b', 'c', 'd']);
    expect(sequencer.status()).toMatchObject({
      delivered: 4,
      duplicates: 2,
      skipped: 0,
      pending: 0
    });
  });

  it('releases a held run once the delay window elapses, counting the gap', () => {
    const { clock, released, sequencer } = rig({ maxDelayMs: 250 });
    sequencer.push({ kind: 'heart_rate', seq: 1, payload: 'a' });
    sequencer.push({ kind: 'heart_rate', seq: 3, payload: 'c' });
    sequencer.sweep();
    expect(released.map((event) => event.payload)).toEqual(['a']);
    clock.value += 249;
    sequencer.sweep();
    expect(released.map((event) => event.payload)).toEqual(['a']);
    clock.value += 1;
    sequencer.sweep();
    expect(released.map((event) => event.payload)).toEqual(['a', 'c']);
    expect(released[1]).toMatchObject({ seq: 3, delayedMs: 250 });
    expect(sequencer.status()).toMatchObject({ skipped: 1, pending: 0 });
    // The closed gap cannot be reopened by a late arrival.
    expect(sequencer.push({ kind: 'heart_rate', seq: 2, payload: 'b' })).toEqual({
      accepted: false,
      code: 'device_event_duplicate'
    });
    expect(released.map((event) => event.payload)).toEqual(['a', 'c']);
  });

  it('bounds held events per stream by releasing instead of dropping', () => {
    const { released, sequencer } = rig({ maxPendingPerStream: 3 });
    for (const seq of [1, 3, 5, 7, 9]) {
      sequencer.push({ kind: 'heart_rate', seq, payload: `v${seq}` });
    }
    expect(released.map((event) => event.seq)).toEqual([1, 3, 5, 7, 9]);
    expect(sequencer.status()).toMatchObject({ delivered: 5, skipped: 4, pending: 0 });
    sequencer.push({ kind: 'heart_rate', seq: 10, payload: 'v10' });
    expect(released.map((event) => event.seq)).toEqual([1, 3, 5, 7, 9, 10]);
  });

  it('refuses a sequence far beyond the watermark instead of moving it', () => {
    const { released, sequencer } = rig({ maxAhead: 8 });
    sequencer.push({ kind: 'heart_rate', seq: 1, payload: 'a' });
    expect(sequencer.push({ kind: 'heart_rate', seq: 11, payload: 'jump' })).toEqual({
      accepted: false,
      code: 'device_event_sequence_jump'
    });
    sequencer.push({ kind: 'heart_rate', seq: 2, payload: 'b' });
    expect(released.map((event) => event.seq)).toEqual([1, 2]);
    expect(sequencer.status()).toMatchObject({ rejected: 1, skipped: 0 });
  });

  it('rejects malformed events and non-canonical sequences', () => {
    const { sequencer } = rig();
    for (const seq of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      DEVICE_EVENT_MAX_SEQUENCE + 1
    ]) {
      expect(sequencer.push({ kind: 'heart_rate', seq, payload: 'x' })).toEqual({
        accepted: false,
        code: 'device_event_invalid_sequence'
      });
    }
    expect(sequencer.push({ kind: '', seq: 1, payload: 'x' })).toEqual({
      accepted: false,
      code: 'device_event_invalid_sequence'
    });
    expect(sequencer.push({ kind: 'heart_rate', seq: 1, payload: 7 as unknown as string })).toEqual(
      { accepted: false, code: 'device_event_invalid_sequence' }
    );
    expect(sequencer.status()).toMatchObject({ rejected: 8, delivered: 0 });
  });

  it('counts a sink refusal or failure as refused, never delivered', () => {
    const delivered: number[] = [];
    const sequencer = new DeviceEventSequencer({
      maxDelayMs: 100,
      release: (event) => {
        if (event.seq === 2) throw new Error('sink failed');
        if (event.seq === 3) return false;
        delivered.push(event.seq);
        return true;
      }
    });
    for (const seq of [1, 2, 3, 4]) sequencer.push({ kind: 'heart_rate', seq, payload: 'x' });
    expect(delivered).toEqual([1, 4]);
    expect(sequencer.status()).toMatchObject({ delivered: 2, refused: 2, pending: 0 });
    sequencer.close();
    expect(sequencer.push({ kind: 'heart_rate', seq: 5, payload: 'x' })).toEqual({
      accepted: false,
      code: 'device_event_sequencer_closed'
    });
  });

  it('validates its own options instead of guessing', () => {
    expect(() => new DeviceEventSequencer({ maxDelayMs: 0, release: () => undefined })).toThrow(
      /positive/u
    );
    expect(
      () => new DeviceEventSequencer({ maxDelayMs: 10 } as DeviceEventSequencerOptions)
    ).toThrow(TypeError);
  });

  it('drains contiguous arrivals before checking pending capacity so in-flight gaps are not dropped', () => {
    const logs: string[] = [];
    const clock = { value: 1_000_000 };
    const released: ReleasedDeviceEvent[] = [];
    const sequencer = new DeviceEventSequencer({
      maxDelayMs: 5_000,
      maxPendingPerStream: 2,
      now: () => clock.value,
      release: (event) => {
        released.push(event);
      },
      log: (event, detail) => logs.push(`${event}:${detail ?? ''}`)
    });

    // Hold two out-of-order events (at capacity = 2) with gaps at seq 1 and seq 3.
    expect(sequencer.push({ kind: 'heart_rate', seq: 2, payload: 'b' })).toEqual({
      accepted: true,
      code: null
    });
    expect(sequencer.push({ kind: 'heart_rate', seq: 4, payload: 'd' })).toEqual({
      accepted: true,
      code: null
    });

    // Seq 1 closes the leading gap: seq 1 and 2 must drain immediately, leaving only seq 4 pending.
    expect(sequencer.push({ kind: 'heart_rate', seq: 1, payload: 'a' })).toEqual({
      accepted: true,
      code: null
    });
    expect(released.map((event) => event.seq)).toEqual([1, 2]);
    expect(sequencer.status()).toMatchObject({ pending: 1, skipped: 0, delivered: 2 });
    expect(logs).toEqual([]);

    // Seq 3 arrives within maxDelayMs and must drain 3 and 4 without data loss.
    expect(sequencer.push({ kind: 'heart_rate', seq: 3, payload: 'c' })).toEqual({
      accepted: true,
      code: null
    });
    expect(released.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(sequencer.status()).toMatchObject({
      pending: 0,
      skipped: 0,
      duplicates: 0,
      delivered: 4
    });
  });

  it('does not allocate stream state for rejected sequence-jump events on unseen streams', () => {
    const { sequencer } = rig({ maxAhead: 8 });
    for (let i = 0; i < 64; i += 1) {
      expect(sequencer.push({ kind: `spoof_${i}`, seq: 100, payload: 'x' })).toEqual({
        accepted: false,
        code: 'device_event_sequence_jump'
      });
    }
    expect(sequencer.status()).toMatchObject({
      streams: 0,
      pending: 0,
      rejected: 64,
      delivered: 0
    });
  });

  it('rejects fractional maxDelayMs below 1ms instead of flooring it to zero', () => {
    expect(() => new DeviceEventSequencer({ maxDelayMs: 0.5, release: () => undefined })).toThrow(
      TypeError
    );
  });

  it('feeds a negotiated device session in order through pushEvent', async () => {
    const h = harness();
    await ready(h);
    const sequencer = new DeviceEventSequencer({
      maxDelayMs: 1_000,
      now: () => h.clock.value,
      release: (event) => h.session.pushEvent(event.kind, event.payload).accepted
    });
    sequencer.push({ kind: 'heart_rate', seq: 2, payload: '{"bpm":62}' });
    sequencer.push({ kind: 'heart_rate', seq: 1, payload: '{"bpm":61}' });
    const flushed = (await h.session.handle(request('buffer.flush'))) as {
      events: Array<{ payload: string }>;
    };
    expect(flushed.events.map((event) => event.payload)).toEqual(['{"bpm":61}', '{"bpm":62}']);

    // A revoked session refuses the release: the event is counted as refused,
    // never as delivered.
    h.session.revoke('unbound');
    sequencer.push({ kind: 'heart_rate', seq: 3, payload: '{"bpm":63}' });
    expect(sequencer.status()).toMatchObject({ delivered: 2, refused: 1, pending: 0 });
  });

  it('composes sequencing into the production session ingress', async () => {
    const h = harness();
    await ready(h);
    const ingress = attachDeviceEventIngress(h.session, {
      maxDelayMs: 1_000,
      now: () => h.clock.value
    });
    ingress.push({ kind: 'heart_rate', seq: 2, payload: '{"bpm":62}' });
    ingress.push({ kind: 'heart_rate', seq: 1, payload: '{"bpm":61}' });
    const flushed = (await h.session.handle(request('buffer.flush'))) as {
      events: Array<{ payload: string }>;
    };
    expect(flushed.events.map((event) => event.payload)).toEqual(['{"bpm":61}', '{"bpm":62}']);

    // Revocation is the session's decision: the ingress counts the refused
    // release instead of re-opening the stream or claiming delivery.
    h.session.revoke('unbound');
    ingress.push({ kind: 'heart_rate', seq: 3, payload: '{"bpm":63}' });
    expect(ingress.status()).toMatchObject({ delivered: 2, refused: 1, pending: 0 });

    ingress.close();
    expect(ingress.push({ kind: 'heart_rate', seq: 4, payload: '{"bpm":64}' })).toEqual({
      accepted: false,
      code: 'device_event_sequencer_closed'
    });
  });
});

describe('device session termination', () => {
  it('makes revocation terminal for every request and drops the buffer', async () => {
    const h = harness();
    await ready(h);
    h.session.pushEvent('heart_rate', 'x');
    h.session.revoke('unbound');
    await expectCode(h.session.handle(request('buffer.status')), 'device_session_revoked');
    await expectCode(
      h.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 10 })),
      'device_session_revoked'
    );
    expect(h.session.bufferStatus().buffered).toBe(0);
    expect(h.session.isNegotiated).toBe(false);
  });

  it('marks receive close semantics for malformed input and pairing rejection', async () => {
    const h = harness();
    const malformed = await h.session.receive('{"v":1,"op":"negotiate"}\n');
    expect(malformed.close).toBe(true);
    expect(malformed.reply).toMatchObject({ ok: false, error: { code: 'device_request_invalid' } });

    const rejected = await h.session.receive(
      `${JSON.stringify(hello('band-001', 'bad-token-000000000'))}\n`
    );
    expect(rejected).toMatchObject({
      close: true,
      reply: { ok: false, error: { code: 'device_pairing_rejected' } }
    });

    const oversized = await new DeviceSession({
      capabilities: CAPABILITIES,
      pairing: { verify: () => true },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      now: Date.now,
      maxLineBytes: 32
    }).receive(`${'x'.repeat(64)}\n`);
    expect(oversized).toMatchObject({
      close: true,
      reply: { error: { code: 'device_line_too_large' } }
    });
  });
});

describe('device protocol parsing', () => {
  it('accepts a complete request and refuses wrong version, op or id', () => {
    const parsed = parseDeviceLine(`${JSON.stringify(hello())}\n`);
    expect(parsed).toMatchObject({ op: 'hello', deviceId: 'band-001' });

    const rejects: Array<[unknown, string | null]> = [
      [{ v: 2, id: 'a', op: 'hello' }, 'device_request_invalid'],
      [{ v: 1, id: 'a', op: 'shell' }, 'device_request_invalid'],
      [{ v: 1, id: 'Bad Id', op: 'buffer.status' }, 'device_request_invalid'],
      [{ v: 1, id: 'a', op: 'collect', sensor: 'x', windowMs: 'soon' }, 'device_request_invalid'],
      [{ v: 1, id: 'a', op: 'collect', sensor: 'x', windowMs: 10, maxSamples: 2 }, null],
      [[], 'device_request_invalid']
    ];
    for (const [value, code] of rejects) {
      const line = typeof value === 'string' ? value : JSON.stringify(value);
      if (code === null) {
        expect(parseDeviceLine(line)).toMatchObject({ op: 'collect' });
        continue;
      }
      expect(() => parseDeviceLine(line)).toThrow(DeviceSessionError);
      try {
        parseDeviceLine(line);
      } catch (error) {
        expect((error as DeviceSessionError).code).toBe(code);
      }
    }
    expect(() => parseDeviceLine('not json')).toThrow(/valid JSON/);
  });

  it('returns null instead of parsing an oversized line', () => {
    expect(
      parseDeviceLine(`{"v":1,"id":"a","op":"buffer.status","pad":"${'x'.repeat(64)}"}`, 32)
    ).toBeNull();
  });

  it('normalizes capabilities to the hard ceilings', () => {
    const normalized = normalizeCapabilities({
      collect: ['a', 'a'],
      actions: [],
      streams: ['s', 's'],
      limits: {
        maxCollectWindowMs: 10 * 60_000,
        maxSamples: 10_000,
        maxBufferedEvents: 10_000,
        maxBufferTtlMs: 10 * 60_000_000,
        maxActionsPerMinute: 1_000
      }
    });
    expect(normalized.collect).toEqual(['a']);
    expect(normalized.streams).toEqual(['s']);
    expect(normalized.limits).toEqual({
      maxCollectWindowMs: 60_000,
      maxSamples: 512,
      maxBufferedEvents: 1024,
      maxBufferTtlMs: 600_000,
      maxActionsPerMinute: 30
    });
    expect(() => assertDeviceCapabilities({ ...CAPABILITIES, collect: [] })).toThrow(
      /at least one sensor/u
    );
    expect(() =>
      assertDeviceCapabilities({
        ...CAPABILITIES,
        limits: { ...CAPABILITIES.limits, maxSamples: 9_999 }
      })
    ).toThrow(/hard ceiling/u);
    expect(() => assertDeviceCapabilities(CAPABILITIES)).not.toThrow();
  });
});

interface Client {
  send(body: unknown): Promise<DeviceReply>;
  socket: Socket;
  ended: Promise<void>;
}

async function connect(address: DeviceHostAddress): Promise<Client> {
  return await new Promise<Client>((resolve, reject) => {
    const socket =
      address.kind === 'unix'
        ? connectSocket(address.path)
        : connectSocket({ host: address.host, port: address.port });
    socket.setEncoding('utf8');
    let pending = '';
    const waiters: Array<(reply: DeviceReply) => void> = [];
    let endedResolver: () => void = () => undefined;
    const ended = new Promise<void>((res) => {
      endedResolver = res;
    });
    socket.on('data', (chunk: string) => {
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        waiters.shift()?.(JSON.parse(line) as DeviceReply);
        newline = pending.indexOf('\n');
      }
    });
    socket.once('close', () => endedResolver());
    socket.once('error', reject);
    socket.once('connect', () =>
      resolve({
        socket,
        ended,
        send(body) {
          return new Promise<DeviceReply>((res, rej) => {
            waiters.push(res);
            socket.write(`${JSON.stringify(body)}\n`, (error) => {
              if (error) rej(error);
            });
          });
        }
      })
    );
  });
}

describe('device host transport', () => {
  it('serves a full session over loopback TCP and reports sanitized errors', async () => {
    const server = await DeviceHostServer.start({
      capabilities: CAPABILITIES,
      pairing: {
        verify: (deviceId, token) => deviceId === 'band-001' && token === 'pairing-token-0123456789'
      },
      sensors: {
        read: async () => [{ at: new Date(0).toISOString(), value: 61, unit: 'bpm' }]
      },
      actions: { execute: async () => ({ ok: true }) },
      transport: { port: 0 },
      idleTimeoutMs: 5_000
    });
    const client = await connect(server.address());
    try {
      expect((await client.send(hello())).ok).toBe(true);
      const negotiated = await client.send(request('negotiate'));
      expect(negotiated).toMatchObject({ ok: true, result: { deviceId: 'band-001' } });
      expect(
        (await client.send(request('collect', { sensor: 'heart_rate', windowMs: 1000 }))).ok
      ).toBe(true);
      const refused = await client.send(request('collect', { sensor: 'camera', windowMs: 1000 }));
      expect(refused).toMatchObject({
        ok: false,
        id: 'req-collect',
        error: { code: 'device_sensor_unknown' }
      });
      // Session stays usable after an ordinary refusal.
      expect(
        (await client.send(request('collect', { sensor: 'heart_rate', windowMs: 1000 }))).ok
      ).toBe(true);
    } finally {
      client.socket.destroy();
      await server.close();
    }
  });

  it('closes the connection on a rejected pairing and on an oversized line', async () => {
    const server = await DeviceHostServer.start({
      capabilities: CAPABILITIES,
      pairing: { verify: () => false },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: false, code: 'nope' }) },
      transport: { port: 0 },
      maxLineBytes: 256
    });
    const rejected = await connect(server.address());
    const reply = await rejected.send(hello('band-001', 'wrong-token-0000000000'));
    expect(reply).toMatchObject({ ok: false, error: { code: 'device_pairing_rejected' } });
    await rejected.ended;
    rejected.socket.destroy();

    const noisy = await connect(server.address());
    noisy.socket.write('x'.repeat(4096));
    await noisy.ended;
    noisy.socket.destroy();
    await server.close();
  });

  it('binds a Unix socket with owner-only permissions and removes it on close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-device-'));
    const socketPath = join(root, 'device.sock');
    const server = await DeviceHostServer.start({
      capabilities: CAPABILITIES,
      pairing: { verify: () => true },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      transport: { socketPath }
    });
    try {
      expect(server.address()).toMatchObject({ kind: 'unix', path: socketPath });
      const mode = (await stat(socketPath)).mode & 0o777;
      expect(mode).toBe(0o600);
      const client = await connect({ kind: 'unix', path: socketPath });
      expect((await client.send(hello())).ok).toBe(true);
      client.socket.destroy();
    } finally {
      await server.close();
      await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to listen on a non-loopback TCP address', async () => {
    await expect(
      DeviceHostServer.start({
        capabilities: CAPABILITIES,
        pairing: { verify: () => true },
        sensors: { read: async () => [] },
        actions: { execute: async () => ({ ok: true }) },
        transport: { host: '0.0.0.0', port: 0 }
      })
    ).rejects.toThrow(/loopback/u);
  });

  it('drops every live connection when sessions are revoked', async () => {
    const server = await DeviceHostServer.start({
      capabilities: CAPABILITIES,
      pairing: { verify: () => true },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      transport: { port: 0 }
    });
    const client = await connect(server.address());
    try {
      await client.send(hello());
      server.revokeAll('unbound');
      await client.ended;
    } finally {
      client.socket.destroy();
      await server.close();
    }
  });
});

/** The link adapter dispatches on a promise chain; wait for its observable effect. */
async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * The frame-oriented adapters (BLE GATT, MQTT, serial, vendor SDK) have no
 * socket and no Node dependency: they feed frames and carry reply lines. These
 * assertions are the contract such an adapter relies on — nothing here starts
 * a driver or grants the adapter any authority.
 */
describe('gateway link adapter', () => {
  it('dispatches split and batched frames one request at a time, in arrival order', async () => {
    const h = harness();
    const sent: string[] = [];
    const link = attachGatewayLink(h.session, {
      send: (frame) => {
        sent.push(frame);
      }
    });

    const line = `${JSON.stringify(hello())}\n`;
    link.receiveFrame(line.slice(0, 17));
    link.receiveFrame(line.slice(17));
    await until(() => link.replies === 1, 'the hello reply');
    expect(JSON.parse(sent[0] ?? '')).toMatchObject({ v: 1, id: 'req-hello', ok: true });

    link.receiveFrame(
      `${JSON.stringify(request('negotiate'))}\n${JSON.stringify(request('collect', { sensor: 'heart_rate', windowMs: 1000 }))}\n`
    );
    await until(() => link.replies === 3, 'the two batched replies');
    expect(sent.map((frame) => JSON.parse(frame).id as string)).toEqual([
      'req-hello',
      'req-negotiate',
      'req-collect'
    ]);
    expect(sent.every((frame) => frame.endsWith('\n'))).toBe(true);
  });

  it('closes the link and revokes the session when the incomplete tail exceeds the ceiling', async () => {
    const h = harness();
    const sent: string[] = [];
    const log: Array<[string, string | undefined]> = [];
    const link = attachGatewayLink(h.session, {
      send: (frame) => {
        sent.push(frame);
      },
      maxFrameBytes: 32,
      log: (event, detail) => {
        log.push([event, detail]);
      }
    });

    link.receiveFrame('x'.repeat(33));
    expect(link.closed).toBe(true);
    expect(link.replies).toBe(1);
    expect(JSON.parse(sent[0] ?? '')).toMatchObject({
      id: null,
      ok: false,
      error: { code: 'device_line_too_large' }
    });
    expect(log).toEqual([['device_link_closed', 'device_line_too_large']]);

    // A closed link is inert, and the session it wrapped is finished.
    link.receiveFrame(`${JSON.stringify(hello())}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(link.replies).toBe(1);
    await expectCode(h.session.handle(hello()), 'device_session_revoked');
  });

  it('closes the link when the transport cannot carry a reply', async () => {
    const thrown = harness();
    const thrownLog: Array<[string, string | undefined]> = [];
    const throwing = attachGatewayLink(thrown.session, {
      send: () => {
        throw new Error('link gone');
      },
      log: (event, detail) => {
        thrownLog.push([event, detail]);
      }
    });
    throwing.receiveFrame(`${JSON.stringify(hello())}\n`);
    await until(() => throwing.closed, 'the throwing link to close');
    expect(thrownLog).toEqual([['device_link_closed', 'send failed: link gone']]);
    await expectCode(thrown.session.handle(hello()), 'device_session_revoked');

    const rejected = harness();
    const rejecting = attachGatewayLink(rejected.session, {
      send: () => Promise.reject(new Error('buffer full'))
    });
    rejecting.receiveFrame(`${JSON.stringify(hello())}\n`);
    await until(() => rejecting.closed, 'the rejecting link to close');
    await expectCode(rejected.session.handle(hello()), 'device_session_revoked');
  });

  it('closes on a terminal protocol refusal', async () => {
    const h = harness();
    const sent: string[] = [];
    const link = attachGatewayLink(h.session, {
      send: (frame) => {
        sent.push(frame);
      }
    });

    // Well-formed JSON with an operation this channel does not allow is a
    // terminal refusal, unlike an ordinary `device_not_negotiated` rejection.
    link.receiveFrame('{"v":1,"id":"req-x","op":"reboot"}\n');
    await until(() => link.closed, 'the link to close');
    expect(JSON.parse(sent[0] ?? '')).toMatchObject({
      ok: false,
      error: { code: 'device_request_invalid' }
    });
    await expectCode(h.session.handle(hello()), 'device_session_revoked');
  });

  it('close() is terminal, and a new link starts from an unauthorized session', async () => {
    const first = harness();
    const firstSent: string[] = [];
    const link = attachGatewayLink(first.session, {
      send: (frame) => {
        firstSent.push(frame);
      }
    });
    link.receiveFrame('{"v":1,');
    link.close('unbound');
    expect(link.closed).toBe(true);

    link.receiveFrame(`${JSON.stringify(hello())}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(firstSent).toEqual([]);
    await expectCode(
      first.session.handle(request('collect', { sensor: 'heart_rate', windowMs: 1000 })),
      'device_session_revoked'
    );

    // A reconnect is a fresh session: it repeats hello/negotiate rather than
    // inheriting the authorization of the link that was closed.
    const second = harness();
    const secondSent: string[] = [];
    const reopened = attachGatewayLink(second.session, {
      send: (frame) => {
        secondSent.push(frame);
      }
    });
    reopened.receiveFrame(
      `${JSON.stringify(request('collect', { sensor: 'heart_rate', windowMs: 1000 }))}\n`
    );
    await until(() => reopened.replies === 1, 'the refusal reply');
    expect(JSON.parse(secondSent[0] ?? '')).toMatchObject({
      ok: false,
      error: { code: 'device_not_negotiated' }
    });
  });
});

describe('DeviceHostServer framing and pending queue bounds', () => {
  it('closes with device_limit_exceeded when pipelined TCP requests exceed maxPendingRequests', async () => {
    const slowPairing: DevicePairingPort = {
      verify: async (deviceId, token) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return deviceId === 'band-001' && token === 'pairing-token-0123456789';
      }
    };
    const server = await DeviceHostServer.start({
      capabilities: CAPABILITIES,
      pairing: slowPairing,
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      transport: { host: '127.0.0.1', port: 0 },
      maxPendingRequests: 4
    });
    try {
      const addr = server.address();
      if (addr.kind !== 'tcp') throw new Error('expected tcp address');
      const replies: DeviceReply[] = [];
      await new Promise<void>((resolve, reject) => {
        const socket: Socket = connectSocket(addr.port, addr.host);
        let buf = '';
        socket.on('error', reject);
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl >= 0) {
            replies.push(JSON.parse(buf.slice(0, nl)) as DeviceReply);
            buf = buf.slice(nl + 1);
            nl = buf.indexOf('\n');
          }
        });
        socket.on('close', () => resolve());
        let burst = JSON.stringify(hello()) + '\n' + JSON.stringify(request('negotiate')) + '\n';
        for (let i = 0; i < 6; i++) {
          burst += JSON.stringify(request('buffer.status', { id: `st-${i}` })) + '\n';
        }
        socket.write(burst);
      });
      expect(replies.some((r) => !r.ok && r.error?.code === 'device_limit_exceeded')).toBe(true);
    } finally {
      await server.close();
    }
  });
});
