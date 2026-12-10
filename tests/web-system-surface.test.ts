import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { MonitorSnapshot, RuntimeEvent } from '@keeco/contracts';
import {
  buildSystemStatus,
  recordSystemSurfaceWarnings,
  registerMonitorStream,
  registerSystemStatusSurface,
  type SystemSurfaceDeps,
  type SystemSurfaceMonitor
} from '../apps/api/src/composition/web/system-surface.js';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = `sha256:${'a'.repeat(64)}`;

function fakeMonitor(): SystemSurfaceMonitor & { recorded: RuntimeEvent[] } {
  const listeners = new Set<() => void>();
  const recorded: RuntimeEvent[] = [];
  return {
    instanceId: INSTANCE_ID,
    recorded,
    get subscriberCount() {
      return listeners.size;
    },
    snapshot(): MonitorSnapshot {
      return {
        instanceId: INSTANCE_ID,
        cursor: `${INSTANCE_ID}:1`,
        retention: 'memory',
        capacity: 10,
        evicted: 0,
        listenerErrors: 0,
        events: []
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    record(observation) {
      recorded.push({
        ...observation,
        id: `${INSTANCE_ID}:1`,
        sequence: '1',
        time: new Date().toISOString()
      });
    }
  };
}

function deps(overrides: Partial<SystemSurfaceDeps> = {}): SystemSurfaceDeps {
  return {
    monitor: fakeMonitor(),
    database: async () => 'disabled',
    publication: {
      scope: 'tenant:workspace',
      head: async () => ({ publicationId: null }),
      admission: () => null
    },
    releaseIdentity: async () => '0.6.0',
    cordisVersion: '0.0.0',
    compositionRevisionId: REVISION,
    ui: 'not-imported',
    startedAt: new Date().toISOString(),
    startedAtMs: performance.now(),
    hasPool: false,
    model: { databaseClient: false, provider: null },
    modelCatalog: false,
    gateway: { keys: false, usageLedger: false, usageMeter: false },
    redis: false,
    artifacts: { configured: false, description: 'unconfigured' },
    agentPlatform: false,
    workflowAuthoring: false,
    session: false,
    sandbox: { osIsolationActive: false },
    identity: false,
    documentHost: false,
    officeHost: { present: false, released: false },
    ...overrides
  };
}

function component(status: Awaited<ReturnType<typeof buildSystemStatus>>, id: string) {
  const found = status.components.find((entry) => entry.id === id);
  expect(found, `component ${id}`).toBeDefined();
  return found!;
}

describe('buildSystemStatus', () => {
  it('reports a database-less composition as ready with honest disabled capabilities', async () => {
    const status = await buildSystemStatus(deps());
    expect(status.ready).toBe(true);
    expect(status.database).toBe('disabled');
    expect(component(status, 'storage').state).toBe('disabled');
    expect(component(status, 'model').state).toBe('disabled');
    expect(component(status, 'model').description).toBe('Echo fallback · no provider configured');
    expect(component(status, 'model-catalog').description).toBe('No database configured');
    expect(component(status, 'session').state).toBe('disabled');
    expect(component(status, 'sandbox').description).toBe('No out-of-process tools configured');
    expect(component(status, 'identity').state).toBe('disabled');
    expect(component(status, 'document').state).toBe('planned');
    expect(component(status, 'office-cordis').state).toBe('disabled');
  });

  it('fails readiness when the published composition head does not match', async () => {
    const status = await buildSystemStatus(
      deps({
        database: async () => 'ready',
        hasPool: true,
        publication: {
          scope: 'tenant:workspace',
          publishedCompositionId: REVISION,
          head: async () => ({ publicationId: `sha256:${'b'.repeat(64)}` }),
          admission: () => null
        }
      })
    );
    expect(status.ready).toBe(false);
  });

  it('requires a live owner for the published composition before reporting ready', async () => {
    const publication = {
      scope: 'tenant:workspace',
      publishedCompositionId: REVISION,
      head: async () => ({ publicationId: REVISION }),
      admission: () => null
    };
    const withoutOwner = await buildSystemStatus(
      deps({ database: async () => 'ready', hasPool: true, publication })
    );
    expect(withoutOwner.ready).toBe(false);
    const withOwner = await buildSystemStatus(
      deps({
        database: async () => 'ready',
        hasPool: true,
        publication: {
          ...publication,
          admission: () => ({ ownerFor: async () => ({ ownerId: 'api:1' }) })
        }
      })
    );
    expect(withOwner.ready).toBe(true);
  });

  it('describes a YAML provider override, remote sandbox and released office host', async () => {
    const status = await buildSystemStatus(
      deps({
        model: { databaseClient: false, provider: { protocol: 'openai.chat', model: 'gpt-test' } },
        sandbox: { osIsolationActive: true, remoteToolCount: 3 },
        officeHost: { present: true, released: true },
        redis: true
      })
    );
    expect(component(status, 'model').state).toBe('active');
    expect(component(status, 'model').description).toBe(
      'openai.chat · gpt-test · YAML dev override'
    );
    expect(component(status, 'sandbox').state).toBe('active');
    expect(component(status, 'sandbox').description).toBe('OpenSandbox · 3 tools · denied egress');
    expect(component(status, 'office-cordis').state).toBe('disabled');
    expect(component(status, 'quota').description).toBe(
      'Redis fixed windows · multi-instance safe'
    );
  });
});

describe('system status and monitor stream routes', () => {
  async function surface(ready: () => boolean) {
    const app = Fastify({ logger: false });
    const monitor = fakeMonitor();
    const streams = new Set<() => void>();
    registerSystemStatusSurface(app, {
      status: () =>
        buildSystemStatus(
          deps({ database: async () => (ready() ? 'ready' : 'unavailable'), hasPool: true })
        ),
      monitor
    });
    registerMonitorStream(app, { monitor, streams });
    return { app, monitor, streams };
  }

  it('serves liveness, readiness, system status and monitor events', async () => {
    let ready = false;
    const { app, monitor } = await surface(() => ready);
    try {
      const live = await app.inject({ url: '/health/live' });
      expect(live.statusCode).toBe(200);
      expect(live.json()).toEqual({ status: 'alive' });

      const notReady = await app.inject({ url: '/health/ready' });
      expect(notReady.statusCode).toBe(503);
      expect(notReady.json()).toMatchObject({ ready: false, database: 'unavailable' });

      ready = true;
      const healthy = await app.inject({ url: '/health/ready' });
      expect(healthy.statusCode).toBe(200);
      expect(healthy.json()).toMatchObject({ ready: true, database: 'ready' });

      const system = await app.inject({ url: '/api/v1/system' });
      expect(system.statusCode).toBe(200);
      expect(system.json()).toMatchObject({ name: 'KeeCo', database: 'ready' });
      expect(monitor.recorded.map((event) => event.name)).toContain('system.inspected');

      const events = await app.inject({ url: '/api/v1/monitor/events' });
      expect(events.statusCode).toBe(200);
      expect(events.json()).toMatchObject({ instanceId: INSTANCE_ID, retention: 'memory' });
    } finally {
      await app.close();
    }
  });

  it('refuses monitor streams beyond the connection limit', async () => {
    const { app, streams } = await surface(() => true);
    try {
      for (let index = 0; index < 32; index += 1) streams.add(() => {});
      const response = await app.inject({ url: '/api/v1/monitor/stream' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'STREAM_LIMIT' } });
    } finally {
      await app.close();
    }
  });

  it('streams a snapshot to a live subscriber and releases it on disconnect', async () => {
    const { app, monitor, streams } = await surface(() => true);
    const controller = new AbortController();
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (typeof address !== 'object' || address === null) throw new Error('no address');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/monitor/stream`, {
        signal: controller.signal
      });
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('event: snapshot');
      expect(monitor.subscriberCount).toBe(1);
      expect(streams.size).toBe(1);
      controller.abort();
      await reader.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(monitor.subscriberCount).toBe(0);
      expect(streams.size).toBe(0);
    } finally {
      controller.abort();
      await app.close();
    }
  });
});

describe('recordSystemSurfaceWarnings', () => {
  it('records each degraded composition fact exactly once', () => {
    const monitor = fakeMonitor();
    recordSystemSurfaceWarnings(monitor, {
      hasPool: true,
      hasSecrets: false,
      yamlModelOverride: true,
      modelConfigured: false
    });
    expect(monitor.recorded.map((event) => event.name)).toEqual([
      'catalog.disabled_no_secrets',
      'model.yaml_override_ignored',
      'model.not_configured'
    ]);
  });

  it('reports the in-memory ledger without a pool', () => {
    const monitor = fakeMonitor();
    recordSystemSurfaceWarnings(monitor, {
      hasPool: false,
      hasSecrets: false,
      yamlModelOverride: false,
      modelConfigured: false
    });
    expect(monitor.recorded.map((event) => event.name)).toEqual([
      'store.memory_local',
      'model.not_configured'
    ]);
  });

  it('stays silent for a fully configured composition', () => {
    const monitor = fakeMonitor();
    recordSystemSurfaceWarnings(monitor, {
      hasPool: true,
      hasSecrets: true,
      yamlModelOverride: false,
      modelConfigured: true
    });
    expect(monitor.recorded).toEqual([]);
  });
});
