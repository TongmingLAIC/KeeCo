import { seedTrustedPluginFixture } from './helpers/plugin-trust-fixture.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  InMemoryPluginPlatformStore,
  lockDependencies,
  pgPluginPlatformStore,
  PluginPlatformError,
  PluginPlatformService,
  validateArchiveEntries,
  type PluginActivator,
  type PluginPlatformStore,
  type RegisterPackageInput
} from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P10 batch 1: plugin lifecycle contract. Same suite over in-memory and
 * (when .local/test-database.yaml exists) PostgreSQL migration 0012. Pinned
 * invariants: import never executes, install idempotency replay, CAS on
 * control_version, dependency cycle/missing/conflict blocking, trusted-only
 * activation, uninstall tombstones (never deletes), tenant isolation.
 */

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const testActivator: PluginActivator = {
  activate: async () => ({ release: async () => {} })
};

function pkg(overrides: Partial<RegisterPackageInput> = {}): RegisterPackageInput {
  return {
    tenantId: 't1',
    sourceNamespace: 'community',
    packageKey: 'weather',
    version: '1.0.0',
    digest: DIGEST_A,
    kind: 'tool',
    ...overrides
  };
}

function platformContract(name: string, make: () => Promise<PluginPlatformStore>): void {
  describe(`plugin platform (${name})`, () => {
    it('imports metadata and rejects duplicates, bad digests and "latest"', async () => {
      const service = new PluginPlatformService(await make());
      const record = await service.registerPackage(pkg({ trust: 'trusted' }));
      expect(record.trust).toBe('untrusted');
      expect(record.status).toBe('available');
      await expect(service.registerPackage(pkg())).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_conflict'
      );
      await expect(service.registerPackage(pkg({ digest: 'not-a-digest' }))).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_conflict'
      );
      await expect(service.registerPackage(pkg({ version: 'latest' }))).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_conflict'
      );
      expect(await service.listPackages('t1')).toHaveLength(1);
      expect(await service.listPackages('t2')).toHaveLength(0);
    });

    it('installs disabled, replays idempotency keys, and blocks duplicate keys', async () => {
      const service = new PluginPlatformService(await make());
      const record = await service.registerPackage(pkg());
      const first = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'install-1'
      });
      expect(first.replayed).toBe(false);
      expect(first.installation.observedState).toBe('installed_disabled');
      expect(first.installation.desiredState).toBe('disabled');

      const again = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'install-1'
      });
      expect(again.replayed).toBe(true);
      expect(again.installation.id).toBe(first.installation.id);
      expect(await service.listInstallations('t1')).toHaveLength(1);

      // Same package key, different idempotency key → conflict, no second row.
      await expect(
        service.install({
          tenantId: 't1',
          packageId: record.id,
          scopeKind: 'tenant',
          idempotencyKey: 'install-2'
        })
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_conflict'
      );
      expect(await service.listInstallations('t1')).toHaveLength(1);
    });

    it('checks declared host peers before installation', async () => {
      const service = new PluginPlatformService(await make(), {
        hostVersions: { cordis: '4.0.0-rc.10' }
      });
      const compatible = await service.registerPackage(
        pkg({ manifest: { peerDependencies: { cordis: '^4.0.0-rc.10' } } })
      );
      expect(
        (
          await service.install({
            tenantId: 't1',
            packageId: compatible.id,
            scopeKind: 'tenant',
            idempotencyKey: 'peer-good'
          })
        ).installation.observedState
      ).toBe('installed_disabled');
      const incompatible = await service.registerPackage(
        pkg({
          packageKey: 'requires-newer-cordis',
          digest: DIGEST_B,
          manifest: { peerDependencies: { cordis: '^5.0.0' } }
        })
      );
      await expect(
        service.install({
          tenantId: 't1',
          packageId: incompatible.id,
          scopeKind: 'tenant',
          idempotencyKey: 'peer-bad'
        })
      ).rejects.toMatchObject({ code: 'plugin_peer_conflict' });
    });

    it('prefers a stable release over the matching prerelease for unpinned dependencies', async () => {
      const store = await make();
      const service = new PluginPlatformService(store);
      await service.registerPackage(
        pkg({ packageKey: 'base', version: '2.0.0-rc.1', digest: DIGEST_A })
      );
      await service.registerPackage(
        pkg({ packageKey: 'base', version: '2.1.0-rc.1', digest: DIGEST_C })
      );
      const stable = await service.registerPackage(
        pkg({ packageKey: 'base', version: '2.0.0', digest: DIGEST_B })
      );
      const root = await service.registerPackage(
        pkg({
          packageKey: 'consumer',
          digest: DIGEST_C,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'base' }]
        })
      );
      const locked = await lockDependencies(store, 't1', root);
      expect(locked.entries[0]?.packageId).toBe(stable.id);
    });

    it('enables trusted packages with CAS; stale control versions conflict', async () => {
      const store = await make();
      const service = new PluginPlatformService(store, { activator: testActivator });
      const record = await seedTrustedPluginFixture(store, pkg());
      const { installation } = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'cas-1'
      });
      const enabled = await service.enable('t1', installation.id, 1);
      expect(enabled.observedState).toBe('active');
      expect(enabled.controlVersion).toBe(3);
      expect(enabled.activatedAt).not.toBeNull();

      await expect(service.disable('t1', installation.id, 1)).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof PluginPlatformError && e.code === 'plugin_control_version_conflict'
      );
      const disabled = await service.disable('t1', installation.id, enabled.controlVersion);
      expect(disabled.observedState).toBe('installed_disabled');
      expect(disabled.activatedAt).toBeNull();
      // enable is idempotent on an already-active installation
      const reEnabled = await service.enable('t1', installation.id, disabled.controlVersion);
      expect(reEnabled.observedState).toBe('active');
    });

    it('refuses to activate untrusted packages in the API process', async () => {
      const service = new PluginPlatformService(await make());
      const record = await service.registerPackage(pkg({ trust: 'untrusted' }));
      const { installation } = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'untrusted-1'
      });
      await expect(service.enable('t1', installation.id, 1)).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_untrusted_activation'
      );
      const after = await service.listInstallations('t1');
      expect(after[0]?.observedState).toBe('installed_disabled');
    });

    it('does not report active when no runtime owns the plugin', async () => {
      const store = await make();
      const service = new PluginPlatformService(store);
      const record = await seedTrustedPluginFixture(store, pkg());
      const { installation } = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'no-owner'
      });
      await expect(
        service.enable('t1', installation.id, installation.controlVersion)
      ).rejects.toMatchObject({
        code: 'plugin_activation_failed'
      });
      expect((await service.listInstallations('t1'))[0]).toMatchObject({
        desiredState: 'disabled',
        observedState: 'installed_disabled',
        controlVersion: 1
      });
    });

    it('does not accept an active database row without an activator', async () => {
      const store = await make();
      const owner = new PluginPlatformService(store, { activator: testActivator });
      const observer = new PluginPlatformService(store);
      const record = await seedTrustedPluginFixture(store, pkg());
      const { installation } = await owner.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'active-without-owner'
      });
      const active = await owner.enable('t1', installation.id, installation.controlVersion);
      await expect(
        observer.enable('t1', installation.id, active.controlVersion)
      ).rejects.toMatchObject({ code: 'plugin_activation_failed' });
    });

    it('blocks dependency cycles, missing dependencies and version conflicts', async () => {
      const service = new PluginPlatformService(await make());
      // Cycle: a→b→a
      const a = await service.registerPackage(
        pkg({
          packageKey: 'cycle-a',
          digest: DIGEST_A,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'cycle-b', version: '1.0.0' }]
        })
      );
      await service.registerPackage(
        pkg({
          packageKey: 'cycle-b',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'cycle-a', version: '1.0.0' }]
        })
      );
      await expect(
        service.install({
          tenantId: 't1',
          packageId: a.id,
          scopeKind: 'tenant',
          idempotencyKey: 'cycle-1'
        })
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_dependency_cycle'
      );

      // Missing: depends on a package nobody imported.
      const orphan = await service.registerPackage(
        pkg({
          packageKey: 'orphan',
          digest: DIGEST_C,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'ghost', version: '9.9.9' }]
        })
      );
      await expect(
        service.install({
          tenantId: 't1',
          packageId: orphan.id,
          scopeKind: 'tenant',
          idempotencyKey: 'missing-1'
        })
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_dependency_missing'
      );
      // A failed resolve leaves no half-install behind.
      expect(await service.listInstallations('t1')).toHaveLength(0);
    });

    it('resolves dependency chains and requires active deps in the same scope', async () => {
      const store = await make();
      const service = new PluginPlatformService(store, { activator: testActivator });
      const dep = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'base', digest: DIGEST_A })
      );
      const root = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'app',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
        })
      );
      // Install root first: resolution passes (catalog has base), but an
      // installation without an active owner cannot satisfy an execution dependency.
      const rootInstall = await service.install({
        tenantId: 't1',
        packageId: root.id,
        scopeKind: 'tenant',
        idempotencyKey: 'chain-root'
      });
      expect(rootInstall.installation.dependencyLock?.map((entry) => entry.packageId)).toEqual([
        dep.id,
        root.id
      ]);
      await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'base', version: '2.0.0', digest: DIGEST_C })
      );
      await expect(service.enable('t1', rootInstall.installation.id, 1)).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_dependency_missing'
      );
      const depInstall = await service.install({
        tenantId: 't1',
        packageId: dep.id,
        scopeKind: 'tenant',
        idempotencyKey: 'chain-dep'
      });
      await expect(service.enable('t1', rootInstall.installation.id, 1)).rejects.toMatchObject({
        code: 'plugin_dependency_missing'
      });
      await service.enable('t1', depInstall.installation.id, 1);
      const enabled = await service.enable('t1', rootInstall.installation.id, 1);
      expect(enabled.observedState).toBe('active');
      const liveDep = (await service.listInstallations('t1')).find(
        (candidate) => candidate.id === depInstall.installation.id
      )!;
      await expect(service.disable('t1', liveDep.id, liveDep.controlVersion)).rejects.toMatchObject(
        { code: 'plugin_dependency_conflict' }
      );
      await expect(
        service.uninstall('t1', liveDep.id, liveDep.controlVersion, 'remove dependency')
      ).rejects.toMatchObject({ code: 'plugin_dependency_conflict' });
      const stoppedRoot = await service.disable('t1', enabled.id, enabled.controlVersion);
      expect(stoppedRoot.observedState).toBe('installed_disabled');
      expect((await service.disable('t1', liveDep.id, liveDep.controlVersion)).observedState).toBe(
        'installed_disabled'
      );
    });

    it('keeps an active dependency mounted while its dependent is activating', async () => {
      const store = await make();
      let activationStarted!: () => void;
      let finishActivation!: () => void;
      const started = new Promise<void>((resolve) => {
        activationStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        finishActivation = resolve;
      });
      const service = new PluginPlatformService(store, {
        activator: {
          async activate(plugin) {
            if (plugin.packageKey === 'consumer') {
              activationStarted();
              await gate;
            }
            return { release: async () => {} };
          }
        }
      });
      const base = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'base', digest: DIGEST_A })
      );
      const consumer = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'consumer',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
        })
      );
      const baseInstall = await service.install({
        tenantId: 't1',
        packageId: base.id,
        scopeKind: 'tenant',
        idempotencyKey: 'inflight-base'
      });
      const consumerInstall = await service.install({
        tenantId: 't1',
        packageId: consumer.id,
        scopeKind: 'tenant',
        idempotencyKey: 'inflight-consumer'
      });
      const activeBase = await service.enable('t1', baseInstall.installation.id, 1);
      const enabling = service.enable('t1', consumerInstall.installation.id, 1);
      await started;
      expect(
        (await store.findInstallation('t1', consumerInstall.installation.id))?.observedState
      ).toBe('activating');
      await expect(
        service.disable('t1', activeBase.id, activeBase.controlVersion)
      ).rejects.toMatchObject({
        code: 'plugin_dependency_conflict'
      });
      finishActivation();
      const activeConsumer = await enabling;
      await service.disable('t1', activeConsumer.id, activeConsumer.controlVersion);
      expect(
        (await service.disable('t1', activeBase.id, activeBase.controlVersion)).observedState
      ).toBe('installed_disabled');
    });

    it('keeps a dependency mounted until its dependent confirms resource release', async () => {
      const store = await make();
      let releaseStarted!: () => void;
      let finishRelease!: () => void;
      const started = new Promise<void>((resolve) => {
        releaseStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        finishRelease = resolve;
      });
      const service = new PluginPlatformService(store, {
        activator: {
          async activate(plugin) {
            return {
              async release() {
                if (plugin.packageKey === 'consumer') {
                  releaseStarted();
                  await gate;
                }
              }
            };
          }
        }
      });
      const base = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'base', digest: DIGEST_A })
      );
      const consumer = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'consumer',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
        })
      );
      const baseInstall = await service.install({
        tenantId: 't1',
        packageId: base.id,
        scopeKind: 'tenant',
        idempotencyKey: 'drain-base'
      });
      const consumerInstall = await service.install({
        tenantId: 't1',
        packageId: consumer.id,
        scopeKind: 'tenant',
        idempotencyKey: 'drain-consumer'
      });
      const activeBase = await service.enable('t1', baseInstall.installation.id, 1);
      const activeConsumer = await service.enable('t1', consumerInstall.installation.id, 1);
      const releasing = service.disable('t1', activeConsumer.id, activeConsumer.controlVersion);
      await started;
      expect((await store.findInstallation('t1', activeConsumer.id))?.observedState).toBe(
        'releasing'
      );
      await expect(
        service.disable('t1', activeBase.id, activeBase.controlVersion)
      ).rejects.toMatchObject({
        code: 'plugin_dependency_conflict'
      });
      finishRelease();
      await releasing;
      expect(
        (await service.disable('t1', activeBase.id, activeBase.controlVersion)).observedState
      ).toBe('installed_disabled');
    });

    it('rechecks a pinned dependency when activation reservation follows a release', async () => {
      const store = await make();
      const service = new PluginPlatformService(store, { activator: testActivator });
      const base = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'base', digest: DIGEST_A })
      );
      const consumer = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'consumer',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
        })
      );
      const baseInstall = await service.install({
        tenantId: 't1',
        packageId: base.id,
        scopeKind: 'tenant',
        idempotencyKey: 'recheck-base'
      });
      const consumerInstall = await service.install({
        tenantId: 't1',
        packageId: consumer.id,
        scopeKind: 'tenant',
        idempotencyKey: 'recheck-consumer'
      });
      const activeBase = await service.enable('t1', baseInstall.installation.id, 1);
      const reserve = store.reserveEnable.bind(store);
      let reservationReached!: () => void;
      let continueReservation!: () => void;
      const reached = new Promise<void>((resolve) => {
        reservationReached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        continueReservation = resolve;
      });
      store.reserveEnable = async (tenantId, id, version, updatedAt) => {
        if (id === consumerInstall.installation.id) {
          reservationReached();
          await gate;
        }
        return reserve(tenantId, id, version, updatedAt);
      };
      const enabling = service.enable('t1', consumerInstall.installation.id, 1);
      await reached;
      await service.disable('t1', activeBase.id, activeBase.controlVersion);
      continueReservation();
      await expect(enabling).rejects.toMatchObject({ code: 'plugin_dependency_missing' });
      expect(
        (await store.findInstallation('t1', consumerInstall.installation.id))?.observedState
      ).toBe('installed_disabled');
    });

    it('does not borrow a dependency from another workspace', async () => {
      const store = await make();
      const service = new PluginPlatformService(store, { activator: testActivator });
      const dep = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'shared', digest: DIGEST_A })
      );
      const root = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'consumer',
          digest: DIGEST_B,
          dependencies: [{ sourceNamespace: 'community', packageKey: 'shared', version: '1.0.0' }]
        })
      );
      const depInstall = await service.install({
        tenantId: 't1',
        packageId: dep.id,
        scopeKind: 'workspace',
        scopeId: 'workspace-a',
        idempotencyKey: 'workspace-dep'
      });
      await service.enable(
        't1',
        depInstall.installation.id,
        depInstall.installation.controlVersion
      );
      const rootInstall = await service.install({
        tenantId: 't1',
        packageId: root.id,
        scopeKind: 'workspace',
        scopeId: 'workspace-b',
        idempotencyKey: 'workspace-root'
      });
      await expect(
        service.enable('t1', rootInstall.installation.id, rootInstall.installation.controlVersion)
      ).rejects.toMatchObject({ code: 'plugin_dependency_missing' });
    });

    it('reassembles active installations in pinned dependency order after restart', async () => {
      const store = await make();
      const before = new PluginPlatformService(store, { activator: testActivator });
      const dep = await seedTrustedPluginFixture(
        store,
        pkg({ packageKey: 'restart-base', digest: DIGEST_A })
      );
      const root = await seedTrustedPluginFixture(
        store,
        pkg({
          packageKey: 'restart-root',
          digest: DIGEST_B,
          dependencies: [
            { sourceNamespace: 'community', packageKey: 'restart-base', version: '1.0.0' }
          ]
        })
      );
      const depInstall = await before.install({
        tenantId: 't1',
        packageId: dep.id,
        scopeKind: 'tenant',
        idempotencyKey: 'restart-base-install'
      });
      const rootInstall = await before.install({
        tenantId: 't1',
        packageId: root.id,
        scopeKind: 'tenant',
        idempotencyKey: 'restart-root-install'
      });
      await before.enable('t1', depInstall.installation.id, depInstall.installation.controlVersion);
      await before.enable(
        't1',
        rootInstall.installation.id,
        rootInstall.installation.controlVersion
      );
      await before.close();
      const after = new PluginPlatformService(store, { activator: testActivator });
      await after.resumeActive('t1', depInstall.installation.id);
      await after.resumeActive('t1', rootInstall.installation.id);
      expect(after.isOwnedActive(depInstall.installation.id)).toBe(true);
      expect(after.isOwnedActive(rootInstall.installation.id)).toBe(true);
      await after.close();
    });

    it('uninstall tombstones (never deletes) and frees the key for reinstall', async () => {
      const store = await make();
      const service = new PluginPlatformService(store, { activator: testActivator });
      const record = await seedTrustedPluginFixture(store, pkg());
      const { installation } = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'rm-1'
      });
      const active = await service.enable('t1', installation.id, 1);
      const tombstoned = await service.uninstall(
        't1',
        installation.id,
        active.controlVersion,
        'operator request'
      );
      expect(tombstoned.observedState).toBe('tombstoned');
      expect(tombstoned.revokeReason).toBe('operator request');
      expect(tombstoned.revokedAt).not.toBeNull();
      // Idempotent: a second uninstall returns the tombstone.
      const again = await service.uninstall(
        't1',
        installation.id,
        tombstoned.controlVersion,
        'duplicate'
      );
      expect(again.observedState).toBe('tombstoned');
      // The row survives (audit), and the same package key can be reinstalled.
      expect(await service.listInstallations('t1')).toHaveLength(1);
      await expect(
        service.enable('t1', installation.id, tombstoned.controlVersion)
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_invalid_state'
      );
      const reinstall = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'rm-2'
      });
      expect(reinstall.installation.id).not.toBe(installation.id);
    });

    it('keeps every operation inside its tenant', async () => {
      const service = new PluginPlatformService(await make());
      const record = await service.registerPackage(pkg());
      const { installation } = await service.install({
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant',
        idempotencyKey: 'iso-1'
      });
      await expect(service.enable('t2', installation.id, 1)).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_not_found'
      );
      await expect(
        service.install({
          tenantId: 't2',
          packageId: record.id, // t1's package id is invisible to t2
          scopeKind: 'tenant',
          idempotencyKey: 'iso-2'
        })
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_not_found'
      );
      // The same idempotency key in another tenant is a separate namespace.
      const other = await service.registerPackage(pkg({ tenantId: 't2', digest: DIGEST_B }));
      const t2Install = await service.install({
        tenantId: 't2',
        packageId: other.id,
        scopeKind: 'tenant',
        idempotencyKey: 'iso-1'
      });
      expect(t2Install.replayed).toBe(false);
    });
  });
}

