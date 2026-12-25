import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SkillInstallationHost } from '@keeco/plugins/composition/bindings/skill.publication';
import type { SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import type { AppStoreCatalog, AppStoreInstallations } from '@keeco/plugin-platform/resources';
import {
  appStorePreparationScopeSchema,
  type AppStoreInstallation,
  type AppStoreInstallationRevision,
  type AppStoreOperation,
  type AppStoreOwner,
  type AppStorePlan,
  type AppStorePreparationScope,
  type AppStorePreparationTarget
} from '@keeco/contracts';
import { NATIVE_SKILL_PRODUCER, type SkillService } from '@keeco/skills';

const OWNER: AppStoreOwner = { kind: 'local-owner', id: 'owner-1' };
const TARGET: AppStorePreparationTarget = {
  kind: 'local-device',
  host: 'desktop',
  hostId: 'device-1'
};

describe('SkillInstallationHost idle polling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('caches steady-state metadata, skips idle probes, settles to 5s, and wakes on install', async () => {
    vi.useFakeTimers();
    let incarnation = 'inc-1';

    const skillInstall: AppStoreInstallation = {
      id: 'inst-skill-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-skill-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-skill-1',
      effectiveRevisionId: 'rev-skill-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const foreignInstall: AppStoreInstallation = {
      id: 'inst-foreign-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-feishu-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-foreign-1',
      effectiveRevisionId: 'rev-foreign-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const disabledInstall: AppStoreInstallation = {
      ...skillInstall,
      id: 'inst-disabled-1',
      desiredState: 'disabled',
      realizationState: 'disabled',
      operationId: 'op-disabled-1',
      effectiveRevisionId: null,
      admissionOpen: false
    };

    const rows: AppStoreInstallation[] = [skillInstall, foreignInstall, disabledInstall];
    const opSkill: AppStoreOperation = {
      id: 'op-skill-1',
      owner: OWNER,
      installationId: skillInstall.id,
      action: 'enable',
      controlRevision: 1,
      phase: 'succeeded',
      attempt: 1,
      leaseUntil: null,
      errorCode: null,
      planId: 'plan-skill-1',
      preparationBindings: [
        { itemId: 'item-skill-1', versionId: 'ver-1', artifactDigest: 'sha256:skill' }
      ],
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const opForeign: AppStoreOperation = {
      ...opSkill,
      id: 'op-foreign-1',
      installationId: foreignInstall.id,
      planId: 'plan-foreign-1',
      preparationBindings: [
        { itemId: 'item-feishu-1', versionId: 'ver-f-1', artifactDigest: 'sha256:feishu' }
      ]
    };

    const revSkill: AppStoreInstallationRevision = {
      id: 'rev-skill-1',
      installationId: skillInstall.id,
      planId: 'plan-skill-1',
      evidence: {
        kind: 'cordis',
        reference: 'keeco-native-skill/inc-1',
        preparation: {
          owner: OWNER,
          target: TARGET,
          operationId: 'op-skill-1',
          installationId: skillInstall.id,
          attempt: 1,
          controlRevision: 1,
          planId: 'plan-skill-1',
          bindings: [
            { itemId: 'item-skill-1', versionId: 'ver-1', artifactDigest: 'sha256:skill' }
          ],
          implementations: [
            {
              entryId: 'keeco-plugin-resources',
              name: '@keeco/plugin-platform/resources',
              version: '1',
              abi: 'keeco-native-inline-skill-v1',
              incarnation: 'inc-1'
            }
          ]
        }
      },
      createdAt: '2026-11-24T00:00:00.000Z'
    };

    const planSkill: AppStorePlan = {
      id: 'plan-skill-1',
      owner: OWNER,
      target: TARGET,
      installationId: skillInstall.id,
      expectedRevision: 1,
      requiresPublishedHead: false,
      itemId: 'item-skill-1',
      versionId: 'ver-1',
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: [],
      digest: 'sha256:plan-skill-1',
      graph: [
        {
          itemId: 'item-skill-1',
          versionId: 'ver-1',
          artifactDigest: 'sha256:skill',
          settings: {},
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

    const revForeign: AppStoreInstallationRevision = {
      ...revSkill,
      id: 'rev-foreign-1',
      installationId: foreignInstall.id,
      planId: 'plan-foreign-1'
    };
    const planForeign: AppStorePlan = {
      ...planSkill,
      id: 'plan-foreign-1',
      itemId: 'item-feishu-1',
      versionId: 'ver-f-1',
      graph: [
        {
          ...planSkill.graph[0]!,
          itemId: 'item-feishu-1',
          versionId: 'ver-f-1'
        }
      ]
    };

    const list = vi.fn(async () => rows);
    const getOperation = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'op-skill-1' ? opSkill : id === 'op-foreign-1' ? opForeign : null
    );
    const getRevision = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'rev-skill-1' ? revSkill : id === 'rev-foreign-1' ? revForeign : null
    );
    const getPlan = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'plan-skill-1' ? planSkill : id === 'plan-foreign-1' ? planForeign : null
    );
    const claimPreparation = vi.fn(async () => null);
    const control = vi.fn(async () => skillInstall);
    const getSourceOwner = vi.fn(async () => OWNER);
    const getSource = vi.fn(async (_o: AppStoreOwner, itemId: string) => ({
      sourceIdentity: itemId === 'item-skill-1' ? NATIVE_SKILL_PRODUCER : 'feishu-calendar-source'
    }));

    const probe = vi.fn(async () => ({
      service: {} as SkillService,
      incarnation
    }));

    const resolveFacts = async () => ({
      tenantId: 'tenant-1',
      skillId: 'skill-1',
      revisionId: 'srev-1',
      revisionSourceDigest: 'd1',
      manifestDigest: 'm1',
      entryContentDigest: 'e1',
      artifactDigest: 'sha256:skill',
      publicationDigest: 'p1'
    });

    const host = new SkillInstallationHost(
      { getSourceOwner, getSource } as unknown as AppStoreCatalog,
      {
        list,
        getOperation,
        getRevision,
        getPlan,
        claimPreparation,
        control
      } as unknown as AppStoreInstallations,
      {
        resolvePublished: vi.fn(resolveFacts),
        resolveInstalled: vi.fn(resolveFacts)
      } as unknown as SkillPublicationSource,
      {
        owner: OWNER,
        target: TARGET,
        tenantId: 'tenant-1',
        authorize: async () => true,
        probe
      }
    );

    try {
      host.start();
      // 3 idle scans at t=0, t=100, t=300 adopt the 5s slow tick.
      await vi.advanceTimersByTimeAsync(50);
      expect(list).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(getOperation).not.toHaveBeenCalled();
      expect(getRevision).toHaveBeenCalledTimes(3);
      expect(claimPreparation).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);
      expect(list).toHaveBeenCalledTimes(3);
      // Steady-state idle polls must skip probe, operation/revision/plan reads, and claims.
      expect(probe).toHaveBeenCalledTimes(1);
      expect(getOperation).not.toHaveBeenCalled();
      expect(getRevision).toHaveBeenCalledTimes(3);
      expect(getPlan).toHaveBeenCalledTimes(2);
      expect(claimPreparation).not.toHaveBeenCalled();

      // Poller stays idle across 4900ms before firing tick #4 at +5000ms.
      await vi.advanceTimersByTimeAsync(4900);
      expect(list).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(150);
      expect(list).toHaveBeenCalledTimes(4);
      expect(probe).toHaveBeenCalledTimes(1);

      // requireSupported wakes the poller immediately rather than waiting 5s.
      const callsBeforeWake = list.mock.calls.length;
      await host.requireSupported(
        OWNER,
        { itemId: 'item-skill-1', versionId: 'ver-1', host: 'desktop' },
        TARGET
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(list.mock.calls.length).toBeGreaterThan(callsBeforeWake);

      // Re-settle to 5s slow idle, then verify an in-flight requireSupported() schedules a 100ms wake.
      await vi.advanceTimersByTimeAsync(750);
      let releaseList: (() => void) | undefined;
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseList = () => resolve(rows);
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(releaseList).toBeDefined();
      await host.requireSupported(
        OWNER,
        { itemId: 'item-skill-1', versionId: 'ver-1', host: 'desktop' },
        TARGET
      );
      releaseList!();
      await vi.advanceTimersByTimeAsync(10);
      const callsAfterInFlight = list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(150);
      expect(list.mock.calls.length).toBeGreaterThan(callsAfterInFlight);

      // Explicit tick() after consumer incarnation change detects and initiates recovery.
      incarnation = 'inc-2';
      await host.tick();
      expect(control).toHaveBeenCalledWith(
        OWNER,
        skillInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `skill-host-recover:inc-2:${skillInstall.id}:rev-skill-1`
        })
      );
      expect(claimPreparation).toHaveBeenCalledTimes(1);

      // An explicit tick must still verify live state after the overlapping poll fails.
      incarnation = 'inc-2';
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(750);
      let rejectPoll: ((error: Error) => void) | undefined;
      list.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPoll = reject;
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(rejectPoll).toBeDefined();
      const probesBeforeOverlap = probe.mock.calls.length;
      incarnation = 'inc-3';
      const pendingTick = host.tick();
      rejectPoll!(new Error('background discovery failed'));
      await pendingTick;
      expect(probe.mock.calls.length).toBeGreaterThan(probesBeforeOverlap);
      expect(control).toHaveBeenCalledWith(
        OWNER,
        skillInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `skill-host-recover:inc-3:${skillInstall.id}:rev-skill-1`
        })
      );
    } finally {
      await host.dispose();
    }
  });

  it.each([
    { scenario: 'distinct bindings', total: 300, expectedScopeSizes: [256, 44] },
    { scenario: 'retained revision', total: 1, expectedScopeSizes: [256] },
    { scenario: 'a shared binding across chunks', total: 258, expectedScopeSizes: [256, 3] }
  ])(
    'drains queued uninstalls with $scenario in one tick',
    async ({ scenario, total, expectedScopeSizes }) => {
      const retained = scenario === 'retained revision';
      const shared = scenario === 'a shared binding across chunks';
      const sharedBinding = {
        itemId: newEntityId(),
        versionId: newEntityId(),
        artifactDigest: 'sha256:shared'
      };
      const retainedItemId = newEntityId();
      const retainedVersionId = newEntityId();
      const retainedRevisionId = newEntityId();
      const retainedPlanId = newEntityId();
      const batchOwner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
      const batchTarget: AppStorePreparationTarget = {
        kind: 'local-device',
        host: 'desktop',
        hostId: newEntityId()
      };
      const installations: AppStoreInstallation[] = [];
      const operations = new Map<string, AppStoreOperation>();
      const queued: AppStoreOperation[] = [];
      for (let i = 0; i < total; i += 1) {
        const id = newEntityId();
        const opId = newEntityId();
        const lastShared = shared && i === total - 1;
        const itemId = lastShared ? sharedBinding.itemId : newEntityId();
        const versionId = lastShared ? sharedBinding.versionId : newEntityId();
        installations.push({
          id,
          owner: batchOwner,
          target: batchTarget,
          itemId,
          versionPolicy: 'follow-installed',
          desiredState: 'disabled',
          realizationState: 'uninstalling',
          controlRevision: 1,
          operationId: opId,
          effectiveRevisionId: retained ? retainedRevisionId : null,
          admissionOpen: false,
          createdAt: '2026-11-24T00:00:00.000Z',
          updatedAt: '2026-11-24T00:00:00.000Z'
        });
        const op: AppStoreOperation = {
          id: opId,
          owner: batchOwner,
          installationId: id,
          action: 'uninstall',
          controlRevision: 1,
          phase: 'pending',
          attempt: 1,
          leaseUntil: null,
          errorCode: null,
          planId: null,
          preparationBindings: [
            lastShared ? sharedBinding : { itemId, versionId, artifactDigest: `sha256:${i}` },
            ...(shared && i === 0 ? [sharedBinding] : []),
            ...Array.from({ length: retained ? 255 : 0 }, (_, index) => ({
              itemId: newEntityId(),
              versionId: newEntityId(),
              artifactDigest: `sha256:extra-${index}`
            }))
          ],
          createdAt: '2026-11-24T00:00:00.000Z',
          updatedAt: '2026-11-24T00:00:00.000Z'
        };
        operations.set(opId, op);
        // Claim order can differ from installation-list order. This later chunk's operation
        // can match the first chunk's binding scope ahead of any of its own operations.
        if (lastShared) queued.unshift(op);
        else queued.push(op);
      }

      const expectedBindings = queued[0]!.preparationBindings;
      const scopeSizes: number[] = [];
      const claimPreparation = vi.fn(
        async (_leaseMs: number, scope: AppStorePreparationScope, installationId?: string) => {
          appStorePreparationScopeSchema.parse(scope);
          scopeSizes.push(scope.supported.length);
          const matchIndex = queued.findIndex(
            (op) =>
              (installationId === undefined || op.installationId === installationId) &&
              op.preparationBindings!.every((binding) =>
                scope.supported.some(
                  (supported) =>
                    supported.itemId === binding.itemId && supported.versionId === binding.versionId
                )
              )
          );
          if (matchIndex < 0) return null;
          return queued.splice(matchIndex, 1)[0]!;
        }
      );
      const completePreparation = vi.fn(async () => undefined);

      const host = new SkillInstallationHost(
        {
          getSourceOwner: vi.fn(async () => batchOwner),
          getSource: vi.fn(async () => ({ sourceIdentity: NATIVE_SKILL_PRODUCER }))
        } as unknown as AppStoreCatalog,
        {
          list: vi.fn(async () => installations),
          getOperation: vi.fn(
            async (_owner: AppStoreOwner, id: string) => operations.get(id) ?? null
          ),
          getRevision: vi.fn(async () => ({ planId: retainedPlanId })),
          getPlan: vi.fn(async () => ({
            graph: [{ itemId: retainedItemId, versionId: retainedVersionId }]
          })),
          claimPreparation,
          renewPreparation: vi.fn(async () => true),
          completePreparation
        } as unknown as AppStoreInstallations,
        {} as unknown as SkillPublicationSource,
        {
          owner: batchOwner,
          target: batchTarget,
          tenantId: 'tenant-1',
          authorize: async () => true,
          probe: vi.fn(async () => ({ service: {} as SkillService, incarnation: 'inc-1' }))
        }
      );

      try {
        await host.tick();
        expect(queued).toHaveLength(0);
        expect(completePreparation).toHaveBeenCalledTimes(total);
        expect(scopeSizes.every((size) => size >= 1 && size <= 256)).toBe(true);
        expect(new Set(scopeSizes)).toEqual(new Set(expectedScopeSizes));
        if (shared) {
          expect(claimPreparation.mock.calls.map(([, , id]) => id)).toEqual(
            installations.map(({ id }) => id)
          );
        }
        if (retained) {
          expect(claimPreparation).toHaveBeenCalledTimes(1);
          expect(completePreparation).toHaveBeenCalledWith(
            expect.any(String),
            expect.any(Number),
            expect.objectContaining({
              preparation: expect.objectContaining({ bindings: expectedBindings })
            }),
            expect.anything()
          );
        }
      } finally {
        await host.dispose();
      }
    }
  );
});
