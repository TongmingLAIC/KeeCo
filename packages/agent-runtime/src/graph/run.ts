import type { CallRecord, RunRecord } from '../domain/state.js';
import {
  assertSteerParts,
  sameSteerParts,
  type DriverState,
  type ModelContentPart,
  type SteerSupplementPart
} from '../domain/driver.js';
import { proposedPlan } from '../domain/plan-progress.js';
import type { CreateCallInput, RunStore } from '../store/port.js';
import type { CallVerdict } from '../domain/approval.js';
import {
  GraphDriver,
  type GraphNodeRequest,
  type GraphNodeReceipt,
  type GraphNodeTransition
} from './driver.js';
import {
  GRAPH_DRIVER_VERSION,
  GraphDriverError,
  graphReducerFailure,
  type GraphDriverState
} from './driver-state.js';
import type { GraphPlan } from './plan-types.js';
import { encodeGraphValue, type GraphValue } from './value.js';
import { graphSequenceCallKey } from './request-key.js';
import { initializeModelInput } from '../model-input-recovery.js';
import { graphModelFence, graphModelInputCurrent } from './model-input.js';
import { graphApprovalWaitMs } from './deadline.js';
import { runDeadlineAt } from '../domain/state.js';

/** Trusted application composition. load must verify the run's sealed graph
 * artifact; null means a legacy loop run, never a missing graph dependency.
 * prepare resolves actual capabilities/model pins; it cannot grant authority.
 * Existing dispatch revalidation and target admission still govern every call. */
export type GraphPortPollResult =
  | { kind: 'waiting' }
  | { kind: 'ready'; outcome: 'succeeded'; outputs: GraphValue; port: string }
  | { kind: 'ready'; outcome: 'failed' | 'unknown'; code: string; message: string };

type GraphPreparedCall = Omit<CreateCallInput, 'callId' | 'runId' | 'idempotencyKey' | 'now'>;

/** Committed transitions between yields to the event loop. */
const STEP_SLICE = 64;
/** Lost optimistic writes in a row before a step returns to the periodic recovery pass. */
const STEP_STALE_WRITES = 64;

export type GraphPortAdvanceResult =
  GraphPortPollResult | { kind: 'call'; sequence: number; call: GraphPreparedCall };

export type GraphDriverPort = {
  [K in 'initial' | 'rebase' | 'pendingRequests' | 'accept' | 'advance']: (
    ...args: Parameters<GraphDriver[K]>
  ) => ReturnType<GraphDriver[K]> | Promise<ReturnType<GraphDriver[K]>>;
};

export interface GraphExecutionPort {
  /** A workflow may have a durable cancellation not yet acknowledged by the run ledger. */
  canAdvance?(run: Pick<RunRecord, 'id' | 'tenantId' | 'idempotencyKey'>): Promise<boolean>;
  decideIntent?(
    request: GraphNodeRequest,
    run: RunRecord,
    callId: string,
    signal: AbortSignal,
    validate: (signal: AbortSignal) => Promise<void>
  ): Promise<import('../execution/target.js').WorkflowIntentDecision | undefined>;
  driver?(plan: GraphPlan, run: RunRecord): GraphDriverPort;
  /** Derive the next call from durable receipts. The driver alone commits
   * intents, under the same generation/version CAS as the node checkpoint.
   * null keeps the existing single-call/poll path. */
  advance?(
    request: GraphNodeRequest,
    run: RunRecord,
    calls: readonly CallRecord[],
    context?: { signal?: AbortSignal }
  ): Promise<GraphPortAdvanceResult | null>;
  /** Durable waits/local values/effect reconciliation. null uses the Call lane.
   * Waiting holds no executor lease; ready values still commit through the
   * driver's generation/version CAS. No adapter may advance Run state itself. */
  poll?(
    request: GraphNodeRequest,
    run: RunRecord,
    call?: CallRecord,
    context?: { deadlineAt: Date }
  ): Promise<GraphPortPollResult | null>;
  load(run: RunRecord): Promise<{ plan: GraphPlan; input: GraphValue } | null>;
  prepare(
    request: GraphNodeRequest,
    run: RunRecord,
    context?: { signal?: AbortSignal }
  ): Promise<Omit<CreateCallInput, 'callId' | 'runId' | 'idempotencyKey' | 'now'>>;
  decode(
    request: GraphNodeRequest,
    call: CallRecord,
    run: RunRecord
  ): { outputs: GraphValue; port: string };
}

