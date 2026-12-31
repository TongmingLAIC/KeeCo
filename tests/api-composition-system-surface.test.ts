import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  systemStatusSchema,
  type MonitorSnapshot,
  type RuntimeEvent,
  type SystemStatus
} from '@keeco/contracts';
import {
  registerMonitorStream,
  registerSystemStatusSurface,
  type SystemMonitorPort
} from '../apps/api/src/composition/web/system-surface.js';

const status = (overrides: Partial<SystemStatus> = {}): SystemStatus =>
  systemStatusSchema.parse({
    name: 'KeeCo',
    version: '0.1.0-test',
    profile: 'foundation',
    ui: 'not-imported',
    ready: true,
    startedAt: '2026-12-01T00:00:00.000Z',
    uptimeSeconds: 1,
    nodeVersion: '24.0.0',
    cordisVersion: '0.1.0',
    compositionRevisionId: `sha256:${'0'.repeat(64)}`,
    instanceId: '0190f3a1-7c2b-7d4e-8a91-2b3c4d5e6f70',
    memory: { rssBytes: 1, heapUsedBytes: 1 },
    database: 'ready',
    components: [],
    ...overrides
  });

class StubMonitor implements SystemMonitorPort {
  readonly observations: Array<Omit<RuntimeEvent, 'id' | 'sequence' | 'time'>> = [];
  readonly listeners = new Set<() => void>();
  readonly snapshotValue: MonitorSnapshot = {
    instanceId: '0190f3a1-7c2b-7d4e-8a91-2b3c4d5e6f70',
    cursor: 'stub:0',
    retention: 'memory',
    capacity: 300,
    evicted: 0,
    listenerErrors: 0,
    events: []
  };

  record(observation: Omit<RuntimeEvent, 'id' | 'sequence' | 'time'>): void {
    this.observations.push(observation);
  }

  snapshot(): MonitorSnapshot {
    return this.snapshotValue;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('Web system surface assembly', () => {
  it('serves liveness, readiness and the status document without host wiring', async () => {
    const monitor = new StubMonitor();
    let ready = true;
    const app = Fastify();
    registerSystemStatusSurface(app, { status: async () => status({ ready }), monitor });
    cleanup.push(() => app.close());

    expect((await app.inject('/health/live')).json()).toEqual({ status: 'alive' });

    const healthy = await app.inject('/health/ready');
    expect(healthy.statusCode).toBe(200);
    expect(healthy.json()).toEqual({ ready: true, database: 'ready', release: '0.1.0-test' });

    ready = false;
    const degraded = await app.inject('/health/ready');
    expect(degraded.statusCode).toBe(503);
    expect(degraded.json()).toMatchObject({ ready: false });

    const inspected = await app.inject('/api/v1/system');
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json()).toMatchObject({ name: 'KeeCo', ready: false });
    expect(monitor.observations).toHaveLength(1);
    expect(monitor.observations[0]).toMatchObject({
      layer: 'L5',
      level: 'info',
      component: 'api',
      name: 'system.inspected',
      message: '请求了平台状态'
    });

    const window = await app.inject('/api/v1/monitor/events');
    expect(window.statusCode).toBe(200);
    expect(window.json()).toEqual(monitor.snapshotValue);
  });

  it('refuses a stream at the limit instead of opening a 33rd connection', async () => {
    const monitor = new StubMonitor();
    const streams = new Set<() => void>();
    for (let index = 0; index < 32; index += 1) streams.add(() => {});
    const app = Fastify();
    registerMonitorStream(app, { monitor, streams });
    cleanup.push(() => app.close());

    const response = await app.inject('/api/v1/monitor/stream');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'STREAM_LIMIT' } });
  });

  it('streams a snapshot, counts the connection and releases it on hang-up', async () => {
    const monitor = new StubMonitor();
    const streams = new Set<() => void>();
    const app = Fastify();
    registerMonitorStream(app, { monitor, streams });
    await app.listen({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => app.close());
    const address = app.server.address() as AddressInfo;

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/monitor/stream`, {
      signal: controller.signal
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(streams.size).toBe(1);
    expect(monitor.subscriberCount).toBe(1);

    const reader = response.body?.getReader();
    const first = await reader?.read();
    const chunk = new TextDecoder().decode(first?.value);
    expect(chunk).toContain('event: snapshot');
    expect(chunk).toContain(monitor.snapshotValue.cursor);

    controller.abort();
    await waitUntil(() => streams.size === 0 && monitor.subscriberCount === 0);
  });
});
