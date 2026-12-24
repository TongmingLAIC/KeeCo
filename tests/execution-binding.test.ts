import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  InMemoryRunStore,
  MODEL_CAPABILITY_ID,
  buildExecutionBinding,
  executionValueDigest,
  isBindingIntact,
  modelSemanticDigest,
  type ExecutionPrincipal,
  type ExecutionTarget,
  type InvocationContext,
  type ModelClient,
  type SubmissionResolver,
  type ToolCapability
} from '@keeco/agent-runtime';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import { runApproval } from './helpers/permission-policy.js';

/**
 * E01 execution-binding targeted tests (in-memory only; no PG, no provider).
 * Round-2 review counterexamples:
 * 1. dispatch executes the target the CLAIM named — same-capability decoys in
 *    either registration order must not steal the call, and a lost/mismatched
 *    target fails the attempt instead of falling back;
 * 2. field validation follows each owning domain's real schema (tenantId
 *    'local', model alias 'org/model.v1:variant' are legal — no row-id rule
 *    on opaque identifiers, no invented narrower charset);
 * 3. (see tests/model-bound-client.test.ts) model client options and the
 *    bound client's single-resolution/rotation semantics, over loopback.
 * Round-3 review counterexamples:
 * 4. tool capability METADATA (version, side effect, model-facing schema,
 *    admission) comes from the one target the binding admits — never from a
 *    first-registered same-named declaration on another target; unknown side
 *    effects never downgrade to 'none', so lease recovery cannot blindly
 *    retry; a target that changed or lost its declaration after the intent
 *    refuses instead of inheriting another target's semantics.
 */

const PRINCIPAL: ExecutionPrincipal = {
  tenantId: 'local',
  workspaceId: 'default',
  subject: { kind: 'user', id: 'usr_2f0c9ab51d3e4c6aa21b7d8f' },
  source: 'http-session',
  delegatedBy: null
};

const BUDGET = { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 } as const;

function bindingInput(overrides: Record<string, unknown> = {}) {
  return {
    // Spread-built aliases stay MUTABLE and WIDENED — the deep-copy test
    // mutates them after construction, and object spreads drop the readonly
    // modifiers (round-20: compilerVersion is a required builder field).
    principal: { ...structuredClone(PRINCIPAL), subject: { ...PRINCIPAL.subject } },
    agent: null,
    model: null,
    tools: [] as {
      capability: string;
      capabilityVersion: string;
      plugin: null;
      operations: string[];
    }[],
    skills: [],
    budget: { ...BUDGET },
    targetRequirements: {
      networkPolicy: null as string | null,
      deploymentTarget: null as string | null,
      sandboxProvider: null as string | null
    },
    compilerVersion: 'execution-binding-compiler/v1',
    ...overrides
  };
}

/** Records every execute(); a minimal honest target for the given capabilities. */
class RecordingTarget implements ExecutionTarget {
  readonly executions: ExecutionCommand[] = [];
  readonly invocations: InvocationContext[] = [];
  canExecuteAnswer = true;
  private readonly capabilities = new Map<string, ToolCapability>();

  constructor(
    readonly id: string,
    readonly kind: 'local-trusted' | 'sandbox' | 'remote-device',
    private readonly model: ModelClient | null,
    capabilities: ToolCapability[] = []
  ) {
    for (const capability of capabilities) this.capabilities.set(capability.id, capability);
  }

  get trusted(): boolean {
    return this.kind === 'local-trusted';
  }

  canExecute(capabilityId: string): boolean {
    if (!this.canExecuteAnswer) return false;
    return capabilityId === MODEL_CAPABILITY_ID
      ? this.model !== null
      : this.capabilities.has(capabilityId);
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    return this.capabilities.get(capabilityId) ?? null;
  }

  /** Registry change between intent and dispatch (round-3 scenarios). */
  redeclare(capability: ToolCapability): void {
    this.capabilities.set(capability.id, capability);
  }

  deregister(capabilityId: string): void {
    this.capabilities.delete(capabilityId);
  }