export function hasGraphDriverState(state: unknown): boolean {
  return (
    state !== null &&
    typeof state === 'object' &&
    Object.getOwnPropertyDescriptor(state, 'version')?.value === GRAPH_DRIVER_VERSION
  );
}

/** Bounded stop-context for budget failures, read from the same durable
 * receipts plan-progress works on: the latest assistant text and the plan
 * steps the receipts still show unfinished. Model declarations only — never
 * proof of completion. */
const BUDGET_SUMMARY_CHARS = 1000;
const BUDGET_UNFINISHED_STEPS = 20;
const BUDGET_STEP_TEXT_CHARS = 300;

export function graphBudgetProgress(
  calls: readonly CallRecord[],
  generation: number
): { assistantSummary?: string; unfinishedSteps?: DriverState['plan'] } {
  const current = calls
    .filter((call) => call.generation === generation)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  let assistantSummary: string | undefined;
  for (const call of current) {
    const content =
      call.kind === 'model' && call.status === 'succeeded'
        ? (call.result as { content?: unknown } | null)?.content
        : undefined;
    if (typeof content === 'string' && content.trim())
      assistantSummary =
        content.length > BUDGET_SUMMARY_CHARS ? content.slice(-BUDGET_SUMMARY_CHARS) : content;
  }
  let plan: DriverState['plan'];
  for (const call of current) {
    if (
      call.kind !== 'tool' ||
      call.status !== 'succeeded' ||
      !['agent.plan', 'agent.finish'].includes(call.capabilityId)
    )
      continue;
    plan =
      proposedPlan({
        pendingTools: [
          {
            toolCallId: typeof call.input.toolCallId === 'string' ? call.input.toolCallId : call.id,
            name: 'agent.plan',
            arguments: JSON.stringify({ steps: (call.result as { steps?: unknown } | null)?.steps })
          }
        ]
      }) ?? plan;
  }
  const unfinishedSteps = plan
    ?.filter((step) => step.status !== 'completed')
    .slice(0, BUDGET_UNFINISHED_STEPS)
    .map((step) => ({
      text:
        step.text.length > BUDGET_STEP_TEXT_CHARS
          ? `${step.text.slice(0, BUDGET_STEP_TEXT_CHARS)}…`
          : step.text,
      status: step.status
    }));
  return {
    ...(assistantSummary !== undefined ? { assistantSummary } : {}),
    ...(unfinishedSteps?.length ? { unfinishedSteps } : {})
  };
}

/** Persistence adapter for the same Run/Call ledger; it owns no dispatcher,
 * in-memory execution state, credentials, Cordis lifecycle or separate queues. */
export class GraphRunDriver {
  constructor(
    private readonly options: {
      store: RunStore;
      execution: GraphExecutionPort;
      now: () => Date;
      makeId: (prefix: string) => string;
      classifyEffect?: (
        capabilityId: string,
        input: Readonly<Record<string, unknown>>,
        run: RunRecord
      ) => CreateCallInput['sideEffect'];
      businessOperation?: (
        run: RunRecord,
        call: GraphPreparedCall
      ) => CreateCallInput['businessOperation'];
      /** The permission policy's answer for a tool call, taken before the call is recorded. */
      decideApproval?: (
        run: RunRecord,
        capabilityId: string,
        input: Readonly<Record<string, unknown>>,
        sideEffect: CreateCallInput['sideEffect']
      ) => Promise<CallVerdict>;
    }
  ) {}

