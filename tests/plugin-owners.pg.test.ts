import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  SqlPluginOwnerStore,
  pgPluginPlatformStore,
  PluginPlatformService,
  type PluginActivator
} from '@keeco/plugin-platform';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
let pool: Pool | null = null;
afterAll(async () => {
  await pool?.end();
});

it.skipIf(!existsSync(configPath))(
  'waits for every process owner receipt before a global plugin disable',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `plugin_owner_${randomUUID().replaceAll('-', '')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    const owners = new SqlPluginOwnerStore(postgresEngine(pool, { detached: true }));
    const installations = pgPluginPlatformStore(pool);
    let now = new Date();
    let live = 0;
    let activationNumber = 0;
    let failSecondRelease = true;
    const activator: PluginActivator = {
      async activate(_pkg, installation) {
        expect(await owners.outstanding(installation.id)).toBe(live + 1);
        expect(await owners.status(installation.tenantId, installation.id, now)).toMatchObject({
          preparing: 1,
          active: live
        });
        live += 1;
        const ordinal = ++activationNumber;
        return {
          async release() {
            if (ordinal === 2 && failSecondRelease) {
              failSecondRelease = false;
              throw new Error('release failed once');
            }
            live -= 1;
          }
        };
      }
    };
    const first = new PluginPlatformService(installations, {
      activator,
      ownerStore: owners,
      ownerId: 'process-one',
      now: () => now
    });
    const second = new PluginPlatformService(installations, {
      activator,
      ownerStore: owners,
      ownerId: 'process-two',
      now: () => now
    });
    const tenantId = `tenant-${randomUUID()}`;
    const pkg = await first.registerPackage({
      tenantId,
      sourceNamespace: 'community',
      packageKey: 'test-owner',
      version: '1.0.0',
      digest: `sha256:${'a'.repeat(64)}`,
      kind: 'tool',
      trust: 'trusted'
    });
    await pool.query("UPDATE plugin_packages SET trust='trusted' WHERE id=$1", [pkg.id]);
    const installed = await first.install({
      tenantId,
      packageId: pkg.id,
      scopeKind: 'tenant',
      idempotencyKey: randomUUID()
    });
    const active = await first.enable(
      tenantId,
      installed.installation.id,
      installed.installation.controlVersion
    );
    await second.resumeActive(tenantId, active.id);
    expect(live).toBe(2);
    expect(await owners.outstanding(active.id)).toBe(2);
    expect(await first.ownerStatus(tenantId, active.id)).toMatchObject({
      preparing: 0,
      active: 2,
      releaseFailed: 0,
      legacyUnconfirmed: false
    });
    await expect(
      owners.claim(tenantId, active.id, 'process-two', new Date(Date.now() + 3_600_000), 60_000)
    ).rejects.toThrow('still holds resources');
    expect(await owners.outstanding(active.id)).toBe(2);
    now = new Date(now.getTime() + 61_000);
    expect(first.isReadyForUse(active.id)).toBe(false);
    expect(second.isReadyForUse(active.id)).toBe(false);
    expect(await first.ownerStatus(tenantId, active.id)).toMatchObject({ expired: 2 });
    await first.renewOwners();
    await second.renewOwners();
    expect(first.isReadyForUse(active.id)).toBe(true);
    expect(second.isReadyForUse(active.id)).toBe(true);
    const preparing = await owners.claim(tenantId, active.id, 'process-preparing', now, 60_000);
    expect(await first.ownerStatus(tenantId, active.id)).toMatchObject({
      preparing: 1,
      active: 2
    });

    const releasing = await first.disable(tenantId, active.id, active.controlVersion);
    expect(releasing.desiredState).toBe('disabled');
    expect(releasing.observedState).toBe('releasing');
    expect(live).toBe(1);
    expect(await owners.outstanding(active.id)).toBe(2);
    expect(await first.ownerStatus(tenantId, active.id)).toMatchObject({
      active: 1,
      preparing: 1,
      released: 1
    });

    await expect(second.reconcileReleases()).rejects.toThrow('release failed once');
    expect(await first.ownerStatus(tenantId, active.id)).toMatchObject({ releaseFailed: 1 });
    await second.renewOwners();
    await second.reconcileReleases();
    expect((await installations.findInstallation(tenantId, active.id))?.observedState).toBe(
      'releasing'
    );
    expect(await owners.ready(preparing, now)).toBe(false);
    expect(await owners.released(preparing, now)).toBe(true);
    await second.reconcileReleases();
    const disabled = await installations.findInstallation(tenantId, active.id);
    expect(disabled?.observedState).toBe('installed_disabled');
    expect(await owners.outstanding(active.id)).toBe(0);
    expect(live).toBe(0);
    const failedActivator = new PluginPlatformService(installations, {
      activator: {
        async activate() {
          throw new Error('assembly refused');
        }
      },
      ownerStore: owners,
      ownerId: 'process-three'
    });
    await expect(
      failedActivator.enable(tenantId, active.id, disabled!.controlVersion)
    ).rejects.toMatchObject({ code: 'plugin_activation_failed' });
    expect(await owners.outstanding(active.id)).toBe(0);
    await first.close();
    await second.close();
    await failedActivator.close();
  }
);
