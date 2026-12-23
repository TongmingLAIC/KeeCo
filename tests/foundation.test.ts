import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModuleResolver } from '@keeco/harness';
import { Context, type Plugin } from '@keeco/cordis';
import { AgentContextService } from '@keeco/agent-context';
import { configPath, configSchema, loadConfig } from '@keeco/config';
import { monitorPlugin, MonitorService } from '@keeco/monitor';
import { monitorSnapshotSchema, systemStatusSchema } from '@keeco/contracts';
import { buildApp } from '../apps/api/src/app.js';
import { createPlatformRuntime } from '../apps/api/src/runtime.js';
import { acceptsHtml } from '../apps/api/src/ui.js';
import { accountWorld } from './helpers/account-world.js';
import { workerCommand } from '../apps/cli/src/worker.js';

const config = () => configSchema.parse({ logging: { level: 'silent' } });
const observation = {
  layer: 'L4',
  level: 'info',
  component: 'test',
  name: 'scope.test',
  message: 'Test observation'
} as const;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('YAML configuration', () => {
  it('rejects unknown fields and invalid budgets', () => {
    expect(configSchema.safeParse({ secretEnvironment: 'ignored?' }).success).toBe(false);
    expect(configSchema.safeParse({ monitor: { capacity: 0 } }).success).toBe(false);
    expect(() => configPath(['--config'])).toThrow('requires');
  });
  it('accepts ordered trusted startup patches and refuses YAML code replacement', () => {
    const parsed = configSchema.parse({
      composition: {
        api: [
          { id: 'keeco-monitor', config: { capacity: 16 } },
          { id: 'keeco-monitor', config: { capacity: 24 } }
        ],
        office: [{ id: 'keeco-office', disabled: true }]
      }
    });
    expect(parsed.composition.api).toHaveLength(2);
    expect(parsed.composition.worker).toEqual([]);
    expect(
      configSchema.safeParse({ composition: { api: [{ id: 'x', name: '@evil/code' }] } }).success
    ).toBe(false);
    expect(
      configSchema.safeParse({
        composition: { api: [{ insert: [{ id: 'x', name: '@evil/code' }] }] }
      }).success
    ).toBe(false);
  });
  it('does not include operator secrets in validation failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-config-'));
    cleanup.push(() => rm(directory, { recursive: true }));
    const filename = join(directory, 'invalid.yaml');
    await writeFile(filename, 'database:\n  connectionString: secret-for-test\n');
    await expect(loadConfig(filename)).rejects.toThrow('database.connectionString');
    await expect(loadConfig(filename)).rejects.not.toThrow('secret-for-test');
  });
  it('rejects frontend configuration in the backend-only project', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-ports-'));
    cleanup.push(() => rm(directory, { recursive: true }));
    const filename = join(directory, 'config.yaml');
    await writeFile(filename, 'web:\n  port: 5190\n');
    await expect(loadConfig(filename)).rejects.toThrow('Invalid configuration');
  });
});