  // Only the first durable attempt owns this optional inference. Recovery uses the pinned model.
  intentForDispatch(
    run: RunRecord,
    call: CallRecord,
    signal: AbortSignal
  ): import('../execution/target.js').ExecutionRuntimeContext['decideIntent'] {
    const { execution } = this.options;
    if (
      !execution.decideIntent ||
      (call.input.graphRequest as { intentDetector?: unknown } | undefined)?.intentDetector !==
        true ||
      !run.binding?.graph ||
      run.binding.targetRequirements.deploymentTarget !== 'platform' ||
      call.kind !== 'model' ||
      call.attemptCount !== 1 ||
      !graphModelInputCurrent(run, call)
    )
      return;
    return async (validate) => {
      try {
        signal.throwIfAborted();
        const loaded = await execution.load(run);
        if (!loaded) return;
        this.checkBinding(run, loaded.plan);
        const driver = execution.driver?.(loaded.plan, run) ?? new GraphDriver(loaded.plan);
        const request = (await driver.pendingRequests(run.driverState)).find(
          (entry) => entry.key === call.idempotencyKey
        );
        if (request?.node.kind !== 'IntentDetector' || request.attempt !== 1) return;
        signal.throwIfAborted();
        const decision = await execution.decideIntent?.(request, run, call.id, signal, validate);
        if (
          decision &&
          ('fallback' in decision ||
            request.node.config.intentDetector.intents.some(
              (intent) => intent.name === decision.selected
            ))
        )
          return decision;
      } catch {
        signal.throwIfAborted();
      }
      return;
    };
  }

  /** Rebuild a still-pending model command from the sealed plan and prior receipts.
   * This prepares data only; it never advances the driver or executes a tool. */
  async reassembleModelInput(
    runId: string,
    call: CallRecord,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const run = await this.options.store.getRun(runId);
    if (!run || run.status !== 'running' || !graphModelInputCurrent(run, call))
      throw new Error('context_graph_node_changed');
    const loaded = await this.options.execution.load(run);
    if (!loaded) throw new Error('context_graph_plan_unavailable');
    this.checkBinding(run, loaded.plan);
    const driver =
      this.options.execution.driver?.(loaded.plan, run) ?? new GraphDriver(loaded.plan);
    const identity = call.input.graphRequest as { key: string; sequence?: number };
    const request = (await driver.pendingRequests(run.driverState)).find(
      (entry) => entry.key === identity.key
    );
    if (!request) throw new Error('context_graph_node_changed');
    let prepared: GraphPreparedCall;
    if (identity.sequence !== undefined) {
      if (!this.options.execution.advance) throw new Error('context_graph_reassembly_unavailable');
      const calls = (await this.options.store.listCalls(runId)).filter((entry) => {
        const sequence = (entry.input.graphRequest as { sequence?: number } | undefined)?.sequence;
        return (
          entry.generation === run.leaseGeneration &&
          sequence !== undefined &&
          Number.isSafeInteger(sequence) &&
          sequence >= 0 &&
          sequence < identity.sequence! &&
          entry.idempotencyKey === graphSequenceCallKey(identity.key, sequence)
        );
      });
      const next = await this.options.execution.advance(request, run, calls, { signal });
      if (next?.kind !== 'call' || next.sequence !== identity.sequence)
        throw new Error('context_graph_call_changed');
      prepared = next.call;
    } else prepared = await this.options.execution.prepare(request, run, { signal });
    signal.throwIfAborted();
    if (
      prepared.kind !== 'model' ||
      prepared.capabilityId !== call.capabilityId ||
      prepared.capabilityVersion !== call.capabilityVersion ||
      prepared.sideEffect !== call.sideEffect
    )
      throw new Error('context_graph_call_changed');
    return {
      ...prepared.input,
      graphRequest: call.input.graphRequest,
      graphContextFence: call.input.graphContextFence
    };
  }

  async supportsSteerInput(runId: string): Promise<boolean | null> {
    const run = await this.options.store.getRun(runId);
    if (!run) return null;
    const loaded = await this.options.execution.load(run);
    if (!loaded) return null;
    this.checkBinding(run, loaded.plan);
    return loaded.plan.nodes.some(({ node }) => node.kind === 'AgentStep');
  }