  executionsOf(capabilityId: string): ExecutionCommand[] {
    return this.executions.filter((command) => command.capabilityId === capabilityId);
  }

  async execute(command: ExecutionCommand): Promise<ExecutionReceipt> {
    this.executions.push(command);
    const invocation = command.input['invocation'] as InvocationContext | undefined;
    if (invocation) this.invocations.push(invocation);
    if (command.capabilityId === MODEL_CAPABILITY_ID && this.model) {
      const response = await this.model.generate({
        transcript: [],
        tools: [],
        ...(invocation ? { invocation } : {})
      });
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'succeeded',
        output: response as unknown as Record<string, unknown>
      };
    }
    const capability = this.capabilities.get(command.capabilityId);
    if (!capability)
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'failed',
        error: { code: 'capability_not_executable', message: `not executable on ${this.id}` }
      };
    const output = await capability.run(command.input);
    return {
      attemptId: command.attemptId,
      leaseGeneration: command.leaseGeneration,
      outcome: 'succeeded',
      output,
      effectReport: { sideEffect: capability.sideEffect, completed: true }
    };
  }
}

const finalModel = (label: string): ModelClient => ({
  id: `model-${label}`,
  async generate() {
    return { content: `final by ${label}`, toolCalls: [] };
  }
});

function makeService(targets: ExecutionTarget[], resolver?: SubmissionResolver) {
  const store = new InMemoryRunStore();
  const observations: { name: string; message: string }[] = [];
  const service = new AgentRunService({
    approvalPolicy: runApproval(store),
    store,
    targets,
    authority: 'local-test',
    scope: { tenantId: 'local', workspaceId: 'default' },
    workerId: 'w1',
    ...(resolver ? { resolver } : {}),
    onObservation: (observation) =>
      observations.push({ name: observation.name, message: observation.message })
  });
  return { service, store, observations };
}

/**
 * Resolver sealing a binding that demands the named sandbox provider. The
 * binding seals the submission's WIRE tools as its tool surface (round-5
 * adaptation: admission allows exactly what the binding sealed, so a harness
 * binding with empty tools would refuse every tool call for the wrong reason).
 */
const sandboxResolver = (sandboxProvider: string | null): SubmissionResolver => ({
  async resolveForSubmission({ existing, submission }) {
    if (existing) return { ok: true, binding: existing };
    return {
      ok: true,
      binding: buildExecutionBinding(
        bindingInput({
          tools: (submission.tools ?? []).map((capability) => ({
            capability,
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          })),
          targetRequirements: {
            networkPolicy: null,
            deploymentTarget: sandboxProvider === null ? null : 'sandbox',
            sandboxProvider
          }
        })
      )
    };
  }
});

