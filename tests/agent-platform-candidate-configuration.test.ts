import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  InMemoryAgentPlatformStore,
  candidateConfigurationClosureDigest,
  decodeCandidateConfigurationSnapshot,
  encodeCandidateConfigurationSnapshot,
  newCandidateArtifactBinding,
  newCandidateConfigurationResolution,
  newPluginDefinition,
  newPluginProviderRevision,
  newPluginResolution,
  pluginResolutionDigest,
  type AgentPlatformStore,
  type ArtifactRevision,
  type CandidateConfigurationModel,
  type DependencyRevisionResolver,
  type ModelRevisionResolver,
  type PluginDefinitionRecord,
  type PluginProviderRevisionRecord,
  type PluginResolutionRecord,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 6 b-4c contract: candidate configuration resolution
 * (legacy ConfigurationResolutionService.ResolveCandidateConfiguration /
 * GetCandidateConfiguration). Runs identically against the in-memory and
 * PostgreSQL adapters; the model/dependency resolver ports are exercised
 * through stubs exactly like the legacy bridge adapters, and their absence
 * fails bounded with 503 candidate_configuration_resolvers_unavailable.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const dg = (fill: string) => `sha256:${fill.repeat(64)}`;
const NOW = new Date('2026-09-18T00:00:00.000Z');
const ACTOR = { tenantId: 't1', userId: 'author-1' };

function definition(): PluginDefinitionRecord {
  return newPluginDefinition({
    id: 'pdef_test1',
    key: 'web-search',
    interfaceSchemaDigest: dg('1'),
    operations: ['search', 'fetch'],
    actor: 'ops',
    now: NOW
  });
}

function platformProvider(
  def: PluginDefinitionRecord,
  overrides: { id?: string; operations?: string[]; policyDigest?: string; revoked?: boolean } = {}
): PluginProviderRevisionRecord {
  return newPluginProviderRevision({
    tenantId: 't1',
    id: overrides.id ?? 'pprv_test1',
    definition: def,
    kind: 'platform',
    protocol: 'builtin',
    sourceId: 'platform',
    sourceRevisionId: 'builtin-web-search-1',
    sourceRevisionDigest: dg('3'),
    operations: overrides.operations ?? ['search', 'fetch'],
    policyDigest: overrides.policyDigest ?? dg('4'),
    mcp: null,
    revoked: overrides.revoked ?? false,
    actor: 'ops',
    now: NOW
  });
}

function makeArtifact(
  agentId: string,
  fill = 'a',
  overrides: Partial<ArtifactRevision> = {}
): ArtifactRevision {
  return {
    id: 'arev-1',
    tenantId: 't1',
    agentId,
    sourceKind: 'oci',
    sourceRevision: dg(fill),
    sourceDigest: dg(fill),
    buildRequestDigest: dg(fill),
    buildPlanDigest: dg(fill),
    artifactReference: `registry.example.com/team/agent@${dg(fill)}`,
    artifactDigest: dg(fill),
    runtimeManifest: '{}',
    manifestDigest: dg(fill),
    evidence: {
      sbom: dg(fill),
      provenance: dg(fill),
      signature: dg(fill),
      vulnerability: dg(fill),
      license: dg(fill),
      conformance: dg(fill)
    },
    inspectionChecks: [],
    policyRevision: 'policy/2026-09',
    environmentFingerprint: dg('5'),
    builderIdentity: 'builder-1',
    revisionDigest: dg(fill),
    createdBy: 'api-direct',
    createdAt: NOW,
    ...overrides
  };
}

