import { nativeHostServices } from '../apps/api/src/cordis-native-services.js';
import { approvePluginFixture } from './helpers/plugin-trust-fixture.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { HarnessBootstrap, createInstallationLifecycleSurface } from '@keeco/execution-plane';
import { PluginPlatformService, archiveFromEntries } from '@keeco/plugin-platform';
import {
  textPackageFiles,
  textPackageRegistration,
  TEXT_CONTENT_DIGEST
} from '@keeco/plugins/composition/bindings/native.normalization';
import { createHarnessTextToolInvoker } from '../apps/api/src/harness-text-invoker.js';
import { registerPluginRuntimeLifecycleRoutes } from '../apps/api/src/plugin-runtime-lifecycle.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const suite = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});
suite('native first-party plugin trial (real module bytes, PG gate and Host)', () => {
  async function setup() {
    const config = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!config.database) throw new Error('Test PostgreSQL required');
    const schema = `native_trial_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    close.push(async () => {
      await dropTestSchema(pool, schema);
      await pool.end();
    });
    await migrateTestSchema(pool, schema);
    const root = await mkdtemp(join(tmpdir(), 'keeco-native-trial-'));
    close.push(() => rm(root, { recursive: true, force: true }));
    let bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'trial-owner' });
    bootstrap.useInstallationServices(async (request) =>
      nativeHostServices(request, 'trial', () => null)
    );
    close.push(() => bootstrap.close());
    let lifecycle = createInstallationLifecycleSurface({
      pool,
      bootstrap,
      role: 'api',
      packageStoreRoot: root
    });
    const platform = new PluginPlatformService(lifecycle.store);
    close.push(() => platform.close());
    const pkg = await platform.registerPackage({
      ...textPackageRegistration,
      tenantId: 'trial',
      dependencies: []
    });
    const installed = await lifecycle.service.installPackageContent(
      { name: '@keeco/text-tools', version: '1.0.0', trust: 'trusted' },
      archiveFromEntries(textPackageFiles)
    );
    expect(installed.contentDigest).toBe(TEXT_CONTENT_DIGEST);
    await lifecycle.store.sealContentDigest('trial', pkg.id, installed.contentDigest);
    await approvePluginFixture(pool, 'trial', pkg.id);
    const installation = (
      await platform.install({
        tenantId: 'trial',
        packageId: pkg.id,
        scopeKind: 'tenant',
        idempotencyKey: 'native-install'
      })
    ).installation;
    const request = {
      installationId: installation.id,
      tenantId: 'trial',
      expectedControlVersion: installation.controlVersion,
      idempotencyKey: 'enable'
    };
    let outcome;
    try {
      outcome = await lifecycle.service.enable(request);
    } catch (error) {
      throw new Error(JSON.stringify((error as { fact?: unknown }).fact ?? error), {
        cause: error
      });
    }
    expect(outcome).toMatchObject({ kind: 'applied' });
    const invoke = (
      tenantId = 'trial',
      allow = true,
      input: Record<string, unknown> = { text: '  ＨＥＬＬＯ   world  ' }
    ) =>
      createHarnessTextToolInvoker({
        pool,
        lifecycle,
        bootstrap,
        authorize: async () => allow
      }).invokePluginTool({
        tenantId,
        actorUserId: 'operator',
        installationId: installation.id,
        toolName: 'text.normalize',
        input,
        idempotencyKey: ''
      });
    return {
      pool,
      root,
      platform,
      pkg,
      bootstrap: () => bootstrap,
      installation,
      invoke,
      lifecycle: () => lifecycle,
      restart: async () => {
        await bootstrap.close();
        bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'trial-restarted' });
        bootstrap.useInstallationServices(async (request) =>
          nativeHostServices(request, 'trial', () => null)
        );
        lifecycle = createInstallationLifecycleSurface({
          pool,
          bootstrap,
          role: 'api',
          packageStoreRoot: root
        });
        await lifecycle.service.reconcileInstallations({
          assetOf: lifecycle.configurationAssetReader
        });
      },
      version: async () =>
        (await lifecycle.store.findInstallation('trial', installation.id))!.controlVersion
    };
  }
  it('requires a deployment-whitelisted digest and a platform administrator for trust promotion', async () => {
    const s = await setup();
    await s.pool
      .query(`INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
      VALUES('platform-operator','trial','operator@test.invalid','Operator','active','[]','fixture',now(),now())`);
    await s.pool.query(`INSERT INTO identity_user_roles(user_id,role_id)
      SELECT 'platform-operator',id FROM identity_roles WHERE code='system_admin'`);
    const actor = { tenantId: 'trial', userId: 'platform-operator' };
    await s.pool.query("UPDATE plugin_packages SET trust='untrusted' WHERE id=$1", [s.pkg.id]);
    await s.pool.query('DELETE FROM plugin_trusted_content');
    await expect(
      s.lifecycle().service.promoteTrustedPackage(actor, s.pkg.id)
    ).rejects.toMatchObject({ fact: { code: 'policy-rejected' } });
    await s.pool.query(
      `INSERT INTO plugin_trusted_content(name,version,content_digest,approved_by) VALUES('@keeco/text-tools','1.0.0',$1,'deployment')`,
      [TEXT_CONTENT_DIGEST]
    );
    await s.lifecycle().service.promoteTrustedPackage(actor, s.pkg.id);
    expect((await s.lifecycle().store.findPackage('trial', s.pkg.id))?.trust).toBe('trusted');
    await s.pool.query("UPDATE identity_tenants SET kind='personal' WHERE id='trial'");
    await expect(
      s.lifecycle().service.promoteTrustedPackage(actor, s.pkg.id)
    ).rejects.toMatchObject({ fact: { code: 'policy-rejected' } });
  });

  it('untrusted runtime enable never reaches a generation import', async () => {
    const s = await setup();
    await s.lifecycle().service.disable({
      tenantId: 'trial',
      installationId: s.installation.id,
      expectedControlVersion: await s.version(),
      idempotencyKey: 'disable-for-trust'
    });
    await s.pool.query("UPDATE plugin_packages SET trust='untrusted' WHERE id=$1", [s.pkg.id]);
    const mount = vi.spyOn(s.bootstrap(), 'mount');
    const candidate = vi.spyOn(s.bootstrap(), 'mountCandidate');
    const app = Fastify();
    close.push(() => app.close());
    registerPluginRuntimeLifecycleRoutes(app, {
      service: s.lifecycle().service,
      store: s.lifecycle().store,
      resolveActor: () => ({ tenantId: 'trial', userId: 'tenant-admin', admin: true })
    });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/plugin-installations/${s.installation.id}/runtime/enable`,
      headers: { 'idempotency-key': 'untrusted-enable' },
      payload: { expectedControlVersion: await s.version() }
    });
    expect(response.statusCode).toBe(403);
    expect(mount).not.toHaveBeenCalled();
    expect(candidate).not.toHaveBeenCalled();
  });

  it('a worker reconciles another process configure and disable and retires stale owner associations', async () => {
    const s = await setup();
    const bootstrap = new HarnessBootstrap({ role: 'worker', ownerId: 'trial-worker' });
    bootstrap.useInstallationServices(async (request) =>
      nativeHostServices(request, 'trial', () => null)
    );
    close.push(() => bootstrap.close());
    const worker = createInstallationLifecycleSurface({
      pool: s.pool,
      bootstrap,
      role: 'worker',
      packageStoreRoot: s.root
    });
    await worker.service.reconcileInstallations({ assetOf: worker.configurationAssetReader });
    expect(bootstrap.installationGeneration(s.installation.id)).toBeDefined();
    await s.lifecycle().service.configure({
      tenantId: 'trial',
      installationId: s.installation.id,
      expectedControlVersion: await s.version(),
      idempotencyKey: 'worker-upper',
      configurationAsset: '- id: keeco-text-tools\n  config:\n    casing: upper\n'
    });
    await worker.service.reconcileInstallations({ assetOf: worker.configurationAssetReader });
    const invoke = createHarnessTextToolInvoker({
      pool: s.pool,
      lifecycle: worker,
      bootstrap,
      authorize: async () => true
    });
    expect(
      await invoke.invokePluginTool({
        tenantId: 'trial',
        actorUserId: 'operator',
        installationId: s.installation.id,
        toolName: 'text.normalize',
        input: { text: 'hello' },
        idempotencyKey: ''
      })
    ).toMatchObject({ result: { text: 'HELLO' } });
    await s.pool.query(
      "UPDATE plugin_harness_owners SET heartbeat_at=now()-interval '10 minutes' WHERE owner_id='trial-owner'"
    );
    await s.pool.query(
      "UPDATE plugin_instance_associations SET updated_at=now()-interval '10 minutes' WHERE owner_id='trial-owner'"
    );
    await worker.service.reconcileInstallations({ assetOf: worker.configurationAssetReader });
    expect(
      (
        await s.pool.query(
          "SELECT 1 FROM plugin_cleanup_tasks WHERE owner_id='trial-owner' AND completed_at IS NULL"
        )
      ).rowCount
    ).toBeGreaterThan(0);
    await s.lifecycle().service.disable({
      tenantId: 'trial',
      installationId: s.installation.id,
      expectedControlVersion: await s.version(),
      idempotencyKey: 'disable-worker'
    });
    await worker.service.reconcileInstallations({ assetOf: worker.configurationAssetReader });
    expect(bootstrap.installationGeneration(s.installation.id)).toBeUndefined();
  });

  it('executes real normalization, switches configuration, cold restores and refuses after disable', async () => {
    const s = await setup();
    expect(await s.invoke()).toMatchObject({ result: { text: 'HELLO world' } });
    await expect(
      s.lifecycle().service.configure({
        installationId: s.installation.id,
        tenantId: 'trial',
        expectedControlVersion: await s.version(),
        idempotencyKey: 'upper',
        configurationAsset: '- id: keeco-text-tools\n  config:\n    casing: upper\n'
      })
    ).resolves.toMatchObject({ kind: 'applied' });
    const configured = await s.invoke();
    expect(configured).toMatchObject({ result: { text: 'HELLO WORLD' } });
    await s.restart();
    expect(await s.invoke()).toEqual(configured);
    await expect(
      s.lifecycle().service.disable({
        installationId: s.installation.id,
        tenantId: 'trial',
        expectedControlVersion: await s.version(),
        idempotencyKey: 'disable'
      })
    ).resolves.toMatchObject({ kind: 'applied' });
    await expect(s.invoke()).rejects.toMatchObject({
      status: 409,
      code: 'plugin_runtime_not_active'
    });
  });
  it('rejects foreign tenant, unauthorized caller, injected arguments and content identity mismatch', async () => {
    const s = await setup();
    await expect(s.invoke('other')).rejects.toMatchObject({ status: 404 });
    await expect(s.invoke('trial', false)).rejects.toMatchObject({ status: 403 });
    await expect(s.invoke('trial', true, { text: 'abc', tenantId: 'other' })).rejects.toMatchObject(
      { status: 422 }
    );
    await s.pool.query('UPDATE plugin_packages SET content_digest = $2 WHERE id = $1', [
      s.installation.packageId,
      '0'.repeat(64)
    ]);
    await expect(s.invoke()).rejects.toMatchObject({ status: 404 });
  });
  it('HTTP management retains authorization, control CAS, exact idempotent replay and outcome errors', async () => {
    const s = await setup();
    const app = Fastify();
    close.push(() => app.close());
    let admin = true;
    registerPluginRuntimeLifecycleRoutes(app, {
      service: s.lifecycle().service,
      store: s.lifecycle().store,
      resolveActor: () => ({ tenantId: 'trial', userId: 'operator', admin })
    });
    const path = `/api/v1/plugin-installations/${s.installation.id}/runtime/configure`;
    expect((await app.inject({ method: 'POST', url: path, payload: {} })).statusCode).toBe(400);
    const version = await s.version();
    const payload = {
      expectedControlVersion: version,
      configurationAsset: '- id: keeco-text-tools\n  config:\n    casing: lower\n'
    };
    const first = await app.inject({
      method: 'POST',
      url: path,
      headers: { 'idempotency-key': 'http-lower' },
      payload
    });
    expect(first.statusCode).toBe(200);
    const replay = await app.inject({
      method: 'POST',
      url: path,
      headers: { 'idempotency-key': 'http-lower' },
      payload
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual(first.json().data);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path,
          headers: { 'idempotency-key': 'stale' },
          payload
        })
      ).statusCode
    ).toBe(409);
    admin = false;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path,
          headers: { 'idempotency-key': 'denied' },
          payload
        })
      ).statusCode
    ).toBe(403);
  });
});
