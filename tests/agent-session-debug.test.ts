// Verified 2026-10-10 (verification round 1): 30/30 passed after fixture fixes
// (plugin key/operation charset, revalidator wiring, shared sealed plugin).
// Client-side suites in the same matrix are fixed but not yet re-run.
//
// Agent session debug (计划 2026-10-09 agent-development-plan):
//
// - T1/T2: isolated draft snapshots pin unsaved edits; plugin bindings seal
//   through the SAME candidate-resolution contract publish uses, and every
//   later resolve re-verifies provider/revocation facts.
// - T3: the full chain — selection → sealed tool definition → model call →
//   argument validation → execution → ledger events → return, plus the
//   controlled write-operation approval gate.
// - T4: bound workflows pin through the workflow admission port.
// - T8 快照期限与租约: the 24h window bounds NEW admission only
//   (resolve) while already-admitted runs revalidate without it
//   (revalidateForExecution); tampered digests and removed snapshots refuse
//   both paths immediately.
// - T8 调试配额: the session preflight bounds fresh debug admissions per
//   user; inherited bindings and other users never consume the slot.
// - T8 保留槽位: debug dispatch capacity is reserved (queued debug runs
//   wait, never fail; ordinary runs keep claiming; the throttle is
//   observed once per episode).
// - T8 快照清理: expired unreferenced debug snapshots purge; referenced and
//   younger rows retain.
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentAuthoringService,
  CandidatePluginResolutionService,
  InMemoryAgentPlatformStore,
  isGraphAgentSpec,
  newPluginDefinition,
  newPluginProviderRevision,
  parseAgentSpec,
  WorkflowAuthoringService,
  type AgentAuthoringSnapshotRecord,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import {
  AgentSessionDebugAuthority,
  WorkflowTaskTarget,
  createAgentRunSessionExecutionPort,
  createDebugRunQuota
} from '@keeco/execution-plane';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  LocalTrustedTarget,
  EchoModelAdapter,
  buildExecutionBinding,
  BINDING_COMPILER_VERSION,
  createPluginTarget,
  DEFAULT_RUN_BUDGET,
  isBindingIntact,
  prepareToolInput,
  type GraphConfigurationView,
  type BoundWorkflowTask,
  type InstalledReleaseView,
  type ModelClient,
  type PluginOperationContext,
  type PluginOperationExecutor,
  type ReleaseConfigurationView
} from '@keeco/agent-runtime';
import {
  compileGraphPlan,
  graphObject,
  nextAgentStepDecision,
  parseGraphValue,
  type GraphDriverState,
  type GraphExecutionPort
} from '@keeco/agent-runtime/graph';
import type { ModelPublicationRevisionService } from '@keeco/model-gateway';
import {
  fixtures,
  baseNode,
  compile,
  definition,
  edge,
  end,
  ref,
  start
} from './helpers/graph-driver-fixtures.js';
import {
  graphPrincipal,
  graphAgent,
  graphDigest,
  graphReleaseFixture,
  twoModelPlan
} from './helpers/graph-bound-fixture.js';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  createMemorySessionCore,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';
import {
  runBudgetSchema,
  sessionSubmissionRequestSchema,
  type SideEffect,
  type ToolApprovalMode
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { runApproval } from './helpers/permission-policy.js';

async function snapshotFixture() {
  const store = new InMemoryAgentPlatformStore();
  const authoring = new AgentAuthoringService(store);
  const spec = parseAgentSpec(fixtures.runnableAgent);
  const modelDigest = `sha256:${createHash('sha256').update('debug-model-fixture').digest('hex')}`;
  spec.dependencyRequirements = spec.dependencyRequirements.map((d) =>
    d.kind === 'model' ? { ...d, revisionDigest: modelDigest } : d
  );
  const { agent } = await authoring.createAgent({
    tenantId: graphPrincipal.tenantId,
    actor: graphPrincipal.subject.id,
    name: 'Debug',
    spec
  });
  let now = new Date();
  const resolve = vi.fn(async () => ({
    modelId: 'model-fixture',
    catalogId: 'catalog-fixture',
    providerId: 'provider',
    providerRouteId: 'route',
    upstreamProtocol: 'openai.chat',
    upstreamModelId: 'model',
    baseUrl: 'https://example.invalid',
    revisionDigest: modelDigest
  }));
  const authority = new AgentSessionDebugAuthority({
    store,
    models: { resolve } as unknown as ModelPublicationRevisionService,
    now: () => now
  });
  return {
    store,
    spec,
    agent,
    authority,
    resolve,
    expire: () => {
      now = new Date(now.getTime() + 24 * 3600_000);
    }
  };
}

// Plugin identifiers are [a-z0-9][a-z0-9_-]* — no slashes (isNormalizedPluginIdentifier).
const DEBUG_PLUGIN_KEY = 'acme-tools';

/**
 * T2 plugin-seal fixture: a registered definition/provider pair in the real
 * in-memory store, a draft spec binding one operation of it, and the debug
 * authority wired to the SAME CandidatePluginResolutionService contract the
 * publish flow uses.
 */
async function pluginSnapshotFixture() {
  const store = new InMemoryAgentPlatformStore();
  const authoring = new AgentAuthoringService(store);
  const spec = parseAgentSpec(fixtures.runnableAgent);
  const modelDigest = `sha256:${createHash('sha256').update('debug-model-fixture').digest('hex')}`;
  const interfaceDigest = `sha256:${createHash('sha256').update('debug-plugin-interface').digest('hex')}`;
  const policyDigest = `sha256:${createHash('sha256').update('debug-plugin-policy').digest('hex')}`;
  const projectionDigest = `sha256:${createHash('sha256').update('debug-plugin-projection').digest('hex')}`;
  const { definition: pluginDefinition } = await store.createOrGetPluginDefinition(
    newPluginDefinition({
      id: 'plug_debug0001',
      key: DEBUG_PLUGIN_KEY,
      interfaceSchemaDigest: interfaceDigest,
      operations: ['search_query', 'extra_op'],
      actor: graphPrincipal.subject.id,
      now: new Date()
    })
  );
  const { provider } = await store.createOrGetPluginProviderRevision(
    newPluginProviderRevision({
      tenantId: graphPrincipal.tenantId,
      id: 'pprovd_debug001',
      definition: pluginDefinition,
      kind: 'package',
      protocol: 'http',
      sourceId: 'pi_debug0001',
      sourceRevisionId: 'comp_debug0001',
      sourceRevisionDigest: projectionDigest,
      operations: ['search_query', 'extra_op'],
      policyDigest,
      mcp: null,
      revoked: false,
      actor: graphPrincipal.subject.id,
      now: new Date()
    })
  );
  spec.dependencyRequirements = spec.dependencyRequirements.map((d) =>
    d.kind === 'model' ? { ...d, revisionDigest: modelDigest } : d
  );
  spec.dependencyRequirements.push({
    id: DEBUG_PLUGIN_KEY,
    kind: 'plugin',
    revisionDigest: pluginDefinition.revisionDigest
  });
  spec.pluginBindings.push({
    id: 'pbd_debug0001',
    pluginDependencyId: DEBUG_PLUGIN_KEY,
    operations: ['search_query']
  });
  const { agent } = await authoring.createAgent({
    tenantId: graphPrincipal.tenantId,
    actor: graphPrincipal.subject.id,
    name: 'DebugPlugin',
    spec
  });
  const models = {
    resolve: vi.fn(async () => ({
      modelId: 'model-fixture',
      catalogId: 'catalog-fixture',
      providerId: 'provider',
      providerRouteId: 'route',
      upstreamProtocol: 'openai.chat',
      upstreamModelId: 'model',
      baseUrl: 'https://example.invalid',
      revisionDigest: modelDigest
    }))
  } as unknown as ModelPublicationRevisionService;
  const pluginResolutions = new CandidatePluginResolutionService(store);
  const authorityOver = (overridden: AgentPlatformStore) =>
    new AgentSessionDebugAuthority({ store: overridden, models, pluginResolutions });
  return {
    store,
    spec,
    agent,
    pluginDefinition,
    provider,
    digests: { interfaceDigest, policyDigest, projectionDigest },
    models,
    authority: authorityOver(store),
    authorityOver
  };
}

type ProviderRevision = Awaited<
  ReturnType<InMemoryAgentPlatformStore['getPluginProviderRevision']>
>;

/**
 * Simulates provider death BETWEEN sealing and a later resolve: the in-memory
 * store has no revoke API, so the wrapper mutates only what resolve() reads.
 */
function storeWithProviderMutation(
  store: InMemoryAgentPlatformStore,
  mutate: (found: NonNullable<ProviderRevision>) => ProviderRevision
): AgentPlatformStore {
  return new Proxy(store, {
    get(target, property) {
      if (property === 'getPluginProviderRevision')
        return async (tenantId: string, id: string): Promise<ProviderRevision> => {
          const found = await target.getPluginProviderRevision(tenantId, id);
          return found ? mutate(found) : null;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as InMemoryAgentPlatformStore;
}

/** T8: poll the in-memory ledger until a run reaches a terminal-ish status. */
async function waitForRunStatus(
  store: Pick<InMemoryRunStore, 'getRun'>,
  runId: string,
  status: string
) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const run = await store.getRun(runId);
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const run = await store.getRun(runId);
  throw new Error(`run ${runId} never reached ${status} (now ${run?.status ?? 'missing'})`);
}

describe('isolated Agent draft snapshots', () => {
  it('pins unsaved instructions without changing the saved draft or Agent identity', async () => {
    const f = await snapshotFixture();
    const before = await f.store.getDraft(graphPrincipal.tenantId, f.agent.id);
    const changed = structuredClone(f.spec);
    changed.instructions.system = 'Draft only';
    const reference = await f.authority.create(
      { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id },
      f.agent.id,
      changed
    );
    changed.instructions.system = 'Later edits';
    const resolved = await f.authority.resolve(graphPrincipal, reference);
    expect(resolved.spec.instructions?.system).toBe('Draft only');
    expect(await f.store.getDraft(graphPrincipal.tenantId, f.agent.id)).toEqual(before);
    expect(await f.store.getAgent(graphPrincipal.tenantId, f.agent.id)).toEqual(f.agent);
  });
  it('rejects other owners, tenants, expired snapshots and tampered digests', async () => {
    const f = await snapshotFixture();
    await expect(
      f.authority.create(
        { tenantId: graphPrincipal.tenantId, userId: 'someone-else' },
        f.agent.id,
        f.spec
      )
    ).rejects.toThrow();
    const ref = await f.authority.create(
      { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id },
      f.agent.id,
      f.spec
    );
    await expect(
      f.authority.resolve({ ...graphPrincipal, tenantId: 'other' }, ref)
    ).rejects.toThrow();
    await expect(
      f.authority.resolve(graphPrincipal, { ...ref, behaviorDigest: `sha256:${'b'.repeat(64)}` })
    ).rejects.toThrow();
    f.expire();
    await expect(f.authority.resolve(graphPrincipal, ref)).rejects.toThrow();
  });
  it('refuses unsupported sandbox rather than silently running outside it', async () => {
    const f = await snapshotFixture();
    await expect(
      f.authority.create(
        { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id },
        f.agent.id,
        { ...f.spec, executionRequirements: { ...f.spec.executionRequirements, sandbox: true } }
      )
    ).rejects.toThrow();
    expect(f.resolve).not.toHaveBeenCalled();
  });
});

describe('debug plugin capability sealing (T2)', () => {
  it('seals selections through the candidate-resolution contract and projects release-shaped pins', async () => {
    const f = await pluginSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec, [
      { bindingId: 'pbd_debug0001', providerRevisionId: f.provider.id }
    ]);
    const snapshot = await f.store.getAgentSnapshot(graphPrincipal.tenantId, reference.snapshotId);
    const seal = snapshot?.capabilityResolutions[0];
    expect(seal).toMatchObject({
      tenantId: graphPrincipal.tenantId,
      agentId: f.agent.id,
      snapshotId: reference.snapshotId,
      dependencyId: DEBUG_PLUGIN_KEY,
      bindingId: 'pbd_debug0001',
      pluginKey: DEBUG_PLUGIN_KEY,
      allowedOperations: ['search_query'],
      providerRevisionId: f.provider.id
    });
    const resolved = await f.authority.resolve(graphPrincipal, reference);
    // The pin is exactly the shape installed releases seal into their
    // configuration.plugins — same contract, evidence source is the snapshot.
    if (!resolved.configuration) throw new Error('Expected resolved configuration');
    expect(resolved.configuration.plugins).toEqual([
      {
        bindingId: 'pbd_debug0001',
        dependencyId: DEBUG_PLUGIN_KEY,
        pluginKey: DEBUG_PLUGIN_KEY,
        resolutionDigest: seal!.sealDigest,
        definitionRevisionDigest: f.pluginDefinition.revisionDigest,
        allowedOperations: ['search_query'],
        provider: {
          definitionRevisionDigest: f.pluginDefinition.revisionDigest,
          providerRevisionId: f.provider.id,
          providerRevisionDigest: f.provider.revisionDigest,
          kind: 'package',
          protocol: 'http',
          sourceId: 'pi_debug0001',
          sourceRevisionId: 'comp_debug0001',
          sourceRevisionDigest: f.digests.projectionDigest,
          interfaceSchemaDigest: f.digests.interfaceDigest,
          policyDigest: f.digests.policyDigest
        }
      }
    ]);
  });

  it('refuses altered seal content, dropped seals and providers that died after sealing', async () => {
    const f = await pluginSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec, [
      { bindingId: 'pbd_debug0001', providerRevisionId: f.provider.id }
    ]);
    const snapshot = await f.store.getAgentSnapshot(graphPrincipal.tenantId, reference.snapshotId);
    if (!snapshot) throw Error('snapshot expected');
    // Operations widened without re-sealing: content no longer matches its digest.
    const altered: AgentAuthoringSnapshotRecord = {
      ...snapshot,
      id: newEntityId(),
      capabilityResolutions: [
        {
          ...snapshot.capabilityResolutions[0]!,
          allowedOperations: ['extra_op', 'search_query']
        }
      ]
    };
    await f.store.insertAgentSnapshot(altered);
    await expect(
      f.authority.resolve(graphPrincipal, { ...reference, snapshotId: altered.id })
    ).rejects.toThrow('调试快照能力证据不完整');
    // Every seal removed: the binding still declares a plugin with no evidence.
    const dropped: AgentAuthoringSnapshotRecord = {
      ...snapshot,
      id: newEntityId(),
      capabilityResolutions: []
    };
    await f.store.insertAgentSnapshot(dropped);
    await expect(
      f.authority.resolve(graphPrincipal, { ...reference, snapshotId: dropped.id })
    ).rejects.toThrow('没有已封印的能力解析');
    // Version pinning never exempts liveness: a provider deleted or revoked
    // after sealing refuses every later debug resolve.
    await expect(
      f
        .authorityOver(storeWithProviderMutation(f.store, () => null))
        .resolve(graphPrincipal, reference)
    ).rejects.toThrow('授权已失效或变更');
    await expect(
      f
        .authorityOver(storeWithProviderMutation(f.store, (found) => ({ ...found, revoked: true })))
        .resolve(graphPrincipal, reference)
    ).rejects.toThrow('授权已失效或变更');
  });

  it('refuses snapshot creation with missing, unknown or unserviceable provider selections', async () => {
    const f = await pluginSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    await expect(f.authority.create(actor, f.agent.id, f.spec, [])).rejects.toThrow(
      'Every plugin binding requires exactly one provider revision'
    );
    await expect(
      f.authority.create(actor, f.agent.id, f.spec, [
        { bindingId: 'pbd_debug0001', providerRevisionId: 'pprovd_missing' }
      ])
    ).rejects.toThrow('Plugin provider revision was not found');
    // A binding with no resolution service wired fails closed at create().
    const bare = new AgentSessionDebugAuthority({
      store: f.store,
      models: f.models
    });
    await expect(
      bare.create(actor, f.agent.id, f.spec, [
        { bindingId: 'pbd_debug0001', providerRevisionId: f.provider.id }
      ])
    ).rejects.toThrow('插件能力解析服务不可用');
  });
});

describe('normal execution remains pinned when debug is enabled', () => {
  it('uses distinct graph bindings and never substitutes the draft into normal resolution', async () => {
    const plan = twoModelPlan();
    const models = ['first', 'second'].map((id) => ({
      modelCatalogId: `catalog-${id}`,
      routeId: `route-${id}`,
      providerId: `provider-${id}`,
      routeProtocol: 'openai.chat',
      upstreamModelId: id,
      providerBaseUrl: `https://${id}.example.invalid/v1`
    }));
    const release = graphReleaseFixture(plan, models);
    const normal = vi.fn(async () => structuredClone(release));
    const debug = vi.fn(async () => ({
      spec: release.spec,
      configuration: release.configuration,
      ...(release.graph ? { graph: release.graph } : {})
    }));
    const authority = new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: { resolveInstalledRelease: normal },
      agentDebug: { resolve: debug },
      model: {
        defaultIdentifier: async () => {
          throw Error('no fallback');
        },
        resolveAuthorized: async (_actor, _id, catalogId) =>
          models.find((m) => m.modelCatalogId === catalogId)!
      },
      services: null,
      skills: null,
      plugins: null,
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])]
    });
    const base = {
      submission: { idempotencyKey: 'test', prompt: 'hello' },
      principal: graphPrincipal,
      scope: graphPrincipal,
      existing: null
    };
    const published = await authority.resolveForSubmission({ ...base, agent: graphAgent });
    expect(published.ok).toBe(true);
    expect(debug).not.toHaveBeenCalled();
    const reference = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const draft = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference
    });
    expect(draft.ok).toBe(true);
    expect(normal).toHaveBeenCalledTimes(1);
    if (!published.ok || !draft.ok) throw Error('bindings expected');
    expect(published.binding).not.toHaveProperty('agentDebug');
    expect(draft.binding.agent).toBeNull();
    expect(isBindingIntact(draft.binding)).toBe(true);
    const cross = await authority.resolveForSubmission({
      ...base,
      agent: graphAgent,
      agentDebug: reference
    });
    expect(cross.ok).toBe(false);
    const inherited = await authority.resolveForSubmission({
      ...base,
      agent: null,
      existing: draft.binding
    });
    expect(inherited.ok).toBe(false);
    const again = await authority.resolveForSubmission({ ...base, agent: graphAgent });
    expect(again.ok && again.binding.agent).toEqual(published.binding.agent);
    expect(again.ok && again.binding.graph).toEqual(published.binding.graph);
    expect(release).toEqual(graphReleaseFixture(plan, models));
  });

  it('seals debug plugin tools through the release tool path and rechecks grants on continuation', async () => {
    const debugPlugin = {
      key: DEBUG_PLUGIN_KEY,
      packageId: 'pkg_debug0001',
      version: '1.4.2',
      packageDigest: graphDigest('7'),
      definitionDigest: graphDigest('8'),
      sealDigest: graphDigest('9'),
      installationId: 'pi_debug0001'
    };
    // The plugin facts ride inside the compiled definition, so the compiled
    // plan and its publication compare equal in graphPins.
    const source = definition(
      [
        start(),
        {
          ...baseNode('first'),
          kind: 'ModelCall' as const,
          config: { modelCall: { modelDependencyId: 'first' } },
          inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: ref('start.value') }],
          outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
        },
        end(ref('first.value'))
      ],
      [edge('start', 'first'), edge('first', 'end')]
    );
    source.dependencyRequirements = [
      { id: 'first', kind: 'model', revisionDigest: graphDigest('1') },
      { id: debugPlugin.key, kind: 'plugin', revisionDigest: debugPlugin.definitionDigest }
    ];
    source.pluginBindings = [
      { id: 'pbd_debug0001', pluginDependencyId: debugPlugin.key, operations: ['search_query'] }
    ];
    const plan = compile(source);
    const models = [
      {
        modelCatalogId: 'catalog-first',
        routeId: 'route-first',
        providerId: 'provider-first',
        routeProtocol: 'openai.chat',
        upstreamModelId: 'first',
        providerBaseUrl: 'https://first.example.invalid/v1'
      }
    ];
    const release = graphReleaseFixture(plan, models);
    const sealedProvider: NonNullable<ReleaseConfigurationView['plugins'][number]['provider']> = {
      definitionRevisionDigest: debugPlugin.definitionDigest,
      providerRevisionId: 'pprovd_debug001',
      providerRevisionDigest: graphDigest('a'),
      kind: 'package',
      protocol: 'http',
      sourceId: debugPlugin.installationId,
      sourceRevisionId: 'comp_debug0001',
      sourceRevisionDigest: graphDigest('b'),
      interfaceSchemaDigest: graphDigest('c'),
      policyDigest: graphDigest('d')
    };
    const view: GraphConfigurationView = {
      spec: release.spec,
      configuration: {
        ...release.configuration,
        plugins: [
          {
            dependencyId: debugPlugin.key,
            pluginKey: debugPlugin.key,
            resolutionDigest: debugPlugin.sealDigest,
            definitionRevisionDigest: debugPlugin.definitionDigest,
            allowedOperations: ['search_query'],
            provider: sealedProvider
          }
        ]
      },
      ...(release.graph ? { graph: release.graph } : {})
    };
    const debug = vi.fn(async () => structuredClone(view));
    let packageStatus = 'active';
    const authority = new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: { resolveInstalledRelease: vi.fn(async () => structuredClone(release)) },
      agentDebug: { resolve: debug },
      model: {
        defaultIdentifier: async () => {
          throw Error('no fallback');
        },
        resolveAuthorized: async (_actor, _id, catalogId) =>
          models.find((m) => m.modelCatalogId === catalogId)!
      },
      services: null,
      skills: null,
      plugins: {
        listInstallations: async () => [
          {
            id: debugPlugin.installationId,
            packageId: debugPlugin.packageId,
            controlVersion: 2,
            desiredState: 'enabled',
            observedState: 'active',
            revokedAt: null
          }
        ],
        listPackages: async () => [
          {
            id: debugPlugin.packageId,
            packageKey: debugPlugin.key,
            version: debugPlugin.version,
            digest: debugPlugin.packageDigest,
            status: packageStatus
          }
        ]
      },
      targets: [
        new LocalTrustedTarget(new EchoModelAdapter(), [
          {
            id: `plugin.${debugPlugin.key}`,
            version: '0.0.1',
            sideEffect: 'none',
            description: 'Debug plugin capability fixture',
            inputSchema: {
              type: 'object',
              properties: {
                operation: { type: 'string', enum: ['search_query', 'extra_op'] }
              },
              required: ['operation']
            },
            async run() {
              return { ok: true };
            }
          }
        ])
      ]
    });
    const base = {
      submission: { idempotencyKey: 'test-plugin', prompt: 'hello' },
      principal: graphPrincipal,
      scope: graphPrincipal,
      existing: null
    };
    const reference = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const draft = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) throw Error('debug binding expected');
    expect(draft.binding.agent).toBeNull();
    expect(draft.binding.agentDebug).toEqual(reference);
    expect(draft.binding.tools).toHaveLength(1);
    const tool = draft.binding.tools[0]!;
    expect(tool.capability).toBe(`plugin.${debugPlugin.key}`);
    expect(tool.capabilityVersion).toBe('0.0.1');
    expect(tool.operations).toEqual(['search_query']);
    expect(tool.plugin).toMatchObject({
      installationId: debugPlugin.installationId,
      installationControlVersion: 2,
      resolutionDigest: debugPlugin.sealDigest,
      packageKey: debugPlugin.key,
      packageVersion: debugPlugin.version,
      packageDigest: debugPlugin.packageDigest,
      provider: sealedProvider
    });
    expect(isBindingIntact(draft.binding)).toBe(true);
    // Continuation re-validates the sealed facts: the snapshot's capability
    // evidence is the grant source, so the free-run plugin branch never
    // applies and the sealed provider pin must still match it exactly.
    const continuation = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference,
      existing: draft.binding
    });
    expect(continuation.ok).toBe(true);
    // A withdrawn package must refuse the next call, never silently narrow it.
    packageStatus = 'withdrawn';
    const stale = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference,
      existing: draft.binding
    });
    expect(stale.ok).toBe(false);
  });

  // Plan §6.2: 既有固定绑定保持固定 — an upgraded package never
  // silently rewrites a sealed binding; 新任务在接纳时解析有效版本 — a fresh
  // admission from the same sealed snapshot follows the now-live version
  // without any re-selection (升级或配置更新不要求删除后重新选择).
  it('fails a pinned binding closed on package upgrade while fresh admissions follow the live version', async () => {
    const debugPlugin = {
      key: DEBUG_PLUGIN_KEY,
      packageId: 'pkg_debug0001',
      version: '1.4.2',
      packageDigest: graphDigest('7'),
      definitionDigest: graphDigest('8'),
      sealDigest: graphDigest('9'),
      installationId: 'pi_debug0001'
    };
    const source = definition(
      [
        start(),
        {
          ...baseNode('first'),
          kind: 'ModelCall' as const,
          config: { modelCall: { modelDependencyId: 'first' } },
          inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: ref('start.value') }],
          outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
        },
        end(ref('first.value'))
      ],
      [edge('start', 'first'), edge('first', 'end')]
    );
    source.dependencyRequirements = [
      { id: 'first', kind: 'model', revisionDigest: graphDigest('1') },
      { id: debugPlugin.key, kind: 'plugin', revisionDigest: debugPlugin.definitionDigest }
    ];
    source.pluginBindings = [
      { id: 'pbd_debug0001', pluginDependencyId: debugPlugin.key, operations: ['search_query'] }
    ];
    const plan = compile(source);
    const models = [
      {
        modelCatalogId: 'catalog-first',
        routeId: 'route-first',
        providerId: 'provider-first',
        routeProtocol: 'openai.chat',
        upstreamModelId: 'first',
        providerBaseUrl: 'https://first.example.invalid/v1'
      }
    ];
    const release = graphReleaseFixture(plan, models);
    const sealedProvider: NonNullable<ReleaseConfigurationView['plugins'][number]['provider']> = {
      definitionRevisionDigest: debugPlugin.definitionDigest,
      providerRevisionId: 'pprovd_debug001',
      providerRevisionDigest: graphDigest('a'),
      kind: 'package',
      protocol: 'http',
      sourceId: debugPlugin.installationId,
      sourceRevisionId: 'comp_debug0001',
      sourceRevisionDigest: graphDigest('b'),
      interfaceSchemaDigest: graphDigest('c'),
      policyDigest: graphDigest('d')
    };
    const view: GraphConfigurationView = {
      spec: release.spec,
      configuration: {
        ...release.configuration,
        plugins: [
          {
            dependencyId: debugPlugin.key,
            pluginKey: debugPlugin.key,
            resolutionDigest: debugPlugin.sealDigest,
            definitionRevisionDigest: debugPlugin.definitionDigest,
            allowedOperations: ['search_query'],
            provider: sealedProvider
          }
        ]
      },
      ...(release.graph ? { graph: release.graph } : {})
    };
    const debug = vi.fn(async () => structuredClone(view));
    // The live catalog the plugin authority reads; the upgrade swaps version+digest.
    let liveVersion = debugPlugin.version;
    let livePackageDigest = debugPlugin.packageDigest;
    const authority = new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: { resolveInstalledRelease: vi.fn(async () => structuredClone(release)) },
      agentDebug: { resolve: debug },
      model: {
        defaultIdentifier: async () => {
          throw Error('no fallback');
        },
        resolveAuthorized: async (_actor, _id, catalogId) =>
          models.find((m) => m.modelCatalogId === catalogId)!
      },
      services: null,
      skills: null,
      plugins: {
        listInstallations: async () => [
          {
            id: debugPlugin.installationId,
            packageId: debugPlugin.packageId,
            controlVersion: 2,
            desiredState: 'enabled',
            observedState: 'active',
            revokedAt: null
          }
        ],
        listPackages: async () => [
          {
            id: debugPlugin.packageId,
            packageKey: debugPlugin.key,
            version: liveVersion,
            digest: livePackageDigest,
            status: 'active'
          }
        ]
      },
      targets: [
        new LocalTrustedTarget(new EchoModelAdapter(), [
          {
            id: `plugin.${debugPlugin.key}`,
            version: '0.0.1',
            sideEffect: 'none',
            description: 'Debug plugin capability fixture',
            inputSchema: {
              type: 'object',
              properties: {
                operation: { type: 'string', enum: ['search_query', 'extra_op'] }
              },
              required: ['operation']
            },
            async run() {
              return { ok: true };
            }
          }
        ])
      ]
    });
    const submit = (
      existing: Parameters<typeof authority.resolveForSubmission>[0]['existing'],
      key: string
    ) => ({
      submission: { idempotencyKey: key, prompt: 'hello' },
      principal: graphPrincipal,
      scope: graphPrincipal,
      existing
    });
    const reference = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const first = await authority.resolveForSubmission({
      ...submit(null, 'upgrade-1'),
      agent: null,
      agentDebug: reference
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw Error('initial debug binding expected');
    expect(first.binding.tools[0]!.plugin).toMatchObject({
      packageVersion: '1.4.2',
      packageDigest: debugPlugin.packageDigest
    });

    // The package upgrades underneath: same key, new version + digest.
    liveVersion = '1.5.0';
    livePackageDigest = graphDigest('e');
    // A sealed binding (continuation) fails closed — never silently rebound
    // onto the upgraded facts, nor narrowed to a subset of its operations.
    const continuation = await authority.resolveForSubmission({
      ...submit(first.binding, 'upgrade-1'),
      agent: null,
      agentDebug: reference
    });
    expect(continuation.ok).toBe(false);
    if (continuation.ok) throw Error('upgraded pin must refuse continuation');
    expect(continuation.reason).toBe('plugin_operation_revoked');

    // A fresh admission resolves the now-live version through the SAME sealed
    // provider/selection — the upgrade required no delete-and-reselect.
    const fresh = await authority.resolveForSubmission({
      ...submit(null, 'upgrade-2'),
      agent: null,
      agentDebug: reference
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) throw Error('fresh admission after upgrade expected');
    expect(fresh.binding.tools[0]!.plugin).toMatchObject({
      packageVersion: '1.5.0',
      packageDigest: livePackageDigest,
      // The provider pin itself is untouched by the ambient package upgrade.
      provider: sealedProvider
    });
    expect(isBindingIntact(fresh.binding)).toBe(true);
  });
});