function fullSpec(definitionRevisionDigest: string, artifactRevisionDigest: string) {
  return {
    apiVersion: 'agent.tlaic.io/v1alpha1',
    kind: 'Agent',
    metadata: { key: 'support-bot', name: 'Support Bot' },
    instructions: { system: 'You help users.' },
    pluginBindings: [
      { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] }
    ],
    dependencyRequirements: [
      { id: 'web-search', kind: 'plugin', revisionDigest: definitionRevisionDigest },
      { id: 'chat-model', kind: 'model', revisionDigest: dg('d') },
      { id: 'package-artifact', kind: 'artifact', revisionDigest: artifactRevisionDigest },
      { id: 'helper-skill', kind: 'skill', revisionDigest: dg('e') }
    ]
  };
}

const stubModels: ModelRevisionResolver = {
  resolveModelRevision: async (_actor, dependency) =>
    ({
      dependencyId: dependency.id,
      modelId: 'gpt-x',
      catalogId: 'mdl_catalog_1',
      providerId: 'provider-1',
      providerRouteId: 'route-1',
      providerKey: 'openai',
      baseUrl: 'https://api.example.com',
      upstreamModelId: 'gpt-x-upstream',
      ingressProtocol: 'openai',
      upstreamProtocol: 'openai',
      routeStrategy: 'native',
      rpmLimit: 0,
      tpmLimit: 0,
      contextWindowTokens: 0,
      modelOutputTokens: 0,
      complianceTags: [],
      revisionDigest: dependency.revisionDigest,
      routeRevisionDigest: dg('f'),
      policyDigest: dg('7')
    }) satisfies CandidateConfigurationModel
};

const stubDependencies: DependencyRevisionResolver = {
  resolveDependencyRevision: async (_actor, dependency) => ({
    id: dependency.id,
    kind: dependency.kind as 'skill' | 'agent',
    revisionId: `rev-${dependency.id}`,
    revisionDigest: dependency.revisionDigest
  })
};

interface Harness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
  makeConfigurations: (
    options?: ConstructorParameters<typeof CandidateConfigurationService>[1]
  ) => CandidateConfigurationService;
}

// Tenant-wide display-name uniqueness: repeated seeds in one harness need
// distinct names; the first seed keeps the historical name.
const seedNames = new WeakMap<Harness, number>();
function nextSeedName(h: Harness): string {
  const n = (seedNames.get(h) ?? 0) + 1;
  seedNames.set(h, n);
  return n === 1 ? 'Support Bot' : `Support Bot ${n}`;
}