describe('execution binding domain validation (owning-domain schemas)', () => {
  it('builds with the production default scope local/default — Codex round-2 counterexample', () => {
    const binding = buildExecutionBinding(bindingInput());
    expect(binding.principal.tenantId).toBe('local');
    expect(binding.principal.workspaceId).toBe('default');
    expect(isBindingIntact(binding)).toBe(true);
  });

  it('accepts legal opaque identifiers: model alias org/model.v1:variant and dotted tools', () => {
    const model = {
      identifier: 'org/model.v1:variant',
      modelCatalogId: 'b91f0e0e-8db1-4b18-9a3f-3d89e1cb2b11',
      routeId: 'c2d0e1f1-9ac2-4c29-8b4a-4e90f2dc3c22',
      providerId: 'd3e1f2a2-0bd3-4d3a-9c5b-5fa103ed4d33',
      routeProtocol: 'openai.chat',
      upstreamModelId: 'org-model-v1-variant',
      providerBaseUrl: 'https://provider.example.com/v1'
    };
    const binding = buildExecutionBinding(
      bindingInput({
        model: { ...model, semanticDigest: modelSemanticDigest(model) },
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          },
          {
            capability: 'test.side-effects',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          }
        ]
      })
    );
    expect(binding.model?.identifier).toBe('org/model.v1:variant');
    expect(binding.tools.map((tool) => tool.capability)).toEqual([
      'test.echo',
      'test.side-effects'
    ]);
    expect(isBindingIntact(binding)).toBe(true);
  });

  it('still rejects out-of-domain values by the owning domain bounds', () => {
    // tenantId/workspaceId: contracts resourceIdsSchema 1..128.
    expect(() =>
      buildExecutionBinding(bindingInput({ principal: { ...PRINCIPAL, tenantId: '' } }))
    ).toThrow();
    expect(() =>
      buildExecutionBinding(
        bindingInput({ principal: { ...PRINCIPAL, workspaceId: 'x'.repeat(129) } })
      )
    ).toThrow();
    // Model identifier: model-gateway modelId/legacyModelIds 1..256.
    expect(() =>
      buildExecutionBinding(
        bindingInput({
          model: {
            identifier: '',
            modelCatalogId: 'b91f0e0e-8db1-4b18-9a3f-3d89e1cb2b11',
            routeId: 'c2d0e1f1-9ac2-4c29-8b4a-4e90f2dc3c22',
            providerId: 'd3e1f2a2-0bd3-4d3a-9c5b-5fa103ed4d33',
            routeProtocol: 'openai.chat',
            upstreamModelId: 'up',
            providerBaseUrl: 'https://provider.example.com/v1'
          }
        })
      )
    ).toThrow(/model.identifier/);
    expect(() =>
      buildExecutionBinding(
        bindingInput({
          tools: [
            {
              capability: 'x'.repeat(121),
              capabilityVersion: '1.0.0',
              plugin: null,
              operations: []
            }
          ]
        })
      )
    ).toThrow(/tool.capability/);
    // packageVersion 'latest' is forbidden by the plugin domain itself.
    expect(() =>
      buildExecutionBinding(
        bindingInput({
          tools: [
            {
              capability: 'test.echo',
              capabilityVersion: '1.0.0',
              plugin: {
                installationId: 'pi_0f2b1c3d4e5f6a7b8c9d0e1f',
                installationControlVersion: 1,
                packageKey: 'acme/tools',
                packageVersion: 'latest',
                packageDigest:
                  'sha256:1111111111111111111111111111111111111111111111111111111111111111'
              },
              operations: ['echo.run']
            }
          ]
        })
      )
    ).toThrow(/latest/);
    // System row ids stay strict: dots are not row-id characters.
    expect(() =>
      buildExecutionBinding(
        bindingInput({
          skills: [
            {
              skillId: 'skl.not-a-row-id',
              revisionId: 'srev_1a2b3c4d5e6f7a8b9c0d1e2f',
              revisionSourceDigest:
                'sha256:2222222222222222222222222222222222222222222222222222222222222222',
              manifestDigest: null,
              entryContentDigest: null
            }
          ]
        })
      )
    ).toThrow(/skillId/);
  });

  it('deep-copies at construction: caller mutation cannot drift the sealed closure', () => {
    const input = bindingInput({
      tools: [{ capability: 'test.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] }]
    });
    const binding = buildExecutionBinding(input);
    // Mutate every aliased input the caller still holds.
    input.principal.subject.id = 'usr_attacker';
    input.targetRequirements.deploymentTarget = 'external';
    input.tools.push({
      capability: 'test.side-effects',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    });
    expect(binding.principal.subject.id).toBe(PRINCIPAL.subject.id);
    expect(binding.targetRequirements.deploymentTarget).toBeNull();
    expect(binding.tools).toHaveLength(1);
    expect(isBindingIntact(binding)).toBe(true);
    // A persisted row tampered after the fact fails the integrity check
    // (spreads rebuild the readonly row with one field rewritten).
    const tampered = {
      ...structuredClone(binding),
      principal: {
        ...binding.principal,
        subject: { ...binding.principal.subject, id: 'usr_attacker' }
      }
    };
    expect(isBindingIntact(tampered)).toBe(false);
  });

  it('modelSemanticDigest covers route/provider semantics — not just ids', () => {
    const base = {
      identifier: 'gpt-pro',
      modelCatalogId: 'b91f0e0e-8db1-4b18-9a3f-3d89e1cb2b11',
      routeId: 'c2d0e1f1-9ac2-4c29-8b4a-4e90f2dc3c22',
      providerId: 'd3e1f2a2-0bd3-4d3a-9c5b-5fa103ed4d33',
      routeProtocol: 'openai.chat',
      upstreamModelId: 'gpt-pro-upstream',
      providerBaseUrl: 'https://provider.example.com/v1'
    };
    const digest = modelSemanticDigest(base);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Same routeId, changed upstream model → drift.
    expect(modelSemanticDigest({ ...base, upstreamModelId: 'other-upstream' })).not.toBe(digest);
    // Same providerId, changed baseUrl → drift.
    expect(
      modelSemanticDigest({ ...base, providerBaseUrl: 'https://moved.example.com/v1' })
    ).not.toBe(digest);
    // Changed protocol → drift.
    expect(modelSemanticDigest({ ...base, routeProtocol: 'anthropic.messages' })).not.toBe(digest);
    // The digest has no credential material to exclude — by structure; and the
    // sealed binding JSON never contains a credentialRef key.
    const binding = buildExecutionBinding(
      bindingInput({
        model: { ...base, semanticDigest: digest }
      })
    );
    expect(JSON.stringify(binding)).not.toContain('credentialRef');
    expect(JSON.stringify(binding)).not.toContain('apiKey');
  });
});

