import { describe, expect, it } from 'vitest';
import {
  DeviceSession,
  attachGatewayLink,
  type DeviceActionPort,
  type DeviceCapabilities,
  type DeviceHello,
  type DevicePairingPort,
  type DeviceReply,
  type DeviceRequest,
  type DeviceSensorPort
} from '../apps/device-host/src/index.js';

const CAPABILITIES: DeviceCapabilities = {
  collect: ['heart_rate'],
  actions: ['buzzer'],
  streams: ['heart_rate'],
  limits: {
    maxCollectWindowMs: 10_000,
    maxSamples: 8,
    maxBufferedEvents: 4,
    maxBufferTtlMs: 60_000,
    maxActionsPerMinute: 3
  }
};

const PAIRING: DevicePairingPort = {
  verify: (deviceId, token) => deviceId === 'band-001' && token === 'pairing-token-0123456789'
};

const SENSORS: DeviceSensorPort = {
  read: async () => [{ at: new Date(0).toISOString(), value: 61, unit: 'bpm' }]
};

const ACTIONS: DeviceActionPort = { execute: async () => ({ ok: true }) };

function session(): DeviceSession {
  return new DeviceSession({
    capabilities: CAPABILITIES,
    pairing: PAIRING,
    sensors: SENSORS,
    actions: ACTIONS,
    now: () => 1_000_000
  });
}

const HELLO: DeviceHello = {
  v: 1,
  id: 'hello-1',
  op: 'hello',
  deviceId: 'band-001',
  token: 'pairing-token-0123456789',
  device: { model: 'KeeCo Band', firmware: '1.2.3' }
};
const NEGOTIATE: DeviceRequest = { v: 1, id: 'neg-1', op: 'negotiate' };
const COLLECT: DeviceRequest = {
  v: 1,
  id: 'col-1',
  op: 'collect',
  sensor: 'heart_rate',
  windowMs: 1000
};

const line = (request: DeviceRequest): string => `${JSON.stringify(request)}\n`;

interface Sink {
  frames: string[];
  replies: DeviceReply[];
  send(frame: string): void;
}

