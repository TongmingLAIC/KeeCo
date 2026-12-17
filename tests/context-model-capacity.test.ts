import { readHistoryTranscript } from '@keeco/agent-protocol';
import { describe, expect, it } from 'vitest';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type {
  ContextModelCapacity,
  InvocationContext,
  ModelGenerateRequest
} from '@keeco/agent-protocol';
import {
  AgentRunService,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  builtinTestCapabilities,
  modelSemanticDigest,
  type AgentContextAssembly,
  type AgentContextAssemblyRequest,
  type AgentContextComposer,
  type AgentHistoryComposer,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunSessionContext,
  type RunStore,
  type ExecutionTarget,
  type ServiceObservation,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import {
  nativeCurrentRunContext,
  nativeSessionHistoryContext,
  type NativeCapacityResolver
} from '@keeco/execution-plane';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  contextModelCapacityOf,
  createAssemblyModelCapacity,
  resolveAuthorizedModelById,
  type CatalogActor,
  type ModelCatalogStore
} from '@keeco/model-gateway';

/**
 * Four-module separation D-1/C-1: neutral model capacity facts flow from the
 * sealed binding identity into the context assembly request, as ADVISORY
 * input only. Pins three boundaries:
 *
 *  - the run service resolves capacity through the injected port and passes
 *    it to the composer on the ordinary path; without a sealed model the
 *    port is never consulted;
 *  - a capacity resolution failure is observed and assembly proceeds
 *    WITHOUT capacity — the dispatch-time budget check stays the authority;
 *  - the native bridges (nativeSessionHistoryContext, nativeCurrentRunContext)
 *    pass the same advisory capacity from the sealed model identity into
 *    their governed history projections;
 *  - the gateway helpers (contextModelCapacityOf, createAssemblyModelCapacity)
 *    derive the facts from one verified resolution, never from model names.
 */

const PRINCIPAL: ExecutionPrincipal = {
  tenantId: 'tenant-a',
  workspaceId: 'ws-1',
  subject: { kind: 'user', id: 'user-capacity-1' },
  source: 'http-session',
  delegatedBy: null
};

const MODEL_INPUT = {
  identifier: 'gpt-capacity-test',
  modelCatalogId: 'mcat_capacity00000000000000000000001',
  routeId: 'rt_capacity0000000000000000000000001',
  providerId: 'prv_capacity000000000000000000000001',
  routeProtocol: 'openai.chat',
  upstreamModelId: 'gpt-capacity-upstream',
  providerBaseUrl: 'http://127.0.0.1:9/v1'
} as const;

const CAPACITY: ContextModelCapacity = {
  modelId: MODEL_INPUT.modelCatalogId,
  routeId: MODEL_INPUT.routeId,
  protocol: 'openai.chat',
  upstreamModelId: MODEL_INPUT.upstreamModelId,
  contextWindowTokens: 128_000,
  maxOutputTokens: 4_096
};

function sealedBinding(options?: { tools?: ExecutionBinding['tools'] }): ExecutionBinding {
  return buildExecutionBinding({
    principal: PRINCIPAL,
    agent: null,
    model: { ...MODEL_INPUT, semanticDigest: modelSemanticDigest(MODEL_INPUT) },
    tools: options?.tools ?? [],
    skills: [],
    budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: null },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'capacity-port-test'
  });
}

/** Captures every assembly request; assembles like the passthrough composer. */
class CapturingComposer implements AgentContextComposer {
  readonly requests: AgentContextAssemblyRequest[] = [];