// Plan T3 全链路: 选择 → 封闭工具定义 → 模型调用 → 参数校验 → 执行 → 事件 →
// 返回, plus the controlled write-operation approval gate. The fixture shares
// the SAME target instances between the sealing authority and the dispatching
// service, so the sealed facts and the executed calls can never disagree.
describe('debug plugin full chain (T3)', () => {
  const PLUGIN_CAPABILITY_VERSION = '0.0.1';
  const pluginCapabilityId = `plugin.${DEBUG_PLUGIN_KEY}`;

  /** Per-operation classification the port declares on each tool intent. */
  const declaredSideEffect = (argumentsText: string): SideEffect => {
    try {
      const parsed = JSON.parse(argumentsText) as { operation?: unknown };
      return parsed.operation === 'records_write' ? 'external-unknown' : 'none';
    } catch {
      return 'none';
    }
  };

  function fullChainFixture(options?: {
    /** T8 保留槽位: hold the FIRST model generate until releaseModel(). */
    holdModel?: boolean;
    maxConcurrentDebugAttempts?: number;
    onObservation?: (observation: { name: string }) => void;
  }) {
    const debugPlugin = {
      key: DEBUG_PLUGIN_KEY,
      packageId: 'pkg_debug0001',
      version: '1.4.2',
      packageDigest: graphDigest('7'),
      definitionDigest: graphDigest('8'),
      sealDigest: graphDigest('9'),
      installationId: 'pi_debug0001'
    };
    const parsed = parseAgentSpec(fixtures.runnableAgent);
    if (!isGraphAgentSpec(parsed)) throw new Error('graph agent spec required');
    for (const node of parsed.graph.nodes)
      if (node.kind === 'AgentStep') node.failurePolicy.maxAttempts = 1;
    parsed.dependencyRequirements.push({
      id: debugPlugin.key,
      kind: 'plugin',
      revisionDigest: debugPlugin.definitionDigest
    });
    parsed.pluginBindings.push({
      id: 'pbd_debug0001',
      pluginDependencyId: debugPlugin.key,
      operations: ['search_query', 'records_write']
    });
    const plan = compileGraphPlan(parsed);
    // graphReleaseFixture hardcodes 'first'/'second' model dependency ids; the
    // runnable Agent spec pins its own, so the release view is built here from
    // the spec's dependency closure.
    const modelDependency = parsed.dependencyRequirements.find(
      (dependency) => dependency.kind === 'model'
    )!;
    const sealedProvider: NonNullable<ReleaseConfigurationView['plugins'][number]['provider']> = {
      definitionRevisionDigest: debugPlugin.definitionDigest,
      providerRevisionId: 'pprovd_debug001',
      providerRevisionDigest: graphDigest('a'),
      kind: 'package',
      protocol: 'http',
      sourceId: debugPlugin.installationId,
      sourceRevisionId: 'comp_debug0001',
      sourceRevisionDigest: graphDigest('b'),
      interfaceSchemaDigest: graphDigest('c'),
      policyDigest: graphDigest('d')
    };
    // Carried by BOTH the published release (ordinary submitPlain lane) and
    // the debug authority view — the same facts must serve both admissions.
    const sealedPlugin: ReleaseConfigurationView['plugins'][number] = {
      dependencyId: debugPlugin.key,
      pluginKey: debugPlugin.key,
      resolutionDigest: debugPlugin.sealDigest,
      definitionRevisionDigest: debugPlugin.definitionDigest,
      allowedOperations: ['search_query', 'records_write'],
      provider: sealedProvider
    };
    const release: InstalledReleaseView = {
      installation: { id: 'installation-fixture', version: 1, releaseId: 'release-fixture' },
      release: {
        id: 'release-fixture',
        revisionId: 'revision-fixture',
        revisionDigest: graphDigest('3')
      },
      revision: {
        id: 'revision-fixture',
        revisionDigest: graphDigest('3'),
        candidateId: 'candidate-fixture'
      },
      candidate: {
        id: 'candidate-fixture',
        candidateDigest: graphDigest('4'),
        behaviorDigest: graphDigest('5'),
        compilerVersion: 'fixture/v1'
      },
      decision: { id: 'decision-fixture' },
      spec: plan.definition,
      graph: {
        plan,
        artifactRevisionDigest: graphDigest('6'),
        runtimeRequirements: {
          deploymentTarget: 'platform',
          sandboxProvider: null,
          networkPolicy: null
        }
      },
      configuration: {
        models: [
          {
            modelCatalogId: 'catalog-fixture',
            routeId: 'route-fixture',
            providerId: 'provider-fixture',
            routeProtocol: 'openai.chat',
            upstreamModelId: 'model-fixture',
            providerBaseUrl: 'https://fixture.example.invalid/v1',
            modelId: 'same-name',
            dependencyId: modelDependency.id,
            revisionDigest: modelDependency.revisionDigest
          }
        ],
        skills: [],
        plugins: [sealedPlugin]
      }
    };
    const view: GraphConfigurationView = {
      spec: release.spec,
      configuration: release.configuration,
      ...(release.graph ? { graph: release.graph } : {})
    };
    const handlerContexts: PluginOperationContext[] = [];
    let writes = 0;
    let modelToolArguments = JSON.stringify({ operation: 'search_query', query: 'hello' });
    const executor: PluginOperationExecutor = {
      pluginKey: debugPlugin.key,
      version: PLUGIN_CAPABILITY_VERSION,
      description: 'Debug plugin executor fixture (T3)',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'the operation payload' } },
        required: ['query']
      },
      operations: [
        {
          name: 'search_query',
          sideEffect: 'none',
          async handler(context) {
            handlerContexts.push(context);
            return { matches: [String(context.input['query'] ?? '')] };
          }
        },
        {
          name: 'records_write',
          sideEffect: 'external-unknown',
          async handler(context) {
            handlerContexts.push(context);
            writes += 1;
            return { written: true };
          }
        },
        {
          name: 'extra_op',
          sideEffect: 'none',
          async handler() {
            throw new Error('extra_op is declared but must never execute');
          }
        }
      ]
    };
    // T8 保留槽位: optionally hold the FIRST model generate until the test
    // releases it — the claimed attempt stays in flight exactly like a slow
    // real model, so reserved-slot accounting becomes observable. Later calls
    // answer immediately.
    type ModelReply = Awaited<ReturnType<ModelClient['generate']>>;
    let holdPending = options?.holdModel === true;
    let releaseHeldGenerate: ((reply: ModelReply) => void) | null = null;
    const model: ModelClient = {
      id: 'debug-plugin-chain-model',
      async generate(request) {
        const receipt = request.transcript.find((entry) => entry.role === 'tool');
        if (receipt) return { content: `debug final: ${receipt.content}`, toolCalls: [] };
        if (holdPending && !releaseHeldGenerate) {
          holdPending = false;
          return new Promise<ModelReply>((resolve) => {
            releaseHeldGenerate = resolve;
          });
        }
        return {
          content: 'debug preparation',
          toolCalls: [
            { id: 'model-tool-1', name: pluginCapabilityId, arguments: modelToolArguments }
          ]
        };
      }
    };
    const base: GraphExecutionPort = {
      async load(run) {
        return {
          plan: JSON.parse(JSON.stringify(plan)),
          input: parseGraphValue(run.input.prompt)
        };
      },
      async prepare() {
        return {
          kind: 'model',
          capabilityId: 'model.generate',
          capabilityVersion: '1.0.0',
          sideEffect: 'none',
          deadlineAt: null,
          input: {
            transcript: [{ role: 'user', content: 'fixture request' }],
            tools: [],
            round: 0
          }
        };
      },
      decode(request, call) {
        const text = String(call.result?.content);
        const value =
          request.node.kind === 'AgentStep'
            ? parseGraphValue(JSON.stringify({ text, tool_calls: [] }))
            : parseGraphValue(JSON.stringify(text));
        return {
          port: 'success',
          outputs: graphObject([[request.node.outputs[0]!.name, value]])
        };
      }
    };
    const port: GraphExecutionPort = {
      ...base,
      async advance(request, run, calls) {
        const next = nextAgentStepDecision(
          [{ role: 'user', content: 'fixture request' }],
          calls,
          ((run.driverState as GraphDriverState).steers ?? []).filter(
            (entry) => entry.requestKey === request.key
          )
        );
        if (next.kind === 'complete')
          return {
            kind: 'ready',
            outcome: 'succeeded',
            port: 'success',
            outputs: graphObject([
              [
                request.node.outputs[0]!.name,
                parseGraphValue(JSON.stringify({ text: next.output, tool_calls: [] }))
              ]
            ])
          };
        if (next.kind === 'failed' || next.kind === 'unknown')
          return { kind: 'ready', outcome: next.kind, code: next.code, message: next.message };
        if (next.kind === 'waiting') return next;
        if (next.kind === 'model')
          return {
            kind: 'call',
            sequence: next.sequence,
            call: {
              ...(await base.prepare(request, run)),
              input: {
                transcript: next.transcript,
                tools: [{ id: pluginCapabilityId }],
                round: next.round,
                ...(next.steerInputs?.length ? { steerInputs: next.steerInputs } : {})
              }
            }
          };
        return {
          kind: 'call',
          sequence: next.sequence,
          call: {
            kind: 'tool',
            capabilityId: next.tool.name,
            capabilityVersion: PLUGIN_CAPABILITY_VERSION,
            sideEffect: declaredSideEffect(next.tool.arguments),
            deadlineAt: null,
            input: prepareToolInput(next.tool, next.round).input
          }
        };
      }
    };
    const targets = [new LocalTrustedTarget(model, []), createPluginTarget([executor])];
    const models = [
      {
        modelCatalogId: 'catalog-fixture',
        routeId: 'route-fixture',
        providerId: 'provider-fixture',
        routeProtocol: 'openai.chat',
        upstreamModelId: 'model-fixture',
        providerBaseUrl: 'https://fixture.example.invalid/v1'
      }
    ];
    const debug = vi.fn(async () => structuredClone(view));
    // T8 执行租约: dispatch claims of an already-admitted run revalidate
    // through the lease variant (same proof core, no 24h window). A separate
    // stub so a test can flip one path without touching the other.
    const debugLease = vi.fn(async () => structuredClone(view));
    const authority = new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: { resolveInstalledRelease: vi.fn(async () => structuredClone(release)) },
      agentDebug: { resolve: debug, revalidateForExecution: debugLease },
      model: {
        defaultIdentifier: async () => {
          throw Error('no fallback');
        },
        resolveAuthorized: async (_actor, _id, catalogId) =>
          models.find((entry) => entry.modelCatalogId === catalogId)!
      },
      services: null,
      skills: null,
      plugins: {
        listInstallations: async () => [
          {
            id: debugPlugin.installationId,
            packageId: debugPlugin.packageId,
            controlVersion: 2,
            desiredState: 'enabled',
            observedState: 'active',
            revokedAt: null
          }
        ],
        listPackages: async () => [
          {
            id: debugPlugin.packageId,
            packageKey: debugPlugin.key,
            version: debugPlugin.version,
            digest: debugPlugin.packageDigest,
            status: 'active'
          }
        ]
      },
      targets
    });
    const store = new InMemoryRunStore();
    const now = new Date('2026-10-10T00:00:00Z');
    const api = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      scope: { tenantId: graphPrincipal.tenantId, workspaceId: graphPrincipal.workspaceId },
      authority: 'debug-authority',
      workerId: randomBytes(5).toString('hex'),
      now: () => now,
      graph: port,
      resolver: authority,
      // Production threads the same authority as revalidator (app.ts / worker);
      // without it dispatch claims skip the T8 execution-lease variant.
      revalidator: authority,
      targets,
      maxConcurrentAttempts: 2,
      ...(options?.maxConcurrentDebugAttempts !== undefined
        ? { maxConcurrentDebugAttempts: options.maxConcurrentDebugAttempts }
        : {}),
      ...(options?.onObservation ? { onObservation: options.onObservation } : {})
    });
    const reference = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const submit = (approvalMode: ToolApprovalMode, sessionId?: string) =>
      api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          tools: [pluginCapabilityId],
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
          approvalMode
        },
        {
          principal: graphPrincipal,
          agentDebug: reference,
          ...(sessionId
            ? {
                sessionContext: {
                  sessionId,
                  sourceInputSeq: 1,
                  policyRevision: 0,
                  digest: 'sealed-history',
                  sections: []
                }
              }
            : {})
        }
      );
    return {
      api,
      store,
      submit,
      reference,
      handlerContexts,
      writes: () => writes,
      setModelArguments: (value: string) => {
        modelToolArguments = value;
      },
      resetHandlers: () => {
        handlerContexts.splice(0);
      },
      debug,
      debugLease,
      releaseModel: () => {
        const release = releaseHeldGenerate;
        releaseHeldGenerate = null;
        void release?.({ content: 'debug released', toolCalls: [] });
      },
      // T8 保留槽位对照: an ordinary published-agent run (no debug reference)
      // through the same chain — it must never wait on debug capacity.
      submitPlain: () =>
        api.submit(
          {
            idempotencyKey: randomBytes(8).toString('hex'),
            prompt: '{"question":"fixture"}',
            tools: [pluginCapabilityId],
            budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 }
          },
          { principal: graphPrincipal, agent: graphAgent }
        )
    };
  }

  it('executes a sealed side-effect-free plugin operation end to end through the run ledger', async () => {
    const f = fullChainFixture();
    try {
      const submitted = await f.submit('on_demand');
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      await f.api.drain();
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
      // The sealed definition: the binding carries the snapshot reference and
      // the granted capability with exactly the sealed operation set.
      expect(run?.binding?.agentDebug).toEqual(f.reference);
      expect(run?.binding?.tools).toHaveLength(1);
      expect(run?.binding?.tools[0]).toMatchObject({
        capability: pluginCapabilityId,
        capabilityVersion: PLUGIN_CAPABILITY_VERSION,
        operations: ['search_query', 'records_write']
      });
      const calls = await f.store.listCalls(submitted.run.id);
      expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
      const tool = calls.find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.capabilityId).toBe(pluginCapabilityId);
      expect(tool.status).toBe('succeeded');
      // Side-effect-free operations never wait under on_demand.
      expect(tool.approval ?? null).toBeNull();
      // The handler executed exactly once under the sealed invocation context.
      expect(f.handlerContexts).toHaveLength(1);
      const context = f.handlerContexts[0]!;
      expect(context.operation).toBe('search_query');
      expect(context.input).toMatchObject({ operation: 'search_query', query: 'hello' });
      expect(context.invocation.runId).toBe(submitted.run.id);
      expect(typeof context.invocation.bindingDigest).toBe('string');
      expect(context.invocation.tool?.plugin).toMatchObject({
        installationId: 'pi_debug0001',
        packageKey: DEBUG_PLUGIN_KEY,
        packageVersion: '1.4.2',
        packageDigest: graphDigest('7')
      });
      expect(context.invocation.principal).toMatchObject({
        tenantId: graphPrincipal.tenantId,
        workspaceId: graphPrincipal.workspaceId,
        subjectId: graphPrincipal.subject.id
      });
      expect(context.installation).toMatchObject({ installationId: 'pi_debug0001' });
      // Events and returns: node transitions land in the monotonic event log
      // and the final answer flows through the End projection.
      const events = (await f.store.listEvents(submitted.run.id, 0, 100)).events;
      const transitions = events.flatMap((event) =>
        Array.isArray(event.payload.nodeTransitions) ? event.payload.nodeTransitions : []
      );
      expect(transitions.map((row) => [row.nodeId, row.status])).toEqual(
        expect.arrayContaining([
          ['start', 'running'],
          ['start', 'succeeded'],
          ['agent-step', 'running'],
          ['agent-step', 'succeeded'],
          ['end', 'succeeded']
        ])
      );
      expect(events.at(-1)).toMatchObject({ type: 'run.succeeded' });
      expect(run?.output).toContain('debug final');
    } finally {
      await f.api.quiesce();
    }
  });

  it('refuses unsealed operations and type-violating arguments before any execution', async () => {
    const f = fullChainFixture();
    try {
      // The model asks for an operation the executor declares but the sealed
      // binding never granted: dispatch refuses it as revoked.
      f.setModelArguments(JSON.stringify({ operation: 'extra_op', query: 'hello' }));
      const unsealed = await f.submit('on_demand');
      if (unsealed.outcome !== 'created') throw new Error('debug run expected');
      await f.api.drain();
      let tool = (await f.store.listCalls(unsealed.run.id)).find((row) => row.kind === 'tool');
      if (!tool) throw new Error('tool intent expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('plugin_operation_revoked');
      expect(tool.result).toBeNull();

      // Arguments that violate the sealed tool schema fail validation and
      // never reach the executor either.
      f.resetHandlers();
      f.setModelArguments(JSON.stringify({ operation: 'search_query', query: 42 }));
      const invalid = await f.submit('on_demand');
      if (invalid.outcome !== 'created') throw new Error('debug run expected');
      await f.api.drain();
      tool = (await f.store.listCalls(invalid.run.id)).find((row) => row.kind === 'tool');
      if (!tool) throw new Error('tool intent expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('invalid_tool_input');
      expect(f.handlerContexts).toHaveLength(0);
      expect(f.writes()).toBe(0);
    } finally {
      await f.api.quiesce();
    }
  });

  it('holds a sealed write operation for approval and executes it exactly once', async () => {
    const f = fullChainFixture();
    try {
      f.setModelArguments(JSON.stringify({ operation: 'records_write', query: 'record text' }));
      const submitted = await f.submit('on_demand');
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      await f.api.drain();
      const call = (await f.store.listCalls(submitted.run.id)).find((row) => row.kind === 'tool');
      if (!call) throw new Error('tool intent expected');
      expect(call).toMatchObject({
        status: 'intended',
        attemptCount: 0,
        approval: { status: 'pending' }
      });
      expect(f.writes()).toBe(0);
      const decision = {
        runId: call.runId,
        callId: call.id,
        requestDigest: call.approval!.requestDigest,
        decision: 'approved' as const,
        principal: graphPrincipal,
        now: new Date('2026-10-10T00:00:01Z')
      };
      expect(await f.store.decideApproval(decision)).toMatchObject({ outcome: 'decided' });
      await f.api.drain();
      expect(f.writes()).toBe(1);
      expect((await f.store.getRun(submitted.run.id))?.status).toBe('succeeded');
      const settled = (await f.store.listCalls(submitted.run.id)).find(
        (row) => row.kind === 'tool'
      );
      expect(settled?.status).toBe('succeeded');
      expect(f.handlerContexts).toHaveLength(1);
      expect(f.handlerContexts[0]!.operation).toBe('records_write');
      // A replayed decision never executes twice.
      expect(await f.store.decideApproval(decision)).toMatchObject({ outcome: 'duplicate' });
      await f.api.drain();
      expect(f.writes()).toBe(1);
      const events = (await f.store.listEvents(submitted.run.id, 0, 100)).events;
      expect(events.filter((event) => event.type === 'call.approval_requested')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'call.approval_decided')).toHaveLength(1);
    } finally {
      await f.api.quiesce();
    }
  });

  // -------------------------------------------------------------------------
  // T8 运行中租约: the 24h window bounds NEW admission only. An admitted run
  // keeps executing past it; revocation stays immediate on both paths.
  // -------------------------------------------------------------------------

  it('completes an admitted debug run across the 24h window while fresh admission refuses', async () => {
    const f = fullChainFixture();
    try {
      const submitted = await f.submit('on_demand');
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      // The window lapses between admission and dispatch: fresh admissions now
      // refuse, but every dispatch claim of the ADMITTED run revalidates via
      // the lease variant and the run still completes.
      f.debug.mockRejectedValue(new Error('调试快照不存在或已过期'));
      await f.api.drain();
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
      expect(f.debugLease).toHaveBeenCalled();
      // A NEW submission at that moment is refused at binding resolution.
      const next = await f.submit('on_demand');
      expect(next.outcome).toBe('refused');
    } finally {
      await f.api.quiesce();
    }
  });

  it('fails the admitted run at its next claim when the debug authorization is revoked', async () => {
    const f = fullChainFixture();
    try {
      const submitted = await f.submit('on_demand');
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      // Revocation (or any seal/ownership break) is immediate on BOTH paths —
      // the lease variant drops only the 24h window, nothing with teeth.
      f.debugLease.mockRejectedValue(new Error('调试快照不存在或已过期'));
      await f.api.drain();
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('failed');
    } finally {
      await f.api.quiesce();
    }
  });

  // -------------------------------------------------------------------------
  // T8 保留槽位: one debug attempt at a time; queued debug runs WAIT (never
  // fail) while ordinary runs keep claiming; the throttle is observed once.
  // -------------------------------------------------------------------------

  it('reserves debug dispatch capacity without blocking ordinary runs', async () => {
    const observations: string[] = [];
    const f = fullChainFixture({
      holdModel: true,
      maxConcurrentDebugAttempts: 1,
      onObservation: (observation) => observations.push(observation.name)
    });
    try {
      const debugA = await f.submit('on_demand');
      const debugB = await f.submit('on_demand');
      const ordinary = await f.submitPlain();
      for (const [label, submitted] of [
        ['debugA', debugA],
        ['debugB', debugB],
        ['ordinary', ordinary]
      ] as const)
        if (submitted.outcome !== 'created')
          throw new Error(`${label} created expected: ${JSON.stringify(submitted)}`);
      if (
        debugA.outcome !== 'created' ||
        debugB.outcome !== 'created' ||
        ordinary.outcome !== 'created'
      )
        throw new Error('Expected three created runs');
      const claimed = await f.api.dispatchReady();
      // Debug A takes the single slot; debug B is SKIPPED; the ordinary run
      // still claims — resource isolation must never starve normal work.
      expect(claimed).toBe(2);
      expect(observations.filter((name) => name === 'dispatch.debug_throttled')).toHaveLength(1);
      const heldCall = (await f.store.listCalls(debugA.run.id)).find((row) => row.kind === 'model');
      if (!heldCall) throw new Error('held model call expected');
      expect(heldCall.status).not.toBe('intended');
      const queuedCall = (await f.store.listCalls(debugB.run.id)).find(
        (row) => row.kind === 'model'
      );
      if (!queuedCall) throw new Error('queued model call expected');
      expect(queuedCall.status).toBe('intended');
      expect(queuedCall.attemptCount).toBe(0);
      await waitForRunStatus(f.store, ordinary.run.id, 'succeeded');
      // The slot frees when the held attempt settles; the refill pass then
      // claims the queued debug run, which completes normally.
      f.releaseModel();
      await waitForRunStatus(f.store, debugA.run.id, 'succeeded');
      await waitForRunStatus(f.store, debugB.run.id, 'succeeded');
      // One throttle episode total — the counter reset when the slot was
      // reclaimed, and no further throttling happened after that.
      expect(observations.filter((name) => name === 'dispatch.debug_throttled')).toHaveLength(1);
    } finally {
      f.releaseModel();
      await f.api.quiesce();
    }
  }, 20_000);

  // -------------------------------------------------------------------------
  // T8 调试配额: the session preflight bounds FRESH debug admissions per user;
  // inherited bindings and other users never consume the slot.
  // -------------------------------------------------------------------------

  it('bounds concurrent fresh debug admissions per user at the session preflight', async () => {
    const f = fullChainFixture();
    try {
      const port = createAgentRunSessionExecutionPort({
        recordedResults: recordedResultFacts,
        runs: f.api,
        graphRuns: () => f.api,
        runStore: f.store,
        workspaceId: graphPrincipal.workspaceId,
        nativeTools: [],
        debugQuota: createDebugRunQuota(f.store, {
          workspaceId: graphPrincipal.workspaceId,
          maxConcurrentDebugRuns: 1
        })
      });
      const actor = {
        type: 'human' as const,
        id: graphPrincipal.subject.id,
        authorityCeiling: { tenantId: graphPrincipal.tenantId }
      };
      const preflight = (
        input: Partial<Parameters<SessionExecutionPort['preflight']>[0]>
      ): Promise<{ ok: boolean; reason?: string }> =>
        port.preflight({
          kind: 'advance',
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          actor,
          plugins: [],
          ...input
        });
      // No live debug runs: a fresh admission passes.
      await expect(preflight({ agentDebug: f.reference })).resolves.toMatchObject({ ok: true });
      // One live debug run holds the single slot: a SECOND fresh admission is
      // refused with the dedicated reason (never a generic refusal).
      const live = await f.submit('on_demand');
      if (live.outcome !== 'created') throw new Error('debug run expected');
      await expect(preflight({ agentDebug: f.reference })).resolves.toMatchObject({
        ok: false,
        reason: 'debug_quota_exceeded'
      });
      // Another user's quota is independent.
      await expect(
        preflight({
          agentDebug: f.reference,
          actor: {
            type: 'human',
            id: 'someone-else',
            authorityCeiling: { tenantId: graphPrincipal.tenantId }
          }
        })
      ).resolves.toMatchObject({ ok: true });
      // Without a matching sessionId, targetRunId cannot adopt a debug run.
      await expect(
        preflight({ kind: 'queue', targetRunId: live.run.id, plugins: [] })
      ).resolves.toMatchObject({ ok: false, reason: 'target_not_authorized' });
      // Settling the live run frees the slot.
      await f.api.drain();
      expect((await f.store.getRun(live.run.id))?.status).toBe('succeeded');
      await expect(preflight({ agentDebug: f.reference })).resolves.toMatchObject({ ok: true });
      // A submission that CONTINUES an admitted session debug run (matching
      // sessionId + targetRunId) never consumes a new slot — quota pressure
      // cannot wedge an in-flight conversation. Omitting sessionId still fails.
      const debugSessionId = newEntityId();
      const sessionLive = await f.submit('on_demand', debugSessionId);
      if (sessionLive.outcome !== 'created') throw new Error('session debug run expected');
      await expect(preflight({ agentDebug: f.reference })).resolves.toMatchObject({
        ok: false,
        reason: 'debug_quota_exceeded'
      });
      await expect(
        preflight({ sessionId: debugSessionId, targetRunId: sessionLive.run.id })
      ).resolves.toMatchObject({ ok: true });
      await expect(
        preflight({ kind: 'queue', targetRunId: sessionLive.run.id, plugins: [] })
      ).resolves.toMatchObject({ ok: false, reason: 'target_not_authorized' });
    } finally {
      await f.api.quiesce();
    }
  });
});