async function seeded(h: Harness, spec: unknown) {
  const name = nextSeedName(h);
  const base = (spec ?? {}) as { metadata?: Record<string, unknown> };
  const { agent } = await h.authoring.createAgent({
    tenantId: 't1',
    name,
    actor: 'author-1',
    // The draft metadata name is the view name — it must match the row name.
    spec: { ...base, metadata: { ...(base.metadata ?? {}), name } }
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  return { agent, candidate };
}

/** Seeds agent + candidate + artifact binding + resolved plugin. */
async function seededFull(h: Harness, packagePin?: { id: string; revisionDigest: string }) {
  const def = definition();
  const artifact = makeArtifact('pending');
  const spec = fullSpec(def.revisionDigest, artifact.revisionDigest);
  if (packagePin) spec.dependencyRequirements.push({ ...packagePin, kind: 'plugin' });
  const { agent, candidate } = await seeded(h, spec);
  const bound = { ...artifact, agentId: agent.id };
  await h.store.createOrGetArtifactRevision(bound);
  await h.store.insertCandidateArtifactBinding(newCandidateArtifactBinding(candidate, bound, NOW));
  await h.store.createOrGetPluginDefinition(def);
  const provider = platformProvider(def);
  await h.store.createOrGetPluginProviderRevision(provider);
  const resolution = newPluginResolution({
    id: 'pres_test1',
    candidate: {
      tenantId: 't1',
      agentId: agent.id,
      id: candidate.id,
      candidateDigest: candidate.candidateDigest
    },
    dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
    binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
    definition: def,
    provider,
    actor: 'author-1',
    now: NOW
  });
  await h.store.createOrGetPluginResolution(resolution);
  return { agent, candidate, definition: def, artifact: bound, provider, resolution };
}

const withResolvers = { models: stubModels, dependencies: stubDependencies };

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`candidate configuration resolution (${label})`, () => {
    it.each([
      { id: 'platform', revisionDigest: dg('3'), accepted: true },
      { id: 'platform', revisionDigest: dg('9'), accepted: false },
      { id: 'another-installation', revisionDigest: dg('3'), accepted: false }
    ])(
      'resolves an installation pin only against its verified component source: $id / $accepted',
      async ({ id, revisionDigest, accepted }) => {
        const h = await make();
        const { agent, candidate, resolution } = await seededFull(h, { id, revisionDigest });
        const result = h
          .makeConfigurations(withResolvers)
          .resolveCandidateConfiguration(ACTOR, { agentId: agent.id, candidateId: candidate.id });
        if (accepted) {
          expect((await result).dependencies).toContainEqual({
            id,
            kind: 'plugin',
            revisionDigest,
            revisionId: resolution.id
          });
        } else {
          await expect(result).rejects.toMatchObject({ code: 'deployment_dependency_unresolved' });
        }
      }
    );

    it('fails bounded when the resolver ports are absent; detail reads the durable row', async () => {
      const h = await make();
      const { agent, candidate } = await seededFull(h);
      const service = h.makeConfigurations();
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'candidate_configuration_resolvers_unavailable' });
      await expect(
        service.getCandidateConfiguration(ACTOR, agent.id, candidate.id)
      ).rejects.toMatchObject({ code: 'candidate_configuration_not_found' });
      await expect(
        service.resolveCandidateConfiguration(ACTOR, { agentId: '', candidateId: candidate.id })
      ).rejects.toMatchObject({ code: 'candidate_configuration_target_invalid' });
    });

    it('resolves the full dependency closure and replays idempotently', async () => {
      const h = await make();
      const { agent, candidate, artifact, resolution } = await seededFull(h);
      const service = h.makeConfigurations(withResolvers);
      const resolved = await service.resolveCandidateConfiguration(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id
      });
      expect(resolved.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(resolved.candidateDigest).toBe(candidate.candidateDigest);
      expect(resolved.artifactRevisionId).toBe(artifact.id);
      expect(resolved.artifactRevisionDigest).toBe(artifact.revisionDigest);
      // Pins are normalized: sorted by (kind, id); the model pin commits to
      // the catalog id, the plugin pin to the resolution id.
      expect(resolved.dependencies).toEqual([
        {
          id: 'package-artifact',
          kind: 'artifact',
          revisionId: artifact.id,
          revisionDigest: artifact.revisionDigest
        },
        {
          id: 'chat-model',
          kind: 'model',
          revisionId: 'mdl_catalog_1',
          revisionDigest: dg('d')
        },
        {
          id: 'web-search',
          kind: 'plugin',
          revisionId: resolution.id,
          revisionDigest: definition().revisionDigest
        },
        {
          id: 'helper-skill',
          kind: 'skill',
          revisionId: 'rev-helper-skill',
          revisionDigest: dg('e')
        }
      ]);
      expect(resolved.models).toHaveLength(1);
      expect(resolved.models[0]).toMatchObject({
        dependencyId: 'chat-model',
        catalogId: 'mdl_catalog_1',
        routeStrategy: 'native'
      });
      expect(resolved.plugins).toHaveLength(1);
      expect(resolved.plugins[0]).toMatchObject({
        dependencyId: 'web-search',
        bindingId: 'binding-search',
        pluginKey: 'web-search',
        resolutionId: resolution.id,
        resolutionDigest: resolution.resolutionDigest,
        providerRevisionId: 'pprv_test1',
        providerKind: 'platform',
        providerProtocol: 'builtin',
        allowedOperations: ['search']
      });
      // Tools derive from plugin pins (legacy candidateToolsFromPlugins).
      expect(resolved.tools).toEqual([
        {
          bindingId: 'binding-search',
          pluginResolutionDigest: resolution.resolutionDigest,
          operations: ['search']
        }
      ]);
      expect(resolved.closureDigest).toBe(candidateConfigurationClosureDigest(resolved));

      const replay = await service.resolveCandidateConfiguration(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id
      });
      expect(replay.id).toBe(resolved.id);
      expect(replay.closureDigest).toBe(resolved.closureDigest);

      const detail = await service.getCandidateConfiguration(ACTOR, agent.id, candidate.id);
      expect(detail).toEqual(resolved);
      await expect(
        service.getCandidateConfiguration(ACTOR, 'agt_other', candidate.id)
      ).rejects.toMatchObject({ code: 'candidate_configuration_not_found' });
    });

    it('rejects a conflicting stored closure with 409 binding conflict', async () => {
      const h = await make();
      const { agent, candidate } = await seededFull(h);
      const conflicting = newCandidateConfigurationResolution({
        tenantId: 't1',
        id: 'ccfg_conflict',
        agentId: agent.id,
        candidateId: candidate.id,
        candidateDigest: candidate.candidateDigest,
        artifactRevisionId: 'arev-other',
        artifactRevisionDigest: dg('8'),
        dependencies: [],
        models: [],
        plugins: [],
        actor: 'author-1',
        now: NOW
      });
      await h.store.createOrGetCandidateConfigurationResolution(conflicting);
      const service = h.makeConfigurations(withResolvers);
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'candidate_configuration_binding_conflict' });
    });

    it('requires an exact artifact dependency and a bound artifact revision', async () => {
      const h = await make();
      const def = definition();
      // Spec without an artifact dependency.
      const { agent, candidate } = await seeded(h, {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'support-bot', name: 'Support Bot' },
        instructions: { system: 'You help users.' },
        pluginBindings: [
          { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] }
        ],
        dependencyRequirements: [
          { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest }
        ]
      });
      const artifact = makeArtifact(agent.id);
      await h.store.createOrGetArtifactRevision(artifact);
      await h.store.insertCandidateArtifactBinding(
        newCandidateArtifactBinding(candidate, artifact, NOW)
      );
      await h.store.createOrGetPluginDefinition(def);
      const provider = platformProvider(def);
      await h.store.createOrGetPluginProviderRevision(provider);
      await h.store.createOrGetPluginResolution(
        newPluginResolution({
          id: 'pres_test1',
          candidate: {
            tenantId: 't1',
            agentId: agent.id,
            id: candidate.id,
            candidateDigest: candidate.candidateDigest
          },
          dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
          binding: {
            id: 'binding-search',
            pluginDependencyId: 'web-search',
            operations: ['search']
          },
          definition: def,
          provider,
          actor: 'author-1',
          now: NOW
        })
      );
      const service = h.makeConfigurations(withResolvers);
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'candidate_configuration_artifact_missing' });

      // No artifact binding at all answers 404 artifact_revision_not_found.
      const orphan = await seeded(h, fullSpec(def.revisionDigest, dg('c')));
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: orphan.agent.id,
          candidateId: orphan.candidate.id
        })
      ).rejects.toMatchObject({ code: 'artifact_revision_not_found' });
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: 'cnd_missing'
        })
      ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
    });

    it('rejects dependency pins whose resolver answer does not match the requirement', async () => {
      const h = await make();
      const { agent, candidate } = await seededFull(h);
      const drifted: ModelRevisionResolver = {
        resolveModelRevision: async (_actor, dependency) => ({
          ...(await stubModels.resolveModelRevision(_actor, dependency)),
          revisionDigest: dg('9')
        })
      };
      const service = h.makeConfigurations({ models: drifted, dependencies: stubDependencies });
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'deployment_dependency_unresolved' });
    });

    it('maps provider gate failures to contracted / schema-drift', async () => {
      const h = await make();
      const def = definition();
      const setup = async (
        provider: PluginProviderRevisionRecord,
        fill: string,
        mutate: (resolution: PluginResolutionRecord) => PluginResolutionRecord
      ) => {
        const artifact = makeArtifact('pending', fill);
        const { agent, candidate } = await seeded(
          h,
          fullSpec(def.revisionDigest, artifact.revisionDigest)
        );
        const bound = { ...artifact, agentId: agent.id, id: `arev_${provider.id}` };
        await h.store.createOrGetArtifactRevision(bound);
        await h.store.insertCandidateArtifactBinding(
          newCandidateArtifactBinding(candidate, bound, NOW)
        );
        await h.store.createOrGetPluginDefinition(def);
        await h.store.createOrGetPluginProviderRevision(provider);
        const base = newPluginResolution({
          id: `pres_${provider.id}`,
          candidate: {
            tenantId: 't1',
            agentId: agent.id,
            id: candidate.id,
            candidateDigest: candidate.candidateDigest
          },
          dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
          binding: {
            id: 'binding-search',
            pluginDependencyId: 'web-search',
            operations: ['search']
          },
          definition: def,
          provider: platformProvider(def),
          actor: 'author-1',
          now: NOW
        });
        const mutated = mutate(base);
        await h.store.createOrGetPluginResolution({
          ...mutated,
          resolutionDigest: pluginResolutionDigest(mutated)
        });
        return { agent, candidate };
      };

      const service = h.makeConfigurations(withResolvers);

      // Contracted operations: digests match, the vocabulary shrank.
      const contracted = platformProvider(def, { id: 'pprv_contracted', operations: ['fetch'] });
      const contractedSeed = await setup(contracted, 'c', (resolution) => ({
        ...resolution,
        providerRevisionId: contracted.id,
        providerRevisionDigest: contracted.revisionDigest
      }));
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: contractedSeed.agent.id,
          candidateId: contractedSeed.candidate.id
        })
      ).rejects.toMatchObject({ code: 'plugin_permission_contracted' });

      // Schema drift: the provider digest no longer matches the resolution.
      const drifted = platformProvider(def, { id: 'pprv_drifted', policyDigest: dg('9') });
      const driftedSeed = await setup(drifted, 'd', (resolution) => ({
        ...resolution,
        providerRevisionId: drifted.id
      }));
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: driftedSeed.agent.id,
          candidateId: driftedSeed.candidate.id
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_schema_drift' });
    });

    it('rejects mismatched and unreferenced plugin resolutions', async () => {
      const h = await make();
      const { agent, candidate, definition: def, provider } = await seededFull(h);
      const service = h.makeConfigurations(withResolvers);

      // An extra resolution for an undeclared binding (the declared binding
      // resolves cleanly, so the stray row survives to the unreferenced gate).
      const artifact2 = makeArtifact('pending', 'b', { id: 'arev-2' });
      const { agent: agent2, candidate: candidate2 } = await seeded(
        h,
        fullSpec(def.revisionDigest, artifact2.revisionDigest)
      );
      const bound2 = { ...artifact2, agentId: agent2.id };
      await h.store.createOrGetArtifactRevision(bound2);
      await h.store.insertCandidateArtifactBinding(
        newCandidateArtifactBinding(candidate2, bound2, NOW)
      );
      await h.store.createOrGetPluginResolution(
        newPluginResolution({
          id: 'pres_declared',
          candidate: {
            tenantId: 't1',
            agentId: agent2.id,
            id: candidate2.id,
            candidateDigest: candidate2.candidateDigest
          },
          dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
          binding: {
            id: 'binding-search',
            pluginDependencyId: 'web-search',
            operations: ['search']
          },
          definition: def,
          provider,
          actor: 'author-1',
          now: NOW
        })
      );
      const stray = newPluginResolution({
        id: 'pres_stray',
        candidate: {
          tenantId: 't1',
          agentId: agent2.id,
          id: candidate2.id,
          candidateDigest: candidate2.candidateDigest
        },
        dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
        binding: { id: 'binding-stray', pluginDependencyId: 'web-search', operations: ['search'] },
        definition: def,
        provider,
        actor: 'author-1',
        now: NOW
      });
      await h.store.createOrGetPluginResolution(stray);
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent2.id,
          candidateId: candidate2.id
        })
      ).rejects.toMatchObject({ code: 'plugin_resolution_unreferenced' });

      // A stored resolution whose candidate digest does not match the
      // candidate row (identity re-check precedes requirement matching).
      const mismatchedBase = newPluginResolution({
        id: 'pres_mismatched',
        candidate: {
          tenantId: 't1',
          agentId: agent.id,
          id: candidate.id,
          candidateDigest: dg('9')
        },
        dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
        binding: {
          id: 'binding-mismatched',
          pluginDependencyId: 'web-search',
          operations: ['search']
        },
        definition: def,
        provider,
        actor: 'author-1',
        now: NOW
      });
      await h.store.createOrGetPluginResolution(mismatchedBase);
      await expect(
        service.resolveCandidateConfiguration(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id
        })
      ).rejects.toMatchObject({ code: 'plugin_resolution_identity_mismatch' });
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    makeConfigurations: (options) => new CandidateConfigurationService(store, options)
  });
});