describe('archive entry validation', () => {
  it('accepts clean relative paths and rejects traversal/absolute/backslash/NUL/case-dupes', () => {
    expect(() =>
      validateArchiveEntries(['release.json', 'dist/index.js', 'assets/logo.png'])
    ).not.toThrow();
    for (const bad of [
      '../escape',
      'a/../../b',
      '/absolute/path',
      'C:/windows',
      'back\\slash',
      'nul\0byte',
      'double//slash',
      'trailing/dot/..'
    ]) {
      expect(() => validateArchiveEntries(['ok.txt', bad]), bad).toThrow(PluginPlatformError);
    }
    expect(() => validateArchiveEntries(['Dist/Index.js', 'dist/index.js'])).toThrow(
      PluginPlatformError
    );
    expect(() => validateArchiveEntries(['same.txt', 'same.txt'])).not.toThrow();
  });
});

platformContract('in-memory', async () => new InMemoryPluginPlatformStore());

/**
 * Batch 3: activation assembly discipline (fake activator over the in-memory
 * store). The service must confirm real acquire/release: activation failure
 * rolls the row to 'failed', release failure keeps resources honestly held.
 */
describe('activation assembly discipline', () => {
  function fakeActivator(behavior: { failActivate?: boolean; failRelease?: boolean } = {}): {
    activator: PluginActivator;
    state: { active: number; released: number };
  } {
    const state = { active: 0, released: 0 };
    return {
      state,
      activator: {
        async activate() {
          if (behavior.failActivate) throw new Error('assembly exploded');
          state.active += 1;
          return {
            async release() {
              if (behavior.failRelease) throw new Error('release exploded');
              state.released += 1;
            }
          };
        }
      }
    };
  }

  async function installedTrusted(activator: PluginActivator): Promise<{
    service: PluginPlatformService;
    store: InMemoryPluginPlatformStore;
    installationId: string;
  }> {
    const store = new InMemoryPluginPlatformStore();
    const service = new PluginPlatformService(store, { activator });
    const record = await seedTrustedPluginFixture(store, pkg());
    const { installation } = await service.install({
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant',
      idempotencyKey: `act-${record.id}`
    });
    return { service, store, installationId: installation.id };
  }

  it('enable assembles through the activator; disable releases before disabling', async () => {
    const { activator, state } = fakeActivator();
    const { service, installationId } = await installedTrusted(activator);
    const enabled = await service.enable('t1', installationId, 1);
    expect(enabled.observedState).toBe('active');
    expect(state).toEqual({ active: 1, released: 0 });
    const disabled = await service.disable('t1', installationId, enabled.controlVersion);
    expect(disabled.observedState).toBe('installed_disabled');
    expect(state).toEqual({ active: 1, released: 1 });
  });

  it('drains dependents before dependencies and retains the chain after a failed release', async () => {
    const released: string[] = [];
    let refuseDependentRelease = true;
    const store = new InMemoryPluginPlatformStore();
    const service = new PluginPlatformService(store, {
      activator: {
        async activate(plugin) {
          return {
            async release() {
              if (plugin.packageKey === 'dependent' && refuseDependentRelease)
                throw new Error('dependent is still in use');
              released.push(plugin.packageKey);
            }
          };
        }
      }
    });
    const base = await seedTrustedPluginFixture(
      store,
      pkg({ packageKey: 'base', digest: DIGEST_A })
    );
    const dependent = await seedTrustedPluginFixture(
      store,
      pkg({
        packageKey: 'dependent',
        digest: DIGEST_B,
        dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
      })
    );
    const baseInstall = await service.install({
      tenantId: 't1',
      packageId: base.id,
      scopeKind: 'tenant',
      idempotencyKey: 'close-base'
    });
    const dependentInstall = await service.install({
      tenantId: 't1',
      packageId: dependent.id,
      scopeKind: 'tenant',
      idempotencyKey: 'close-dependent'
    });
    await service.enable('t1', baseInstall.installation.id, 1);
    await service.enable('t1', dependentInstall.installation.id, 1);

    await expect(service.close()).rejects.toThrow('Plugin scopes were not fully released');
    expect(released).toEqual([]);
    expect(service.isOwnedActive(baseInstall.installation.id)).toBe(true);
    expect(service.isOwnedActive(dependentInstall.installation.id)).toBe(true);

    refuseDependentRelease = false;
    await service.close();
    expect(released).toEqual(['dependent', 'base']);
  });

  it('stops activation admission and drains an activation already accepted before close', async () => {
    let activationStarted!: () => void;
    let finishActivation!: () => void;
    const started = new Promise<void>((resolve) => {
      activationStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishActivation = resolve;
    });
    let releases = 0;
    const { service, installationId } = await installedTrusted({
      async activate() {
        activationStarted();
        await gate;
        return {
          async release() {
            releases += 1;
          }
        };
      }
    });
    const enabling = service.enable('t1', installationId, 1);
    await started;
    const closing = service.close();
    expect(service.close()).toBe(closing);
    await expect(service.enable('t1', installationId, 2)).rejects.toMatchObject({
      code: 'plugin_invalid_state'
    });
    expect(releases).toBe(0);
    finishActivation();
    expect((await enabling).observedState).toBe('active');
    await closing;
    expect(releases).toBe(1);
    expect(service.isOwnedActive(installationId)).toBe(false);
  });

  it('activation failure marks the row failed with a sanitized reason; retry works', async () => {
    const behavior = { failActivate: true };
    const { activator, state } = fakeActivator(behavior);
    const { service, installationId } = await installedTrusted(activator);
    await expect(service.enable('t1', installationId, 1)).rejects.toSatisfy(
      (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_activation_failed'
    );
    const [row] = await service.listInstallations('t1');
    expect(row?.observedState).toBe('failed');
    expect(row?.lastError).toBe('Error'); // category only, never the message
    expect(state.active).toBe(0);
    behavior.failActivate = false;
    const retried = await service.enable('t1', installationId, row!.controlVersion);
    expect(retried.observedState).toBe('active');
    expect(state.active).toBe(1);
  });

  it('never exposes an active row while activation is still pending', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { service, installationId } = await installedTrusted({
      async activate() {
        await gate;
        return { release: async () => {} };
      }
    });
    const pending = service.enable('t1', installationId, 1);
    while ((await service.listInstallations('t1'))[0]?.observedState !== 'activating')
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    const [inProgress] = await service.listInstallations('t1');
    expect(inProgress?.desiredState).toBe('enabled');
    expect(inProgress?.observedState).toBe('activating');
    await expect(
      service.disable('t1', installationId, inProgress!.controlVersion)
    ).rejects.toMatchObject({
      code: 'plugin_invalid_state'
    });
    finish();
    expect((await pending).observedState).toBe('active');
  });

  it('keeps a release visible until its resource owner confirms cleanup', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { service, installationId } = await installedTrusted({
      async activate() {
        return { release: () => gate };
      }
    });
    const enabled = await service.enable('t1', installationId, 1);
    const pending = service.disable('t1', installationId, enabled.controlVersion);
    while ((await service.listInstallations('t1'))[0]?.observedState !== 'releasing')
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    const [inProgress] = await service.listInstallations('t1');
    expect(inProgress?.observedState).toBe('releasing');
    await expect(
      service.enable('t1', installationId, inProgress!.controlVersion)
    ).rejects.toMatchObject({
      code: 'plugin_invalid_state'
    });
    const closing = service.close();
    expect(service.isOwnedActive(installationId)).toBe(true);
    finish();
    expect((await pending).observedState).toBe('installed_disabled');
    await closing;
    expect(service.isOwnedActive(installationId)).toBe(false);
  });

  it('release failure keeps the installation honestly active (never a phantom disable)', async () => {
    const { activator, state } = fakeActivator({ failRelease: true });
    const { service, store, installationId } = await installedTrusted(activator);
    const enabled = await service.enable('t1', installationId, 1);
    await expect(service.disable('t1', installationId, enabled.controlVersion)).rejects.toSatisfy(
      (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_release_failed'
    );
    const [row] = await service.listInstallations('t1');
    expect(row?.observedState).toBe('failed');
    expect(row?.desiredState).toBe('enabled'); // still holding resources
    expect(state.released).toBe(0);
    expect(row?.lastError).toBe('release_error');
    await expect(service.enable('t1', installationId, row!.controlVersion)).rejects.toMatchObject({
      code: 'plugin_invalid_state'
    });
    const otherProcess = new PluginPlatformService(store, { activator });
    await expect(
      otherProcess.disable('t1', installationId, row!.controlVersion)
    ).rejects.toMatchObject({ code: 'plugin_release_failed' });
    await expect(
      otherProcess.uninstall('t1', installationId, row!.controlVersion, 'remove')
    ).rejects.toMatchObject({ code: 'plugin_release_failed' });
    // Uninstall is likewise blocked while resources leak.
    await expect(
      service.uninstall('t1', installationId, row!.controlVersion, 'cleanup')
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof PluginPlatformError && e.code === 'plugin_release_failed'
    );
  });

  it('uninstall releases the assembly before tombstoning', async () => {
    const { activator, state } = fakeActivator();
    const { service, installationId } = await installedTrusted(activator);
    const enabled = await service.enable('t1', installationId, 1);
    const tombstoned = await service.uninstall(
      't1',
      installationId,
      enabled.controlVersion,
      'done'
    );
    expect(tombstoned.observedState).toBe('tombstoned');
    expect(state).toEqual({ active: 1, released: 1 });
  });

  it('marks a previously active installation failed when its host peer drifts on restart', async () => {
    const store = new InMemoryPluginPlatformStore();
    const { activator } = fakeActivator();
    const original = new PluginPlatformService(store, {
      activator,
      hostVersions: { cordis: '4.0.0-rc.10' }
    });
    const record = await seedTrustedPluginFixture(
      store,
      pkg({ manifest: { peerDependencies: { cordis: '^4.0.0-rc.10' } } })
    );
    const { installation } = await original.install({
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant',
      idempotencyKey: 'restart-peer'
    });
    await original.enable('t1', installation.id, installation.controlVersion);
    await original.close();
    const restarted = new PluginPlatformService(store, {
      activator,
      hostVersions: { cordis: '5.0.0' }
    });
    await expect(restarted.resumeActive('t1', installation.id)).rejects.toMatchObject({
      code: 'plugin_peer_conflict'
    });
    expect((await restarted.listInstallations('t1'))[0]?.observedState).toBe('failed');
  });

  it('releases a reassembled scope when its persisted state changes during activation', async () => {
    const store = new InMemoryPluginPlatformStore();
    const { activator } = fakeActivator();
    const original = new PluginPlatformService(store, { activator });
    const record = await seedTrustedPluginFixture(store, pkg());
    const { installation } = await original.install({
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant',
      idempotencyKey: 'restart-race'
    });
    const active = await original.enable('t1', installation.id, installation.controlVersion);
    await original.close();

    let activationStarted!: () => void;
    let finishActivation!: () => void;
    const started = new Promise<void>((resolve) => {
      activationStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishActivation = resolve;
    });
    let released = 0;
    const restarted = new PluginPlatformService(store, {
      activator: {
        async activate() {
          activationStarted();
          await gate;
          return {
            async release() {
              released += 1;
            }
          };
        }
      }
    });
    const resuming = restarted.resumeActive('t1', installation.id);
    await started;
    expect(
      await store.updateInstallation('t1', installation.id, active.controlVersion, {
        desiredState: 'disabled',
        observedState: 'installed_disabled',
        updatedAt: new Date().toISOString()
      })
    ).toBe(true);
    finishActivation();
    await expect(resuming).rejects.toMatchObject({ code: 'plugin_control_version_conflict' });
    expect(released).toBe(1);
    expect(restarted.isOwnedActive(installation.id)).toBe(false);
    expect((await store.findInstallation('t1', installation.id))?.observedState).toBe(
      'installed_disabled'
    );
  });

  it('retains a reassembled owner when releasing a stale scope fails', async () => {
    const store = new InMemoryPluginPlatformStore();
    const { activator } = fakeActivator();
    const original = new PluginPlatformService(store, { activator });
    const record = await seedTrustedPluginFixture(store, pkg());
    const { installation } = await original.install({
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant',
      idempotencyKey: 'restart-release-failure'
    });
    const active = await original.enable('t1', installation.id, installation.controlVersion);
    await original.close();

    let activationStarted!: () => void;
    let finishActivation!: () => void;
    const started = new Promise<void>((resolve) => {
      activationStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishActivation = resolve;
    });
    let failRelease = true;
    let releases = 0;
    const restarted = new PluginPlatformService(store, {
      activator: {
        async activate() {
          activationStarted();
          await gate;
          return {
            async release() {
              if (failRelease) throw new Error('owner still active');
              releases += 1;
            }
          };
        }
      }
    });
    const resuming = restarted.resumeActive('t1', installation.id);
    await started;
    expect(
      await store.updateInstallation('t1', installation.id, active.controlVersion, {
        desiredState: 'disabled',
        observedState: 'installed_disabled',
        updatedAt: new Date().toISOString()
      })
    ).toBe(true);
    finishActivation();
    await expect(resuming).rejects.toMatchObject({ code: 'plugin_release_failed' });
    expect(restarted.isOwnedActive(installation.id)).toBe(true);
    expect((await store.findInstallation('t1', installation.id))?.observedState).toBe('failed');
    failRelease = false;
    await restarted.close();
    expect(releases).toBe(1);
    expect(restarted.isOwnedActive(installation.id)).toBe(false);
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  let pool: Pool | null = null;
  const schema = `plugin_platform_${randomUUID().replaceAll('-', '')}`;
  afterAll(async () => {
    if (!pool) return;
    await dropTestSchema(pool, schema);
    await pool.end();
  });
  const reset = async (): Promise<void> => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    if (!pool) {
      pool = createPool({ ...config.database, schema }, () => {});
      await migrateTestSchema(pool, schema);
    }
    await pool.query('TRUNCATE plugin_installations, plugin_packages CASCADE');
  };
  platformContract('PostgreSQL', async () => {
    await reset();
    return pgPluginPlatformStore(pool!);
  });
  it('serializes concurrent installs of one plugin key across service instances', async () => {
    await reset();
    const store = pgPluginPlatformStore(pool!);
    const first = new PluginPlatformService(store);
    const second = new PluginPlatformService(store);
    const record = await first.registerPackage(pkg());
    const newer = await second.registerPackage(pkg({ version: '2.0.0', digest: DIGEST_B }));
    const list = store.listInstallations.bind(store);
    let readers = 0;
    let releaseReaders!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReaders = resolve;
    });
    store.listInstallations = async (tenantId) => {
      const rows = await list(tenantId);
      readers += 1;
      if (readers === 2) releaseReaders();
      await bothRead;
      return rows;
    };
    const inputs = [
      {
        tenantId: 't1',
        packageId: record.id,
        scopeKind: 'tenant' as const,
        idempotencyKey: 'parallel-a'
      },
      {
        tenantId: 't1',
        packageId: newer.id,
        scopeKind: 'tenant' as const,
        idempotencyKey: 'parallel-b'
      }
    ];
    const results = await Promise.allSettled([
      first.install(inputs[0]!),
      second.install(inputs[1]!)
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'plugin_conflict' }
    });
    expect((await list('t1')).filter((row) => row.observedState !== 'tombstoned')).toHaveLength(1);
  });

  it('replays a concurrent install with the same idempotency key', async () => {
    await reset();
    const store = pgPluginPlatformStore(pool!);
    const first = new PluginPlatformService(store);
    const second = new PluginPlatformService(store);
    const record = await first.registerPackage(pkg());
    const list = store.listInstallations.bind(store);
    let readers = 0;
    let releaseReaders!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReaders = resolve;
    });
    store.listInstallations = async (tenantId) => {
      const rows = await list(tenantId);
      readers += 1;
      if (readers === 2) releaseReaders();
      await bothRead;
      return rows;
    };
    const input = {
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant' as const,
      idempotencyKey: 'parallel-replay'
    };
    const [one, two] = await Promise.all([first.install(input), second.install(input)]);
    expect(one.installation.id).toBe(two.installation.id);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(await list('t1')).toHaveLength(1);
  });
  it('serializes enable and release reservations through separate PostgreSQL stores', async () => {
    await reset();
    const ownerStore = pgPluginPlatformStore(pool!);
    const otherStore = pgPluginPlatformStore(pool!);
    const service = new PluginPlatformService(ownerStore, { activator: testActivator });
    const base = await seedTrustedPluginFixture(
      ownerStore,
      pkg({ packageKey: 'base', digest: DIGEST_A })
    );
    const consumer = await seedTrustedPluginFixture(
      ownerStore,
      pkg({
        packageKey: 'consumer',
        digest: DIGEST_B,
        dependencies: [{ sourceNamespace: 'community', packageKey: 'base', version: '1.0.0' }]
      })
    );
    const baseInstall = await service.install({
      tenantId: 't1',
      packageId: base.id,
      scopeKind: 'tenant',
      idempotencyKey: 'race-base'
    });
    const consumerInstall = await service.install({
      tenantId: 't1',
      packageId: consumer.id,
      scopeKind: 'tenant',
      idempotencyKey: 'race-consumer'
    });
    const activeBase = await service.enable('t1', baseInstall.installation.id, 1);
    const now = new Date().toISOString();
    const outcomes = await Promise.allSettled([
      ownerStore.reserveRelease('t1', activeBase.id, activeBase.controlVersion, now),
      otherStore.reserveEnable('t1', consumerInstall.installation.id, 1, now)
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === 'rejected')).toMatchObject({
      reason: { code: expect.stringMatching(/^plugin_dependency_/) }
    });
    const currentBase = await ownerStore.findInstallation('t1', activeBase.id);
    const currentConsumer = await ownerStore.findInstallation(
      't1',
      consumerInstall.installation.id
    );
    expect(
      (currentBase?.observedState === 'releasing' &&
        currentConsumer?.observedState === 'installed_disabled') ||
        (currentBase?.observedState === 'active' && currentConsumer?.observedState === 'activating')
    ).toBe(true);
    await service.close();
  });
  it('keeps the persisted dependency lock immutable', async () => {
    await reset();
    const service = new PluginPlatformService(pgPluginPlatformStore(pool!));
    const record = await service.registerPackage(pkg());
    const { installation } = await service.install({
      tenantId: 't1',
      packageId: record.id,
      scopeKind: 'tenant',
      idempotencyKey: 'immutable-dependency-lock'
    });
    await expect(
      pool!.query('UPDATE plugin_installations SET dependency_lock = $1::jsonb WHERE id = $2', [
        '[]',
        installation.id
      ])
    ).rejects.toThrow('dependency lock is immutable');
  });
}