describe('Session debug isolation', () => {
  it('rejects mixed public selections at the contract boundary', () => {
    const base = {
      submissionToken: 'x'.repeat(32),
      kind: 'advance',
      text: 'hello',
      agentDebug: {
        agentId: newEntityId(),
        snapshotId: newEntityId(),
        behaviorDigest: `sha256:${'a'.repeat(64)}`
      }
    };
    expect(sessionSubmissionRequestSchema.safeParse(base).success).toBe(true);
    for (const mixed of [
      { agentId: 'installed' },
      { modelId: 'normal-default' },
      { kind: 'steer' },
      { projectId: newEntityId() },
      { executionOptions: { approvalMode: 'never' } }
    ])
      expect(sessionSubmissionRequestSchema.safeParse({ ...base, ...mixed }).success).toBe(false);
  });
  it('rejects debug input into normal sessions and normal input into debug sessions', async () => {
    const core = createMemorySessionCore();
    const admission = new InMemorySessionAdmission(core),
      store = new InMemorySessionStore(core);
    const submitted = vi.fn(async () => ({
      outcome: 'deferred' as const,
      reason: 'test-no-execution'
    }));
    const port: SessionExecutionPort = {
      preflight: async (input) => ({
        ok: true,
        executionBinding: input.agentDebug ? { agentDebug: input.agentDebug } : {}
      }),
      submitRun: submitted,
      cancelRun: async () => true
    };
    const service = new SessionService({ store, admission, execution: port });
    const actor = { type: 'human' as const, id: 'user' };
    const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
    const ref = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const send = async (sessionId?: string, agentDebug?: typeof ref) =>
      service.submit(scope, actor, {
        submissionToken: (await service.createDraft(scope.tenantId, actor)).submissionToken,
        kind: 'advance',
        text: 'test',
        ...(sessionId ? { sessionId } : {}),
        ...(agentDebug ? { agentDebug } : {})
      });
    const normal = await send(),
      debug = await send(undefined, ref);
    if (!normal.ok || !debug.ok) throw Error('expected sessions');
    const visible = await store.listSessions(scope, actor.id);
    expect(visible.sessions.map((row) => row.id)).toEqual([normal.sessionId]);
    const calls = submitted.mock.calls.length;
    expect((await send(normal.sessionId, ref)).ok).toBe(false);
    expect((await send(debug.sessionId)).ok).toBe(false);
    expect((await send(debug.sessionId, { ...ref, agentId: newEntityId() })).ok).toBe(false);
    expect(submitted).toHaveBeenCalledTimes(calls);
    expect((await send(normal.sessionId)).ok).toBe(true);
    expect((await send(debug.sessionId, ref)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T4 工作流执行闭环: the bound workflow becomes a sealed, invocable named
// task (§5.1.3 接纳时固定 / §6.3 具名任务 / §6.2 固定绑定保持固定).
// ---------------------------------------------------------------------------

const WORKFLOW_SPEC = {
  apiVersion: 'workflow.tlaic.io/v1alpha1',
  kind: 'Workflow',
  metadata: { key: 'bound-etl', name: 'Bound ETL' },
  graph: { nodes: [{ id: 'n1', kind: 'tool', name: 'Extract' }], controlEdges: [] },
  triggerContract: {
    triggers: [
      { id: 't1', kind: 'schedule', schedule: { cron: '17 9 * * *', timezone: 'Asia/Shanghai' } }
    ]
  }
};

async function workflowSnapshotFixture() {
  const store = new InMemoryAgentPlatformStore();
  const authoring = new AgentAuthoringService(store);
  const workflows = new WorkflowAuthoringService(store);
  const { workflow } = await workflows.createWorkflow({
    tenantId: graphPrincipal.tenantId,
    name: 'Bound ETL',
    actor: graphPrincipal.subject.id,
    spec: WORKFLOW_SPEC
  });
  const { workflow: rebound } = await workflows.createWorkflow({
    tenantId: graphPrincipal.tenantId,
    name: 'Bound ETL v2',
    actor: graphPrincipal.subject.id,
    spec: { ...WORKFLOW_SPEC, metadata: { key: 'bound-etl-2', name: 'Bound ETL v2' } }
  });
  const spec = parseAgentSpec(fixtures.runnableAgent);
  const modelDigest = `sha256:${createHash('sha256').update('debug-model-fixture').digest('hex')}`;
  spec.dependencyRequirements = spec.dependencyRequirements.map((d) =>
    d.kind === 'model' ? { ...d, revisionDigest: modelDigest } : d
  );
  const { agent } = await authoring.createAgent({
    tenantId: graphPrincipal.tenantId,
    actor: graphPrincipal.subject.id,
    name: 'Workflow Debug',
    spec,
    boundWorkflowId: workflow.id
  });
  let now = new Date();
  const pin: BoundWorkflowTask = {
    workflowId: workflow.id,
    runtimeRevisionId: 'rel_wfdebug000000000000000001',
    runtimeRevisionDigest: `sha256:${'1'.repeat(64)}`,
    workflowPlanDigest: `sha256:${'2'.repeat(64)}`
  };
  const models = {
    resolve: vi.fn(async () => ({
      modelId: 'model-fixture',
      catalogId: 'catalog-fixture',
      providerId: 'provider',
      providerRouteId: 'route',
      upstreamProtocol: 'openai.chat',
      upstreamModelId: 'model',
      baseUrl: 'https://example.invalid',
      revisionDigest: modelDigest
    }))
  } as unknown as ModelPublicationRevisionService;
  const make = (workflowsPort?: {
    admitLatestProduction: () => Promise<BoundWorkflowTask>;
    verifyPinned: (actor: { tenantId: string }, pin: BoundWorkflowTask) => Promise<void>;
  }) =>
    new AgentSessionDebugAuthority({
      store,
      models,
      ...(workflowsPort ? { workflows: workflowsPort } : {}),
      now: () => now
    });
  const admitLatestProduction = vi.fn(async () => pin);
  const verifyPinned = vi.fn(async () => {});
  const authority = make({ admitLatestProduction, verifyPinned });
  return {
    store,
    authoring,
    spec,
    agent,
    workflow,
    rebound,
    pin,
    authority,
    make,
    admitLatestProduction,
    verifyPinned,
    expire: () => {
      now = new Date(now.getTime() + 24 * 3600_000);
    }
  };
}

describe('agent session debug: T4 workflow pin sealing', () => {
  it('captures the unsaved workflow choice and honors explicit removal', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    f.admitLatestProduction.mockResolvedValueOnce({ ...f.pin, workflowId: f.rebound.id });
    const chosen = await f.authority.create(actor, f.agent.id, f.spec, [], f.rebound.id);
    expect(f.admitLatestProduction).toHaveBeenLastCalledWith(
      { tenantId: actor.tenantId },
      f.rebound.id
    );
    expect(
      (await f.authority.resolve(graphPrincipal, chosen)).configuration?.workflows?.[0]?.workflowId
    ).toBe(f.rebound.id);
    const removed = await f.authority.create(actor, f.agent.id, f.spec, [], null);
    expect(
      (await f.authority.resolve(graphPrincipal, removed)).configuration?.workflows ?? []
    ).toEqual([]);
    expect((await f.store.getAgent(actor.tenantId, f.agent.id))?.boundWorkflowId).toBe(
      f.workflow.id
    );
  });

  it('refuses bound-workflow drafts when no workflow admission port is wired', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    // Fail closed: without the execution lane the binding cannot be honored,
    // so the draft refuses instead of silently dropping the workflow.
    const bare = f.make();
    await expect(bare.create(actor, f.agent.id, f.spec)).rejects.toThrow(
      '工作流执行服务不可用，无法调试此智能体'
    );
  });

  it('seals the latest production revision at create and re-proves it at resolve', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec);
    expect(f.admitLatestProduction).toHaveBeenCalledWith(
      { tenantId: graphPrincipal.tenantId },
      f.workflow.id
    );
    const snapshot = await f.store.getAgentSnapshot(graphPrincipal.tenantId, reference.snapshotId);
    if (!snapshot) throw Error('snapshot expected');
    expect(snapshot.workflowBindings).toEqual([f.pin]);
    const view = await f.authority.resolve(graphPrincipal, reference);
    expect(view.configuration!.workflows).toEqual([f.pin]);
    expect(f.verifyPinned).toHaveBeenCalledWith(
      { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id },
      f.pin
    );
  });

  it('the snapshot pin stays authoritative across a later agent rebind (§6.2)', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec);
    // Rebind the agent to a DIFFERENT workflow after the snapshot sealed.
    await f.authoring.updateDraft({
      tenantId: graphPrincipal.tenantId,
      agentId: f.agent.id,
      expectedVersion: 1,
      spec: f.spec,
      actor: actor.userId,
      boundWorkflowId: f.rebound.id
    });
    const view = await f.authority.resolve(graphPrincipal, reference);
    // The sealed pin — not the agent's current binding — is the authority.
    expect(view.configuration!.workflows).toEqual([f.pin]);
    expect(f.verifyPinned).toHaveBeenCalledWith(
      { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id },
      f.pin
    );
    expect(f.admitLatestProduction).toHaveBeenCalledTimes(1);
  });

  it('revocation or drift of the pinned revision fails closed at resolve (§5.1.5)', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec);
    f.verifyPinned.mockRejectedValueOnce(new Error('workflow release revoked'));
    await expect(f.authority.resolve(graphPrincipal, reference)).rejects.toThrow(
      'workflow release revoked'
    );
  });

  it('rejects snapshots whose sealed workflow pin was tampered with', async () => {
    const f = await workflowSnapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec);
    const snapshot = await f.store.getAgentSnapshot(graphPrincipal.tenantId, reference.snapshotId);
    if (!snapshot) throw Error('snapshot expected');
    // Swap the pinned revision digest without re-deriving the authority
    // digest: the content no longer matches its own evidence.
    const altered: AgentAuthoringSnapshotRecord = {
      ...snapshot,
      id: newEntityId(),
      workflowBindings: [
        { ...f.pin, runtimeRevisionDigest: `sha256:${'f'.repeat(64)}` }
      ] as unknown as AgentAuthoringSnapshotRecord['workflowBindings']
    };
    await f.store.insertAgentSnapshot(altered);
    await expect(
      f.authority.resolve(graphPrincipal, { ...reference, snapshotId: altered.id })
    ).rejects.toThrow('调试快照能力证据不完整');
    // Malformed pin rows (missing digest fields) never get a looser read.
    const malformed: AgentAuthoringSnapshotRecord = {
      ...snapshot,
      id: newEntityId(),
      workflowBindings: [
        { workflowId: f.workflow.id }
      ] as unknown as AgentAuthoringSnapshotRecord['workflowBindings']
    };
    await f.store.insertAgentSnapshot(malformed);
    await expect(
      f.authority.resolve(graphPrincipal, { ...reference, snapshotId: malformed.id })
    ).rejects.toThrow('调试快照工作流证据不完整');
  });

  it('keeps pin-less snapshot digests byte-identical with and without the port', async () => {
    const f = await workflowSnapshotFixture();
    // A pin-less agent (unbind first) seals identically whether or not the
    // composition wires a workflow lane: the workflow digest contribution is
    // conditional, so historical snapshots stay valid across the upgrade.
    await f.authoring.updateDraft({
      tenantId: graphPrincipal.tenantId,
      agentId: f.agent.id,
      expectedVersion: 1,
      spec: f.spec,
      actor: graphPrincipal.subject.id,
      boundWorkflowId: null
    });
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const withPort = f.make({
      admitLatestProduction: f.admitLatestProduction,
      verifyPinned: f.verifyPinned
    });
    const withoutPort = f.make();
    const a = await withPort.create(actor, f.agent.id, f.spec);
    const b = await withoutPort.create(actor, f.agent.id, f.spec);
    const sa = await f.store.getAgentSnapshot(graphPrincipal.tenantId, a.snapshotId);
    const sb = await f.store.getAgentSnapshot(graphPrincipal.tenantId, b.snapshotId);
    if (!sa || !sb) throw Error('snapshots expected');
    expect(sa.workflowBindings).toEqual([]);
    expect(sb.workflowBindings).toEqual([]);
    expect(sa.authorityDigest).toBe(sb.authorityDigest);
  });
});

