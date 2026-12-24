import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FeishuCalendarInstallationHost,
  feishuAppDescription,
  feishuInstalledDescriptions
} from '@keeco/plugins/composition/bindings/calendar.installation';
import {
  openComposition,
  pluginResourceRegistration,
  sqliteOwnerRegistration
} from '@keeco/plugins/composition';
import {
  AppStoreError,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import type {
  AppStoreInstallation,
  AppStoreInstallationRevision,
  AppStoreOwner,
  AppStorePlan,
  AppStorePreparationTarget
} from '@keeco/contracts';

const OWNER: AppStoreOwner = { kind: 'local-owner', id: 'owner-1' };
const TARGET: AppStorePreparationTarget = {
  kind: 'local-device',
  host: 'desktop',
  hostId: 'device-1'
};

describe('FeishuCalendarInstallationHost idle polling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips idle scope/revision/claim lookups, probes active binding, settles to 5s, and skips foreign installations', async () => {
    vi.useFakeTimers();
    const feishuDesc = feishuAppDescription();

    const feishuInstall: AppStoreInstallation = {
      id: 'inst-feishu-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-feishu-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-feishu-1',
      effectiveRevisionId: 'rev-feishu-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const foreignInstall: AppStoreInstallation = {
      ...feishuInstall,
      id: 'inst-other-1',
      itemId: 'item-skill-1',
      operationId: 'op-other-1',
      effectiveRevisionId: 'rev-other-1'
    };

    const revision: AppStoreInstallationRevision = {
      id: 'rev-feishu-1',
      installationId: feishuInstall.id,
      planId: 'plan-feishu-1',
      evidence: {
        kind: 'cordis',
        reference: 'keeco-feishu-application/inc-1',
        preparation: {
          owner: OWNER,
          target: TARGET,
          operationId: 'op-feishu-1',
          installationId: feishuInstall.id,
          attempt: 1,
          controlRevision: 1,
          planId: 'plan-feishu-1',
          bindings: [
            { itemId: 'item-feishu-1', versionId: 'ver-f-1', artifactDigest: 'sha256:feishu' }
          ],
          implementations: [
            {
              entryId: 'keeco-feishu-application-release',
              name: '@keeco/plugins/feishu',
              version: '2.0.0',
              abi: 'keeco-feishu-application-v1',
              incarnation: 'inc-1'
            }
          ]
        }
      },
      createdAt: '2026-11-24T00:00:00.000Z'
    };

    const list = vi.fn(async () => [feishuInstall, foreignInstall]);
    const getRevision = vi.fn(async () => revision);
    const claimPreparation = vi.fn(async () => null);
    const allDescs = feishuInstalledDescriptions();
    const getVersion = vi.fn(async () => ({ revokedAt: null }));
    const findSource = vi.fn(
      async (_owner: AppStoreOwner, _id: string, sourceKey: string, rev: string) => {
        const matched = allDescs.find((d) => d.sourceKey === sourceKey && d.revision === rev);
        if (!matched) return null;
        const isCurrent = matched.revision === feishuDesc.revision;
        const itemId = isCurrent ? 'item-feishu-1' : `item-${matched.revision}`;
        const versionId = isCurrent ? 'ver-f-1' : `ver-${matched.revision}`;
        return {
          item: { id: itemId },
          source: { itemId, versionId, ...matched }
        };
      }
    );
    const probe = vi.fn(async () => ({
      incarnation: 'inc-1',
      version: '2.0.0',
      entryId: 'keeco-feishu-application-release'
    }));

    const host = new FeishuCalendarInstallationHost(
      { findSource, getVersion } as unknown as AppStoreCatalog,
      { list, getRevision, claimPreparation } as unknown as AppStoreInstallations,
      {
        owner: OWNER,
        target: TARGET,
        probe,
        credential: async () => undefined,
        prepare: async () => undefined,
        cleanup: async () => undefined
      }
    );

    try {
      host.start();
      await vi.advanceTimersByTimeAsync(50);
      expect(list).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(findSource).toHaveBeenCalledTimes(allDescs.length);
      expect(getRevision).toHaveBeenCalledTimes(1);
      expect(claimPreparation).not.toHaveBeenCalled();

      // Foreign installation gets fingerprinted on tick 1; ticks 2 and 3 skip scope/getRevision while still probing active binding.
      await vi.advanceTimersByTimeAsync(300);
      expect(list).toHaveBeenCalledTimes(3);
      expect(probe).toHaveBeenCalledTimes(3);
      expect(findSource).toHaveBeenCalledTimes(allDescs.length);
      expect(getRevision).toHaveBeenCalledTimes(1);
      expect(claimPreparation).not.toHaveBeenCalled();

      // Three idle ticks trigger the 5s backoff window.
      await vi.advanceTimersByTimeAsync(4900);
      expect(list).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(150);
      expect(list).toHaveBeenCalledTimes(4);
      expect(probe).toHaveBeenCalledTimes(4);

      // requireSupported wakes the poller immediately without waiting another 5s.
      const beforeWake = list.mock.calls.length;
      await host.requireSupported(
        OWNER,
        { itemId: 'item-feishu-1', versionId: 'ver-f-1', host: 'desktop' },
        TARGET
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(list.mock.calls.length).toBeGreaterThan(beforeWake);

      // Re-settle to 5s slow idle, then verify in-flight validatePlan()/requireSupported() schedules 100ms wake.
      await vi.advanceTimersByTimeAsync(750);
      let releaseList: (() => void) | undefined;
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseList = () => resolve([feishuInstall, foreignInstall]);
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(releaseList).toBeDefined();
      const plan: AppStorePlan = {
        id: 'plan-feishu-1',
        owner: OWNER,
        target: TARGET,
        installationId: feishuInstall.id,
        expectedRevision: 1,
        requiresPublishedHead: false,
        itemId: 'item-feishu-1',
        versionId: 'ver-f-1',
        host: 'desktop',
        versionPolicy: 'follow-installed',
        configuration: [],
        digest: 'sha256:plan-feishu-1',
        graph: [
          {
            itemId: 'item-feishu-1',
            versionId: 'ver-f-1',
            artifactDigest: 'sha256:feishu',
            settings: { credential: { secretRef: 'sec-1' } },
            manifest: {
              schemaVersion: 1,
              hosts: ['desktop'],
              capabilities: [],
              permissions: []
            }
          }
        ],
        createdAt: '2026-11-24T00:00:00.000Z',
        expiresAt: '2026-11-24T01:00:00.000Z'
      };
      await host.validatePlan(plan);
      releaseList!();
      await vi.advanceTimersByTimeAsync(10);
      const callsAfterInFlight = list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(150);
      expect(list.mock.calls.length).toBeGreaterThan(callsAfterInFlight);
    } finally {
      await host.dispose();
    }
  });

  it('recovers from in-process rebind on idle pollTick(), avoids self-wake loops on credential failure, and skips probes when empty', async () => {
    vi.useFakeTimers();
    const feishuDesc = feishuAppDescription();
    const allDescs = feishuInstalledDescriptions();
    let incarnation = 'inc-1';
    let allowCredential = false;
    let rows: AppStoreInstallation[] = [];

    const feishuInstall: AppStoreInstallation = {
      id: 'inst-feishu-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-feishu-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-feishu-1',
      effectiveRevisionId: 'rev-feishu-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const revision: AppStoreInstallationRevision = {
      id: 'rev-feishu-1',
      installationId: feishuInstall.id,
      planId: 'plan-feishu-1',
      evidence: {
        kind: 'cordis',
        reference: 'keeco-feishu-application/inc-1',
        preparation: {
          owner: OWNER,
          target: TARGET,
          operationId: 'op-feishu-1',
          installationId: feishuInstall.id,
          attempt: 1,
          controlRevision: 1,
          planId: 'plan-feishu-1',
          bindings: [
            { itemId: 'item-feishu-1', versionId: 'ver-f-1', artifactDigest: 'sha256:feishu' }
          ],
          implementations: [
            {
              entryId: 'keeco-feishu-application-release',
              name: '@keeco/plugins/feishu',
              version: '2.0.0',
              abi: 'keeco-feishu-application-v1',
              incarnation: 'inc-1'
            }
          ]
        }
      },
      createdAt: '2026-11-24T00:00:00.000Z'
    };
    const plan: AppStorePlan = {
      id: 'plan-feishu-1',
      owner: OWNER,
      target: TARGET,
      installationId: feishuInstall.id,
      expectedRevision: 1,
      requiresPublishedHead: false,
      itemId: 'item-feishu-1',
      versionId: 'ver-f-1',
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: [],
      digest: 'sha256:plan-feishu-1',
      graph: [
        {
          itemId: 'item-feishu-1',
          versionId: 'ver-f-1',
          artifactDigest: 'sha256:feishu',
          settings: { credential: { secretRef: 'sec-1' } },
          manifest: {
            schemaVersion: 1,
            hosts: ['desktop'],
            capabilities: [],
            permissions: []
          }
        }
      ],
      createdAt: '2026-11-24T00:00:00.000Z',
      expiresAt: '2026-11-24T01:00:00.000Z'
    };

    const probe = vi.fn(async () => ({
      incarnation,
      version: '2.0.0',
      entryId: 'keeco-feishu-application-release'
    }));
    const list = vi.fn(async () => rows);
    const control = vi.fn(async () => feishuInstall);
    const claimPreparation = vi.fn(async () => null);
    const credential = vi.fn(async () => {
      if (!allowCredential) throw new AppStoreError('app_store_admission_denied');
      return {
        providerAppId: 'app-1',
        externalAccountId: 'ext-1',
        tenantKey: 'tenant-1',
        identityKind: 'user' as const
      };
    });

    const host = new FeishuCalendarInstallationHost(
      {
        findSource: vi.fn(async (_o, _id, sourceKey, rev) => {
          const matched = allDescs.find((d) => d.sourceKey === sourceKey && d.revision === rev);
          if (!matched) return null;
          const isCurrent = matched.revision === feishuDesc.revision;
          const itemId = isCurrent ? 'item-feishu-1' : `item-${matched.revision}`;
          const versionId = isCurrent ? 'ver-f-1' : `ver-${matched.revision}`;
          return { item: { id: itemId }, source: { itemId, versionId, ...matched } };
        }),
        getVersion: vi.fn(async () => ({ revokedAt: null }))
      } as unknown as AppStoreCatalog,
      {
        list,
        getRevision: vi.fn(async () => revision),
        getPlan: vi.fn(async () => plan),
        control,
        claimPreparation
      } as unknown as AppStoreInstallations,
      {
        owner: OWNER,
        target: TARGET,
        probe,
        credential,
        prepare: async () => undefined,
        cleanup: async () => undefined
      }
    );

    try {
      host.start();
      // Empty installation list skips probe() completely while settling to 5s.
      await vi.advanceTimersByTimeAsync(350);
      expect(list).toHaveBeenCalledTimes(3);
      expect(probe).not.toHaveBeenCalled();

      // Introduce an active Feishu installation, wake once to populate cache at inc-1.
      rows = [feishuInstall];
      await host.tick();
      expect(probe).toHaveBeenCalledTimes(1);

      // Rebind in-process to inc-2 while idle; credential failure must not trap poller at 100ms.
      incarnation = 'inc-2';
      await vi.advanceTimersByTimeAsync(5000);
      expect(credential).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      // Without self-waking, the poller waits a full 5s rather than spinning every 100ms.
      await vi.advanceTimersByTimeAsync(4800);
      expect(credential).toHaveBeenCalledTimes(1);

      // Restore credentials; next idle pollTick() recovers without requiring tick().
      allowCredential = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(control).toHaveBeenCalledWith(
        OWNER,
        feishuInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `feishu-host-recover:inc-2:${feishuInstall.id}:rev-feishu-1`
        })
      );
      expect(claimPreparation).toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('skips foreign caching while catalog is partial and upgrades tick() over in-flight pollTick()', async () => {
    vi.useFakeTimers();
    const feishuDesc = feishuAppDescription();
    const allDescs = feishuInstalledDescriptions();
    let catalogSynced = false;
    let incarnation = 'inc-1';

    const feishuInstall: AppStoreInstallation = {
      id: 'inst-feishu-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-feishu-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-feishu-1',
      effectiveRevisionId: 'rev-feishu-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const revision: AppStoreInstallationRevision = {
      id: 'rev-feishu-1',
      installationId: feishuInstall.id,
      planId: 'plan-feishu-1',
      evidence: {
        kind: 'cordis',
        reference: 'keeco-feishu-application/inc-1',
        preparation: {
          owner: OWNER,
          target: TARGET,
          operationId: 'op-feishu-1',
          installationId: feishuInstall.id,
          attempt: 1,
          controlRevision: 1,
          planId: 'plan-feishu-1',
          bindings: [
            { itemId: 'item-feishu-1', versionId: 'ver-f-1', artifactDigest: 'sha256:feishu' }
          ],
          implementations: [
            {
              entryId: 'keeco-feishu-application-release',
              name: '@keeco/plugins/feishu',
              version: '2.0.0',
              abi: 'keeco-feishu-application-v1',
              incarnation: 'inc-1'
            }
          ]
        }
      },
      createdAt: '2026-11-24T00:00:00.000Z'
    };

    const plan: AppStorePlan = {
      id: 'plan-feishu-1',
      owner: OWNER,
      target: TARGET,
      installationId: feishuInstall.id,
      expectedRevision: 1,
      requiresPublishedHead: false,
      itemId: 'item-feishu-1',
      versionId: 'ver-f-1',
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: [],
      digest: 'sha256:plan-feishu-1',
      graph: [
        {
          itemId: 'item-feishu-1',
          versionId: 'ver-f-1',
          artifactDigest: 'sha256:feishu',
          settings: { credential: { secretRef: 'sec-1' } },
          manifest: {
            schemaVersion: 1,
            hosts: ['desktop'],
            capabilities: [],
            permissions: []
          }
        }
      ],
      createdAt: '2026-11-24T00:00:00.000Z',
      expiresAt: '2026-11-24T01:00:00.000Z'
    };

    const list = vi.fn(async () => [feishuInstall]);
    const getRevision = vi.fn(async () => revision);
    const control = vi.fn(async () => feishuInstall);
    const probe = vi.fn(async () => ({
      incarnation,
      version: '2.0.0',
      entryId: 'keeco-feishu-application-release'
    }));

    const host = new FeishuCalendarInstallationHost(
      {
        findSource: vi.fn(async (_o, _id, sourceKey, rev) => {
          const matched = allDescs.find((d) => d.sourceKey === sourceKey && d.revision === rev);
          if (!matched) return null;
          // Simulate early startup before feishuDesc itself is registered in catalog.
          if (!catalogSynced && matched.revision === feishuDesc.revision) return null;
          const isCurrent = matched.revision === feishuDesc.revision;
          const itemId = isCurrent ? 'item-feishu-1' : `item-${matched.revision}`;
          const versionId = isCurrent ? 'ver-f-1' : `ver-${matched.revision}`;
          return { item: { id: itemId }, source: { itemId, versionId, ...matched } };
        }),
        getVersion: vi.fn(async () => ({ revokedAt: null }))
      } as unknown as AppStoreCatalog,
      {
        list,
        getRevision,
        getPlan: vi.fn(async () => plan),
        control,
        claimPreparation: vi.fn(async () => null)
      } as unknown as AppStoreInstallations,
      {
        owner: OWNER,
        target: TARGET,
        probe,
        credential: async () => ({
          providerAppId: 'app-1',
          externalAccountId: 'ext-1',
          tenantKey: 'tenant-1',
          identityKind: 'user' as const
        }),
        prepare: async () => undefined,
        cleanup: async () => undefined
      }
    );

    try {
      // Partial catalog discovery must not permanently mark feishuInstall as foreign.
      await host.tick();
      expect(getRevision).not.toHaveBeenCalled();

      catalogSynced = true;
      await host.tick();
      expect(getRevision).toHaveBeenCalledTimes(1);

      // Overlapping tick() during an in-flight pollTick() runs an up-to-date probe after pollTick().
      host.start();
      await vi.advanceTimersByTimeAsync(350);
      let releaseProbe: (() => void) | undefined;
      probe.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseProbe = () =>
              resolve({
                incarnation: 'inc-1',
                version: '2.0.0',
                entryId: 'keeco-feishu-application-release'
              });
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(releaseProbe).toBeDefined();
      const probesBeforeOverlap = probe.mock.calls.length;
      incarnation = 'inc-2';
      const pendingTick = host.tick();
      releaseProbe!();
      await pendingTick;
      expect(probe.mock.calls.length).toBe(probesBeforeOverlap + 3);
      expect(getRevision).toHaveBeenCalledTimes(2);
      expect(control).toHaveBeenCalledWith(
        OWNER,
        feishuInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `feishu-host-recover:inc-2:${feishuInstall.id}:rev-feishu-1`
        })
      );

      let rejectPoll: ((error: Error) => void) | undefined;
      list.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPoll = reject;
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(rejectPoll).toBeDefined();
      const probesBeforeFailure = probe.mock.calls.length;
      const verification = host.tick();
      rejectPoll!(new Error('background discovery failed'));
      await verification;
      expect(probe.mock.calls.length).toBeGreaterThan(probesBeforeFailure);
    } finally {
      await host.dispose();
    }
  });
});

