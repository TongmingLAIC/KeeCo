import { describe, expect, it } from 'vitest';
import type { ModelParameters } from '@keeco/contracts/graph-definition';
import { compileGraphPlan, graphSequenceCallKey } from '@keeco/agent-runtime/graph';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  EchoModelAdapter,
  ExecutionBindingAuthority,
  ModelAuthorityError,
  buildExecutionBinding,
  bindingClosureDigest,
  isBindingIntact,
  invocationOf,
  type ResolvedModelView,
  type ExecutionBinding
} from '@keeco/agent-runtime';
import {
  graphExecutionFixture,
  graphReleaseFixture,
  twoModelPlan,
  graphAgent,
  graphPrincipal
} from './helpers/graph-bound-fixture.js';

function fixture(parameters?: ModelParameters, research = false) {
  const base = twoModelPlan(parameters);
  const plan = research
    ? compileGraphPlan({
        ...base.definition,
        research: {
          sources: [{ url: 'https://example.org/research/', scope: 'prefix' }],
          htmlReports: true
        }
      } as typeof base.definition)
    : base;
  const models: ResolvedModelView[] = ['first', 'second'].map((id) => ({
    modelCatalogId: `catalog-${id}`,
    routeId: `route-${id}`,
    providerId: `provider-${id}`,
    routeProtocol: 'openai.chat',
    upstreamModelId: id,
    providerBaseUrl: `https://${id}.example.invalid/v1`
  }));
  const state = { release: graphReleaseFixture(plan, models), models, active: true, blocked: '' };
  const store = new InMemoryRunStore();
  const targets = [
    new LocalTrustedTarget(
      new EchoModelAdapter(),
      research
        ? ['research.fetch', 'report.html'].map((id) => ({
            id,
            version: '1',
            sideEffect: 'none' as const,
            inputSchema: { type: 'object' },
            async run() {
              return {};
            }
          }))
        : []
    )
  ];
  const authority = new ExecutionBindingAuthority({
    scope: graphPrincipal,
    targets,
    account: {
      async userById() {
        return { status: state.active ? 'active' : 'disabled' };
      }
    },
    services: null,
    skills: null,
    plugins: null,
    agents: {
      async resolveInstalledRelease() {
        return state.release;
      }
    },
    model: {
      async defaultIdentifier() {
        throw new Error('Graph must never choose the user default');
      },
      async resolveAuthorized(_principal, _name, catalogId) {
        if (state.blocked === catalogId)
          throw new ModelAuthorityError('model_not_authorized', 'revoked');
        const model = state.models.find((row) => row.modelCatalogId === catalogId);
        if (!model) throw new ModelAuthorityError('model_unavailable', 'missing');
        return model;
      }
    }
  });
  const service = (graph = true) =>
    new AgentRunService({
      store,
      targets,
      authority: 'fixture',
      scope: graphPrincipal,
      resolver: authority,
      revalidator: authority,
      ...(graph ? { graph: graphExecutionFixture(plan) } : {})
    });
  const resolve = (existing: ExecutionBinding | null = null, modelPreference?: string) =>
    authority.resolveForSubmission({
      submission: {
        idempotencyKey: 'graph-bind',
        prompt: '"hello"',
        ...(modelPreference ? { modelPreference } : {})
      },
      principal: graphPrincipal,
      scope: graphPrincipal,
      agent: graphAgent,
      existing
    });
  return { plan, state, store, authority, service, resolve };
}