describe('bounded diagnostic monitor', () => {
  let monitor: MonitorService;
  let dispose: () => Promise<void>;
  beforeEach(async () => {
    const context = new Context();
    const fiber = context.plugin(monitorPlugin, { capacity: 2 });
    await fiber;
    monitor = context.monitor;
    dispose = () => fiber.dispose();
    cleanup.push(dispose);
  });
  it('evicts with visible loss counters, preserves identity and isolates snapshots', () => {
    // the plugin activation event already occupies one ring slot
    for (let i = 0; i < 3; i++) monitor.record(observation);
    const snapshot = monitorSnapshotSchema.parse(monitor.snapshot());
    expect(snapshot.evicted).toBe(2);
    expect(snapshot.events.map((event) => event.sequence)).toEqual(['3', '4']);
    snapshot.events[0]!.message = 'mutated';
    expect(monitor.snapshot().events[0]!.message).toBe('Test observation');
  });
  it('isolates observer failures and disposes subscriptions', () => {
    // V97: a broken diagnostic observer never disturbs settled results — the
    // observation still lands in the ring and healthy observers still run.
    let healthyObserverRuns = 0;
    const unsubscribeHealthy = monitor.subscribe(() => {
      healthyObserverRuns += 1;
    });
    const unsubscribe = monitor.subscribe(() => {
      throw new Error('broken observer');
    });
    expect(() => monitor.record(observation)).not.toThrow();
    expect(healthyObserverRuns).toBe(1);
    expect(monitor.snapshot().events.at(-1)?.message).toBe('Test observation');
    expect(monitor.snapshot().listenerErrors).toBe(1);
    unsubscribe();
    unsubscribe();
    unsubscribeHealthy();
    expect(monitor.subscriberCount).toBe(0);
  });
  it('bounds subscriber count', () => {
    const off = Array.from({ length: 32 }, () => monitor.subscribe(() => {}));
    expect(() => monitor.subscribe(() => {})).toThrow('limit');
    off.forEach((disposeObserver) => disposeObserver());
    expect(monitor.subscriberCount).toBe(0);
  });
  it('notifies newly registered observers from the next observation', () => {
    let lateNotifications = 0;
    const unsubscribe = monitor.subscribe(() => {
      unsubscribe();
      monitor.subscribe(() => lateNotifications++);
    });
    monitor.record(observation);
    expect(lateNotifications).toBe(0);
    monitor.record(observation);
    expect(lateNotifications).toBe(1);
  });
  it('releases observer subscriptions and reports disposal through the plugin effect', async () => {
    monitor.subscribe(() => {});
    expect(monitor.subscriberCount).toBe(1);
    await dispose();
    expect(monitor.subscriberCount).toBe(0);
    expect(monitor.subscriptionsReleased).toBe(true);
    expect(monitor.snapshot().events.at(-1)?.name).toBe('monitor.released');
  });
});