it('wakes idle discovery after management commits, retries, and controls durable operations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-preparation-wake-'));
  const context = new Context();
  const composition = openComposition(context, [
    { id: 'db', name: '@keeco/storage-sqlite' },
    { id: 'catalog', name: '@keeco/plugin-platform/resources' }
  ]);
  try {
    await composition.mount(sqliteOwnerRegistration(join(root, 'app-store.sqlite')));
    await composition.mount(pluginResourceRegistration({ sqlite: true }));
    const { catalog, installations, management, attachFeishuHost } = context.pluginResources;
    const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
    const target: AppStorePreparationTarget = { ...TARGET, hostId: newEntityId() };
    const item = await catalog.createItem(owner, {
      kind: 'skill',
      name: 'Preparation wake test',
      summary: '',
      publisherName: 'Owner',
      visibility: 'owner'
    });
    const version = await catalog.appendVersion(owner, item.id, {
      label: '1',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
    });
    await catalog.publish(owner, item.id, version.id, 0);
    const plan = await installations.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      target
    );

    vi.useFakeTimers();
    // Keep the worker idle between writes. The operations themselves use the real SQLite ledger.
    const list = vi.spyOn(installations, 'list').mockResolvedValue([]);
    if (!attachFeishuHost) throw new Error('Missing Feishu installation provider');
    const host = attachFeishuHost({
      owner,
      target,
      probe: vi.fn(),
      credential: async () => undefined,
      prepare: async () => undefined,
      cleanup: async () => undefined
    });
    const validatePlan = vi.spyOn(host, 'validatePlan');
    const idle = async () => {
      const before = list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(350);
      expect(list).toHaveBeenCalledTimes(before + 2);
      return list.mock.calls.length;
    };
    const expectWake = async (before: number, operationId: string) => {
      await vi.advanceTimersByTimeAsync(50);
      expect(list).toHaveBeenCalledTimes(before + 1);
      expect(await installations.getOperation(owner, operationId)).toMatchObject({
        phase: 'pending'
      });
    };

    let before = await idle();
    const db = context.sqliteDatabase;
    const requestFinished = Promise.withResolvers<void>();
    list.mockImplementationOnce(async () => {
      await requestFinished.promise;
      await db.query('SELECT 1');
      return [];
    });
    const committed = await db.withLifecycleCommitGuard(
      { active: true, onDispose: () => () => {} },
      () => management.commit(owner, plan.id, 'install')
    );
    // The request fence is revoked before the wake-triggered scan touches SQLite.
    requestFinished.resolve();
    expect(list).toHaveBeenCalledTimes(before + 1);
    await expect(list.mock.results[before]?.value).resolves.toEqual([]);
    await expectWake(before, committed.operation.id);

    list.mockImplementationOnce(async () => {
      await db.query('SELECT 1');
      return [];
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(list).toHaveBeenCalledTimes(before + 2);
    await expect(list.mock.results[before + 1]?.value).resolves.toEqual([]);

    const scope = { owner, target, supported: [{ itemId: item.id, versionId: version.id }] };
    const claimed = await installations.claimPreparation(10_000, scope);
    expect(claimed?.id).toBe(committed.operation.id);
    expect(
      await installations.failPreparation(claimed!.id, claimed!.attempt, 'host_unavailable', scope)
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(list).toHaveBeenCalledTimes(before + 3);
    before = list.mock.calls.length;
    const retried = await management.retry(owner, committed.operation.id);
    await expectWake(before, retried.id);

    before = await idle();
    const controlled = await management.control(owner, committed.installation.id, {
      action: 'disable',
      expectedRevision: committed.installation.controlRevision,
      idempotencyKey: 'disable'
    });
    await expectWake(before, controlled.operation.id);
    expect(validatePlan).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await composition.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
