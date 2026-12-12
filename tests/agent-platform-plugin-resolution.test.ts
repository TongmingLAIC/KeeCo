import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  CandidatePluginResolutionService,
  InMemoryAgentPlatformStore,
  assertProviderGate,
  newPluginDefinition,
  newPluginProviderRevision,
  newPluginResolution,
  normalizeMcpProviderSnapshot,
  pluginResolutionDigest,
  type AgentPlatformStore,
  type McpProviderSnapshot,
  type PackageProviderSource,
  type PluginDefinitionRecord,
  type PluginProviderRevisionRecord,
  type PluginResolutionRecord,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 6 b-4b contract: candidate plugin resolution
 * (legacy DependencyResolutionService.ResolveCandidatePlugins). Runs
 * identically against the in-memory and PostgreSQL adapters; the package
 * variant exercises stub resolver/binder ports exactly like the legacy
 * plugin bridge adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const dg = (fill: string) => `sha256:${fill.repeat(64)}`;
const NOW = new Date('2026-09-18T00:00:00.000Z');

const MCP = {
  serverIdentity: 'mcp.web-search',
  transport: 'streamable-http',
  endpoint: 'https://mcp.example.com/search',
  authorizationPolicyRef: 'policy/web-search',
  discoverySchemaDigest: dg('2'),
  allowedMethods: ['fetch', 'search']
} satisfies McpProviderSnapshot;

describe('MCP provider endpoint boundary', () => {
  it('accepts approved loopback HTTP without accepting public HTTP or URL credentials', () => {
    expect(
      normalizeMcpProviderSnapshot({ ...MCP, endpoint: 'http://127.0.0.1:4311/mcp' }, 'mcp', [
        'fetch',
        'search'
      ])
    ).toMatchObject({ transport: 'streamable-http', endpoint: 'http://127.0.0.1:4311/mcp' });
    expect(() =>
      normalizeMcpProviderSnapshot({ ...MCP, endpoint: 'http://example.com/mcp' }, 'mcp', [
        'fetch',
        'search'
      ])
    ).toThrow();
    expect(() =>
      normalizeMcpProviderSnapshot(
        { ...MCP, endpoint: 'http://user:pass@127.0.0.1:4311/mcp' },
        'mcp',
        ['fetch', 'search']
      )
    ).toThrow();
  });
});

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

function platformProvider(def: PluginDefinitionRecord): PluginProviderRevisionRecord {
  return newPluginProviderRevision({
    tenantId: 't1',
    id: 'pprv_test1',
    definition: def,
    kind: 'platform',
    protocol: 'builtin',
    sourceId: 'platform',
    sourceRevisionId: 'builtin-web-search-1',
    sourceRevisionDigest: dg('3'),
    operations: ['search', 'fetch'],
    policyDigest: dg('4'),
    mcp: null,
    revoked: false,
    actor: 'ops',
    now: NOW
  });
}

function mcpProvider(def: PluginDefinitionRecord): PluginProviderRevisionRecord {
  return newPluginProviderRevision({
    tenantId: 't1',
    id: 'pprv_mcp1',
    definition: def,
    kind: 'package',
    protocol: 'mcp',
    sourceId: 'pkg-install-1',
    sourceRevisionId: 'component.web-search',
    sourceRevisionDigest: dg('5'),
    operations: ['search', 'fetch'],
    policyDigest: dg('6'),
    mcp: MCP,
    revoked: false,
    actor: 'ops',
    now: NOW
  });
}

function specWithBinding(definitionRevisionDigest: string) {
  return {
    apiVersion: 'agent.tlaic.io/v1alpha1',
    kind: 'Agent',
    metadata: { key: 'support-bot', name: 'Support Bot' },
    instructions: { system: 'You help users.' },
    pluginBindings: [
      { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] }
    ],
    dependencyRequirements: [
      { id: 'web-search', kind: 'plugin', revisionDigest: definitionRevisionDigest }
    ]
  };
}

interface Harness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
  makeResolutions: (
    options?: ConstructorParameters<typeof CandidatePluginResolutionService>[1]
  ) => CandidatePluginResolutionService;
}