function capture(options: { failOn?: number } = {}): Sink {
  const frames: string[] = [];
  const replies: DeviceReply[] = [];
  return {
    frames,
    replies,
    send(frame: string) {
      frames.push(frame);
      if (options.failOn !== undefined && frames.length === options.failOn) {
        throw new Error('link write failed');
      }
      replies.push(JSON.parse(frame) as DeviceReply);
    }
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for gateway replies');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('gateway link adapter', () => {
  it('reassembles split frames before dispatching them', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, { send: (frame) => sink.send(frame) });
    const helloLine = line(HELLO);
    link.receiveFrame(helloLine.slice(0, 20));
    link.receiveFrame(helloLine.slice(20, 70));
    link.receiveFrame(helloLine.slice(70));
    link.receiveFrame(line(NEGOTIATE));
    await waitFor(() => sink.replies.length === 2);
    expect(sink.replies.map((reply) => reply.id)).toEqual(['hello-1', 'neg-1']);
    expect(device.isNegotiated).toBe(true);
    expect(link.closed).toBe(false);
  });

  it('dispatches batched lines in arrival order with newline-terminated replies', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, { send: (frame) => sink.send(frame) });
    link.receiveFrame(line(HELLO) + line(NEGOTIATE) + line(COLLECT));
    await waitFor(() => sink.replies.length === 3);
    expect(sink.replies.map((reply) => reply.id)).toEqual(['hello-1', 'neg-1', 'col-1']);
    expect(sink.replies[2]).toMatchObject({ ok: true, result: { sensor: 'heart_rate' } });
    expect(sink.frames.every((frame) => frame.endsWith('\n'))).toBe(true);
  });

  it('accepts a burst of complete lines with a small incomplete tail', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, {
      send: (frame) => sink.send(frame),
      maxFrameBytes: 256
    });
    link.receiveFrame(line(HELLO) + line(NEGOTIATE) + '{"v":1');
    await waitFor(() => sink.replies.length === 2);
    expect(link.closed).toBe(false);
    link.receiveFrame(',"id":"x","op":"buffer.status"}\n');
    await waitFor(() => sink.replies.length === 3);
    expect(sink.replies[2]).toMatchObject({ ok: true, id: 'x' });
  });

  it('closes the link when the incomplete tail exceeds the frame ceiling', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, {
      send: (frame) => sink.send(frame),
      maxFrameBytes: 512
    });
    link.receiveFrame(line(HELLO));
    await waitFor(() => sink.replies.length === 1);
    link.receiveFrame('x'.repeat(1024));
    await waitFor(() => sink.replies.length === 2);
    expect(sink.replies[1]).toMatchObject({
      ok: false,
      id: null,
      error: { code: 'device_line_too_large' }
    });
    expect(link.closed).toBe(true);
    // Revocation is terminal on the session too, not just on the link.
    await expect(device.handle({ v: 1, id: 'later', op: 'buffer.status' })).rejects.toMatchObject({
      code: 'device_session_revoked'
    });
    link.receiveFrame(line(NEGOTIATE));
    expect(sink.replies).toHaveLength(2);
  });

  it('closes the link when the session closes the connection', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, { send: (frame) => sink.send(frame) });
    link.receiveFrame(line({ ...HELLO, id: 'hello-bad', token: 'wrong-token-000000000' }));
    await waitFor(() => sink.replies.length === 1);
    expect(sink.replies[0]).toMatchObject({
      ok: false,
      error: { code: 'device_pairing_rejected' }
    });
    expect(link.closed).toBe(true);
    expect(device.deviceId).toBeNull();
  });

  it('closes on an explicit close and revokes the session', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, { send: (frame) => sink.send(frame) });
    link.close('gateway_detached');
    expect(link.closed).toBe(true);
    link.receiveFrame(line(HELLO));
    expect(sink.replies).toHaveLength(0);
    await expect(device.handle({ v: 1, id: 'a', op: 'buffer.status' })).rejects.toMatchObject({
      code: 'device_session_revoked'
    });
  });

  it('closes the link when the transport send fails', async () => {
    const device = session();
    const logs: Array<[string, string | undefined]> = [];
    const sink = capture({ failOn: 1 });
    const link = attachGatewayLink(device, {
      send: (frame) => sink.send(frame),
      log: (event, detail) => logs.push([event, detail])
    });
    link.receiveFrame(line(HELLO));
    await waitFor(() => link.closed);
    expect(
      logs.some(
        ([event, detail]) => event === 'device_link_closed' && /send failed/u.test(detail ?? '')
      )
    ).toBe(true);
    expect(device.isNegotiated).toBe(false);
  });

  it('requires a fresh hello on a new link instead of inheriting authorization', async () => {
    const first = session();
    const firstSink = capture();
    const firstLink = attachGatewayLink(first, { send: (frame) => firstSink.send(frame) });
    firstLink.receiveFrame(line(HELLO) + line(NEGOTIATE));
    await waitFor(() => firstSink.replies.length === 2);
    firstLink.close('device_reconnected');

    const second = session();
    const secondSink = capture();
    const secondLink = attachGatewayLink(second, { send: (frame) => secondSink.send(frame) });
    secondLink.receiveFrame(line(COLLECT));
    await waitFor(() => secondSink.replies.length === 1);
    expect(secondSink.replies[0]).toMatchObject({
      ok: false,
      error: { code: 'device_not_negotiated' }
    });
    expect(secondLink.closed).toBe(false);
  });

  it('closes the link when a complete newline-terminated line exceeds maxFrameBytes', async () => {
    const device = session();
    const sink = capture();
    const link = attachGatewayLink(device, {
      send: (frame) => sink.send(frame),
      maxFrameBytes: 256
    });
    const oversizedHello =
      JSON.stringify({
        ...HELLO,
        device: { model: 'M'.repeat(400), firmware: '1.2.3' }
      }) + '\n';
    link.receiveFrame(oversizedHello + line(NEGOTIATE));
    await waitFor(() => sink.replies.length >= 1);
    expect(link.closed).toBe(true);
    expect(sink.replies).toHaveLength(1);
    expect(sink.replies[0]).toMatchObject({
      ok: false,
      error: { code: 'device_line_too_large' }
    });
  });

  it('closes the link with device_limit_exceeded when pipelined frames exceed maxPendingFrames', async () => {
    const slowPairing: DevicePairingPort = {
      verify: async (deviceId, token) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return deviceId === 'band-001' && token === 'pairing-token-0123456789';
      }
    };
    const device = new DeviceSession({
      capabilities: CAPABILITIES,
      pairing: slowPairing,
      sensors: SENSORS,
      actions: ACTIONS,
      now: () => 1_000_000
    });
    const sink = capture();
    const link = attachGatewayLink(device, {
      send: (frame) => sink.send(frame),
      maxPendingFrames: 3
    });
    link.receiveFrame(line(HELLO) + line(NEGOTIATE) + line(COLLECT) + line(COLLECT));
    await waitFor(() => link.closed);
    expect(sink.replies.some((r) => !r.ok && r.error?.code === 'device_limit_exceeded')).toBe(true);
  });
});
