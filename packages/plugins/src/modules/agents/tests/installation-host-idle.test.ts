import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentInstallationHost,
  type AgentPublicationSource
} from '@keeco/plugins/composition/bindings/agent.publication';
import { type SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import type { AppStoreCatalog, AppStoreInstallations } from '@keeco/plugin-platform/resources';
import type {
  AppStoreInstallation,
  AppStoreInstallationRevision,
  AppStoreOperation,
  AppStoreOwner,
  AppStorePlan,
  AppStorePreparationScope,
  AppStorePreparationTarget
} from '@keeco/contracts';
import { NATIVE_SKILL_PRODUCER, type SkillService } from '@keeco/skills';

const OWNER: AppStoreOwner = { kind: 'local-owner', id: 'owner-1' };
const TARGET: AppStorePreparationTarget = {
  kind: 'local-device',
  host: 'desktop',
  hostId: 'device-1'
};

describe('AgentInstallationHost idle polling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips idle probes and DB metadata lookups, backs off to 5s, and recovers on tick()', async () => {
    vi.useFakeTimers();
    let incarnation = 'inc-1';

    const agentInstall: AppStoreInstallation = {
      id: 'inst-agent-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-agent-1',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-agent-1',
      effectiveRevisionId: 'rev-agent-1',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const foreignInstall: AppStoreInstallation = {
      id: 'inst-skill-1',
      owner: OWNER,
      target: TARGET,
      itemId: 'item-skill-only',
      versionPolicy: 'follow-installed',
      desiredState: 'enabled',
      realizationState: 'ready',
      controlRevision: 1,
      operationId: 'op-skill-only',
      effectiveRevisionId: 'rev-skill-only',
      admissionOpen: true,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };

    const opAgent: AppStoreOperation = {
      id: 'op-agent-1',
      owner: OWNER,
      installationId: agentInstall.id,
      action: 'enable',
      controlRevision: 1,
      phase: 'succeeded',
      attempt: 1,
      leaseUntil: null,
      errorCode: null,
      planId: 'plan-agent-1',
      preparationBindings: [
        { itemId: 'item-agent-1', versionId: 'ver-1', artifactDigest: 'sha256:agent' }
      ],
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z'
    };
    const opForeign: AppStoreOperation = {
      ...opAgent,
      id: 'op-skill-only',
      installationId: foreignInstall.id,
      planId: 'plan-skill-only',
      preparationBindings: [
        { itemId: 'item-skill-only', versionId: 'ver-s-1', artifactDigest: 'sha256:skill' }
      ]
    };

    const revAgent: AppStoreInstallationRevision = {
      id: 'rev-agent-1',
      installationId: agentInstall.id,
      planId: 'plan-agent-1',
      evidence: {
        kind: 'cordis',
        reference: 'keeco-native-agent/inc-1',
        preparation: {
          owner: OWNER,
          target: TARGET,
          operationId: 'op-agent-1',
          installationId: agentInstall.id,
          attempt: 1,
          controlRevision: 1,
          planId: 'plan-agent-1',
          bindings: [
            { itemId: 'item-agent-1', versionId: 'ver-1', artifactDigest: 'sha256:agent' }
          ],
          implementations: [
            {
              entryId: 'keeco-plugin-resources',
              name: '@keeco/plugin-platform/resources',
              version: '1',
              abi: 'keeco-native-agent-v1',
              incarnation: 'inc-1',
              parts: [{ itemId: 'item-agent-1', versionId: 'ver-1', componentKey: null }]
            }
          ]
        }
      },
      createdAt: '2026-11-24T00:00:00.000Z'
    };

    const planAgent: AppStorePlan = {
      id: 'plan-agent-1',
      owner: OWNER,
      target: TARGET,
      installationId: agentInstall.id,
      expectedRevision: 1,
      requiresPublishedHead: false,
      itemId: 'item-agent-1',
      versionId: 'ver-1',
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: [],
      digest: 'sha256:plan-agent-1',
      graph: [
        {
          itemId: 'item-agent-1',
          versionId: 'ver-1',
          artifactDigest: 'sha256:agent',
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

    const list = vi.fn(async () => [agentInstall, foreignInstall]);
    const getOperation = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'op-agent-1' ? opAgent : id === 'op-skill-only' ? opForeign : null
    );
    const getRevision = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'rev-agent-1' ? revAgent : null
    );
    const getPlan = vi.fn(async (_o: AppStoreOwner, id: string) =>
      id === 'plan-agent-1' ? planAgent : null
    );
    const claimPreparation = vi.fn(async () => null);
    const control = vi.fn(async () => agentInstall);
    const getSourceOwner = vi.fn(async () => OWNER);
    const getSource = vi.fn(async (_o: AppStoreOwner, itemId: string) => ({
      sourceIdentity:
        itemId === 'item-agent-1' ? 'keeco.native-agent-builder' : 'keeco-native-inline-skill-v1'
    }));
    const probe = vi.fn(async () => ({
      service: {} as SkillService,
      incarnation
    }));

    const agentFacts = {
      itemId: 'item-agent-1',
      versionId: 'ver-1',
      artifactDigest: 'sha256:agent',
      dependencyBindings: [],
      release: { tenantId: 'tenant-1', agentId: 'agent-1', id: 'rel-1' },
      revision: { id: 'arev-1', revisionDigest: 'rd1' },
      candidate: {
        id: 'cand-1',
        candidateDigest: 'cd1',
        behaviorDigest: 'bd1',
        compilerVersion: '1'
      },
      decision: { id: 'dec-1' }
    };

    const host = new AgentInstallationHost(
      { getSourceOwner, getSource } as unknown as AppStoreCatalog,
      {
        list,
        getOperation,
        getRevision,
        getPlan,
        claimPreparation,
        control,
        withUseCommitGuard: vi.fn(async (_i: unknown, _s: unknown, fn: () => Promise<unknown>) =>
          fn()
        )
      } as unknown as AppStoreInstallations,
      {
        resolveInstalled: vi.fn(async () => agentFacts),
        resolvePublished: vi.fn(async () => agentFacts)
      } as unknown as AgentPublicationSource,
      {} as unknown as SkillPublicationSource,
      {
        owner: OWNER,
        target: TARGET,
        tenantId: 'tenant-1',
        authorize: async () => true,
        probe,
        withRuntime: async (_lc, task) => task()
      }
    );

    try {
      host.start();
      await vi.advanceTimersByTimeAsync(50);
      expect(list).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(getOperation).toHaveBeenCalledTimes(2);
      expect(getRevision).toHaveBeenCalledTimes(1);
      expect(claimPreparation).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);
      expect(list).toHaveBeenCalledTimes(3);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(getOperation).toHaveBeenCalledTimes(2);
      expect(getRevision).toHaveBeenCalledTimes(1);
      expect(claimPreparation).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4900);
      expect(list).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(150);
      expect(list).toHaveBeenCalledTimes(4);
      expect(probe).toHaveBeenCalledTimes(1);

      const callsBeforeWake = list.mock.calls.length;
      await host.requireSupported(
        OWNER,
        { itemId: 'item-agent-1', versionId: 'ver-1', host: 'desktop' },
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
            releaseList = () => resolve([agentInstall, foreignInstall]);
          })
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(releaseList).toBeDefined();
      await host.requireSupported(
        OWNER,
        { itemId: 'item-agent-1', versionId: 'ver-1', host: 'desktop' },
        TARGET
      );
      releaseList!();
      await vi.advanceTimersByTimeAsync(10);
      const callsAfterInFlight = list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(150);
      expect(list.mock.calls.length).toBeGreaterThan(callsAfterInFlight);

      incarnation = 'inc-2';
      await host.tick();
      expect(control).toHaveBeenCalledWith(
        OWNER,
        agentInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `agent-host-recover:inc-2:${agentInstall.id}:rev-agent-1`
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
        agentInstall.id,
        expect.objectContaining({
          action: 'enable',
          idempotencyKey: `agent-host-recover:inc-3:${agentInstall.id}:rev-agent-1`
        })
      );
    } finally {
      await host.dispose();
    }
  });

  it('discovers a dependency source added after a partial catalog scan', async () => {
    const bindings = [
      { itemId: 'agent', versionId: 'agent-version', artifactDigest: 'sha256:agent' },
      { itemId: 'skill', versionId: 'skill-version', artifactDigest: 'sha256:skill' }
    ];
    let catalogSynced = false;
    const claimPreparation = vi.fn(
      async (_lease: number, _scope: AppStorePreparationScope, _installationId: string) => null
    );
    const host = new AgentInstallationHost(
      {
        getSourceOwner: async () => OWNER,
        getSource: async (_owner: AppStoreOwner, itemId: string) =>
          itemId === 'agent'
            ? { sourceIdentity: 'keeco.native-agent-builder' }
            : catalogSynced
              ? { sourceIdentity: NATIVE_SKILL_PRODUCER }
              : null
      } as unknown as AppStoreCatalog,
      {
        list: async () => [{ id: 'installation', itemId: 'agent', realizationState: 'pending' }],
        getOperation: async () => ({ preparationBindings: bindings }),
        claimPreparation
      } as unknown as AppStoreInstallations,
      {} as AgentPublicationSource,
      {} as SkillPublicationSource,
      {
        owner: OWNER,
        target: TARGET,
        tenantId: 'tenant-1',
        authorize: async () => true,
        probe: vi.fn(),
        withRuntime: vi.fn()
      }
    );
    try {
      await host.tick();
      expect(claimPreparation.mock.lastCall?.[1].supported).toEqual([
        { itemId: 'agent', versionId: 'agent-version' }
      ]);
      catalogSynced = true;
      await host.tick();
      expect(claimPreparation.mock.lastCall?.[1].supported).toEqual([
        { itemId: 'agent', versionId: 'agent-version' },
        { itemId: 'skill', versionId: 'skill-version' }
      ]);
    } finally {
      await host.dispose();
    }
  });
});