describe('dispatch executes the claimed target (Codex round-2 defect 1)', () => {
  it('sandbox-demanding binding executes the sandbox even with a local decoy registered first', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'));
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'));
    // Registration order: local FIRST — selectExecutionTarget must skip it.
    const { service, store, observations } = makeService(
      [local, sandbox],
      sandboxResolver('sandbox-review')
    );
    const submitted = await service.submit({
      idempotencyKey: 'target-honest-0001',
      prompt: 'hello'
    });
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    await service.dispatchAll();
    expect(sandbox.executions).toHaveLength(1);
    expect(local.executions).toHaveLength(0);
    // Same target everywhere: command.target, attempt context and dispatch log.
    expect(sandbox.executions[0]!.target).toEqual({ id: 'sandbox-review', kind: 'sandbox' });
    expect(observations.some((o) => o.message.includes('sandbox-review'))).toBe(true);
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('succeeded');
  });

  it('reversed registration order (sandbox first) stays honest', async () => {
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'));
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'));
    const { service } = makeService([sandbox, local], sandboxResolver('sandbox-review'));
    const submitted = await service.submit({
      idempotencyKey: 'target-honest-0002',
      prompt: 'hello'
    });
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    await service.dispatchAll();
    expect(sandbox.executions).toHaveLength(1);
    expect(local.executions).toHaveLength(0);
  });

  it('no satisfying target → zero executions everywhere, failed attempt recorded', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'));
    // Binding demands a sandbox; only a local target exists.
    const { service, store } = makeService([local], sandboxResolver('sandbox-review'));
    const submitted = await service.submit({
      idempotencyKey: 'target-honest-0003',
      prompt: 'hello'
    });
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    await service.dispatchAll();
    expect(local.executions).toHaveLength(0);
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('failed');
  });

  it('claimed target losing capability between claim and execute fails closed — no decoy fallback', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'));
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'));
    let capable = true;
    const originalCanExecute = sandbox.canExecute.bind(sandbox);
    // Answers true exactly once (inside the claim's target selection), then
    // false — the claimed target "lost" the capability before execution.
    sandbox.canExecute = (capabilityId: string) => {
      if (capable) {
        capable = false;
        return originalCanExecute(capabilityId);
      }
      return false;
    };
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await service.submit({
      idempotencyKey: 'target-honest-0004',
      prompt: 'hello'
    });
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    await service.dispatchAll();
    // The claim named sandbox-review; sandbox cannot execute anymore; the
    // local decoy (which still answers canExecute for model.generate) must
    // NOT inherit the call — zero executions anywhere.
    expect(sandbox.executions).toHaveLength(0);
    expect(local.executions).toHaveLength(0);
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('failed');
  });

  it('attaches dispatch-time invocation with the submitting principal to the executing target', async () => {
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'));
    const { service } = makeService([sandbox], sandboxResolver('sandbox-review'));
    const submitted = await service.submit({
      idempotencyKey: 'target-honest-0005',
      prompt: 'hello'
    });
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    await service.dispatchAll();
    expect(sandbox.invocations).toHaveLength(1);
    const invocation = sandbox.invocations[0]!;
    // Trusted context: run/call/attempt ids fresh from the claim, principal is
    // the submitting user, binding digest is the sealed closure.
    expect(invocation.principal.subjectId).toBe(PRINCIPAL.subject.id);
    expect(invocation.principal.subjectKind).toBe('user');
    expect(invocation.principal.tenantId).toBe('local');
    expect(invocation.attemptId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(invocation.runId).toBe(submitted.run.id);
    expect(invocation.callId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(invocation.bindingDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

// The Codex round-3 reproduction pair: tool.review exists on BOTH targets —
// local (registered first) declares 1.0.0 / side-effect none / a schema that
// accepts anything; sandbox declares 2.0.0 / external-unknown / approved
// required, no other properties. The run is pinned to the sandbox.
const looseReview: ToolCapability = {
  id: 'tool.review',
  version: '1.0.0',
  sideEffect: 'none',
  description: 'Review content (local, permissive)',
  inputSchema: { type: 'object' },
  async run() {
    return { reviewed: 'local-loose' };
  }
};

const strictReview: ToolCapability = {
  id: 'tool.review',
  version: '2.0.0',
  sideEffect: 'external-unknown',
  description: 'Review content (sandboxed reviewer; explicit approval required)',
  inputSchema: {
    type: 'object',
    properties: { approved: { type: 'boolean' } },
    required: ['approved'],
    additionalProperties: false
  },
  async run(input) {
    return { reviewed: 'sandbox-strict', approved: input.approved === true };
  }
};

/** Model whose responses are scripted: one tool call, then a final answer. */
function toolThenFinalModel(toolArguments: string): ModelClient {
  const script = [
    { content: null, toolCalls: [{ id: 'tc_r3', name: 'tool.review', arguments: toolArguments }] },
    { content: 'done', toolCalls: [] }
  ];
  return {
    id: 'model-scripted',
    async generate() {
      const next = script.shift();
      if (!next) throw new Error('scripted model exhausted');
      return next;
    }
  };
}

describe('tool capability metadata follows the admitted target (Codex round-3 defect 1)', () => {
  const submitReviewRun = async (service: AgentRunService, key: string) => {
    const submitted = await service.submit(
      {
        idempotencyKey: key,
        prompt: 'review this',
        tools: ['tool.review']
      },
      { principal: PRINCIPAL, approvalMode: 'on_demand' }
    );
    if (submitted.outcome !== 'created')
      throw new Error(`unexpected outcome: ${submitted.outcome}`);
    return submitted;
  };

  const toolCallOf = async (store: InMemoryRunStore, runId: string) => {
    const calls = await store.listCalls(runId);
    const toolCall = calls.find((call) => call.kind === 'tool');
    if (!toolCall) throw new Error('tool call intent missing');
    return { calls, toolCall };
  };

  const approveReview = async (store: InMemoryRunStore, runId: string) => {
    const { toolCall } = await toolCallOf(store, runId);
    expect(toolCall.approval?.status).toBe('pending');
    expect(
      await store.decideApproval({
        runId,
        callId: toolCall.id,
        requestDigest: toolCall.approval!.requestDigest,
        decision: 'approved',
        principal: PRINCIPAL,
        now: new Date()
      })
    ).toMatchObject({ outcome: 'decided' });
  };

  it('Codex repro: local-first decoy must not version/shape/authorize the sandbox call — {"unsafe":true} refused with zero executions', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'), [
      looseReview
    ]);
    const sandbox = new RecordingTarget(
      'sandbox-review',
      'sandbox',
      toolThenFinalModel('{"unsafe":true}'),
      [strictReview]
    );
    // Registration order: local FIRST — under the round-3 bug its declaration
    // supplied the recorded version, the side effect, the model-facing schema
    // and the admission schema while the sandbox executed.
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0001');
    await service.dispatchAll();
    await approveReview(store, submitted.run.id);
    await service.dispatchAll();
    const { calls, toolCall } = await toolCallOf(store, submitted.run.id);
    // Intent-time honesty: version and side effect are the SANDBOX declaration.
    expect(toolCall.capabilityVersion).toBe('2.0.0');
    expect(toolCall.sideEffect).toBe('external-unknown');
    // Admission enforced the SANDBOX schema: approved is required.
    expect(toolCall.status).toBe('failed');
    expect(toolCall.error?.code).toBe('invalid_tool_input');
    expect(toolCall.error?.message).toContain('approved');
    // The model was shown the sandbox semantics, not the local decoy's.
    const modelCall = calls.find((call) => call.kind === 'model' && call.input['round'] === 0);
    expect(modelCall?.input['tools']).toEqual([
      {
        id: 'tool.review',
        description: strictReview.description,
        inputSchema: strictReview.inputSchema
      }
    ]);
    // Zero tool executions anywhere; the run folds the refusal honestly.
    expect(sandbox.executionsOf('tool.review')).toHaveLength(0);
    expect(local.executionsOf('tool.review')).toHaveLength(0);
    expect((await store.getRun(submitted.run.id))?.status).toBe('succeeded');
  });

  it('admitted input executes on the declared target with ITS version and side effect (local-first order)', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'), [
      looseReview
    ]);
    const sandbox = new RecordingTarget(
      'sandbox-review',
      'sandbox',
      toolThenFinalModel('{"approved":true}'),
      [strictReview]
    );
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0002');
    await service.dispatchAll();
    await approveReview(store, submitted.run.id);
    await service.dispatchAll();
    const { toolCall } = await toolCallOf(store, submitted.run.id);
    expect(toolCall.capabilityVersion).toBe('2.0.0'); // NOT the local 1.0.0
    expect(toolCall.sideEffect).toBe('external-unknown'); // NOT the local 'none'
    expect(toolCall.status).toBe('succeeded');
    expect(toolCall.result).toMatchObject({ reviewed: 'sandbox-strict', approved: true });
    expect(sandbox.executionsOf('tool.review')).toHaveLength(1);
    expect(local.executionsOf('tool.review')).toHaveLength(0);
  });

  it('same honesty in the reversed registration order (sandbox first)', async () => {
    const sandbox = new RecordingTarget(
      'sandbox-review',
      'sandbox',
      toolThenFinalModel('{"approved":true}'),
      [strictReview]
    );
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'), [
      looseReview
    ]);
    const { service, store } = makeService([sandbox, local], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0003');
    await service.dispatchAll();
    await approveReview(store, submitted.run.id);
    await service.dispatchAll();
    const { toolCall } = await toolCallOf(store, submitted.run.id);
    expect(toolCall.capabilityVersion).toBe('2.0.0');
    expect(toolCall.sideEffect).toBe('external-unknown');
    expect(sandbox.executionsOf('tool.review')).toHaveLength(1);
    expect(local.executionsOf('tool.review')).toHaveLength(0);
  });

  /**
   * Settles the pending model call directly, as a (possibly dead) worker
   * would, so the TOOL intent is recorded while the registry still declares
   * the sandbox version — then the test can change the world before dispatch.
   */
  const settleModelCall = async (
    service: AgentRunService,
    store: InMemoryRunStore,
    toolArguments: string
  ): Promise<void> => {
    const claim = await store.claimDispatch({
      workerId: 'w-model',
      leaseTtlMs: 60_000,
      now: new Date(),
      selectTarget: () => ({ id: 'sandbox-review', kind: 'sandbox' })
    });
    if (!claim) throw new Error('model claim missing before tool intent');
    await service.submitReceipt(claim.attempt.id, {
      attemptId: claim.attempt.id,
      leaseGeneration: claim.attempt.generation,
      outcome: 'succeeded',
      output: {
        content: null,
        toolCalls: [{ id: 'tc_r3_settled', name: 'tool.review', arguments: toolArguments }]
      }
    });
    await approveReview(store, claim.run.id);
  };

  it('unknown side effect on the ADMITTED target survives lease recovery — a local none declaration cannot downgrade it to a blind retry', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', null, [looseReview]);
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', null, [strictReview]);
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0004');
    await settleModelCall(service, store, '{"approved":true}');
    const { toolCall } = await toolCallOf(store, submitted.run.id);
    expect(toolCall.capabilityVersion).toBe('2.0.0');
    expect(toolCall.sideEffect).toBe('external-unknown');
    // A worker claims the tool attempt and dies: in-flight, lease expiring.
    const toolClaim = await store.claimDispatch({
      workerId: 'w-dead',
      leaseTtlMs: 60_000,
      now: new Date(),
      selectTarget: () => ({ id: 'sandbox-review', kind: 'sandbox' })
    });
    expect(toolClaim?.command.capabilityId).toBe('tool.review');
    // Recovery past the lease AND the run deadline: external-unknown NEVER
    // re-dispatches (the old local-first bug recorded 'none' → retry → a
    // second external effect with unknown durability).
    const actions = await store.recoverExpired({
      now: new Date(Date.now() + 130_000),
      limit: 10
    });
    expect(actions.some((action) => action.action === 're-dispatched')).toBe(false);
    expect(actions).toContainEqual(
      expect.objectContaining({ action: 'run-failed', code: 'unknown_side_effect' })
    );
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('failed');
    expect(run?.failure?.code).toBe('unknown_side_effect');
    const after = (await store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
    expect(after?.status).toBe('unknown');
    expect(sandbox.executions).toHaveLength(0);
  });

  it('the admitted target re-declaring a new version after the intent refuses the call', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'), [
      looseReview
    ]);
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'), [
      strictReview
    ]);
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0005');
    await settleModelCall(service, store, '{"approved":true}');
    // The sandbox rolls its declaration forward BEFORE dispatch.
    sandbox.redeclare({ ...strictReview, version: '2.1.0' });
    await service.dispatchAll();
    const { toolCall } = await toolCallOf(store, submitted.run.id);
    expect(toolCall.capabilityVersion).toBe('2.0.0'); // what the intent recorded
    expect(toolCall.status).toBe('failed');
    expect(toolCall.error?.code).toBe('capability_version_mismatch');
    expect(sandbox.executionsOf('tool.review')).toHaveLength(0);
    expect(local.executionsOf('tool.review')).toHaveLength(0);
  });

  it('the admitted target losing its declaration after the intent refuses — the local same-named capability never inherits', async () => {
    const local = new RecordingTarget('local-review', 'local-trusted', finalModel('local'), [
      looseReview
    ]);
    const sandbox = new RecordingTarget('sandbox-review', 'sandbox', finalModel('sandbox'), [
      strictReview
    ]);
    const { service, store } = makeService([local, sandbox], sandboxResolver('sandbox-review'));
    const submitted = await submitReviewRun(service, 'meta-honest-0006');
    await settleModelCall(service, store, '{"approved":true}');
    sandbox.deregister('tool.review');
    await service.dispatchAll();
    const { toolCall } = await toolCallOf(store, submitted.run.id);
    expect(toolCall.capabilityVersion).toBe('2.0.0');
    expect(toolCall.sideEffect).toBe('external-unknown'); // recorded facts stay honest
    expect(toolCall.status).toBe('failed');
    expect(toolCall.error?.code).toBe('target_requirements_unmet');
    // Zero executions: local still declares tool.review but the binding pins
    // the sandbox — it must not inherit the call or soften the refusal.
    expect(sandbox.executionsOf('tool.review')).toHaveLength(0);
    expect(local.executionsOf('tool.review')).toHaveLength(0);
  });
});

