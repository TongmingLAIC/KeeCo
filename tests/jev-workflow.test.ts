import { expect, it, onTestFinished, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ExecutionBindingAuthority,
  type ResolvedModelView
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import {
  HarnessBootstrap,
  NativeGraphExecutionPort,
  runtimeDecisionPlugin,
  workflowDecisionFor,
  type WorkflowExecutionRecord
} from '@keeco/execution-plane';
import {
  graphReleaseFixture,
  graphAgent,
  graphPrincipal,
  graphDigest
} from './helpers/graph-bound-fixture.js';
import {
  branching,
  compile,
  modelCallGraph,
  baseNode,
  ref
} from './helpers/graph-driver-fixtures.js';
import { fixtureResolver } from './fixtures/dsh-run-path/helpers.js';

async function dispatch(
  mode:
    | 'cancel-before-claim'
    | 'cancel-after-claim'
    | 'graph-only'
    | 'bound'
    | 'uncertain'
    | 'disabled'
    | 'revoked'
    | 'drift'
    | 'retry'
    | 'uninstalled'
    | 'upgraded'
) {
  const source = branching();
  source.graph.schemas.push(
    ...modelCallGraph('first').graph.schemas.filter(({ name }) => name === 'ModelResponse')
  );
  source.dependencyRequirements = [
    { id: 'first', kind: 'model', revisionDigest: graphDigest('1') }
  ];
  source.graph.nodes[1] = {
    ...baseNode('fork'),
    kind: 'IntentDetector',
    config: {
      intentDetector: {
        modelDependencyId: 'first',
        intents: [{ name: 'yes', description: 'private prompt' }],
        defaultPort: 'no'
      }
    },
    inputs: [{ name: 'request', schemaRef: '#/schemas/text', expression: ref('start.value') }],
    outputs: [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }],
    failurePolicy: { maxAttempts: mode === 'retry' ? 2 : 1 }
  };
  const plan = compile(source);
  const principal = { ...graphPrincipal, source: 'automation' as const };
  const model: ResolvedModelView = {
    modelCatalogId: newEntityId(),
    routeId: newEntityId(),
    providerId: newEntityId(),
    routeProtocol: 'openai.chat',
    upstreamModelId: 'model',
    providerBaseUrl: 'https://example.invalid/'
  };
  const generate = vi.fn(async () => ({ content: 'no', toolCalls: [] }));
  if (mode === 'retry') generate.mockRejectedValueOnce(new Error('interrupted'));
  const store = new InMemoryRunStore();
  const targets = [new LocalTrustedTarget({ id: 'graph-fixture', generate }, [])];
  const release = graphReleaseFixture(plan, [model]);
  let active = true;
  const authority = new ExecutionBindingAuthority({
    scope: principal,
    targets,
    account: { userById: async () => ({ status: active ? 'active' : 'disabled' }) },
    services: null,
    skills: null,
    plugins: null,
    agents: { resolveInstalledRelease: async () => release },
    model: { defaultIdentifier: async () => null, resolveAuthorized: async () => model }
  });
  const host = { role: 'api' as const, ownerId: 'workflow-fixture' };
  const bootstrap = new HarnessBootstrap(host);
  let installation = mode === 'uninstalled' ? undefined : 'version-1';
  bootstrap.useSystemOneAdmission(async (actor) =>
    actor.tenantId === principal.tenantId && actor.subject.id === principal.subject.id
      ? installation
      : undefined
  );
  onTestFinished(async () => {
    await bootstrap.close();
  });
  const binding = newEntityId();
  const infer = vi.fn(async () => {
    const probability = mode === 'uncertain' || mode === 'retry' ? 0.55 : 0.99;
    const response = Response.json({
      options: ['C1', 'uncertain'],
      choice: 'C1',
      choice_index: 0,
      probabilities: [probability, 1 - probability]
    });
    if (mode === 'drift') active = false;
    if (mode === 'upgraded') installation = 'version-2';
    return { status: 200, headers: { 'content-type': 'application/json' }, body: response.body! };
  });
  bootstrap.registerDecisionPlugin(
    runtimeDecisionPlugin({
      resolve: async () => ({ strategyModels: { workflow: binding } }),
      call: infer
    })
  );
  if (mode !== 'graph-only')
    await bootstrap.mount({
      ...host,
      publicationId: newEntityId(),
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
  if (mode === 'disabled') await bootstrap.setSystemOneEnabled(false);
  let cancelled = false;
  const graph = new NativeGraphExecutionPort({
    agentPins: null,
    interactions: { poll: async () => null },
    workflowDecision: workflowDecisionFor(bootstrap),
    artifacts: {
      execution: async (tenantId, id, runId) =>
        ({
          tenantId,
          id,
          agentRunId: runId,
          input: 'Please confirm.',
          status: 'running',
          cancelRequestedAt: cancelled ? new Date().toISOString() : null
        }) as WorkflowExecutionRecord,
      sealedSpec: async () => plan.definition,
      pluginDigest: async () => undefined,
      agentPluginDigest: async () => undefined,
      agentDebugPluginDigest: async () => undefined
    }
  });
  const service = new AgentRunService({
    store,
    targets,
    authority: 'fixture',
    scope: principal,
    resolver: authority,
    revalidator: authority,
    graph
  });
  onTestFinished(async () => service.quiesce());
  const submitted = await service.submit(
    { idempotencyKey: 'workflow:fixture', prompt: '{}' },
    { principal, agent: graphAgent }
  );
  if (submitted.outcome !== 'created') throw new Error(JSON.stringify(submitted));
  if (mode === 'revoked') active = false;
  if (mode === 'cancel-before-claim') cancelled = true;
  if (mode === 'cancel-after-claim') {
    const claim = store.claimDispatch.bind(store);
    vi.spyOn(store, 'claimDispatch').mockImplementation(async (input) => {
      const attempt = await claim(input);
      if (attempt) cancelled = true;
      return attempt;
    });
  }
  await service.drain();
  const run = await store.getRun(submitted.run.id);
  return { run, calls: await store.listCalls(submitted.run.id), generate, infer };
}
it.each(['bound', 'graph-only'] as const)(
  'routes an admitted workflow intent through the sealed graph without fabricating a chat response (%s)',
  async (mode) => {
    const { run, calls, generate, infer } = await dispatch(mode);
    expect(infer).toHaveBeenCalledTimes(1);
    expect(infer.mock.calls).toMatchObject([
      [
        {
          request: {
            body: {
              input: {
                state: JSON.stringify({ request: 'Please confirm.', candidates: { C1: 'yes' } })
              }
            }
          }
        }
      ]
    ]);
    expect(JSON.stringify(infer.mock.calls)).not.toContain('private prompt');
    expect(generate).not.toHaveBeenCalled();
    expect(calls[0]?.result).toEqual({
      decision: { point: 'workflow.intent', provider: 'jev', selected: 'yes' }
    });
    expect(run?.output).toContain('left');
  }
);
it.each(['disabled', 'uncertain', 'retry', 'uninstalled', 'upgraded'] as const)(
  'keeps the original workflow model for %s',
  async (mode) => {
    const { run, generate, infer, calls } = await dispatch(mode);
    if (mode === 'uncertain')
      expect(calls[0]?.result).toMatchObject({
        content: 'no',
        decision: { point: 'workflow.intent', provider: 'jev', fallback: 'uncertain' }
      });
    else expect(calls[0]?.result?.decision).toBeUndefined();
    expect(infer).toHaveBeenCalledTimes(mode === 'disabled' || mode === 'uninstalled' ? 0 : 1);
    expect(generate).toHaveBeenCalledTimes(mode === 'retry' ? 2 : 1);
    expect(run?.output).toContain('right');
  }
);
it.each(['cancel-before-claim', 'cancel-after-claim'] as const)(
  'stops a queued workflow before either inference path for %s',
  async (mode) => {
    const { calls, generate, infer } = await dispatch(mode);
    expect(generate).not.toHaveBeenCalled();
    expect(infer).not.toHaveBeenCalled();
    expect(calls).toMatchObject([
      mode === 'cancel-before-claim'
        ? { attemptCount: 0, status: 'intended' }
        : { attemptCount: 1, status: 'failed', error: { code: 'workflow_execution_unavailable' } }
    ]);
  }
);
it.each(['revoked', 'drift'] as const)(
  'checks workflow authority before and after inference for %s',
  async (mode) => {
    const { run, generate, infer } = await dispatch(mode);
    expect(infer).toHaveBeenCalledTimes(mode === 'revoked' ? 0 : 1);
    expect(generate).not.toHaveBeenCalled();
    expect(run?.status).toBe('failed');
  }
);

it('releases graph-only decisions when disabled and hands the registrations to a later session generation', async () => {
  const host = { role: 'worker' as const, ownerId: 'graph-dispatch' };
  const bootstrap = new HarnessBootstrap(host);
  onTestFinished(() => bootstrap.closeAndConfirm());
  bootstrap.registerDecisionPlugin(
    runtimeDecisionPlugin({ resolve: async () => undefined, call: vi.fn() })
  );
  const scope = await bootstrap.decisionContextForDispatch();
  expect(scope?.get('strategyDecisions')).toBeDefined();
  expect(scope?.get('agentLoop')).toBeUndefined();
  expect(bootstrap.activeGeneration).toBeUndefined();
  const initial = scope!.decision;
  const admit = vi.fn(async () => 'active');
  bootstrap.useSystemOneAdmission(admit);
  expect(await initial.enabled()).toBe(false);
  expect(await initial.enabled(graphPrincipal)).toBe(false);
  expect(admit).not.toHaveBeenCalled();
  await bootstrap.setSystemOneEnabled(false);
  expect(await initial.enabled()).toBe(false);
  expect(await bootstrap.decisionContextForDispatch()).toBeUndefined();
  await bootstrap.setSystemOneEnabled(true);
  const restored = (await bootstrap.decisionContextForDispatch())!.decision;
  const generation = await bootstrap.mount({
    ...host,
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: fixtureResolver(new Map())
  });
  expect(await restored.enabled()).toBe(false);
  expect((await bootstrap.decisionContextForDispatch())?.get('strategyDecisions')).toBeDefined();
  expect(bootstrap.activeGeneration).toBe(generation);
});