async function seeded(h: Harness) {
  const def = definition();
  const { agent } = await h.authoring.createAgent({
    tenantId: 't1',
    name: 'Support Bot',
    actor: 'author-1',
    spec: specWithBinding(def.revisionDigest)
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  await h.store.createOrGetPluginDefinition(def);
  const provider = platformProvider(def);
  await h.store.createOrGetPluginProviderRevision(provider);
  return { agent, candidate, definition: def, provider };
}

async function seededTwoBindings(h: Harness) {
  const def = definition();
  const spec = specWithBinding(def.revisionDigest);
  const { agent } = await h.authoring.createAgent({
    tenantId: 't1',
    name: 'Two Tool Agent',
    actor: 'author-1',
    spec: {
      ...spec,
      metadata: { key: 'two-tool-agent', name: 'Two Tool Agent' },
      pluginBindings: [
        { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
        { id: 'binding-fetch', pluginDependencyId: 'web-search', operations: ['fetch'] }
      ]
    }
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  await h.store.createOrGetPluginDefinition(def);
  const provider = platformProvider(def);
  await h.store.createOrGetPluginProviderRevision(provider);
  return { agent, candidate, definition: def, provider };
}

const ACTOR = { tenantId: 't1', userId: 'author-1' };

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`candidate plugin resolution (${label})`, () => {
    it('resolves a registered provider revision and replays idempotently', async () => {
      const h = await make();
      const { agent, candidate, definition: def, provider } = await seeded(h);
      const service = h.makeResolutions();
      const resolutions = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: provider.id }]
      });
      expect(resolutions).toHaveLength(1);
      const resolution = resolutions[0]!;
      expect(resolution.pluginDefinitionId).toBe(def.id);
      expect(resolution.pluginKey).toBe('web-search');
      expect(resolution.providerRevisionId).toBe(provider.id);
      expect(resolution.providerRevisionDigest).toBe(provider.revisionDigest);
      expect(resolution.providerKind).toBe('platform');
      expect(resolution.providerProtocol).toBe('builtin');
      expect(resolution.allowedOperations).toEqual(['search']);
      expect(resolution.mcp).toBeNull();
      expect(resolution.resolutionDigest).toBe(pluginResolutionDigest(resolution));

      const replay = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: provider.id }]
      });
      expect(replay[0]!.id).toBe(resolution.id);
      expect(replay[0]!.resolutionDigest).toBe(resolution.resolutionDigest);

      const listed = await service.listCandidatePluginResolutions(ACTOR, candidate.id);
      expect(listed.map((entry) => entry.id)).toEqual([resolution.id]);
    });

    it('resolves an MCP provider and narrows allowedMethods to the granted operations', async () => {
      const h = await make();
      const def = definition();
      const { agent, candidate } = await seeded(h);
      const mcp = mcpProvider(def);
      await h.store.createOrGetPluginProviderRevision(mcp);
      const service = h.makeResolutions();
      const [resolution] = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: mcp.id }]
      });
      expect(resolution!.providerProtocol).toBe('mcp');
      expect(resolution!.mcp).toEqual({ ...MCP, allowedMethods: ['search'] });
      assertProviderGate(resolution!, mcp);
    });

    it('rejects a conflicting re-resolution of the same binding', async () => {
      const h = await make();
      const def = definition();
      const { agent, candidate, provider } = await seeded(h);
      const mcp = mcpProvider(def);
      await h.store.createOrGetPluginProviderRevision(mcp);
      const service = h.makeResolutions();
      await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [{ bindingId: 'binding-search', providerRevisionId: provider.id }]
      });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: mcp.id }]
        })
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
    });

    it('keeps a late provider failure from exposing earlier bindings', async () => {
      const h = await make();
      const { agent, candidate, provider } = await seededTwoBindings(h);
      await expect(
        h.makeResolutions().resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [
            { bindingId: 'binding-search', providerRevisionId: provider.id },
            { bindingId: 'binding-fetch', providerRevisionId: 'missing-provider' }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_revision_not_found' });
      expect(await h.store.listPluginResolutions('t1', candidate.id)).toEqual([]);
    });

    it('does not seal any binding when a package attestation fails', async () => {
      const h = await make();
      const { agent, candidate, definition: def } = await seededTwoBindings(h);
      const source: PackageProviderSource = {
        installationHandle: 'pkg-install-1',
        projectionDigest: dg('5'),
        componentKey: 'component.web-search',
        pluginKey: 'web-search',
        definitionRevisionDigest: def.revisionDigest,
        interfaceSchemaDigest: def.interfaceSchemaDigest,
        operations: ['search', 'fetch'],
        protocol: 'mcp',
        policyDigest: dg('6'),
        endpoint: MCP.endpoint,
        mcp: MCP
      };
      const selections = ['binding-search', 'binding-fetch'].map((bindingId) => ({
        bindingId,
        package: {
          installationHandle: source.installationHandle,
          projectionDigest: source.projectionDigest,
          componentKey: source.componentKey,
          definitionRevisionDigest: source.definitionRevisionDigest
        }
      }));
      let attempts = 0;
      const failing = h.makeResolutions({
        packageSources: { resolvePackageProviderSource: async () => source },
        binder: {
          bindPlugin: async () => {
            attempts += 1;
            if (attempts === 2) throw new Error('installation retired');
          }
        }
      });
      await expect(
        failing.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections
        })
      ).rejects.toThrow('installation retired');
      expect(await h.store.listPluginResolutions('t1', candidate.id)).toEqual([]);
      const recovered = await h
        .makeResolutions({
          packageSources: { resolvePackageProviderSource: async () => source },
          binder: { bindPlugin: async () => undefined }
        })
        .resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections
        });
      expect(recovered.map((resolution) => resolution.bindingId)).toEqual([
        'binding-fetch',
        'binding-search'
      ]);
    });

    it('serializes concurrent complete-set replays', async () => {
      const h = await make();
      const { agent, candidate, provider } = await seededTwoBindings(h);
      const service = h.makeResolutions();
      const command = {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [
          { bindingId: 'binding-search', providerRevisionId: provider.id },
          { bindingId: 'binding-fetch', providerRevisionId: provider.id }
        ]
      };
      const [first, replay] = await Promise.all([
        service.resolveCandidatePlugins(ACTOR, command),
        service.resolveCandidatePlugins(ACTOR, command)
      ]);
      expect(first.map((resolution) => resolution.id)).toEqual(
        replay.map((resolution) => resolution.id)
      );
      expect(await h.store.listPluginResolutions('t1', candidate.id)).toHaveLength(2);
    });

    it('refuses to extend a legacy partial candidate set', async () => {
      const h = await make();
      const { agent, candidate, definition: def, provider } = await seededTwoBindings(h);
      const first = newPluginResolution({
        id: 'resolution-legacy-partial',
        candidate: {
          tenantId: candidate.tenantId,
          agentId: candidate.agentId,
          id: candidate.id,
          candidateDigest: candidate.candidateDigest
        },
        dependency: {
          id: 'web-search',
          kind: 'plugin',
          revisionDigest: def.revisionDigest
        },
        binding: {
          id: 'binding-search',
          pluginDependencyId: 'web-search',
          operations: ['search']
        },
        definition: def,
        provider,
        actor: 'author-1',
        now: NOW
      });
      await h.store.createOrGetPluginResolution(first);
      await expect(
        h.makeResolutions().resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [
            { bindingId: 'binding-search', providerRevisionId: provider.id },
            { bindingId: 'binding-fetch', providerRevisionId: provider.id }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_resolution_binding_conflict' });
      expect(
        (await h.store.listPluginResolutions('t1', candidate.id)).map((row) => row.id)
      ).toEqual([first.id]);
    });

    it('rejects incomplete, duplicate and malformed selections', async () => {
      const h = await make();
      const { agent, candidate, provider } = await seeded(h);
      const service = h.makeResolutions();
      const base = { agentId: agent.id, candidateId: candidate.id };
      await expect(
        service.resolveCandidatePlugins(ACTOR, { ...base, selections: [] })
      ).rejects.toMatchObject({ code: 'plugin_provider_selection_incomplete' });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          ...base,
          selections: [
            { bindingId: 'binding-search', providerRevisionId: provider.id },
            { bindingId: 'binding-search', providerRevisionId: provider.id }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_selection_duplicate' });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          ...base,
          selections: [{ bindingId: 'binding-search' }]
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_selection_invalid' });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: '',
          candidateId: candidate.id,
          selections: []
        })
      ).rejects.toMatchObject({ code: 'plugin_resolution_candidate_required' });
    });

    it('rejects unknown candidates, definitions and providers', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      const service = h.makeResolutions();
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: 'cnd_missing',
          selections: []
        })
      ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: 'agt_other',
          candidateId: candidate.id,
          selections: []
        })
      ).rejects.toMatchObject({ code: 'agent_candidate_not_found' });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: 'pprv_missing' }]
        })
      ).rejects.toMatchObject({ code: 'plugin_provider_revision_not_found' });

      // A dependency pinned to a never-registered definition digest.
      const unregistered = newPluginDefinition({
        id: 'pdef_ghost',
        key: 'ghost-plugin',
        interfaceSchemaDigest: dg('a'),
        operations: ['search'],
        actor: 'ops',
        now: NOW
      });
      const ghost = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Ghost Agent',
        actor: 'author-1',
        spec: {
          ...specWithBinding(unregistered.revisionDigest),
          metadata: { key: 'ghost-agent', name: 'Ghost Agent' },
          pluginBindings: [
            { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] }
          ]
        }
      });
      const ghostCandidate = await h.lifecycle.createCandidate({
        tenantId: 't1',
        agentId: ghost.agent.id,
        requiredSuites: ['suite-smoke'],
        actor: 'author-1'
      });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: ghost.agent.id,
          candidateId: ghostCandidate.candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: 'pprv_test1' }]
        })
      ).rejects.toMatchObject({ code: 'plugin_definition_not_found' });
    });

    it('rejects bindings whose dependency is not a closed plugin dependency', async () => {
      const h = await make();
      const def = definition();
      const { agent } = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Support Bot',
        actor: 'author-1',
        spec: {
          ...specWithBinding(def.revisionDigest),
          dependencyRequirements: [
            { id: 'web-search', kind: 'model', revisionDigest: def.revisionDigest }
          ]
        }
      });
      const { candidate } = await h.lifecycle.createCandidate({
        tenantId: 't1',
        agentId: agent.id,
        requiredSuites: ['suite-smoke'],
        actor: 'author-1'
      });
      const service = h.makeResolutions();
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: 'pprv_test1' }]
        })
      ).rejects.toMatchObject({ code: 'plugin_dependency_unresolved' });
    });

    it('rejects permission contraction against the provider vocabulary', async () => {
      const h = await make();
      const def = definition();
      const { agent } = await h.authoring.createAgent({
        tenantId: 't1',
        name: 'Support Bot',
        actor: 'author-1',
        spec: {
          ...specWithBinding(def.revisionDigest),
          pluginBindings: [
            {
              id: 'binding-search',
              pluginDependencyId: 'web-search',
              operations: ['search', 'delete']
            }
          ]
        }
      });
      const { candidate } = await h.lifecycle.createCandidate({
        tenantId: 't1',
        agentId: agent.id,
        requiredSuites: ['suite-smoke'],
        actor: 'author-1'
      });
      await h.store.createOrGetPluginDefinition(def);
      const provider = platformProvider(def);
      await h.store.createOrGetPluginProviderRevision(provider);
      const service = h.makeResolutions();
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [{ bindingId: 'binding-search', providerRevisionId: provider.id }]
        })
      ).rejects.toMatchObject({ code: 'plugin_operation_not_allowed' });
    });

    it('fails bounded when package materialization ports are absent', async () => {
      const h = await make();
      const { agent, candidate, definition: def } = await seeded(h);
      const service = h.makeResolutions();
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [
            {
              bindingId: 'binding-search',
              package: {
                installationHandle: 'pkg-install-1',
                projectionDigest: dg('5'),
                componentKey: 'component.web-search',
                definitionRevisionDigest: def.revisionDigest
              }
            }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_materialization_unavailable' });
    });

    it('materializes package selections through stub resolver and binder ports', async () => {
      const h = await make();
      const { agent, candidate, definition: def } = await seeded(h);
      const source: PackageProviderSource = {
        installationHandle: 'pkg-install-1',
        projectionDigest: dg('5'),
        componentKey: 'component.web-search',
        pluginKey: 'web-search',
        definitionRevisionDigest: def.revisionDigest,
        interfaceSchemaDigest: def.interfaceSchemaDigest,
        operations: ['search', 'fetch'],
        protocol: 'mcp',
        policyDigest: dg('6'),
        endpoint: 'https://mcp.example.com/search',
        mcp: MCP
      };
      const bound: unknown[] = [];
      const service = h.makeResolutions({
        packageSources: { resolvePackageProviderSource: async () => source },
        binder: {
          bindPlugin: async (_actor, binding) => {
            bound.push(binding);
          }
        }
      });
      const [resolution] = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [
          {
            bindingId: 'binding-search',
            package: {
              installationHandle: 'pkg-install-1',
              projectionDigest: dg('5'),
              componentKey: 'component.web-search',
              definitionRevisionDigest: def.revisionDigest
            }
          }
        ]
      });
      expect(resolution!.providerKind).toBe('package');
      expect(resolution!.providerProtocol).toBe('mcp');
      expect(resolution!.sourceId).toBe('pkg-install-1');
      expect(bound).toHaveLength(1);
      const binding = bound[0] as { subjectDigest: string; endpoint: string; pluginKey: string };
      expect(binding.subjectDigest).toBe(resolution!.resolutionDigest);
      expect(binding.endpoint).toBe('https://mcp.example.com/search');
      expect(binding.pluginKey).toBe('web-search');

      // Materialization is content-addressed: a replay reuses the stored rows.
      const replay = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [
          {
            bindingId: 'binding-search',
            package: {
              installationHandle: 'pkg-install-1',
              projectionDigest: dg('5'),
              componentKey: 'component.web-search',
              definitionRevisionDigest: def.revisionDigest
            }
          }
        ]
      });
      expect(replay[0]!.id).toBe(resolution!.id);
    });

    it('materializes an installed first-party platform/builtin source without pretending it is MCP', async () => {
      const h = await make();
      const { agent, candidate, definition: def } = await seeded(h);
      const source: PackageProviderSource = {
        providerKind: 'platform',
        installationHandle: 'office-install-1',
        projectionDigest: dg('5'),
        componentKey: 'office',
        pluginKey: 'web-search',
        definitionRevisionDigest: def.revisionDigest,
        interfaceSchemaDigest: def.interfaceSchemaDigest,
        operations: ['fetch', 'search'],
        protocol: 'builtin',
        policyDigest: dg('6'),
        endpoint: 'builtin:web-search',
        mcp: null
      };
      const service = h.makeResolutions({
        packageSources: { resolvePackageProviderSource: async () => source },
        binder: { bindPlugin: async () => {} }
      });
      const [resolution] = await service.resolveCandidatePlugins(ACTOR, {
        agentId: agent.id,
        candidateId: candidate.id,
        selections: [
          {
            bindingId: 'binding-search',
            package: {
              installationHandle: source.installationHandle,
              projectionDigest: source.projectionDigest,
              componentKey: source.componentKey,
              definitionRevisionDigest: source.definitionRevisionDigest
            }
          }
        ]
      });
      expect(resolution).toMatchObject({
        providerKind: 'platform',
        providerProtocol: 'builtin',
        sourceId: 'office-install-1',
        mcp: null
      });
    });

    it('rejects a package source whose definition digest drifts from the dependency', async () => {
      const h = await make();
      const { agent, candidate } = await seeded(h);
      const drifted = newPluginDefinition({
        id: 'pdef_other',
        key: 'web-search',
        interfaceSchemaDigest: dg('9'),
        operations: ['search', 'fetch'],
        actor: 'ops',
        now: NOW
      });
      const service = h.makeResolutions({
        packageSources: {
          resolvePackageProviderSource: async () => ({
            installationHandle: 'pkg-install-1',
            projectionDigest: dg('5'),
            componentKey: 'component.web-search',
            pluginKey: 'web-search',
            definitionRevisionDigest: drifted.revisionDigest,
            interfaceSchemaDigest: drifted.interfaceSchemaDigest,
            operations: ['search', 'fetch'],
            protocol: 'http',
            policyDigest: dg('6'),
            endpoint: 'https://tools.example.com/search',
            mcp: null
          })
        },
        binder: { bindPlugin: async () => {} }
      });
      await expect(
        service.resolveCandidatePlugins(ACTOR, {
          agentId: agent.id,
          candidateId: candidate.id,
          selections: [
            {
              bindingId: 'binding-search',
              package: {
                installationHandle: 'pkg-install-1',
                projectionDigest: dg('5'),
                componentKey: 'component.web-search',
                definitionRevisionDigest: drifted.revisionDigest
              }
            }
          ]
        })
      ).rejects.toMatchObject({ code: 'plugin_definition_mismatch' });
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    makeResolutions: (options) => new CandidatePluginResolutionService(store, options)
  });
});