describe('graph execution binding authority', () => {
  it('seals only explicitly published research capabilities and rejects a changed source view', async () => {
    const f = fixture(undefined, true);
    const result = await f.resolve();
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw Error('research admission failed');
    expect(result.binding.tools.map((t) => t.capability)).toEqual([
      'research.fetch',
      'report.html'
    ]);
    f.state.release = {
      ...f.state.release,
      spec: {
        ...f.state.release.spec,
        research: {
          sources: [{ url: 'https://other.example/', scope: 'prefix' }],
          htmlReports: true
        }
      }
    };
    expect(await f.resolve()).toMatchObject({ ok: false });
    const ordinary = await fixture().resolve();
    if (!ordinary.ok) throw Error('ordinary admission failed');
    expect(ordinary.binding.tools).toHaveLength(0);
  });
  it('pins node parameters and ignores forged selections in tool input', async () => {
    const parameters = { temperatureMilli: 0, maxOutputTokens: 128, frequencyPenaltyMilli: -250 };
    const f = fixture(parameters);
    const submitted = await f
      .service()
      .submit(
        { idempotencyKey: 'parameter-pin', prompt: '"hello"' },
        { principal: graphPrincipal, agent: graphAgent }
      );
    if (submitted.outcome !== 'created') throw new Error('Run refused');
    const binding = submitted.run.binding!;
    expect(binding.graph?.nodes[0]?.parameters).toEqual(parameters);
    expect(binding.graph?.nodes[1]).not.toHaveProperty('parameters');
    const claim = await f.store.claimDispatch({
      workerId: 'worker',
      leaseTtlMs: 1000,
      now: new Date()
    });
    if (!claim) throw new Error('No claim');
    claim.call.input.modelGenerationParameters = { temperatureMilli: 1900 };
    expect(invocationOf(claim, claim.attempt).modelGenerationParameters).toEqual(parameters);
    const tampered = structuredClone(binding);
    tampered.graph!.nodes[0]!.parameters!.temperatureMilli = 1900;
    expect(isBindingIntact(tampered)).toBe(false);
    expect(
      await f.authority.revalidateForDispatch({
        ...claim,
        run: { ...claim.run, binding: tampered }
      })
    ).toMatchObject({ ok: false });
    const resigned = buildExecutionBinding(tampered);
    expect(isBindingIntact(resigned)).toBe(true);
    expect(
      await f.authority.revalidateForDispatch({
        ...claim,
        run: { ...claim.run, binding: resigned }
      })
    ).toMatchObject({ ok: false, reason: 'agent_pin_drift' });
  });

  it('refuses unsupported protocol options before creating a run', async () => {
    const f = fixture({ topK: 20 });
    expect(await f.resolve()).toMatchObject({ ok: false, reason: 'model_parameters_invalid' });
    expect(
      await f
        .service()
        .submit(
          { idempotencyKey: 'invalid-parameter', prompt: '"hello"' },
          { principal: graphPrincipal, agent: graphAgent }
        )
    ).toMatchObject({ outcome: 'refused' });
  });
  it('orders case-sensitive dependency pins by code point independently of host locale', async () => {
    const f = fixture(),
      source = structuredClone(f.plan.definition);
    source.dependencyRequirements = source.dependencyRequirements.map((dep, index) => ({
      ...dep,
      id: index === 0 ? 'Z' : 'a'
    }));
    source.graph.nodes = source.graph.nodes.map((node) =>
      node.kind === 'ModelCall'
        ? { ...node, config: { modelCall: { modelDependencyId: node.id === 'first' ? 'Z' : 'a' } } }
        : node
    ) as typeof source.graph.nodes;
    const release = graphReleaseFixture(compileGraphPlan(source), f.state.models);
    f.state.release = {
      ...release,
      configuration: {
        ...release.configuration!,
        models: release.configuration!.models.map((pin, index) => ({
          ...pin,
          dependencyId: index === 0 ? 'Z' : 'a'
        }))
      }
    };
    const resolved = await f.resolve();
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.binding.graph?.models.map((pin) => pin.dependencyId)).toEqual(['Z', 'a']);
  });
  it('seals each exact dependency and selects node models despite identical model identifiers', async () => {
    const f = fixture();
    const resolved = await f.resolve();
    if (!resolved.ok) throw new Error(resolved.message);
    const binding = resolved.binding;
    expect(binding.schemaVersion).toBe('execution-binding/v2');
    expect(binding.compilerVersion).toBe('execution-binding-compiler/v2');
    expect(binding.model).toBeNull();
    expect(binding.graph?.models.map((pin) => pin.model.modelCatalogId)).toEqual([
      'catalog-first',
      'catalog-second'
    ]);
    expect(isBindingIntact(JSON.parse(JSON.stringify(binding)))).toBe(true);
    const submitted = await f
      .service()
      .submit(
        { idempotencyKey: 'execute-graph', prompt: '"hello"' },
        { principal: graphPrincipal, agent: graphAgent }
      );
    if (submitted.outcome !== 'created') throw new Error('Run refused');
    const claim = await f.store.claimDispatch({
      workerId: 'worker',
      leaseTtlMs: 1000,
      now: new Date()
    });
    expect(await f.authority.revalidateForDispatch(claim!)).toEqual({ ok: true });
    expect(invocationOf(claim!, claim!.attempt).modelCatalogId).toBe('catalog-first');
    const sequenceClaim = structuredClone(claim!);
    const requestKey = sequenceClaim.call.idempotencyKey;
    sequenceClaim.call.input.graphRequest = {
      ...(sequenceClaim.call.input.graphRequest as object),
      sequence: 2
    };
    sequenceClaim.call.idempotencyKey = graphSequenceCallKey(requestKey, 2);
    expect(await f.authority.revalidateForDispatch(sequenceClaim)).toEqual({ ok: true });
    expect(invocationOf(sequenceClaim, sequenceClaim.attempt).modelCatalogId).toBe('catalog-first');
    for (const sequence of [-1, 1.5, '2', 100001]) {
      const invalidSequence = structuredClone(sequenceClaim);
      invalidSequence.call.input.graphRequest = {
        ...(invalidSequence.call.input.graphRequest as object),
        sequence
      };
      expect(() => invocationOf(invalidSequence, invalidSequence.attempt)).toThrow();
    }
    for (const change of [
      { nodeId: 'unsealed' },
      { nodeId: 'second' },
      { attempt: 2 },
      { sequence: 0 },
      { path: [{ nodeId: 'first', kind: 'iteration', key: '1' }] },
      { planDigest: `sha256:${'0'.repeat(64)}` }
    ]) {
      const forged = structuredClone(claim!);
      forged.call.input.graphRequest = { ...(forged.call.input.graphRequest as object), ...change };
      expect(await f.authority.revalidateForDispatch(forged)).toMatchObject({
        ok: false,
        reason: 'binding_digest_drift'
      });
      expect(() => invocationOf(forged, forged.attempt)).toThrow();
    }
    expect(
      isBindingIntact({
        ...binding,
        graph: { ...binding.graph!, planDigest: `sha256:${'0'.repeat(64)}` }
      })
    ).toBe(false);
  });

  it('leaves a deferred graph pending until its graph driver recovers the original run', async () => {
    const f = fixture();
    const host = new AgentRunService({
      store: f.store,
      targets: [],
      authority: 'fixture',
      scope: graphPrincipal,
      resolver: f.authority,
      graph: graphExecutionFixture(f.plan),
      defaultExecutionKind: () => 'harness'
    });
    const input = { idempotencyKey: 'deferred-graph', prompt: '"hello"' };
    const context = { principal: graphPrincipal, agent: graphAgent, deferInitialization: true };
    const first = await host.submit(input, context);
    if (first.outcome !== 'created') throw Error('Expected a new graph');
    expect(first.run).toMatchObject({ executionKind: 'legacy', status: 'pending' });
    await f.service(false).recover();
    expect(await f.store.getRun(first.run.id)).toMatchObject({ status: 'pending' });
    expect(await host.submit(input, context)).toMatchObject({
      outcome: 'duplicate',
      run: { id: first.run.id }
    });
    await f.service().recover();
    expect(await f.store.getRun(first.run.id)).toMatchObject({
      status: 'running',
      executionKind: 'legacy',
      binding: { closureDigest: first.run.binding!.closureDigest }
    });
  });

  it('does not reinterpret historical bindings or allow graphs to fall back to the legacy loop', async () => {
    const f = fixture(),
      graph = await f.resolve();
    if (!graph.ok) throw new Error(graph.message);
    const old = { ...graph.binding };
    delete old.graph;
    const legacy = buildExecutionBinding({ ...old, model: graph.binding.graph!.models[0]!.model });
    expect(Object.hasOwn(legacy, 'graph')).toBe(false);
    expect(legacy.schemaVersion).toBe('execution-binding/v1');
    expect(isBindingIntact(JSON.parse(JSON.stringify(legacy)))).toBe(true);
    const downgrade = { ...graph.binding, schemaVersion: 'execution-binding/v1' as const };
    const { closureDigest: priorDigest, ...unsigned } = downgrade;
    const resigned = { ...unsigned, closureDigest: bindingClosureDigest(unsigned) };
    expect(resigned.closureDigest).not.toBe(priorDigest);
    expect(isBindingIntact(resigned)).toBe(false);
    expect(
      await f
        .service(false)
        .submit(
          { idempotencyKey: 'no-graph-adapter', prompt: '"hello"' },
          { principal: graphPrincipal, agent: graphAgent }
        )
    ).toMatchObject({ outcome: 'refused', reason: 'missing_service' });
    const api = new AgentRunService({
      store: f.store,
      targets: [],
      scope: graphPrincipal,
      authority: 'fixture',
      graph: {
        ...graphExecutionFixture(f.plan),
        async load() {
          return null;
        }
      },
      resolver: f.authority
    });
    await expect(
      api.submit(
        { idempotencyKey: 'missing-artifact', prompt: '"hello"' },
        { principal: graphPrincipal, agent: graphAgent }
      )
    ).rejects.toThrow('已封存的 Graph 不能回退到 Agent 循环。');
  });

  it('rejects a global default-model override at admission and inheritance', async () => {
    const f = fixture();
    expect(await f.resolve(null, 'same-name')).toMatchObject({ ok: false });
    const first = await f.resolve();
    if (!first.ok) throw new Error(first.message);
    expect(await f.resolve(first.binding, 'same-name')).toMatchObject({ ok: false });
  });

  it('accepts empty composer controls but refuses actual global parameter overrides', async () => {
    const f = fixture();
    for (const [modelParameters, accepted] of [
      [{}, true],
      [{ temperature: 0.3 }, false]
    ] as const) {
      const result = await f.authority.resolveForSubmission({
        submission: { idempotencyKey: 'graph-controls', prompt: 'hello', modelParameters },
        principal: graphPrincipal,
        scope: graphPrincipal,
        agent: graphAgent,
        existing: null
      });
      expect(result.ok).toBe(accepted);
      if (!accepted) expect(result).toMatchObject({ reason: 'model_not_authorized' });
    }
  });

  it.each(['missing', 'duplicate', 'revision', 'plan', 'dependency'] as const)(
    'refuses %s publication closure instead of substituting defaults',
    async (change) => {
      const f = fixture();
      let release = structuredClone(f.state.release);
      if (change === 'missing')
        release = {
          ...release,
          configuration: {
            ...release.configuration!,
            models: release.configuration!.models.slice(0, 1)
          }
        };
      if (change === 'duplicate')
        release = {
          ...release,
          configuration: {
            ...release.configuration!,
            models: [release.configuration!.models[0]!, release.configuration!.models[0]!]
          }
        };
      if (change === 'revision')
        release = {
          ...release,
          configuration: {
            ...release.configuration!,
            models: release.configuration!.models.map((row) => ({
              ...row,
              revisionDigest: `sha256:${'0'.repeat(64)}`
            }))
          }
        };
      if (change === 'plan')
        release = {
          ...release,
          graph: {
            ...release.graph!,
            plan: { ...release.graph!.plan, digest: `sha256:${'0'.repeat(64)}` }
          }
        };
      if (change === 'dependency')
        release = { ...release, spec: { ...release.spec, dependencyRequirements: [] } };
      f.state.release = release;
      expect(await f.resolve()).toMatchObject({ ok: false });
    }
  );

  it.each(['model', 'identity', 'member', 'artifact'] as const)(
    'rechecks %s facts on an inherited graph binding',
    async (change) => {
      const f = fixture(),
        first = await f.resolve();
      if (!first.ok) throw new Error(first.message);
      if (change === 'model') f.state.blocked = 'catalog-second';
      if (change === 'identity')
        f.state.models[1] = { ...f.state.models[1]!, modelCatalogId: 'replacement' };
      if (change === 'member') f.state.active = false;
      if (change === 'artifact')
        f.state.release = {
          ...f.state.release,
          graph: { ...f.state.release.graph!, artifactRevisionDigest: `sha256:${'0'.repeat(64)}` }
        };
      expect(await f.resolve(first.binding)).toMatchObject({ ok: false });
    }
  );
});