describe('official Cordis integration', () => {
  it('applies the startup overlay to the actual API Cordis plugin and revision', async () => {
    const base = await createPlatformRuntime(10);
    cleanup.push(() => base.close());
    const patched = await createPlatformRuntime(10, {}, [
      { id: 'keeco-monitor', config: { capacity: 16 } }
    ]);
    cleanup.push(() => patched.close());
    expect(base.monitor.snapshot().capacity).toBe(10);
    expect(patched.monitor.snapshot().capacity).toBe(16);
    expect(patched.compositionRevisionId).not.toBe(base.compositionRevisionId);
    await expect(
      createPlatformRuntime(10, {}, [{ id: 'does-not-exist', disabled: true }])
    ).rejects.toThrow('not found');
    await expect(
      createPlatformRuntime(10, {}, [{ id: 'keeco-monitor', disabled: true }])
    ).rejects.toThrow();
  });
  it('starts without permission control when the composition disables it', async () => {
    const runtime = await createPlatformRuntime(10, {}, [
      { id: 'keeco-permission-control', disabled: true }
    ]);
    cleanup.push(() => runtime.close());
    expect(runtime.permissionControlEnabled).toBe(false);
    expect(runtime.context.permissionControl).toBeUndefined();
    expect(runtime.healthIssues()).toEqual([]);
    expect(
      runtime.monitor
        .snapshot()
        .events.filter((event) => event.name === 'permission_control.disabled')
    ).toHaveLength(1);
    const enabled = await createPlatformRuntime(10);
    cleanup.push(() => enabled.close());
    expect(enabled.permissionControlEnabled).toBe(true);
    expect(enabled.context.permissionControl).toBeDefined();
  });
  it('refuses an unknown Worker profile row before attempting database work', async () => {
    const config = configSchema.parse({
      composition: { worker: [{ id: 'unknown-worker-row', disabled: true }] }
    });
    await expect(workerCommand(['--once'], config)).rejects.toThrow('not found');
  });
  it('activates and releases the managed effect once on repeated close', async () => {
    const runtime = await createPlatformRuntime(10);
    cleanup.push(() => runtime.close());
    // Profile plugins plus the official Loader and the isolate helper it mounts.
    expect(runtime.context.registry.size).toBe(8);
    expect(runtime.released).toBe(false);
    expect(runtime.agentContext.released).toBe(false);
    await Promise.all([runtime.close(), runtime.close()]);
    expect(runtime.released).toBe(true);
    expect(runtime.agentContext.released).toBe(true);
    expect(runtime.context.registry.size).toBe(0);
    expect(
      runtime.monitor.snapshot().events.filter((event) => event.name === 'scope.released')
    ).toHaveLength(1);
    expect(
      runtime.monitor.snapshot().events.filter((event) => event.name === 'monitor.released')
    ).toHaveLength(1);
  });
  it('propagates unconfirmed generation cleanup to the platform owner and permits retry', async () => {
    const runtime = await createPlatformRuntime(10);
    let fail = true;
    const resolver = Object.assign(new ModuleResolver({ mode: 'release' }), {
      retain: async () => async () => {
        if (fail) throw new Error('package release unavailable');
      }
    });
    const generation = await runtime.harness.mount({
      role: 'api',
      ownerId: 'api',
      publicationId: 'owned-publication',
      entries: [],
      moduleResolver: resolver
    });
    try {
      await expect(runtime.close()).rejects.toThrow();
      expect(runtime.harness.host.generation(generation.id)?.state).toBe('release-failed');
      expect(runtime.agentContext.released).toBe(false);
      expect(runtime.released).toBe(false);
    } finally {
      fail = false;
      await runtime.close();
    }
    expect(runtime.harness.snapshot()).toEqual([]);
  });
  it('releases the remaining Cordis owners when one resource callback fails', async () => {
    const runtime = await createPlatformRuntime(10);
    const failedRelease = vi.spyOn(runtime.agentContext, 'release').mockImplementation(() => {
      throw new Error('agent context cleanup failed');
    });
    try {
      const error: unknown = await runtime.close().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: 'Agent context service release was not acknowledged' })
        ])
      );
      expect(runtime.released).toBe(true);
      expect(runtime.monitor.subscriptionsReleased).toBe(true);
      expect(runtime.context.registry.size).toBe(0);
    } finally {
      failedRelease.mockRestore();
    }
  });
  it('cleans up started plugins when activation fails', async () => {
    const context = new Context();
    const failing: Plugin = {
      name: 'keeco-failure-probe',
      apply() {
        throw new Error('intentional activation failure');
      }
    };
    const fiber = context.plugin(failing);
    await expect(fiber).rejects.toThrow('intentional activation failure');
    await fiber.dispose();
    expect(context.registry.size).toBe(0);
  });
  it('leaves no registered plugins when the platform runtime fails to start', async () => {
    // capacity zero fails the plugin schema before the foundation scope mounts
    await expect(createPlatformRuntime(0)).rejects.toThrow();
    const recovery = await createPlatformRuntime(10);
    cleanup.push(() => recovery.close());
    expect(recovery.context.registry.size).toBe(8);
    await recovery.composition.setEnabled('keeco-templates', false);
    expect(recovery.context.registry.size).toBe(7);
    await recovery.composition.setEnabled('keeco-monitor-panel', false);
    expect(recovery.context.registry.size).toBe(6);
    expect(recovery.context.monitor).toBe(recovery.monitor);
    expect(recovery.released).toBe(false);
  });
});