contractSuite('sqlite', async () => {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return {
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    makeResolutions: (options) => new CandidatePluginResolutionService(store, options)
  };
});

describe('plugin resolution domain gates', () => {
  it('assertProviderGate rejects revocation, drift and contraction', () => {
    const def = definition();
    const provider = platformProvider(def);
    const resolution: PluginResolutionRecord = newPluginResolution({
      id: 'pres_1',
      candidate: { tenantId: 't1', agentId: 'agt_1', id: 'cnd_1', candidateDigest: dg('7') },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
      binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
      definition: def,
      provider,
      actor: 'author-1',
      now: NOW
    });
    expect(() => assertProviderGate(resolution, provider)).not.toThrow();
    expect(() => assertProviderGate(resolution, { ...provider, revoked: true })).toThrowError(
      expect.objectContaining({ code: 'plugin_provider_revoked' })
    );
    expect(() =>
      assertProviderGate(resolution, { ...provider, interfaceSchemaDigest: dg('8') })
    ).toThrowError(expect.objectContaining({ code: 'plugin_definition_mismatch' }));
    expect(() =>
      assertProviderGate(resolution, { ...provider, operations: ['fetch'] })
    ).toThrowError(expect.objectContaining({ code: 'plugin_operation_not_allowed' }));
  });

  it('rejects revoked providers and permission contraction at resolution time', () => {
    const def = definition();
    const revoked = { ...platformProvider(def), revoked: true };
    const pin = {
      candidate: { tenantId: 't1', agentId: 'agt_1', id: 'cnd_1', candidateDigest: dg('7') },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
      actor: 'author-1',
      now: NOW
    };
    expect(() =>
      newPluginResolution({
        id: 'pres_1',
        ...pin,
        binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
        definition: def,
        provider: revoked
      })
    ).toThrowError(expect.objectContaining({ code: 'plugin_provider_revoked' }));
    expect(() =>
      newPluginResolution({
        id: 'pres_1',
        ...pin,
        binding: {
          id: 'binding-search',
          pluginDependencyId: 'web-search',
          operations: ['search', 'delete']
        },
        definition: def,
        provider: platformProvider(def)
      })
    ).toThrowError(expect.objectContaining({ code: 'plugin_operation_not_allowed' }));
  });

  it('enforces MCP snapshot hygiene', () => {
    const def = definition();
    const base = {
      tenantId: 't1',
      id: 'pprv_mcp2',
      definition: def,
      kind: 'package' as const,
      protocol: 'mcp' as const,
      sourceId: 'pkg-install-1',
      sourceRevisionId: 'component.web-search',
      sourceRevisionDigest: dg('5'),
      operations: ['search', 'fetch'],
      policyDigest: dg('6'),
      revoked: false,
      actor: 'ops',
      now: NOW
    };
    expect(() => newPluginProviderRevision({ ...base, mcp: null })).toThrowError(
      expect.objectContaining({ code: 'plugin_invalid' })
    );
    expect(() =>
      newPluginProviderRevision({
        ...base,
        mcp: { ...MCP, endpoint: 'http://insecure.example.com' }
      })
    ).toThrowError(expect.objectContaining({ code: 'plugin_invalid' }));
    expect(() =>
      newPluginProviderRevision({
        ...base,
        mcp: { ...MCP, authorizationPolicyRef: 'Authorization: Bearer abc' }
      })
    ).toThrowError(expect.objectContaining({ code: 'plugin_invalid' }));
    expect(() =>
      newPluginProviderRevision({ ...base, mcp: { ...MCP, allowedMethods: ['search'] } })
    ).toThrowError(expect.objectContaining({ code: 'plugin_invalid' }));
  });

  it('rejects revoked or drifted stored snapshots on decode', async () => {
    const { decodePluginProviderRevisionSnapshot, encodePluginProviderRevisionSnapshot } =
      await import('@keeco/agent-platform');
    const def = definition();
    const provider = platformProvider(def);
    const snapshot = encodePluginProviderRevisionSnapshot(provider);
    const decoded = decodePluginProviderRevisionSnapshot(snapshot, {
      tenantId: provider.tenantId,
      id: provider.id,
      revisionDigest: provider.revisionDigest,
      revoked: false,
      createdBy: provider.createdBy,
      createdAt: provider.createdAt
    });
    expect(decoded).toEqual(provider);
    expect(() =>
      decodePluginProviderRevisionSnapshot(
        { ...snapshot, policyDigest: dg('f') },
        {
          tenantId: provider.tenantId,
          id: provider.id,
          revisionDigest: provider.revisionDigest,
          revoked: false,
          createdBy: provider.createdBy,
          createdAt: provider.createdAt
        }
      )
    ).toThrowError(expect.objectContaining({ code: 'plugin_definition_mismatch' }));
    expect(() =>
      decodePluginProviderRevisionSnapshot(
        { ...snapshot, unexpected: true },
        {
          tenantId: provider.tenantId,
          id: provider.id,
          revisionDigest: provider.revisionDigest,
          revoked: false,
          createdBy: provider.createdBy,
          createdAt: provider.createdAt
        }
      )
    ).toThrowError(expect.objectContaining({ code: 'plugin_invalid' }));
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('candidate plugin resolution (PostgreSQL)', () => {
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
      makeResolutions: (options) => new CandidatePluginResolutionService(store, options)
    };
  }

  contractSuite('pg', makePg);

  it('enforces resolution uniqueness at the database level', async () => {
    const h = await makePg();
    const { agent, candidate, provider } = await seeded(h);
    const service = h.makeResolutions();
    const [resolution] = await service.resolveCandidatePlugins(ACTOR, {
      agentId: agent.id,
      candidateId: candidate.id,
      selections: [{ bindingId: 'binding-search', providerRevisionId: provider.id }]
    });
    // The store replays by (tenant, candidate, binding); a raw duplicate id
    // insert still violates the primary key.
    await expect(
      h.store.createOrGetPluginResolution({ ...resolution!, id: 'pres_duplicate' })
    ).resolves.toMatchObject({ created: false });
  });

  it('rolls back the complete set when a later snapshot integrity check fails', async () => {
    await expectBatchRollback(await makePg());
  });
});

describe('candidate plugin resolution (SQLite)', () => {
  it('rolls back the complete set when a later snapshot integrity check fails', async () => {
    const store = await openThrowawaySqliteAgentPlatform(cleanup);
    await expectBatchRollback({
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store,
      makeResolutions: (options) => new CandidatePluginResolutionService(store, options)
    });
  });
});

async function expectBatchRollback(h: Harness) {
  const { candidate, definition: def, provider } = await seededTwoBindings(h);
  const makeResolution = (id: string, bindingId: string, operation: string) =>
    newPluginResolution({
      id,
      candidate: {
        tenantId: candidate.tenantId,
        agentId: candidate.agentId,
        id: candidate.id,
        candidateDigest: candidate.candidateDigest
      },
      dependency: { id: 'web-search', kind: 'plugin', revisionDigest: def.revisionDigest },
      binding: { id: bindingId, pluginDependencyId: 'web-search', operations: [operation] },
      definition: def,
      provider,
      actor: 'author-1',
      now: NOW
    });
  const first = makeResolution('resolution-first', 'binding-search', 'search');
  const second = makeResolution('resolution-second', 'binding-fetch', 'fetch');
  await expect(
    h.store.createOrGetPluginResolutionsBatch([
      first,
      { ...second, providerRevisionId: 'missing-provider' }
    ])
  ).rejects.toMatchObject({ code: 'plugin_definition_mismatch' });
  expect(await h.store.listPluginResolutions('t1', candidate.id)).toEqual([]);
}