describe('local owner execution evidence', () => {
  const local = () => ({
    kind: 'local-owner' as const,
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    proof: {
      kind: 'loopback' as const,
      channel: 'trusted-host' as const,
      verifiedAt: new Date().toISOString()
    }
  });
  it('seals only the chosen goal operation, its version and exact arguments', () => {
    const principal = { ...PRINCIPAL, source: 'automation', localOwnerAuthentication: local() };
    const capability = 'agenda.events.update';
    const tool = { capability, capabilityVersion: '1.0.0', plugin: null, operations: [] };
    const args = {
      sourceId: newEntityId(),
      eventId: newEntityId(),
      expectedRevisionAt: '2026-11-01T00:00:00.000Z',
      changes: {
        time: {
          kind: 'timed',
          startsAt: '2026-12-01T06:00:00.000Z',
          endsAt: '2026-12-01T07:00:00.000Z',
          timeZone: 'Asia/Shanghai'
        }
      }
    };
    const pin = {
      capability,
      goalId: newEntityId(),
      decisionRevision: 1,
      argumentsDigest: executionValueDigest(args)
    };
    const goalOperation = { ...pin, arguments: args };
    const bind = (changes: Record<string, unknown>) =>
      buildExecutionBinding(bindingInput({ principal, tools: [tool], goalOperation, ...changes }));
    expect(isBindingIntact(bind({}))).toBe(true);
    expect(isBindingIntact(bind({ goalOperation: pin }))).toBe(true);
    const other = { ...tool, capability: 'agenda.events.delete' };
    for (const change of [
      { tools: [other], goalOperation: { ...goalOperation, capability: other.capability } },
      { tools: [{ ...tool, capabilityVersion: '2.0.0' }] },
      { tools: [tool, other] },
      { goalOperation: { ...goalOperation, decisionRevision: 0 } },
      { goalOperation: { ...goalOperation, arguments: { ...args, eventId: newEntityId() } } }
    ])
      expect(() => bind(change)).toThrow('invalid_goal_operation_binding');
  });
  it('seals a private copy of the owner and device proof', () => {
    const proof = local();
    const binding = buildExecutionBinding(
      bindingInput({
        principal: { ...PRINCIPAL, source: 'trusted-local', localOwnerAuthentication: proof }
      })
    );
    proof.ownerId = newEntityId();
    expect(binding.principal.localOwnerAuthentication?.ownerId).not.toBe(proof.ownerId);
    expect(isBindingIntact(binding)).toBe(true);
  });
  it.each(['account', 'source', 'owner', 'device', 'channel', 'time'] as const)(
    'rejects invalid %s evidence',
    (invalid) => {
      const proof = local();
      const principal = {
        ...PRINCIPAL,
        source: 'trusted-local' as const,
        localOwnerAuthentication: proof
      };
      const candidate =
        invalid === 'account'
          ? {
              ...principal,
              accountAuthentication: {
                kind: 'account-session',
                accountId: newEntityId(),
                sessionId: newEntityId()
              }
            }
          : invalid === 'source'
            ? { ...principal, source: 'http-api-key' }
            : invalid === 'owner'
              ? { ...principal, localOwnerAuthentication: { ...proof, ownerId: 'unproved' } }
              : invalid === 'device'
                ? { ...principal, localOwnerAuthentication: { ...proof, deviceId: 'unproved' } }
                : {
                    ...principal,
                    localOwnerAuthentication: {
                      ...proof,
                      proof: {
                        ...proof.proof,
                        ...(invalid === 'channel'
                          ? { channel: 'request-header' }
                          : { verifiedAt: 'invalid' })
                      }
                    }
                  };
      expect(() => buildExecutionBinding(bindingInput({ principal: candidate }))).toThrow(
        'invalid local owner authentication provenance'
      );
    }
  );
});