  async steerInput(
    runId: string,
    input: { inputId: string; text: string; parts?: readonly ModelContentPart[] }
  ): Promise<
    | { outcome: 'appended'; runId: string }
    | {
        outcome:
          | 'run_not_found'
          | 'run_not_driver'
          | 'run_finalizing'
          | 'steer_conflict'
          | 'steer_not_supported';
      }
    | { outcome: 'run_not_live'; status: string }
  > {
    const { store, execution, now } = this.options;
    // WP09 §10.3 step 4 — same attachment-only subset as the legacy loop;
    // the checkpoint's strict zod revalidates it on commit.
    if (input.parts?.length) assertSteerParts(input.parts);
    for (let attempt = 0; attempt < 8; attempt++) {
      const run = await store.getRun(runId);
      if (!run) return { outcome: 'run_not_found' };
      const loaded = await execution.load(run);
      if (!loaded || !hasGraphDriverState(run.driverState)) return { outcome: 'run_not_driver' };
      this.checkBinding(run, loaded.plan);
      // Fixed workflow calls have no agent sampling loop that can adopt a
      // supplementary message. This follows the verified plan, not its title.
      if (!loaded.plan.nodes.some(({ node }) => node.kind === 'AgentStep'))
        return { outcome: 'steer_not_supported' };
      const driver =
        this.options.execution.driver?.(loaded.plan, run) ?? new GraphDriver(loaded.plan);
      const state = await driver.rebase(run.driverState, run.leaseGeneration);
      if (state.runId !== run.id)
        throw new GraphDriverError(
          'graph_state_invalid',
          'Graph checkpoint belongs to another run'
        );
      const prior = state.steers?.find((entry) => entry.inputId === input.inputId);
      if (prior)
        return prior.text === input.text && sameSteerParts(prior.parts, input.parts)
          ? { outcome: 'appended', runId }
          : { outcome: 'steer_conflict' };
      if (!input.text) return { outcome: 'appended', runId };
      if (run.status !== 'running') return { outcome: 'run_not_live', status: run.status };
      if (run.barrier.active || state.status !== 'running') return { outcome: 'run_finalizing' };
      const agents = (await driver.pendingRequests(state)).filter(
        (request) => request.node.kind === 'AgentStep'
      );
      // No implicit choice between parallel agents. Leave the input deferred
      // until its target is unambiguous, or let Session report target_settled.
      if (agents.length !== 1) return { outcome: 'run_not_driver' };
      state.steers = [
        ...(state.steers ?? []),
        {
          // Keep the no-parts entry byte-identical to the pre-parts shape.
          inputId: input.inputId,
          text: input.text,
          requestKey: agents[0]!.key,
          ready: false,
          ...(input.parts?.length
            ? { parts: structuredClone([...input.parts]) as SteerSupplementPart[] }
            : {})
        }
      ];
      // Revalidate the complete checkpoint, including its byte budget.
      const next = await driver.rebase(state, run.leaseGeneration);
      const committed = await store.commitDriver({
        runId,
        expectedVersion: run.driverVersion,
        expectedGeneration: run.leaseGeneration,
        patch: {
          driverState: next,
          event: { type: 'input.steered', payload: { inputId: input.inputId } }
        },
        calls: [],
        now: now()
      });
      if (committed.outcome !== 'committed') continue;
      return { outcome: 'appended', runId };
    }
    return { outcome: 'steer_conflict' };
  }

  async initialize(run: RunRecord): Promise<boolean> {
    if (this.options.execution.canAdvance && !(await this.options.execution.canAdvance(run)))
      return true;
    const loaded = await this.options.execution.load(run);
    if (!loaded) return false;
    this.checkBinding(run, loaded.plan);
    const driver =
      this.options.execution.driver?.(loaded.plan, run) ?? new GraphDriver(loaded.plan);
    let state: GraphDriverState;
    try {
      state = await driver.initial({
        runId: run.id,
        generation: run.leaseGeneration,
        value: loaded.input
      });
    } catch (error) {
      const failure = graphReducerFailure(error);
      if (!failure) throw error;
      await this.fail(run, failure);
      return true;
    }
    const result = await this.options.store.commitDriver({
      runId: run.id,
      expectedVersion: run.driverVersion,
      expectedGeneration: run.leaseGeneration,
      patch: {
        status: 'running',
        driverState: state,
        event: {
          type: 'run.started',
          payload: { driver: GRAPH_DRIVER_VERSION, planDigest: state.planDigest }
        }
      },
      calls: [],
      checkpoint: { id: this.options.makeId('cp'), reason: 'initial' },
      now: this.options.now()
    });
    if (result.outcome === 'committed') await this.step(run.id);
    return true;
  }