describe('execution binding: T4 workflow.task tool sealing', () => {
  const workflowTaskTarget = () =>
    new WorkflowTaskTarget({
      store: new InMemoryRunStore(),
      subtasks: () => null,
      wake: () => {}
    });

  function pinnedDebugView(pin: BoundWorkflowTask) {
    const plan = twoModelPlan();
    const models = ['first', 'second'].map((id) => ({
      modelCatalogId: `catalog-${id}`,
      routeId: `route-${id}`,
      providerId: `provider-${id}`,
      routeProtocol: 'openai.chat',
      upstreamModelId: id,
      providerBaseUrl: `https://${id}.example.invalid/v1`
    }));
    const release = graphReleaseFixture(plan, models);
    return {
      spec: release.spec,
      configuration: { ...release.configuration, workflows: [pin] },
      ...(release.graph ? { graph: release.graph } : {})
    };
  }

  const pin: BoundWorkflowTask = {
    workflowId: 'wf_debugwf000000000000000001',
    runtimeRevisionId: 'rel_debugrel0000000000000001',
    runtimeRevisionDigest: `sha256:${'3'.repeat(64)}`,
    workflowPlanDigest: `sha256:${'4'.repeat(64)}`
  };

  function authorityFor(view: () => ReturnType<typeof pinnedDebugView>, withTarget: boolean) {
    return new ExecutionBindingAuthority({
      scope: graphPrincipal,
      account: { userById: async () => ({ status: 'active' }) },
      agents: null,
      agentDebug: { resolve: vi.fn(async () => view()) },
      model: {
        defaultIdentifier: async () => 'first',
        resolveAuthorized: async (_actor: unknown, _id: string, catalogId?: string) =>
          [
            {
              modelCatalogId: 'catalog-first',
              routeId: 'route-first',
              providerId: 'provider-first',
              routeProtocol: 'openai.chat',
              upstreamModelId: 'first',
              providerBaseUrl: 'https://first.example.invalid/v1'
            },
            {
              modelCatalogId: 'catalog-second',
              routeId: 'route-second',
              providerId: 'provider-second',
              routeProtocol: 'openai.chat',
              upstreamModelId: 'second',
              providerBaseUrl: 'https://second.example.invalid/v1'
            }
          ].find((m) => m.modelCatalogId === catalogId)!
      },
      services: null,
      skills: null,
      plugins: null,
      targets: withTarget
        ? [workflowTaskTarget(), new LocalTrustedTarget(new EchoModelAdapter(), [])]
        : [new LocalTrustedTarget(new EchoModelAdapter(), [])]
    });
  }

  const base = {
    submission: { idempotencyKey: 'wf-task', prompt: 'run it' },
    principal: graphPrincipal,
    scope: graphPrincipal,
    existing: null
  };

  it('seals exactly one workflow.task tool carrying the pinned revision', async () => {
    const authority = authorityFor(() => pinnedDebugView(pin), true);
    const resolved = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: {
        agentId: newEntityId(),
        snapshotId: newEntityId(),
        behaviorDigest: `sha256:${'a'.repeat(64)}`
      }
    });
    if (!resolved.ok) throw Error(`expected sealed binding: ${resolved.reason}`);
    const sealed = resolved.binding.tools.find((tool) => tool.capability === 'workflow.task');
    expect(sealed).toMatchObject({
      capability: 'workflow.task',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: ['run'],
      workflow: pin
    });
    expect(isBindingIntact(resolved.binding)).toBe(true);
  });

  it('refuses the run when no admissible target declares workflow.task', async () => {
    const authority = authorityFor(() => pinnedDebugView(pin), false);
    const resolved = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: {
        agentId: newEntityId(),
        snapshotId: newEntityId(),
        behaviorDigest: `sha256:${'a'.repeat(64)}`
      }
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('unknown_capability');
  });

  it('continuation revalidation refuses a pin that no longer matches the snapshot', async () => {
    const republication: BoundWorkflowTask = {
      ...pin,
      runtimeRevisionId: 'rel_debugrel0000000000000002',
      runtimeRevisionDigest: `sha256:${'5'.repeat(64)}`
    };
    let current = pin;
    const authority = authorityFor(() => pinnedDebugView(current), true);
    const reference = {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: `sha256:${'a'.repeat(64)}`
    };
    const first = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference
    });
    if (!first.ok) throw Error('expected sealed binding');
    // The snapshot re-resolves to a DIFFERENT revision than the sealed one —
    // a sealed binding is never rewritten by a republication, so the
    // continuation is refused instead of re-bound.
    current = republication;
    const drifted = await authority.resolveForSubmission({
      ...base,
      agent: null,
      agentDebug: reference,
      existing: first.binding
    });
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) expect(drifted.reason).toBe('release_revoked');
  });

  it('a free run without an agent authority cannot carry workflow.task', async () => {
    const authority = authorityFor(() => pinnedDebugView(pin), true);
    // An INTACT binding with neither an agent release nor a debug snapshot
    // cannot authorize workflow execution; if one arrives at dispatch it is
    // pin drift, never an execution. Built through the internal compiler so
    // the closure digest is internally consistent (the refusal must come
    // from the workflow fact check, not a broken digest).
    const installed = buildExecutionBinding({
      principal: graphPrincipal,
      agent: null,
      model: null,
      tools: [
        {
          capability: 'workflow.task',
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: ['run'],
          workflow: pin
        }
      ],
      skills: [],
      budget: runBudgetSchema.parse(DEFAULT_RUN_BUDGET),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: BINDING_COMPILER_VERSION
    });
    const verified = await authority.revalidateForDispatch({
      command: {
        callId: 'call',
        attemptId: 'attempt',
        leaseGeneration: 1,
        capabilityId: 'workflow.task',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: 'debug-revalidate',
        deadlineMs: 30_000,
        authorization: {
          tenantId: graphPrincipal.tenantId,
          workspaceId: graphPrincipal.workspaceId,
          subject: graphPrincipal.subject.id,
          grants: ['workflow.task']
        },
        target: { id: 'fixture', kind: 'local-trusted' }
      },
      attempt: {} as Parameters<typeof authority.revalidateForDispatch>[0]['attempt'],
      call: {} as Parameters<typeof authority.revalidateForDispatch>[0]['call'],
      run: {
        binding: installed
      } as Parameters<typeof authority.revalidateForDispatch>[0]['run']
    });
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.reason).toBe('agent_pin_drift');
  });
});