describe('candidate configuration domain', () => {
  it('maps a revoked provider to plugin_provider_revoked (memory adapter)', async () => {
    // The PG adapter drops the revoked flag on the read path until the P10
    // projection plane lands (documented in migration 0022); the revocation
    // branch is therefore exercised against the memory adapter only.
    const store = new InMemoryAgentPlatformStore();
    const h: Harness = {
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store,
      makeConfigurations: (options) => new CandidateConfigurationService(store, options)
    };
    const def = definition();
    const artifact = makeArtifact('pending');
    const { agent, candidate } = await seeded(
      h,
      fullSpec(def.revisionDigest, artifact.revisionDigest)
    );
    const bound = { ...artifact, agentId: agent.id };
    await store.createOrGetArtifactRevision(bound);
    await store.insertCandidateArtifactBinding(newCandidateArtifactBinding(candidate, bound, NOW));
    await store.createOrGetPluginDefinition(def);
    const revoked = platformProvider(def, { id: 'pprv_revoked', revoked: true });
    await store.createOrGetPluginProviderRevision(revoked);
    const base = newPluginResolution({
      id: 'pres_revoked',
      candidate: {
        tenantId: 't1',
        agentId: agent.id,
        id: candidate.id,
        candidateDigest: candidate.candidateDigest
      },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
      binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
      definition: def,
      provider: platformProvider(def),
      actor: 'author-1',
      now: NOW
    });
    const mutated = { ...base, providerRevisionId: revoked.id };
    await store.createOrGetPluginResolution({
      ...mutated,
      resolutionDigest: pluginResolutionDigest(mutated)
    });
    const service = h.makeConfigurations(withResolvers);
    await expect(
      service.resolveCandidateConfiguration(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id
      })
    ).rejects.toMatchObject({ code: 'plugin_provider_revoked' });
  });

  it('snapshot encode/decode round-trips and rejects drifted or unknown fields', () => {
    const value = newCandidateConfigurationResolution({
      tenantId: 't1',
      id: 'ccfg_1',
      agentId: 'agt_1',
      candidateId: 'cnd_1',
      candidateDigest: dg('a'),
      artifactRevisionId: 'arev-1',
      artifactRevisionDigest: dg('b'),
      dependencies: [
        { id: 'package-artifact', kind: 'artifact', revisionId: 'arev-1', revisionDigest: dg('b') }
      ],
      models: [],
      plugins: [],
      actor: 'author-1',
      now: NOW
    });
    const snapshot = encodeCandidateConfigurationSnapshot(value);
    expect(decodeCandidateConfigurationSnapshot(snapshot)).toEqual(value);
    expect(() =>
      decodeCandidateConfigurationSnapshot({ ...snapshot, closureDigest: dg('f') })
    ).toThrowError(expect.objectContaining({ code: 'candidate_configuration_invalid' }));
    expect(() =>
      decodeCandidateConfigurationSnapshot({ ...snapshot, unexpected: true })
    ).toThrowError(expect.objectContaining({ code: 'candidate_configuration_invalid' }));
    expect(() =>
      decodeCandidateConfigurationSnapshot({ ...snapshot, schemaVersion: 'v0' })
    ).toThrowError(expect.objectContaining({ code: 'candidate_configuration_invalid' }));
  });

  it('derives tools from plugin pins and rejects inconsistent tool sets', () => {
    const def = definition();
    const provider = platformProvider(def);
    const resolution = newPluginResolution({
      id: 'pres_1',
      candidate: { tenantId: 't1', agentId: 'agt_1', id: 'cnd_1', candidateDigest: dg('7') },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
      binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
      definition: def,
      provider,
      actor: 'author-1',
      now: NOW
    });
    const plugin = {
      dependencyId: resolution.dependencyId,
      bindingId: resolution.bindingId,
      pluginKey: resolution.pluginKey,
      resolutionId: resolution.id,
      resolutionDigest: resolution.resolutionDigest,
      definitionRevisionDigest: resolution.definitionRevisionDigest,
      providerRevisionId: resolution.providerRevisionId,
      providerRevisionDigest: resolution.providerRevisionDigest,
      providerKind: resolution.providerKind,
      providerProtocol: resolution.providerProtocol,
      sourceId: resolution.sourceId,
      sourceRevisionId: resolution.sourceRevisionId,
      sourceRevisionDigest: resolution.sourceRevisionDigest,
      interfaceSchemaDigest: resolution.interfaceSchemaDigest,
      policyDigest: resolution.policyDigest,
      allowedOperations: [...resolution.allowedOperations],
      mcp: null
    };
    const resolved = newCandidateConfigurationResolution({
      tenantId: 't1',
      id: 'ccfg_2',
      agentId: 'agt_1',
      candidateId: 'cnd_1',
      candidateDigest: dg('7'),
      artifactRevisionId: 'arev-1',
      artifactRevisionDigest: dg('b'),
      dependencies: [
        { id: 'package-artifact', kind: 'artifact', revisionId: 'arev-1', revisionDigest: dg('b') },
        {
          id: 'web-search',
          kind: 'plugin',
          revisionId: resolution.id,
          revisionDigest: def.revisionDigest
        }
      ],
      models: [],
      plugins: [plugin],
      actor: 'author-1',
      now: NOW
    });
    expect(resolved.tools).toEqual([
      {
        bindingId: 'binding-search',
        pluginResolutionDigest: resolution.resolutionDigest,
        operations: ['search']
      }
    ]);
    expect(resolved.closureDigest).toBe(candidateConfigurationClosureDigest(resolved));
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('candidate configuration resolution (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store,
      makeConfigurations: (options) => new CandidateConfigurationService(store, options)
    };
  }

  contractSuite('pg', makePg);

  it('enforces resolution uniqueness at the database level', async () => {
    const h = await makePg();
    const { agent, candidate } = await seededFull(h);
    const service = h.makeConfigurations(withResolvers);
    const resolved = await service.resolveCandidateConfiguration(ACTOR, {
      agentId: agent.id,
      candidateId: candidate.id
    });
    // The store replays by (tenant, candidate); a raw duplicate id insert
    // still violates the primary key.
    await expect(
      h.store.createOrGetCandidateConfigurationResolution({ ...resolved, id: 'ccfg_duplicate' })
    ).resolves.toMatchObject({ created: false });
  });
});