describe('API and lifecycle', () => {
  it('releases the API root when an early capability mount fails', async () => {
    const contextRelease = vi.spyOn(AgentContextService.prototype, 'release');
    const monitorRelease = vi.spyOn(MonitorService.prototype, 'clearSubscriptions');
    try {
      await expect(
        buildApp(
          configSchema.parse({
            logging: { level: 'silent' },
            composition: { api: [{ id: 'keeco-budget', disabled: true }] }
          })
        )
      ).rejects.toThrow(/disabled/);
      expect(contextRelease).toHaveBeenCalledTimes(1);
      expect(monitorRelease).toHaveBeenCalledTimes(1);
    } finally {
      contextRelease.mockRestore();
      monitorRelease.mockRestore();
    }
  });

  it('reports the effective startup profile revision from the API entry', async () => {
    const base = await buildApp(config());
    cleanup.push(() => base.app.close());
    const patched = await buildApp(
      configSchema.parse({
        logging: { level: 'silent' },
        composition: { api: [{ id: 'keeco-monitor', config: { capacity: 32 } }] }
      })
    );
    cleanup.push(() => patched.app.close());
    const baseStatus = systemStatusSchema.parse((await base.app.inject('/api/v1/system')).json());
    const patchedStatus = systemStatusSchema.parse(
      (await patched.app.inject('/api/v1/system')).json()
    );
    expect(patchedStatus.compositionRevisionId).not.toBe(baseStatus.compositionRevisionId);
  });
  it('serves unchanged UI and API on one server without swallowing errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-ui-'));
    cleanup.push(() => rm(directory, { recursive: true }));
    const html = '<!doctype html><html><body>Original frontend fixture</body></html>';
    await writeFile(join(directory, 'index.html'), html);
    await mkdir(join(directory, 'assets'));
    await writeFile(join(directory, 'assets/app.js'), 'export const original = true;');
    await mkdir(join(directory, 'api'));
    await writeFile(join(directory, 'api/unimplemented'), 'must not shadow an API');
    const { app } = await buildApp(config(), { uiDirectory: directory });
    cleanup.push(() => app.close());
    expect((await app.inject('/')).body).toBe(html);
    const navigation = await app.inject({
      url: '/workspace/example',
      headers: { accept: 'text/html' }
    });
    expect(navigation.body).toBe(html);
    expect(navigation.headers['cache-control']).toBe('no-store');
    const asset = await app.inject('/assets/app.js');
    expect(asset.body).toContain('original = true');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    for (const url of ['/api/unimplemented', '/assets/missing.js', '/platform-config.json']) {
      const response = await app.inject({ url, headers: { accept: 'text/html' } });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NOT_FOUND');
    }
    expect(
      (await app.inject({ url: '/unknown', headers: { accept: 'text/html;q=0, */*' } })).statusCode
    ).toBe(404);
    expect((await app.inject('/api/v1/system')).json().ui).toBe('bundled');
  });
  it('only falls back for explicit acceptable HTML navigation', () => {
    expect(acceptsHtml('text/html,application/xhtml+xml')).toBe(true);
    expect(acceptsHtml('text/html;q=0, */*')).toBe(false);
    expect(acceptsHtml('application/json')).toBe(false);
  });
  it('returns real status, safe errors and server-owned request identity', async () => {
    const { app } = await buildApp(config());
    cleanup.push(() => app.close());
    const response = await app.inject({
      url: '/api/v1/system',
      headers: { 'x-request-id': 'untrusted-id' }
    });
    const system = systemStatusSchema.parse(response.json());
    expect(system.ready).toBe(true);
    expect(system.database).toBe('disabled');
    expect(system.components.find((c) => c.id === 'harness')?.state).toBe('active');
    expect(response.headers['x-request-id']).not.toBe('untrusted-id');
    expect(response.headers['cache-control']).toBe('no-store');
    const csp = String(response.headers['content-security-policy'] ?? '');
    expect(csp).not.toMatch(/upgrade-insecure-requests/i);
    expect(csp).toMatch(/script-src 'self' 'wasm-unsafe-eval'(?:;|$)/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self';");
    expect((await app.inject('/api/public/v1/download-publisher')).json()).toEqual({
      publisher: null
    });
    expect(response.headers['strict-transport-security']).toBeUndefined();
    const unknown = await app.inject('/api/v1/missing');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('NOT_FOUND');
  });
  it.each([
    {
      site: 'app.example.com',
      releaseHost: 'downloads.example.com:8443',
      server: { downloadWebOrigin: 'https://app.example.com' },
      otherSite: 'test.example.com',
      channel: 'stable',
      apk: 'v1.2.3/KeeCo-1.2.3-android-production.apk',
      invitation: 'Prod1234'
    },
    {
      site: 'test.example.com',
      releaseHost: 'test.example.com',
      server: {},
      otherSite: 'app.example.com',
      channel: 'beta',
      apk: 'v1.2.3-beta.1/KeeCo-1.2.3-beta.1-android.apk',
      invitation: 'Test1234'
    }
  ])(
    'advertises installers and the catalog only for $site',
    async ({ site, releaseHost, server, otherSite, channel, apk, invitation }) => {
      const publisher = {
        origin: `https://${releaseHost}`,
        channel,
        mobilePlatforms: ['android', 'ios'],
        androidApkPath: `/downloads/mobile/android/${apk}`,
        iosTestFlightUrl: `https://testflight.apple.com/join/${invitation}`
      };
      const { app } = await buildApp(
        configSchema.parse({ logging: { level: 'silent' }, server, downloadPublisher: publisher })
      );
      cleanup.push(() => app.close());
      for (const host of [site, site.toUpperCase() + ':443']) {
        const response = await app.inject({
          url: '/api/public/v1/download-publisher',
          headers: { host }
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ publisher });
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['content-security-policy']).toContain(
          `connect-src 'self' ${publisher.origin}/downloads/desktop/ ${publisher.origin}/downloads/mobile/channels/${channel}/android.json ${publisher.origin}/downloads/mobile/channels/${channel}/ios.json;`
        );
      }
      for (const host of [otherSite, site + ':8443']) {
        const response = await app.inject({
          url: '/api/public/v1/download-publisher',
          headers: { host, 'x-forwarded-host': site }
        });
        expect(response.json()).toEqual({ publisher: null });
        expect(response.headers['content-security-policy']).toContain("connect-src 'self';");
      }
    }
  );
  it('validates public download origins, APK paths and TestFlight invitations', () => {
    const publisher = { origin: 'https://publisher.invalid', channel: 'stable' };
    for (const origin of [
      'http://publisher.invalid',
      'https://example.invalid@publisher.invalid',
      'https://publisher.invalid/?',
      'https://publisher.invalid/#',
      'https://publisher.invalid/path',
      'https://*.invalid'
    ]) {
      expect(configSchema.safeParse({ downloadPublisher: { ...publisher, origin } }).success).toBe(
        false
      );
      expect(configSchema.safeParse({ server: { downloadWebOrigin: origin } }).success).toBe(false);
    }
    for (const target of [
      { androidApkPath: 'https://other.invalid/KeeCo.apk' },
      { androidApkPath: '/downloads/mobile/android/../private/KeeCo.apk' },
      { androidApkPath: '/downloads/mobile/android/index.html' },
      { iosTestFlightUrl: 'https://testflight.apple.com.other.invalid/join/Test1234' },
      { iosTestFlightUrl: 'https://testflight.apple.com/' }
    ]) {
      expect(
        configSchema.safeParse({ downloadPublisher: { ...publisher, ...target } }).success
      ).toBe(false);
    }
  });
  it('refuses to start when its configured database is unreachable', async () => {
    const settings = config();
    settings.database = {
      connectionString: 'postgresql://unused:unused@127.0.0.1:1/unavailable',
      schema: 'keeco',
      maxConnections: 1
    };
    await expect(buildApp(settings)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
  it.skipIf(!existsSync('.local/test-database.yaml'))(
    'stays live while its database schema needs repair and becomes ready again after recovery',
    async () => {
      const { app, pool } = await accountWorld(cleanup, 'foundation_readiness');
      expect((await app.inject('/health/ready')).statusCode).toBe(200);
      await pool.query('ALTER TABLE keeco_metadata RENAME TO qualification_metadata_backup');
      try {
        expect((await app.inject('/health/live')).statusCode).toBe(200);
        const readiness = await app.inject('/health/ready');
        expect(readiness.statusCode).toBe(503);
        expect(readiness.json()).toMatchObject({ ready: false, database: 'migration-required' });
      } finally {
        await pool.query('ALTER TABLE qualification_metadata_backup RENAME TO keeco_metadata');
      }
      expect((await app.inject('/health/ready')).statusCode).toBe(200);
    }
  );
  it('closes live SSE subscriptions before shutting down runtime', async () => {
    const { app, monitor, runtime } = await buildApp(config());
    cleanup.push(() => app.close());
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    cleanup.push(async () => controller.abort());
    const response = await fetch(`${address}/api/v1/monitor/stream`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('event: snapshot');
    expect(monitor.subscriberCount).toBe(1);
    await app.close();
    expect(monitor.subscriberCount).toBe(0);
    expect(runtime.released).toBe(true);
    await reader.cancel();
  });
  it('releases the runtime after a pre-close channel failure', async () => {
    const { app, runtime } = await buildApp(config());
    const channels = runtime.context.channels;
    expect(channels).toBeDefined();
    const failedClose = vi
      .spyOn(channels!, 'close')
      .mockRejectedValueOnce(new Error('channel shutdown probe failed'));
    try {
      const error: unknown = await app.close().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: 'channel shutdown probe failed' })
        ])
      );
      expect(runtime.released).toBe(true);
      expect(runtime.context.registry.size).toBe(0);
    } finally {
      failedClose.mockRestore();
    }
  });
});