// ---------------------------------------------------------------------------
// T8 快照新接纳有效期 vs 已接纳任务执行租约 (authority level)
// ---------------------------------------------------------------------------

describe('agent session debug: T8 admission window vs execution lease', () => {
  it('keeps an admitted snapshot provable past the 24h window while fresh admission refuses', async () => {
    const f = await snapshotFixture();
    const actor = { tenantId: graphPrincipal.tenantId, userId: graphPrincipal.subject.id };
    const reference = await f.authority.create(actor, f.agent.id, f.spec);
    // Inside the window both paths prove the same pinned view.
    const fresh = await f.authority.resolve(graphPrincipal, reference);
    const lease = await f.authority.revalidateForExecution(graphPrincipal, reference);
    expect(lease).toEqual(fresh);
    // Past the window: only NEW admission refuses (长期任务不得因新接纳期限
    // 届满而无解释地中途失败); the execution lease keeps proving the snapshot.
    f.expire();
    await expect(f.authority.resolve(graphPrincipal, reference)).rejects.toThrow('已过期');
    const held = await f.authority.revalidateForExecution(graphPrincipal, reference);
    expect(held).toEqual(fresh);
    // Everything with teeth stays immediate on BOTH paths: a tampered digest
    // refuses the lease variant just like fresh admission.
    await expect(
      f.authority.revalidateForExecution(graphPrincipal, {
        ...reference,
        behaviorDigest: `sha256:${'b'.repeat(64)}`
      })
    ).rejects.toThrow();
    // A removed snapshot refuses both paths — revocation is never deferred.
    const retired = new Proxy(f.store, {
      get(target, property) {
        if (property === 'getAgentSnapshot') return async () => null;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }) as InMemoryAgentPlatformStore;
    const drained = new AgentSessionDebugAuthority({
      store: retired,
      models: { resolve: f.resolve } as unknown as ModelPublicationRevisionService,
      now: () => new Date()
    });
    await expect(drained.revalidateForExecution(graphPrincipal, reference)).rejects.toThrow();
    await expect(drained.resolve(graphPrincipal, reference)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// T8 快照过期清理: unreferenced expired debug snapshots purge; referenced and
// younger rows retain (被审计/恢复引用的按保留策略处理).
// ---------------------------------------------------------------------------

describe('agent session debug: T8 snapshot sweep retention', () => {
  it('purges only unreferenced expired debug-purpose snapshots', async () => {
    const store = new InMemoryAgentPlatformStore();
    const now = new Date('2026-10-10T00:00:00Z');
    const ago = (hours: number) => new Date(now.getTime() - hours * 3600_000);
    const row = (id: string, createdAt: Date): AgentAuthoringSnapshotRecord => ({
      id,
      tenantId: graphPrincipal.tenantId,
      agentId: 'agent_sweep',
      purpose: 'debug',
      behaviorDigest: `sha256:${'a'.repeat(64)}`,
      authorityDigest: `sha256:${'b'.repeat(64)}`,
      workflowBindings: [],
      capabilityResolutions: [],
      viewDigest: '',
      canonicalSpec: undefined,
      createdBy: graphPrincipal.subject.id,
      createdAt
    });
    await store.insertAgentSnapshot(row('snap_old_free', ago(48)));
    await store.insertAgentSnapshot(row('snap_old_held', ago(30)));
    await store.insertAgentSnapshot(row('snap_young', ago(1)));
    // Another purpose never qualifies, regardless of age.
    await store.insertAgentSnapshot({
      ...row('snap_admission', ago(48)),
      purpose: 'admission'
    });
    // The caller's retention predicate decides "referenced" (audit history,
    // recovery, an in-flight admitted run) — the store only supplies the
    // age/purpose candidate scan.
    const referenced = new Set(['snap_old_held']);
    const purged = await store.purgeExpiredDebugSnapshots({
      tenantId: graphPrincipal.tenantId,
      now,
      admissionWindowMs: 24 * 3600_000,
      isReferenced: async (snapshotId) => referenced.has(snapshotId)
    });
    expect(purged).toBe(1);
    expect(await store.getAgentSnapshot(graphPrincipal.tenantId, 'snap_old_free')).toBeNull();
    expect(await store.getAgentSnapshot(graphPrincipal.tenantId, 'snap_old_held')).not.toBeNull();
    expect(await store.getAgentSnapshot(graphPrincipal.tenantId, 'snap_young')).not.toBeNull();
    expect(await store.getAgentSnapshot(graphPrincipal.tenantId, 'snap_admission')).not.toBeNull();
  });
});