  /** Drains ready work until a call is in flight, the run ends or another writer keeps winning. */
  async step(runId: string): Promise<void> {
    const { store, execution } = this.options;
    let committed = 0;
    let stale = 0;
    for (;;) {
      const run = await store.getRun(runId);
      if (
        !run ||
        run.status !== 'running' ||
        run.barrier.active ||
        !hasGraphDriverState(run.driverState)
      )
        return;
      if (execution.canAdvance && !(await execution.canAdvance(run))) return;
      const loaded = await execution.load(run);
      if (!loaded)
        throw new GraphDriverError(
          'graph_state_invalid',
          'A persisted graph requires its sealed plan'
        );
      const driver = execution.driver?.(loaded.plan, run) ?? new GraphDriver(loaded.plan);
      this.checkBinding(run, loaded.plan);
      // A checkpoint this runtime's plan cannot read is refused, never failed:
      // the run stays open for a runtime that can read it.
      const state = await driver.rebase(run.driverState, run.leaseGeneration);
      if (state.runId !== run.id)
        throw new GraphDriverError(
          'graph_state_invalid',
          'Graph checkpoint belongs to another run'
        );
      try {
        const settled = await this.settle(run, driver, loaded.plan, state);
        if (settled === 'done') return;
        if (settled === 'lost') {
          // Another writer owns the newer state: read it again, but stop chasing a run that keeps losing.
          if (++stale >= STEP_STALE_WRITES) return;
          continue;
        }
      } catch (error) {
        const failure = graphReducerFailure(error);
        if (!failure) throw error;
        await this.fail(run, failure);
        return;
      }
      stale = 0;
      // Data-only work has no receipt to wake the run, so keep going; yield between slices.
      if (++committed % STEP_SLICE === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** One transition over an admitted checkpoint: `lost` retries a stale write, `again` committed and
   * may have more ready work, `done` ends stepping. */
  private async settle(
    run: RunRecord,
    driver: GraphDriverPort,
    plan: GraphPlan,
    admitted: GraphDriverState
  ): Promise<'lost' | 'again' | 'done'> {
    const { store, execution, makeId, now } = this.options;
    const runId = run.id;
    let state = admitted;
    let changed = (run.driverState as GraphDriverState).generation !== state.generation;
    let checkpointName: string | null = null;
    const nodeTransitions: GraphNodeTransition[] = [];
    const calls = await store.listCalls(runId);
    const graphWallTime = plan.definition.graph.limits.maxWallTimeSeconds;
    const wallAt =
      graphWallTime > 0
        ? run.createdAt.getTime() + graphWallTime * 1000 + graphApprovalWaitMs(run, calls, now())
        : Infinity;
    if (graphWallTime > 0 && !(wallAt <= 8.64e15))
      throw new GraphDriverError('graph_state_invalid', 'Graph time limit is not a valid date');
    const deadlineAtMs = Math.min(runDeadlineAt(run) ?? Infinity, wallAt);
    if (now().getTime() >= deadlineAtMs) {
      // An in-flight effect still needs its receipt/lease recovery. Do not
      // label it failed or retry it merely because the graph deadline elapsed.
      if (
        calls.some(
          (call) => call.generation === run.leaseGeneration && call.status === 'dispatched'
        )
      )
        return 'done';
      state.status = 'failed';
      state.ready = [];
      state.failures.push({
        nodeId: plan.entryNodeId,
        path: [],
        code: 'graph_deadline',
        message: 'Graph execution deadline exceeded'
      });
      await store.commitDriver({
        runId,
        expectedVersion: run.driverVersion,
        expectedGeneration: run.leaseGeneration,
        patch: {
          driverState: state,
          status: 'failed',
          failure: {
            code: 'budget_exhausted',
            message:
              'Graph execution deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
          },
          event: {
            type: 'run.failed',
            payload: {
              code: 'budget_exhausted',
              ...graphBudgetProgress(calls, run.leaseGeneration)
            }
          }
        },
        calls: [],
        now: now()
      });
      return 'done';
    }
    // A receipt may have committed before the advancing process died.
    // Reconstruct continuation from exact key+generation, never node ID alone.
    const pending = await driver.pendingRequests(state);
    const polled = new Map<string, GraphPortAdvanceResult>();
    const advance = async (request: GraphNodeRequest) =>
      execution.advance?.(
        request,
        { ...run, driverState: state },
        calls.filter((call) => {
          const sequence = (call.input.graphRequest as { sequence?: unknown } | undefined)
            ?.sequence;
          return (
            Number.isSafeInteger(sequence) &&
            Number(sequence) >= 0 &&
            Number(sequence) <= 100_000 &&
            call.generation === run.leaseGeneration &&
            call.idempotencyKey === graphSequenceCallKey(request.key, Number(sequence))
          );
        })
      );
    for (const request of pending) {
      const next = await advance(request);
      if (next) {
        polled.set(request.key, next);
        continue;
      }
      const call = calls.find(
        (call) => call.idempotencyKey === request.key && call.generation === run.leaseGeneration
      );
      if (!call || call.status === 'unknown') {
        const result = await execution.poll?.(request, run, call, {
          deadlineAt: new Date(deadlineAtMs)
        });
        if (result) polled.set(request.key, result);
      }
    }
    const settled = pending
      .map((request) => ({
        request,
        call: calls.find(
          (call) => call.idempotencyKey === request.key && call.generation === run.leaseGeneration
        )
      }))
      .find(
        ({ request, call }) =>
          call &&
          ['succeeded', 'failed', 'unknown'].includes(call.status) &&
          !polled.has(request.key)
      );
    const ready = pending.find((request) => polled.get(request.key)?.kind === 'ready');
    if (ready) {
      const result = polled.get(ready.key)!;
      if (result.kind !== 'ready') throw new Error('invalid graph poll result');
      const { kind: _kind, ...receipt } = result;
      const accepted = await driver.accept(state, {
        ...receipt,
        key: ready.key,
        runId: run.id,
        generation: run.leaseGeneration,
        planDigest: state.planDigest
      });
      state = accepted.state;
      nodeTransitions.push(...accepted.nodeTransitions);
      changed = true;
    } else if (settled?.call) {
      const { request, call } = settled;
      const identity = {
        key: request.key,
        runId: run.id,
        generation: run.leaseGeneration,
        planDigest: state.planDigest
      };
      let receipt: GraphNodeReceipt;
      if (call.status === 'succeeded') {
        try {
          receipt = {
            ...identity,
            outcome: 'succeeded',
            ...execution.decode(request, call, run)
          };
        } catch (error) {
          receipt = {
            ...identity,
            outcome: 'failed',
            code: 'graph_receipt_invalid',
            message: error instanceof Error ? error.message : 'Graph receipt could not be decoded'
          };
        }
      } else if (call.status === 'unknown')
        receipt = {
          ...identity,
          outcome: 'unknown',
          code: call.error?.code ?? 'graph_call_failed',
          message: call.error?.message ?? 'Graph call failed'
        };
      else
        receipt = {
          ...identity,
          outcome: 'failed',
          code: call.error?.code ?? 'graph_call_failed',
          message: call.error?.message ?? 'Graph call failed',
          retryable:
            (call.sideEffect === 'none' || call.sideEffect === 'idempotent') &&
            request.attempt + call.attemptCount <= (run.budget.maxAttemptsPerCall ?? Infinity),
          attempts: Math.max(1, call.attemptCount)
        };
      const accepted = await driver.accept(state, receipt);
      state = accepted.state;
      nodeTransitions.push(...accepted.nodeTransitions);
      changed = true;
    } else if (state.ready.length) {
      const advanced = await driver.advance(state);
      state = advanced.state;
      changed = advanced.changed || changed;
      checkpointName = advanced.checkpointName;
      nodeTransitions.push(...advanced.nodeTransitions);
    }
    const missing = (await driver.pendingRequests(state)).filter(
      (request) =>
        !calls.some(
          (call) => call.idempotencyKey === request.key && call.generation === run.leaseGeneration
        )
    );
    const intents: CreateCallInput[] = [];
    for (const request of missing) {
      const poll =
        polled.get(request.key) ??
        (await advance(request)) ??
        (await execution.poll?.(request, run, undefined, {
          deadlineAt: new Date(deadlineAtMs)
        }));
      if (poll && poll.kind !== 'call') {
        if (poll.kind === 'ready') {
          const { kind: _kind, ...receipt } = poll;
          const accepted = await driver.accept(state, {
            ...receipt,
            key: request.key,
            runId: run.id,
            generation: run.leaseGeneration,
            planDigest: state.planDigest
          });
          state = accepted.state;
          nodeTransitions.push(...accepted.nodeTransitions);
          changed = true;
        }
        continue;
      }
      const prepared = poll?.kind === 'call' ? poll.call : await execution.prepare(request, run);
      const callKey =
        poll?.kind === 'call' ? graphSequenceCallKey(request.key, poll.sequence) : request.key;
      if (
        calls.some(
          (call) => call.generation === run.leaseGeneration && call.idempotencyKey === callKey
        )
      )
        throw new GraphDriverError(
          'graph_state_invalid',
          'Graph continuation proposed an existing call'
        );
      const nodeTimeout = request.node.failurePolicy.timeoutSeconds;
      const timeoutAtMs =
        nodeTimeout && nodeTimeout > 0 ? now().getTime() + nodeTimeout * 1000 : undefined;
      if (timeoutAtMs !== undefined && !(timeoutAtMs <= 8.64e15))
        throw new GraphDriverError('graph_state_invalid', 'Graph time limit is not a valid date');
      const deadlineAt = new Date(
        Math.min(deadlineAtMs, prepared.deadlineAt?.getTime() ?? Infinity, timeoutAtMs ?? Infinity)
      );
      const sideEffect =
        this.options.classifyEffect?.(prepared.capabilityId, prepared.input, run) ??
        prepared.sideEffect;
      const operation =
        prepared.kind === 'tool'
          ? this.options.businessOperation?.(run, { ...prepared, sideEffect })
          : undefined;
      // The ledger records a verdict and never derives one, here as in every other loop.
      // A call nobody answered for is refused there unless it is a read.
      const answer =
        prepared.kind === 'tool' && this.options.decideApproval && !prepared.approvalVerdict
          ? await this.options.decideApproval(
              run,
              prepared.capabilityId,
              prepared.input,
              sideEffect
            )
          : undefined;
      intents.push({
        ...prepared,
        ...(operation ? { businessOperation: operation } : {}),
        sideEffect,
        ...(answer ? { approvalVerdict: answer } : {}),
        deadlineAt,
        callId: makeId('call'),
        runId,
        now: now(),
        idempotencyKey: callKey,
        input: {
          ...prepared.input,
          graphRequest: {
            version: GRAPH_DRIVER_VERSION,
            key: request.key,
            ...(request.node.kind === 'IntentDetector' ? { intentDetector: true } : {}),
            ...(poll?.kind === 'call' ? { sequence: poll.sequence } : {}),
            attempt: request.attempt,
            planDigest: request.planDigest,
            nodeId: request.node.id,
            // Adapter-owned absolute expiry must survive approval suspension.
            absoluteDeadlineAt: prepared.deadlineAt?.getTime() ?? null,
            maxAttempts: Math.max(
              1,
              Math.min(
                (run.budget.maxAttemptsPerCall ?? Infinity) - request.attempt + 1,
                Math.max(1, request.node.failurePolicy.maxAttempts ?? 1) - request.attempt + 1
              )
            ),
            path: request.path
          }
        }
      });
    }
    if (!changed && !intents.length) return 'done';
    // The journal and driver state share the existing CAS transaction.
    // A rejected/stale transition must never leave a visible execution fact.
    for (const intent of intents) {
      if (intent.kind !== 'model' || !store.transitionModelInput) continue;
      const identity = intent.input.graphRequest as { key: string };
      intent.input = initializeModelInput({
        ...intent.input,
        graphContextFence: graphModelFence(state, identity.key)
      });
    }
    const transitionPayload = {
      driver: GRAPH_DRIVER_VERSION,
      planDigest: state.planDigest,
      generation: state.generation,
      nodeTransitions
    };
    const terminal =
      state.status === 'succeeded'
        ? {
            status: 'succeeded' as const,
            output: encodeGraphValue(state.output!),
            event: {
              type: 'run.succeeded',
              payload: transitionPayload
            }
          }
        : state.status === 'failed'
          ? {
              status: 'failed' as const,
              failure: {
                code:
                  state.failures.at(-1)?.code === 'unknown_side_effect'
                    ? ('unknown_side_effect' as const)
                    : ('internal_error' as const),
                message: state.failures.at(-1)?.message ?? 'Graph execution failed'
              },
              event: {
                type: 'run.failed',
                payload: { ...transitionPayload, failures: state.failures }
              }
            }
          : nodeTransitions.length
            ? { event: { type: 'graph.transition', payload: transitionPayload } }
            : {};
    const result = await store.commitDriver({
      runId,
      expectedVersion: run.driverVersion,
      expectedGeneration: run.leaseGeneration,
      patch: { driverState: state, ...terminal },
      calls: intents,
      ...(checkpointName !== null
        ? { checkpoint: { id: makeId('cp'), reason: checkpointName } }
        : {}),
      now: now()
    });
    if (result.outcome === 'rejected') {
      if (
        result.reason === 'version-conflict' ||
        result.reason === 'generation-conflict' ||
        result.reason === 'duplicate'
      )
        return 'lost';
      if (result.reason === 'budget')
        await store.commitDriver({
          runId,
          expectedVersion: run.driverVersion,
          expectedGeneration: run.leaseGeneration,
          patch: {
            status: 'failed',
            failure: {
              code: 'budget_exhausted',
              message:
                'Graph call batch exceeds the run budget; declare a larger submission.budget.maxCalls for this lane to continue longer'
            },
            event: {
              type: 'run.failed',
              payload: {
                code: 'budget_exhausted',
                ...graphBudgetProgress(calls, run.leaseGeneration)
              }
            }
          },
          calls: [],
          now: now()
        });
      return 'done';
    }
    return state.status === 'running' ? 'again' : 'done';
  }

  /** Keep the last bounded checkpoint state and the real call receipts, and end the
   * Run so recovery cannot repeat a step that can never commit. */
  private async fail(
    run: RunRecord,
    failure: NonNullable<ReturnType<typeof graphReducerFailure>>
  ): Promise<void> {
    await this.options.store.commitDriver({
      runId: run.id,
      expectedVersion: run.driverVersion,
      expectedGeneration: run.leaseGeneration,
      patch: {
        status: 'failed',
        failure:
          failure.code === 'graph_state_budget'
            ? { code: 'budget_exhausted', message: 'Graph state storage budget exceeded' }
            : { code: 'internal_error', message: `${failure.code}: ${failure.message}` },
        event: { type: 'run.failed', payload: { code: failure.code } }
      },
      calls: [],
      now: this.options.now()
    });
  }

  private checkBinding(run: RunRecord, plan: GraphPlan): void {
    if (
      run.binding &&
      (!run.binding.graph ||
        run.binding.graph.planDigest !== plan.digest ||
        run.binding.graph.definitionDigest !== plan.definitionDigest)
    )
      throw new GraphDriverError(
        'graph_state_invalid',
        'Graph plan differs from the sealed execution binding'
      );
  }
}
