import { testHost } from './helpers/app-store-preparation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  AgentLifecycleService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  AppStoreManagementService
} from '@keeco/plugin-platform/resources';
import { AgentPublicationSource } from '../packages/plugins/dist/modules/agents/publication.js';
import { seedAgentSource } from './helpers/agent-source-evidence.js';

it('publishes real native evidence privately, retains accepted retry and rejects revoked fresh acquisition', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-source-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const store = await openSqliteAgentPlatformStore(db);
    const catalog = await openSqliteAppStoreCatalog(db);
    const installations = await openSqliteAppStoreInstallations(db);
    const { scope, agent } = await seedAgentSource(store);
    const owner = { kind: 'account' as const, id: scope.userId };
    const principal = {
      kind: 'account' as const,
      accountId: owner.id,
      scope,
      proof: { kind: 'session' as const, sessionId: agent.id }
    };
    const builder = new NativeAgentBuildService(
      store,
      async (actor, resource) => actor.userId === resource.createdBy
    );
    const { candidate } = await builder.build(scope, {
      agentId: agent.id,
      expectedDraftVersion: 1
    });
    const admission = new AgentAdmissionService(
      store,
      new CandidateConfigurationService(store),
      async (actor, resource) => actor.userId === resource.createdBy
    );
    const admitted = await admission.requestAdmission(scope, {
      agentId: agent.id,
      candidateId: candidate.id
    });
    const lifecycle = new AgentLifecycleService(store);
    const { release } = await lifecycle.publishRelease({
      tenantId: scope.tenantId,
      agentId: agent.id,
      revisionId: admitted.revision!.id,
      channel: 'stable',
      actor: scope.userId
    });
    const source = new AgentPublicationSource(catalog, store, {
      authorize: async (p, resource) =>
        p.kind === 'account' && p.scope.userId === resource.createdBy,
      owner: async (_creation, resource) => (resource.tenantId === scope.tenantId ? owner : null)
    });
    const receipt = await source.publish({ principal, owner, release, visibility: 'owner' });
    expect(receipt.item.visibility).toBe('owner');
    expect(receipt.item.head.versionId).toBe(receipt.version.id);
    expect(await catalog.hasNativeProvenance(owner, receipt.item.id)).toBe(false);
    expect(
      (await catalog.getAdmission(owner, receipt.item.id, receipt.item.head.revision))?.evidence
        .source
    ).toBe('developer-tool');
    expect(await source.publish({ principal, owner, release, visibility: 'owner' })).toEqual(
      receipt
    );
    const management = new AppStoreManagementService(catalog, installations, {
      source: {
        revalidate: (consumer, graph) => source.revalidate(consumer, graph),
        isAgentPublicationRevoked: (itemId, versionId) =>
          source.isPublicationRevoked(itemId, versionId)
      }
    });
    const input = {
      itemId: receipt.item.id,
      versionId: receipt.version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: []
    };
    expect(await management.browse(owner, { kind: 'agent' })).toHaveLength(1);
    await management.createPlan(owner, input, testHost);
    await lifecycle.revokeRelease({
      tenantId: scope.tenantId,
      releaseId: release.id,
      reasonCode: 'withdrawn',
      actor: scope.userId
    });
    expect(await management.browse(owner, { kind: 'agent' })).toEqual([]);
    await expect(management.detail(owner, receipt.item.id)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await expect(management.createPlan(owner, input, testHost)).rejects.toThrow();
    expect(await source.publish({ principal, owner, release, visibility: 'owner' })).toEqual(
      receipt
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

import { agentStoreSourceContract } from './helpers/app-store-agent-source.js';
agentStoreSourceContract(async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-source-contract-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  return {
    store: await openSqliteAgentPlatformStore(db),
    catalog: await openSqliteAppStoreCatalog(db),
    installations: await openSqliteAppStoreInstallations(db),
    async failPublication(enabled) {
      await db.query('DROP TRIGGER IF EXISTS fail_agent_publication');
      if (enabled)
        await db.query(
          "CREATE TRIGGER fail_agent_publication BEFORE INSERT ON plugin_resource_publication_admissions BEGIN SELECT RAISE(ABORT,'isolated_publication_failure'); END"
        );
    },
    async close() {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
});
