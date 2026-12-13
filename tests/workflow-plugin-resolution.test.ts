import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';
import {
  CandidatePluginResolutionService,
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowDebugService,
  newPluginDefinition,
  newPluginProviderRevision,
  newWorkflowPluginResolution,
  workflowPluginResolutionDigest,
  type AgentPlatformStore,
  type PluginDefinitionRecord,
  type PluginProviderRevisionRecord,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const now = new Date('2026-09-27T00:00:00.000Z');
const actor = { tenantId: 't1', userId: 'author-1' };

interface Harness {
  store: AgentPlatformStore;
  authoring: WorkflowAuthoringService;
  lifecycle: WorkflowLifecycleService;
}

function provider(definition: PluginDefinitionRecord): PluginProviderRevisionRecord {
  return newPluginProviderRevision({
    tenantId: 't1',
    id: 'workflow-provider-1',
    definition,
    kind: 'platform',
    protocol: 'builtin',
    sourceId: 'platform',
    sourceRevisionId: 'builtin-search-1',
    sourceRevisionDigest: digest('3'),
    operations: ['search', 'fetch'],
    policyDigest: digest('4'),
    mcp: null,
    revoked: false,
    actor: actor.userId,
    now
  });
}

async function seed(harness: Harness, twoBindings = false) {
  const definition = newPluginDefinition({
    id: 'workflow-definition-1',
    key: 'web-search',
    interfaceSchemaDigest: digest('1'),
    operations: ['search', 'fetch'],
    actor: actor.userId,
    now
  });
  const { workflow } = await harness.authoring.createWorkflow({
    tenantId: 't1',
    name: 'Search workflow',
    actor: actor.userId,
    spec: {
      apiVersion: 'workflow.tlaic.io/v1alpha1',
      kind: 'Workflow',
      metadata: { key: 'search-flow', name: 'Search workflow' },
      pluginBindings: [
        { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
        ...(twoBindings
          ? [{ id: 'binding-fetch', pluginDependencyId: 'web-search', operations: ['fetch'] }]
          : [])
      ],
      dependencyRequirements: [
        { id: 'web-search', kind: 'plugin', revisionDigest: definition.revisionDigest }
      ]
    }
  });
  const { candidate } = await harness.lifecycle.createCandidate({
    tenantId: 't1',
    workflowId: workflow.id,
    actor: actor.userId
  });
  await harness.store.createOrGetPluginDefinition(definition);
  const selectedProvider = provider(definition);
  await harness.store.createOrGetPluginProviderRevision(selectedProvider);
  return { workflow, candidate, definition, provider: selectedProvider };
}

function contract(label: string, make: () => Promise<Harness>): void {
  describe(`Workflow candidate provider sealing (${label})`, () => {
    it('debug compile seals exact plugin resolutions, rejects missing pins and snapshot drift', async () => {
      const harness = await make();
      const { workflow, candidate, provider: selectedProvider } = await seed(harness);
      const debug = new WorkflowDebugService(harness.store);
      const { snapshot } = await debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: actor.userId
      });
      const compile = {
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: actor.userId
      };
      await expect(debug.compileDebugRuntimeRevision(compile)).rejects.toMatchObject({
        code: 'agent_version_conflict'
      });
      await expect(
        debug.compileDebugRuntimeRevision({ ...compile, candidateId: candidate.id })
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
      const service = new CandidatePluginResolutionService(harness.store);
      const [resolution] = await service.resolveWorkflowCandidatePlugins(actor, {
        workflowId: workflow.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: selectedProvider.id }]
      });
      const first = await debug.compileDebugRuntimeRevision({
        ...compile,
        candidateId: candidate.id
      });
      expect(first.revision).toMatchObject({
        candidateId: candidate.id,
        pluginResolutionDigests: [resolution!.resolutionDigest]
      });
      expect(await debug.getDebugRuntimeRevision('t1', first.revision.id)).toEqual(first.revision);
      expect(
        (await debug.compileDebugRuntimeRevision({ ...compile, candidateId: candidate.id }))
          .revision.id
      ).toBe(first.revision.id);
      await expect(
        debug.compileDebugRuntimeRevision({ ...compile, candidateId: 'missing' })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
      const providerRead = vi
        .spyOn(harness.store, 'getPluginProviderRevision')
        .mockResolvedValue({ ...selectedProvider, revoked: true });
      await expect(
        debug.compileDebugRuntimeRevision({ ...compile, candidateId: candidate.id })
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
      providerRead.mockRestore();
      const changedSnapshot = {
        ...snapshot,
        id: 'changed-debug-snapshot',
        behaviorDigest: digest('9')
      };
      await harness.store.insertWorkflowSnapshot(changedSnapshot);
      await expect(
        debug.compileDebugRuntimeRevision({
          ...compile,
          snapshotId: changedSnapshot.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    });

    it('seals a Workflow-owned digest and replays the same revision', async () => {
      const harness = await make();
      const { workflow, candidate, provider: selectedProvider } = await seed(harness);
      const service = new CandidatePluginResolutionService(harness.store);
      const command = {
        workflowId: workflow.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: selectedProvider.id }]
      };
      const [first] = await service.resolveWorkflowCandidatePlugins(actor, command);
      expect(first).toMatchObject({
        workflowId: workflow.id,
        candidateId: candidate.id,
        providerRevisionId: selectedProvider.id,
        allowedOperations: ['search']
      });
      expect(first!.resolutionDigest).toBe(workflowPluginResolutionDigest(first!));
      expect('agentId' in first!).toBe(false);
      const [replay] = await service.resolveWorkflowCandidatePlugins(actor, command);
      expect(replay!.id).toBe(first!.id);
      expect(await service.listWorkflowCandidatePluginResolutions(actor, candidate.id)).toEqual([
        first
      ]);
      expect(await harness.store.listPluginResolutions(actor.tenantId, candidate.id)).toEqual([]);
    });

    it('requires the complete provider set for admission and pins it into publication', async () => {
      const harness = await make();
      const { workflow, candidate, provider: selectedProvider } = await seed(harness);
      await harness.lifecycle.recordValidation({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: actor.userId
      });
      const before = await harness.lifecycle.admitCandidate({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: actor.userId
      });
      expect(before.decision.outcome).toBe('denied');
      expect(before.decision.reasonCodes).toEqual(['workflow_plugin_resolution_incomplete']);
      const service = new CandidatePluginResolutionService(harness.store);
      const [resolution] = await service.resolveWorkflowCandidatePlugins(actor, {
        workflowId: workflow.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: selectedProvider.id }]
      });
      const approved = await harness.lifecycle.admitCandidate({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        candidateId: candidate.id,
        actor: actor.userId
      });
      expect(approved.decision.outcome).toBe('approved');
      const published = await harness.lifecycle.publishRelease({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        revisionId: approved.revision!.id,
        channel: 'stable',
        environmentId: 'local',
        actor: actor.userId
      });
      expect(published.runtimeRevision.pluginResolutionDigests).toEqual([
        resolution!.resolutionDigest
      ]);
      expect(
        (await harness.lifecycle.getRuntimeRevision(actor.tenantId, published.runtimeRevision.id))
          .pluginResolutionDigests
      ).toEqual([resolution!.resolutionDigest]);
    });

    it('does not expose a partial set when a later binding fails', async () => {
      const harness = await make();
      const { workflow, candidate, provider: selectedProvider } = await seed(harness, true);
      const service = new CandidatePluginResolutionService(harness.store);
      await expect(
        service.resolveWorkflowCandidatePlugins(actor, {
          workflowId: workflow.id,
          candidateId: candidate.id,
          selections: [
            { bindingId: 'binding-search', providerRevisionId: selectedProvider.id },
            { bindingId: 'binding-fetch', providerRevisionId: 'missing-provider' }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_revision_not_found' });
      expect(await harness.store.listWorkflowPluginResolutions('t1', candidate.id)).toEqual([]);
    });

    it('serializes concurrent same-set replay and refuses a changed set', async () => {
      const harness = await make();
      const { workflow, candidate, provider: selectedProvider } = await seed(harness, true);
      const service = new CandidatePluginResolutionService(harness.store);
      const command = {
        workflowId: workflow.id,
        candidateId: candidate.id,
        selections: ['binding-search', 'binding-fetch'].map((bindingId) => ({
          bindingId,
          providerRevisionId: selectedProvider.id
        }))
      };
      const [first, replay] = await Promise.all([
        service.resolveWorkflowCandidatePlugins(actor, command),
        service.resolveWorkflowCandidatePlugins(actor, command)
      ]);
      expect(replay.map((row) => row.id)).toEqual(first.map((row) => row.id));
      const conflicting = newWorkflowPluginResolution({
        id: 'changed-workflow-resolution',
        candidate: {
          tenantId: candidate.tenantId,
          workflowId: candidate.workflowId,
          id: candidate.id,
          candidateDigest: candidate.candidateDigest
        },
        dependency: {
          id: 'web-search',
          kind: 'plugin',
          revisionDigest: selectedProvider.definitionRevisionDigest
        },
        binding: {
          id: 'binding-search',
          pluginDependencyId: 'web-search',
          operations: ['fetch']
        },
        definition: (await harness.store.getPluginDefinitionByDigest(
          selectedProvider.definitionRevisionDigest
        ))!,
        provider: selectedProvider,
        actor: actor.userId,
        now
      });
      await expect(
        harness.store.createOrGetWorkflowPluginResolutionsBatch([conflicting])
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
    });

    it('rejects a foreign Workflow candidate before reading provider selections', async () => {
      const harness = await make();
      const { candidate, provider: selectedProvider } = await seed(harness);
      const service = new CandidatePluginResolutionService(harness.store);
      await expect(
        service.resolveWorkflowCandidatePlugins(actor, {
          workflowId: 'another-workflow',
          candidateId: candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: selectedProvider.id }]
        })
      ).rejects.toMatchObject({ code: 'workflow_candidate_not_found' });
    });

    it('refuses a resolution whose candidate digest is not the stored snapshot', async () => {
      const harness = await make();
      const { workflow, candidate, definition, provider: selectedProvider } = await seed(harness);
      const forged = newWorkflowPluginResolution({
        id: 'forged-workflow-resolution',
        candidate: {
          tenantId: candidate.tenantId,
          workflowId: workflow.id,
          id: candidate.id,
          candidateDigest: digest('9')
        },
        dependency: { id: 'web-search', kind: 'plugin', revisionDigest: definition.revisionDigest },
        binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
        definition,
        provider: selectedProvider,
        actor: actor.userId,
        now
      });
      await expect(
        harness.store.createOrGetWorkflowPluginResolutionsBatch([forged])
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
      expect(await harness.store.listWorkflowPluginResolutions('t1', candidate.id)).toEqual([]);
    });
  });
}

contract('sqlite', makeSqlite);

it('rolls back earlier SQLite rows when a later snapshot has invalid content', async () => {
  await expectBatchRollback(await makeSqlite());
});

async function expectBatchRollback(harness: Harness): Promise<void> {
  const { workflow, candidate, provider: selectedProvider, definition } = await seed(harness, true);
  const make = (id: string, bindingId: string, operation: string) =>
    newWorkflowPluginResolution({
      id,
      candidate: {
        tenantId: candidate.tenantId,
        workflowId: workflow.id,
        id: candidate.id,
        candidateDigest: candidate.candidateDigest
      },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: definition.revisionDigest },
      binding: { id: bindingId, pluginDependencyId: 'web-search', operations: [operation] },
      definition,
      provider: selectedProvider,
      actor: actor.userId,
      now
    });
  const first = make('workflow-resolution-first', 'binding-search', 'search');
  const second = make('workflow-resolution-second', 'binding-fetch', 'fetch');
  await expect(
    harness.store.createOrGetWorkflowPluginResolutionsBatch([
      first,
      { ...second, providerRevisionId: 'missing-provider' }
    ])
  ).rejects.toMatchObject({ code: 'plugin_definition_mismatch' });
  expect(await harness.store.listWorkflowPluginResolutions('t1', candidate.id)).toEqual([]);
}

async function makeSqlite(): Promise<Harness> {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return {
    store,
    authoring: new WorkflowAuthoringService(store),
    lifecycle: new WorkflowLifecycleService(store)
  };
}

contract('memory', async () => {
  const store = new InMemoryAgentPlatformStore();
  return {
    store,
    authoring: new WorkflowAuthoringService(store),
    lifecycle: new WorkflowLifecycleService(store)
  };
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('Workflow candidate provider sealing (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(config.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      store,
      authoring: new WorkflowAuthoringService(store),
      lifecycle: new WorkflowLifecycleService(store)
    };
  }

  contract('pg', makePg);

  it('rolls back earlier rows when a later snapshot has invalid content', async () => {
    await expectBatchRollback(await makePg());
  });
});