  async assemble(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly> {
    request.signal?.throwIfAborted();
    this.requests.push(request);
    const transcript = request.transcript.map((entry) => ({ ...entry }));
    const characters = JSON.stringify(transcript).length;
    return {
      transcript,
      instructions: [],
      sourceEntryCount: transcript.length,
      compactedEntryCount: 0,
      sourceCharacterCount: characters,
      assembledCharacterCount: characters,
      strategyVersion: 'capture-v1'
    };
  }
}

type ModelCapacityPort = NonNullable<
  ConstructorParameters<typeof AgentRunService>[0]['modelCapacity']
>;

interface Harness {
  service: AgentRunService;
  store: InMemoryRunStore;
  composer: CapturingComposer;
  capacityCalls: Parameters<ModelCapacityPort>[0][];
  observations: ServiceObservation[];
}

function makeHarness(options: {
  resolver?: SubmissionResolver;
  modelCapacity?: ModelCapacityPort;
  target?: ExecutionTarget;
  modelCapacityTimeoutMs?: number;
}): Harness {
  const composer = new CapturingComposer();
  const store = new InMemoryRunStore();
  const capacityCalls: Harness['capacityCalls'] = [];
  const observations: ServiceObservation[] = [];
  const service = new AgentRunService({
    store,
    targets: [
      options.target ?? new LocalTrustedTarget(new EchoModelAdapter(), builtinTestCapabilities())
    ],
    authority: 'local-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w-capacity',
    context: composer,
    ...(options.resolver ? { resolver: options.resolver } : {}),
    ...(options.modelCapacity
      ? {
          modelCapacity: async (input) => {
            capacityCalls.push(input);
            return options.modelCapacity!(input);
          }
        }
      : {}),
    ...(options.modelCapacityTimeoutMs
      ? { modelCapacityTimeoutMs: options.modelCapacityTimeoutMs }
      : {}),
    onObservation: (observation) => observations.push(observation)
  });
  return { service, store, composer, capacityCalls, observations };
}

const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

const sealForSubmission = (tools?: ExecutionBinding['tools']): SubmissionResolver => ({
  async resolveForSubmission() {
    return { ok: true, binding: sealedBinding(tools ? { tools } : {}) };
  }
});

describe('assembly-time model capacity (four-module separation D-1/C-1)', () => {
  it('passes capacity from the sealed model identity into the assembly request', async () => {
    const harness = makeHarness({
      resolver: sealForSubmission(),
      modelCapacity: async () => CAPACITY
    });
    const run = runOf(
      await harness.service.submit(
        { idempotencyKey: 'capacity-1', prompt: 'hello', tools: [] },
        { principal: PRINCIPAL }
      )
    );
    await harness.service.dispatchAll();

    expect(harness.capacityCalls).toEqual([
      {
        modelCatalogId: MODEL_INPUT.modelCatalogId,
        principal: { tenantId: 'tenant-a', userId: 'user-capacity-1' },
        signal: expect.any(AbortSignal)
      }
    ]);
    expect(harness.composer.requests.length).toBeGreaterThan(0);
    expect(harness.composer.requests.every((request) => request.capacity === CAPACITY)).toBe(true);
    expect((await harness.store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('never consults the port without a sealed model and omits the field', async () => {
    const harness = makeHarness({ modelCapacity: async () => CAPACITY });
    const run = runOf(
      await harness.service.submit({ idempotencyKey: 'capacity-2', prompt: 'hello', tools: [] })
    );
    await harness.service.dispatchAll();

    expect(harness.capacityCalls).toEqual([]);
    expect(harness.composer.requests.length).toBeGreaterThan(0);
    expect(harness.composer.requests.every((request) => !('capacity' in request))).toBe(true);
    expect((await harness.store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('treats a capacity resolution failure as advisory: observed, assembly proceeds', async () => {
    const harness = makeHarness({
      resolver: sealForSubmission(),
      modelCapacity: async () => {
        throw new Error('modelhub_not_found');
      }
    });
    const run = runOf(
      await harness.service.submit(
        { idempotencyKey: 'capacity-3', prompt: 'hello', tools: [] },
        { principal: PRINCIPAL }
      )
    );
    await harness.service.dispatchAll();

    expect(
      harness.observations.some(
        (observation) => observation.name === 'context.model_capacity_unavailable'
      )
    ).toBe(true);
    expect(harness.composer.requests.length).toBeGreaterThan(0);
    expect(harness.composer.requests.every((request) => !('capacity' in request))).toBe(true);
    // Capacity facts never gate execution: the run completed normally.
    expect((await harness.store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('re-resolves capacity at every reassembly after a mid-run model swap', async () => {
    // Four-module separation §8 换模型: a binding change re-estimates the
    // capacity facts per model-call reassembly — the second model call (after
    // the tool round) assembles under the NEW window/output facts, never the
    // first call's.
    const reswapped: ContextModelCapacity = {
      ...CAPACITY,
      contextWindowTokens: 200_000,
      maxOutputTokens: 8_192
    };
    const capacities = [CAPACITY, reswapped];
    let resolutions = 0;
    let round = 0;
    const harness = makeHarness({
      resolver: sealForSubmission([
        { capability: 'test.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] }
      ]),
      modelCapacity: async () => capacities[Math.min(resolutions++, 1)]!,
      target: new LocalTrustedTarget(
        {
          id: 'scripted',
          generate: async () =>
            round++ === 0
              ? {
                  content: null,
                  toolCalls: [
                    { id: 'capacity-tool-1', name: 'test.echo', arguments: '{"text":"hi"}' }
                  ]
                }
              : { content: 'reassembled under the new capacity', toolCalls: [] }
        },
        builtinTestCapabilities()
      )
    });
    const run = runOf(
      await harness.service.submit(
        {
          idempotencyKey: 'capacity-reassembly',
          prompt: 'swap the model mid-run',
          tools: ['test.echo']
        },
        { principal: PRINCIPAL }
      )
    );
    await harness.service.dispatchAll();

    // The tool round genuinely separated the two model calls.
    const calls = await harness.store.listCalls(run.id);
    expect(calls.some((call) => call.kind === 'tool' && call.status === 'succeeded')).toBe(true);
    expect((await harness.store.getRun(run.id))?.status).toBe('succeeded');
    expect((await harness.store.getRun(run.id))?.output).toBe('reassembled under the new capacity');
    expect(harness.capacityCalls).toHaveLength(2);
    expect(harness.composer.requests).toHaveLength(2);
    expect(harness.composer.requests[0]!.capacity).toEqual(CAPACITY);
    expect(harness.composer.requests[1]!.capacity).toEqual(reswapped);
  });

  it('derives capacity from one verified gateway resolution, never from model names', async () => {
    const store: ModelCatalogStore = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const actor: CatalogActor = {
      tenantId: 't1',
      userId: 'admin-1',
      admin: true,
      managementScope: 'platform'
    };
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({
        store,
        credentials,
        fetchImpl: async () => {
          throw new Error('Capacity resolution must not contact a provider');
        }
      }),
      new TenantScopeModelAccessPolicy(store)
    );
    const provider = await service.createProvider(actor, {
      providerKey: 'capacity-loopback',
      name: 'Loopback',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-capacity-0001',
      rpmLimit: null,
      tpmLimit: null
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'gpt-capacity-gateway',
      legacyModelIds: [],
      upstreamModelId: 'gpt-capacity-gateway-upstream',
      name: 'Capacity',
      protocol: 'openai.chat',
      contextLength: 200_000,
      maxOutputTokens: 8_192
    });

    const principal = { tenantId: 't1', userId: 'user-a' };
    // resolveAuthorizedModelById expects the catalog id (the createModel
    // receipt's id), not the business modelId alias.
    const binding = await resolveAuthorizedModelById(
      store,
      new TenantScopeModelAccessPolicy(store),
      principal,
      model.id
    );
    expect(contextModelCapacityOf(binding)).toEqual({
      modelId: binding.model.id,
      routeId: binding.route.id,
      protocol: binding.route.protocol,
      upstreamModelId: binding.route.upstreamModelId,
      contextWindowTokens: 200_000,
      maxOutputTokens: 8_192
    });
    expect(
      contextModelCapacityOf({
        ...binding,
        model: {
          ...binding.model,
          protocolCapabilities: {
            'openai.chat': {
              parameterProfile: {
                revision: 'transport-v1',
                controls: [],
                assistantReasoning: 'omit'
              }
            }
          }
        }
      })
    ).toEqual({ ...contextModelCapacityOf(binding), assistantReasoning: 'omit' });

    const resolveCapacity = createAssemblyModelCapacity({
      store,
      policy: new TenantScopeModelAccessPolicy(store)
    });
    await expect(resolveCapacity({ modelCatalogId: binding.model.id, principal })).resolves.toEqual(
      contextModelCapacityOf(binding)
    );
    // No principal (unauthenticated dev profile) → no capacity facts; the
    // assembly request simply omits the advisory field.
    await expect(
      resolveCapacity({ modelCatalogId: binding.model.id, principal: null })
    ).resolves.toBeNull();
  });
});

describe('native history projection capacity bridge (four-module separation D-1/C-1)', () => {
  const SNAPSHOT: RunSessionContext = {
    sessionId: 'sess-capacity-1',
    policyRevision: 1,
    digest: 'digest-capacity-1',
    sourceInputSeq: 1,
    sections: [
      { role: 'input', text: 'hello history', inputId: 'in-1' },
      { role: 'agent', text: 'prior answer', inputId: null }
    ]
  };

  /** Captures every projection request; assembles without compaction. */
  class CapturingHistoryComposer implements AgentHistoryComposer {
    readonly projections: AgentContextAssemblyRequest[] = [];

    async projectHistory(request: AgentContextAssemblyRequest): Promise<AgentContextAssembly> {
      this.projections.push(request);
      const transcript = request.transcript.map((entry) => ({ ...entry }));
      const characters = JSON.stringify(transcript).length;
      return {
        transcript,
        instructions: [],
        sourceEntryCount: transcript.length,
        compactedEntryCount: 0,
        sourceCharacterCount: characters,
        assembledCharacterCount: characters,
        strategyVersion: 'history-capture-v1'
      };
    }

    async validateHistory(): Promise<void> {}
  }

  type CapacityInput = Parameters<NativeCapacityResolver>[0];

  /**
   * A live 'running' run whose sealed binding pins the capacity test model —
   * the only identity the bridges may derive capacity facts from.
   */
  async function runningSealedRun(key: string): Promise<{
    runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
    runId: string;
    bindingDigest: string;
  }> {
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      resolver: sealForSubmission()
    });
    const run = runOf(
      await service.submit(
        { idempotencyKey: key, prompt: 'hello', tools: [] },
        { principal: PRINCIPAL, sessionContext: SNAPSHOT }
      )
    );
    const live = await store.getRun(run.id);
    if (!live?.binding) throw new Error('sealed run missing its binding');
    return {
      runs: {
        getRun: (runId: string) => store.getRun(runId),
        revalidateSessionRun: async () => ({ ok: true as const })
      },
      runId: run.id,
      bindingDigest: live.binding.closureDigest
    };
  }

  it('passes the sealed capacity into the session-history projection request', async () => {
    const { runs, runId } = await runningSealedRun('capacity-native-history');
    const capacityCalls: CapacityInput[] = [];
    const composer = new CapturingHistoryComposer();
    const bridge = nativeSessionHistoryContext(runs, composer, 1_000, async (input) => {
      capacityCalls.push(input);
      return CAPACITY;
    });

    const assembled = await bridge.assemble({ runId, snapshot: SNAPSHOT, tools: [] });

    expect(capacityCalls).toEqual([
      {
        identifier: MODEL_INPUT.identifier,
        modelCatalogId: MODEL_INPUT.modelCatalogId,
        principal: { tenantId: 'tenant-a', userId: 'user-capacity-1' },
        signal: expect.any(AbortSignal)
      }
    ]);
    expect(composer.projections).toHaveLength(1);
    expect(composer.projections[0]!.capacity).toEqual(CAPACITY);
    // No compaction → the snapshot text is passed through unchanged.
    expect(readHistoryTranscript(assembled.text)).toEqual([
      { role: 'user', content: 'hello history' },
      { role: 'assistant', content: 'prior answer' }
    ]);
    await assembled.validate();
  });

  it('omits capacity when resolution fails; the projection still assembles', async () => {
    const { runs, runId } = await runningSealedRun('capacity-native-failure');
    const composer = new CapturingHistoryComposer();
    const bridge = nativeSessionHistoryContext(runs, composer, 1_000, async () => {
      throw new Error('modelhub_not_found');
    });

    const assembled = await bridge.assemble({ runId, snapshot: SNAPSHOT, tools: [] });

    expect(composer.projections).toHaveLength(1);
    expect('capacity' in composer.projections[0]!).toBe(false);
    expect(readHistoryTranscript(assembled.text)).toEqual([
      { role: 'user', content: 'hello history' },
      { role: 'assistant', content: 'prior answer' }
    ]);
    await assembled.validate();
  });

  it('never consults capacity and omits the field when no resolver is wired', async () => {
    const { runs, runId } = await runningSealedRun('capacity-native-absent');
    const composer = new CapturingHistoryComposer();
    const bridge = nativeSessionHistoryContext(runs, composer, 1_000);

    const assembled = await bridge.assemble({ runId, snapshot: SNAPSHOT, tools: [] });

    expect(composer.projections).toHaveLength(1);
    expect('capacity' in composer.projections[0]!).toBe(false);
    expect(readHistoryTranscript(assembled.text)).toEqual([
      { role: 'user', content: 'hello history' },
      { role: 'assistant', content: 'prior answer' }
    ]);
    await assembled.validate();
  });

  it('passes the sealed capacity into the current-run projection request', async () => {
    const { runs, runId, bindingDigest } = await runningSealedRun('capacity-native-current');
    const capacityCalls: CapacityInput[] = [];
    const composer = new CapturingHistoryComposer();
    const projection = nativeCurrentRunContext(
      runs,
      () => composer,
      async (input) => {
        capacityCalls.push(input);
        return CAPACITY;
      }
    );
    const invocation: InvocationContext = {
      runId,
      callId: 'call_capacity_native',
      attemptId: 'att_capacity_native',
      generation: 1,
      bindingDigest,
      principal: {
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        subjectId: 'user-capacity-1',
        subjectKind: 'user',
        source: 'http-session'
      },
      modelIdentifier: MODEL_INPUT.identifier,
      modelCatalogId: MODEL_INPUT.modelCatalogId,
      modelSemanticDigest: modelSemanticDigest(MODEL_INPUT),
      agentReleaseId: null,
      tool: null
    };
    const request: ModelGenerateRequest = {
      transcript: [{ role: 'user', content: 'current run turn' }],
      tools: []
    };

    const projected = await projection.project(invocation, request);

    expect(capacityCalls).toEqual([
      {
        identifier: MODEL_INPUT.identifier,
        modelCatalogId: MODEL_INPUT.modelCatalogId,
        principal: { tenantId: 'tenant-a', userId: 'user-capacity-1' },
        signal: expect.any(AbortSignal)
      }
    ]);
    expect(composer.projections).toHaveLength(1);
    expect(composer.projections[0]!.capacity).toEqual(CAPACITY);
    expect(projected.transcript).toEqual(request.transcript);
    await projected.validate();
  });
});

describe('bounded, cancellable advisory capacity resolution (review 2026-10-09 #4)', () => {
  async function waitFor(check: () => Promise<boolean> | boolean, attempts = 200): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Condition was not reached in time');
  }

  it('omits capacity when the port never resolves within its deadline; the run still completes', async () => {
    const harness = makeHarness({
      resolver: sealForSubmission(),
      modelCapacityTimeoutMs: 25,
      modelCapacity: (): Promise<ContextModelCapacity | null> => new Promise(() => {})
    });
    const run = runOf(
      await harness.service.submit(
        { idempotencyKey: 'capacity-timeout', prompt: 'hello', tools: [] },
        { principal: PRINCIPAL }
      )
    );
    expect(
      harness.observations.some(
        (observation) => observation.name === 'context.model_capacity_unavailable'
      )
    ).toBe(true);
    expect(harness.composer.requests.every((request) => !('capacity' in request))).toBe(true);
    await harness.service.dispatchAll();
    // Optional facts never gate execution: the run completed without them.
    expect((await harness.store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('ends the capacity await immediately on cancellation — the submit promise settles', async () => {
    const harness = makeHarness({
      resolver: sealForSubmission(),
      modelCapacity: (): Promise<ContextModelCapacity | null> => new Promise(() => {})
    });
    const submitted = harness.service.submit(
      { idempotencyKey: 'capacity-cancel', prompt: 'hello', tools: [] },
      { principal: PRINCIPAL }
    );
    await waitFor(async () => harness.capacityCalls.length === 1);
    const [runId] = await harness.store.listActiveRunIds(10);
    if (!runId) throw new Error('run missing');
    expect((await harness.service.cancel(runId)).outcome).toBe('canceled');
    const outcome = await submitted;
    if (outcome.outcome !== 'created') throw new Error('submission failed');
    // Cancellation ended assembly before any request reached the composer.
    expect(harness.composer.requests).toHaveLength(0);
    expect((await harness.store.getRun(runId))?.status).toBe('canceled');
  });
});
