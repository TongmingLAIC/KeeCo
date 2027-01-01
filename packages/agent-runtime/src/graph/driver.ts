import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import type { NodeSpec } from '@keeco/contracts/graph-definition';
import {
  executeGraphDataNode,
  graphSchemaRegistry,
  materializeGraphInput,
  validateGraphOutputs,
  validateGraphValue
} from './data.js';
import { evaluateGraphExpression, graphScalar, type GraphExpressionScope } from './expression.js';
import { verifyGraphPlan } from './plan.js';
import type { GraphPlan, GraphPlanNode } from './plan-types.js';
import { graphControlOutputs } from './ports.js';
import { reduceGraphLoopValues } from './reductions.js';
import { graphNodeRequestKey } from './request-key.js';
import { stableJSON } from './snapshot.js';
import {
  GraphEvaluationError,
  GraphEvaluationBudget,
  chargeGraphValue,
  graphNumber,
  graphObject,
  type GraphValue
} from './value.js';
import {
  GRAPH_DRIVER_VERSION,
  GRAPH_DRIVER_LIMITS,
  GraphDriverError,
  readGraphDriverState,
  readGraphNodeReceipt,
  type GraphDriverState,
  type GraphToken,
  type GraphLoopFrame,
  type GraphForkFrame,
  type GraphPathSegment,
  type GraphPendingNode,
  type GraphNamedValue
} from './driver-state.js';

const hash = (value: unknown) => requireDefaultAgentRuntimeHash().sha256Hex(stableJSON(value));
const invalid = (message: string): never => {
  throw new GraphDriverError('graph_state_invalid', message);
};
const values = (entries: GraphNamedValue[]) =>
  new Map(entries.map(({ name, value }) => [name, value]));
const put = (entries: GraphNamedValue[], name: string, value: GraphValue) => {
  const old = entries.find((row) => row.name === name);
  if (old) old.value = value;
  else entries.push({ name, value });
};
const pureKinds = new Set<NodeSpec['kind']>([
  'Start',
  'Input',
  'Output',
  'End',
  'Transform',
  'Condition',
  'Router'
]);

/** Kinds this driver settles internally (branch/loop/collection control). */
const driverInternalKinds = new Set<NodeSpec['kind']>([
  'Parallel',
  'Join',
  'Loop',
  'Batch',
  'ToolLoop',
  'Break',
  'Continue',
  'Checkpoint',
  'VariableAggregator'
]);

/**
 * Who executes a node kind: the deterministic data reducer, this driver's
 * own control machinery, or the trusted application port (a pending request
 * the execution owner must admit, dispatch and settle). Exported so
 * admission layers (e.g. the workflow runtime claim) can fail closed on
 * kinds their port does not serve BEFORE a run starts — one classification
 * source, never a drifting copy.
 */
export function graphNodeExecutionOwner(kind: NodeSpec['kind']): 'data' | 'driver' | 'port' {
  if (pureKinds.has(kind)) return 'data';
  if (driverInternalKinds.has(kind)) return 'driver';
  return 'port';
}

/** A request is a description only. The existing ledger/authority must admit,
 * dispatch and settle its exact node/path before passing a receipt back. */
export interface GraphNodeRequest {
  key: string;
  attempt: number;
  runId: string;
  generation: number;
  planDigest: string;
  node: NodeSpec;
  path: GraphPathSegment[];
  input: GraphValue;
  outputs: GraphNamedValue[];
  locals: GraphNamedValue[];
}
export type GraphNodeReceipt = ReturnType<typeof readGraphNodeReceipt>;
/** Facts produced by one reducer operation, committed with its state by the
 * run ledger. No inputs, outputs or inferred visits from the static plan. */
export interface GraphNodeTransition {
  key: string;
  nodeId: string;
  path: GraphPathSegment[];
  attempt: number;
  status: 'running' | 'succeeded' | 'failed' | 'unknown';
  ports?: string[];
  failureCode?: string;
}
export interface GraphAdvance {
  changed: boolean;
  state: GraphDriverState;
  requests: GraphNodeRequest[];
  checkpointName: string | null;
  nodeTransitions: GraphNodeTransition[];
}

/** Deterministic reducer over a verified immutable plan and serialized state.
 * Operation-local transitions are output facts, never execution inputs. */
export class GraphDriver {
  readonly plan: GraphPlan;
  private readonly nodes: Map<string, GraphPlanNode>;
  private readonly schemas: ReturnType<typeof graphSchemaRegistry>;
  // Synchronous, operation-local output; reset for every advance/accept.
  // Never persisted inside checkpoints or used to decide execution.
  private nodeTransitions: GraphNodeTransition[] = [];
  private receiptAttempt: { nodeId: string; path: string; attempt: number } | null = null;
  constructor(plan: GraphPlan) {
    this.plan = verifyGraphPlan(plan);
    this.nodes = new Map(this.plan.nodes.map((node) => [node.node.id, node]));
    this.schemas = graphSchemaRegistry(this.plan.definition.graph.schemas);
  }

  initial(input: { runId: string; generation: number; value: GraphValue }): GraphDriverState {
    validateGraphValue(
      input.value,
      this.schemas.get(this.plan.definition.interface.inputSchemaRef)!
    );
    return readGraphDriverState(this.plan, {
      version: GRAPH_DRIVER_VERSION,
      runId: input.runId,
      generation: input.generation,
      planDigest: this.plan.digest,
      status: 'running',
      transitions: 0,
      ready: [
        {
          nodeId: this.plan.entryNodeId,
          path: [],
          input: input.value,
          outputs: [],
          locals: [],
          frames: []
        }
      ],
      pending: [],
      frames: [],
      settled: [],
      failures: [],
      output: null
    });
  }

  /** A checkpoint keeps completed data but pending work receives new generation keys. */
  rebase(source: unknown, generation: number): GraphDriverState {
    const state = readGraphDriverState(this.plan, source);
    if (!Number.isSafeInteger(generation) || generation < state.generation)
      return invalid('无法将图状态回退到更旧或无效的代次');
    if (generation === state.generation) return state;
    if (state.status !== 'running') return invalid('只有活动的图检查点才能恢复');
    state.generation = generation;
    state.settled = [];
    for (const pending of state.pending) {
      const previousKey = pending.key;
      pending.key = this.requestKey(state, pending.token, pending.attempt);
      for (const steer of state.steers ?? [])
        if (steer.requestKey === previousKey) steer.requestKey = pending.key;
    }
    return readGraphDriverState(this.plan, state);
  }

  pendingRequests(source: unknown): GraphNodeRequest[] {
    const state = readGraphDriverState(this.plan, source);
    return state.status === 'running' ? state.pending.map((row) => this.request(state, row)) : [];
  }

  advance(source: unknown): GraphAdvance {
    this.nodeTransitions = [];
    this.receiptAttempt = null;
    const state = readGraphDriverState(this.plan, source);
    if (state.status !== 'running' || !state.ready.length)
      return { changed: false, state, requests: [], checkpointName: null, nodeTransitions: [] };
    const token = state.ready.shift()!;
    let checkpointName: string | null = null;
    const before = new Set(state.pending.map((row) => row.key));
    if (state.transitions >= GRAPH_DRIVER_LIMITS.maxTransitions) {
      this.fail(state, token, 'graph_state_budget', '图转换预算已超限', true);
    } else {
      state.transitions++;
      this.record(state, token, 'running');
      try {
        checkpointName = this.execute(state, token);
      } catch (error) {
        if (error instanceof GraphDriverError) throw error;
        this.fail(
          state,
          token,
          error instanceof GraphEvaluationError ? error.code : 'graph_node_failed',
          error instanceof Error ? error.message : '图节点失败'
        );
      }
    }
    this.checkProgress(state, token);
    const verified = readGraphDriverState(this.plan, state);
    return {
      changed: true,
      state: verified,
      checkpointName,
      nodeTransitions: this.nodeTransitions,
      requests:
        verified.status === 'running'
          ? verified.pending
              .filter((row) => !before.has(row.key))
              .map((row) => this.request(verified, row))
          : []
    };
  }

  accept(
    source: unknown,
    receipt: GraphNodeReceipt
  ): {
    outcome: 'applied' | 'duplicate' | 'stale';
    state: GraphDriverState;
    nodeTransitions: GraphNodeTransition[];
  } {
    this.nodeTransitions = [];
    this.receiptAttempt = null;
    receipt = readGraphNodeReceipt(receipt);
    const state = readGraphDriverState(this.plan, source);
    if (
      receipt.runId !== state.runId ||
      receipt.generation !== state.generation ||
      receipt.planDigest !== state.planDigest
    )
      return { outcome: 'stale', state, nodeTransitions: [] };
    if (receipt.outcome === 'succeeded')
      chargeGraphValue(receipt.outputs, new GraphEvaluationBudget());
    const digest = hash(receipt);
    const settled = state.settled.find((row) => row.key === receipt.key);
    if (settled) {
      if (settled.digest !== digest)
        throw new GraphDriverError('graph_receipt_conflict', '图请求已以不同数据结算');
      return { outcome: 'duplicate', state, nodeTransitions: [] };
    }
    const pending = state.pending.find((row) => row.key === receipt.key);
    if (state.status !== 'running' || !pending)
      return { outcome: 'stale', state, nodeTransitions: [] };
    if (receipt.key !== this.requestKey(state, pending.token, pending.attempt))
      return invalid('待处理图请求标识已损坏');
    if (
      receipt.outcome === 'succeeded' &&
      (receipt.port === 'error' ||
        !graphControlOutputs(this.node(pending.token).node).includes(receipt.port))
    )
      return invalid('执行器返回了未声明的成功/超时/分支端口');
    state.pending = state.pending.filter((row) => row.key !== receipt.key);
    state.settled.push({ key: receipt.key, digest });
    this.receiptAttempt = {
      nodeId: pending.token.nodeId,
      path: stableJSON(pending.token.path),
      attempt: pending.attempt
    };
    if (receipt.outcome === 'succeeded') {
      try {
        this.finish(state, pending.token, receipt.outputs, [receipt.port]);
      } catch (error) {
        if (error instanceof GraphDriverError) throw error;
        this.fail(
          state,
          pending.token,
          error instanceof GraphEvaluationError ? error.code : 'graph_node_failed',
          error instanceof Error ? error.message : '图输出无效'
        );
      }
    } else if (
      receipt.outcome === 'failed' &&
      receipt.retryable &&
      pending.attempt + (receipt.attempts ?? 1) <=
        Math.max(1, this.node(pending.token).node.failurePolicy.maxAttempts ?? 1)
    ) {
      const attempt = pending.attempt + (receipt.attempts ?? 1);
      this.record(state, pending.token, 'failed', { failureCode: receipt.code });
      state.failures.push({
        nodeId: pending.token.nodeId,
        path: pending.token.path,
        code: receipt.code,
        message: receipt.message
      });
      state.pending.push({
        ...pending,
        attempt,
        key: this.requestKey(state, pending.token, attempt)
      });
      this.record(state, pending.token, 'running', {}, attempt);
    } else
      this.fail(
        state,
        pending.token,
        receipt.outcome === 'unknown' ? 'unknown_side_effect' : receipt.code,
        receipt.message,
        receipt.outcome === 'unknown'
      );
    this.checkProgress(state, pending.token);
    return {
      outcome: 'applied',
      state: readGraphDriverState(this.plan, state),
      nodeTransitions: this.nodeTransitions
    };
  }

  private record(
    state: GraphDriverState,
    token: GraphToken,
    status: GraphNodeTransition['status'],
    detail: Pick<GraphNodeTransition, 'ports' | 'failureCode'> = {},
    attempt = this.receiptAttempt?.nodeId === token.nodeId &&
    this.receiptAttempt.path === stableJSON(token.path)
      ? this.receiptAttempt.attempt
      : 1
  ): void {
    this.nodeTransitions.push({
      key: this.requestKey(state, token, attempt),
      nodeId: token.nodeId,
      path: structuredClone(token.path),
      attempt,
      status,
      ...detail
    });
  }

  private node(token: GraphToken): GraphPlanNode {
    return this.nodes.get(token.nodeId) ?? invalid('未知的图节点');
  }
  private scope(
    token: GraphToken,
    allowed = this.node(token).availableOutputs
  ): GraphExpressionScope {
    const permitted = new Set(allowed);
    return {
      outputs: values(token.outputs.filter((row) => permitted.has(row.name))),
      locals: values(token.locals)
    };
  }
  private requestKey(state: GraphDriverState, token: GraphToken, attempt = 1): string {
    return graphNodeRequestKey({
      runId: state.runId,
      generation: state.generation,
      planDigest: state.planDigest,
      path: token.path,
      nodeId: token.nodeId,
      attempt
    });
  }
  private frameId(token: GraphToken): string {
    return `scope:${hash([token.path, token.nodeId])}`;
  }
  private request(state: GraphDriverState, pending: GraphPendingNode): GraphNodeRequest {
    if (pending.key !== this.requestKey(state, pending.token, pending.attempt))
      return invalid('待处理图请求标识已损坏');
    const planned = this.node(pending.token);
    return structuredClone({
      key: pending.key,
      attempt: pending.attempt,
      runId: state.runId,
      generation: state.generation,
      planDigest: state.planDigest,
      node: planned.node,
      path: pending.token.path,
      input: pending.input,
      outputs: pending.token.outputs.filter((row) => planned.availableOutputs.includes(row.name)),
      locals: pending.token.locals
    });
  }

  private execute(state: GraphDriverState, token: GraphToken): string | null {
    const { node } = this.node(token);
    const scope = this.scope(token);
    if (pureKinds.has(node.kind)) {
      const result = executeGraphDataNode(node, token.input, scope, this.schemas);
      if (node.kind === 'End') {
        if (
          token.frames.length ||
          state.ready.length ||
          state.pending.length ||
          state.frames.length
        )
          return invalid('End 无法在存在活动兄弟节点时完成执行');
        validateGraphValue(
          result.outputs,
          this.schemas.get(this.plan.definition.interface.outputSchemaRef)!
        );
        state.status = 'succeeded';
        state.output = result.outputs;
        this.record(state, token, 'succeeded');
      } else this.finish(state, token, result.outputs, result.controlPorts);
      return null;
    }
    const input = materializeGraphInput(node, token.input, scope, this.schemas);
    switch (node.kind) {
      case 'Parallel':
        this.finish(state, token, input, node.config.parallel.branches);
        return null;
      case 'Join':
        return invalid('Join 必须通过其匹配的分支帧到达');
      case 'Loop':
      case 'Batch':
      case 'ToolLoop':
        this.enterLoop(state, { ...token, input });
        return null;
      case 'Break':
      case 'Continue': {
        const owner = [...token.frames]
          .reverse()
          .map((ref) => state.frames.find((f) => f.id === ref.id))
          .find(
            (frame): frame is GraphLoopFrame =>
              frame?.kind === 'loop' && this.node(frame.parent).node.kind !== 'ToolLoop'
          );
        if (!owner) return invalid('循环控制没有所属的集合作用域');
        if (node.kind === 'Break') owner.stopped = true;
        this.finish(state, token, input, ['success']);
        return null;
      }
      case 'Checkpoint':
        this.finish(state, token, input, ['success']);
        return node.config.checkpoint.name;
      case 'VariableAggregator': {
        const output = graphObject(
          node.config.variableAggregator.groups.map((group) => {
            for (const reference of group.sources) {
              try {
                return [
                  group.outputName,
                  evaluateGraphExpression({ kind: 'ref', ref: { reference } }, scope)
                ] as const;
              } catch (error) {
                if (
                  !(error instanceof GraphEvaluationError) ||
                  error.code !== 'graph_value_unresolved'
                )
                  throw error;
              }
            }
            throw new GraphEvaluationError('graph_value_unresolved', '变量聚合没有已解析的来源');
          })
        );
        this.finish(state, token, output, ['success']);
        return null;
      }
      default: {
        const pending = { key: this.requestKey(state, token), attempt: 1, token, input };
        if (
          state.pending.some((row) => row.key === pending.key) ||
          state.settled.some((row) => row.key === pending.key)
        )
          return invalid('同一节点路径被激活两次');
        state.pending.push(pending);
        return null;
      }
    }
  }

  private finish(
    state: GraphDriverState,
    token: GraphToken,
    output: GraphValue,
    ports: readonly string[],
    recordCompletion = true
  ): void {
    const { node } = this.node(token);
    chargeGraphValue(output, new GraphEvaluationBudget());
    if (node.outputs.length) {
      validateGraphOutputs(node, output, this.schemas);
      put(token.outputs, node.id, output);
    }
    token.input = output;
    if (recordCompletion) this.record(state, token, 'succeeded', { ports: [...ports] });
    this.route(state, token, ports);
  }

  private route(state: GraphDriverState, token: GraphToken, ports: readonly string[]): void {
    const planned = this.node(token);
    if (!ports.length || new Set(ports).size !== ports.length)
      return invalid('节点未产生控制延续或产生重复端口');
    const join = this.plan.joins.find((row) => row.sourceNodeId === token.nodeId);
    let fork: GraphForkFrame | undefined;
    if (join) {
      fork = {
        kind: 'fork',
        id: this.frameId(token),
        parent: structuredClone(token),
        joinNodeId: join.nodeId,
        branches: [...ports],
        arrivals: []
      };
      if (state.frames.some((row) => row.id === fork!.id)) return invalid('重复的活动分支作用域');
      state.frames.push(fork);
    }
    for (const port of ports) {
      const edge = planned.outgoing.find((row) => row.from.port === port);
      if (!edge) return invalid('节点选择了计划中不存在的控制端口');
      const next = structuredClone(token);
      if (fork) {
        next.path.push({ nodeId: token.nodeId, kind: 'branch', key: port });
        next.frames.push({ id: fork.id, branch: port });
      }
      if (edge.to.port === 'continue') this.continueLoop(state, next, edge.to.nodeId);
      else if (this.nodes.get(edge.to.nodeId)!.node.kind === 'Join')
        this.arriveJoin(state, next, edge.to.nodeId, edge.to.port);
      else {
        next.nodeId = edge.to.nodeId;
        state.ready.push(next);
      }
    }
  }

  private arriveJoin(
    state: GraphDriverState,
    token: GraphToken,
    nodeId: string,
    branch: string
  ): void {
    const ref = token.frames.at(-1);
    const frame = ref && state.frames.find((row) => row.id === ref.id);
    if (
      !frame ||
      frame.kind !== 'fork' ||
      frame.joinNodeId !== nodeId ||
      ref!.branch !== branch ||
      frame.arrivals.some((row) => row.branch === branch)
    )
      return invalid('Join 到达与其分支激活不匹配');
    const joined = structuredClone(frame.parent);
    joined.nodeId = nodeId;
    if (!frame.arrivals.length) this.record(state, joined, 'running');
    frame.arrivals.push({ branch, token });
    if (frame.arrivals.length !== frame.branches.length) return;
    // All activated branches must finish even for select/any. Selection uses
    // declaration order, never whichever executor happened to return first.
    const node = this.node(joined).node;
    if (node.kind !== 'Join') return invalid('Join 计划类型不匹配');
    const first = node.config.join.branches
      .map((name) => frame.arrivals.find((a) => a.branch === name))
      .find(Boolean)!;
    joined.input = first.token.input;
    state.frames = state.frames.filter((row) => row.id !== frame.id);
    try {
      const input = materializeGraphInput(node, joined.input, this.scope(joined), this.schemas);
      const output = node.outputs.length
        ? graphObject(
            node.config.join.merges.map((merge) => {
              const contributing = merge.sources.filter((source) =>
                frame.branches.includes(source.branch)
              );
              const resolved = contributing.map((source) => {
                const arrival = frame.arrivals.find((a) => a.branch === source.branch)!;
                return [
                  source.branch,
                  evaluateGraphExpression(
                    { kind: 'ref', ref: { reference: source.sourceReference } },
                    { outputs: values(arrival.token.outputs), locals: values(arrival.token.locals) }
                  )
                ] as const;
              });
              if (!resolved.length)
                throw new GraphEvaluationError('graph_value_unresolved', 'Join 没有贡献来源');
              return [
                merge.outputName,
                merge.strategy === 'select' ? resolved[0]![1] : graphObject(resolved)
              ] as const;
            })
          )
        : input;
      this.finish(state, joined, output, ['success']);
    } catch (error) {
      if (error instanceof GraphDriverError) throw error;
      this.fail(
        state,
        joined,
        error instanceof GraphEvaluationError ? error.code : 'graph_node_failed',
        error instanceof Error ? error.message : 'Join 失败'
      );
    }
  }

  private enterLoop(state: GraphDriverState, token: GraphToken): void {
    const node = this.node(token).node;
    if (node.kind !== 'Loop' && node.kind !== 'Batch' && node.kind !== 'ToolLoop')
      return invalid('循环类型不匹配');
    let items: GraphValue[] | null = null;
    if (node.kind !== 'ToolLoop') {
      const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
      const collection = evaluateGraphExpression(config.collection, this.scope(token));
      if (collection.kind !== 'array')
        throw new GraphEvaluationError('graph_schema_mismatch', '循环集合必须是数组');
      items = [];
      const size = node.kind === 'Batch' ? node.config.batch.batchSize : 1;
      if (!Number.isSafeInteger(size) || size < 1) return invalid('无效的批量大小');
      for (let i = 0; i < collection.items.length; i += size)
        items.push(
          node.kind === 'Batch'
            ? { kind: 'array', items: collection.items.slice(i, i + size) }
            : collection.items[i]!
        );
    }
    const frame: GraphLoopFrame = {
      kind: 'loop',
      id: this.frameId(token),
      parent: token,
      index: 0,
      items,
      aggregates:
        node.kind === 'ToolLoop'
          ? []
          : (node.kind === 'Loop' ? node.config.loop : node.config.batch).aggregations.map((a) => ({
              name: a.outputName,
              values: []
            })),
      stopped: false
    };
    if (state.frames.some((row) => row.id === frame.id)) return invalid('重复的活动循环作用域');
    if (items?.length === 0) {
      this.finishLoop(state, frame);
      return;
    }
    state.frames.push(frame);
    try {
      this.enterIteration(state, frame);
    } catch (error) {
      state.frames = state.frames.filter((row) => row.id !== frame.id);
      throw error;
    }
  }

  private enterIteration(state: GraphDriverState, frame: GraphLoopFrame): void {
    const node = this.node(frame.parent).node;
    const token = structuredClone(frame.parent);
    token.path.push({ nodeId: node.id, kind: 'iteration', key: String(frame.index) });
    token.frames.push({ id: frame.id, branch: null });
    if (node.kind === 'Loop' || node.kind === 'Batch') {
      const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
      put(token.locals, config.itemName, frame.items![frame.index]!);
      put(token.locals, 'index', graphNumber(String(frame.index)));
      if (node.kind === 'Loop') {
        const key = evaluateGraphExpression(node.config.loop.itemKey, this.scope(token));
        if (key.kind !== 'string' && key.kind !== 'number')
          throw new GraphEvaluationError('graph_schema_mismatch', '循环项键必须是字符串或数字');
      }
    }
    token.nodeId = this.node(frame.parent).outgoing.find(
      (edge) => edge.from.port === 'body'
    )!.to.nodeId;
    state.ready.push(token);
  }

  private continueLoop(state: GraphDriverState, token: GraphToken, nodeId: string): void {
    const ref = token.frames.at(-1);
    const frame = ref && state.frames.find((row) => row.id === ref.id);
    if (!frame || frame.kind !== 'loop' || frame.parent.nodeId !== nodeId || ref!.branch !== null)
      return invalid('循环延续属于另一个激活');
    const planned = this.node(frame.parent),
      node = planned.node;
    try {
      const scope = this.scope({ ...token, nodeId }, planned.completionDependencies);
      if (node.kind === 'ToolLoop') {
        const calls = evaluateGraphExpression(node.config.toolLoop.toolCalls, scope);
        if (calls.kind !== 'array')
          throw new GraphEvaluationError('graph_schema_mismatch', 'ToolLoop 结果必须是数组');
        frame.parent.input = token.input;
        frame.index++;
        if (!calls.items.length) this.finishLoop(state, frame);
        else this.enterIteration(state, frame);
      } else if (node.kind === 'Loop' || node.kind === 'Batch') {
        const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
        for (const aggregation of config.aggregations) {
          const value = evaluateGraphExpression(
            { kind: 'ref', ref: { reference: aggregation.sourceReference } },
            scope
          );
          frame.aggregates.find((row) => row.name === aggregation.outputName)!.values.push(value);
        }
        frame.index++;
        if (frame.stopped || frame.index === frame.items!.length) this.finishLoop(state, frame);
        else this.enterIteration(state, frame);
      } else return invalid('循环延续类型不匹配');
    } catch (error) {
      if (error instanceof GraphDriverError) throw error;
      state.frames = state.frames.filter((row) => row.id !== frame.id);
      this.fail(
        state,
        frame.parent,
        error instanceof GraphEvaluationError ? error.code : 'graph_node_failed',
        error instanceof Error ? error.message : 'Loop failed'
      );
    }
  }

  private finishLoop(state: GraphDriverState, frame: GraphLoopFrame): void {
    const node = this.node(frame.parent).node;
    const output =
      (node.kind === 'Loop' || node.kind === 'Batch') && node.outputs.length > 0
        ? graphObject(
            (node.kind === 'Loop' ? node.config.loop : node.config.batch).aggregations.map(
              (a) =>
                [
                  a.outputName,
                  reduceGraphLoopValues(
                    a,
                    frame.aggregates.find((row) => row.name === a.outputName)!.values
                  )
                ] as const
            )
          )
        : frame.parent.input;
    state.frames = state.frames.filter((row) => row.id !== frame.id);
    this.finish(state, frame.parent, output, ['done']);
  }

  private fail(
    state: GraphDriverState,
    token: GraphToken,
    code: string,
    message: string,
    fatal = false
  ): void {
    this.record(state, token, code === 'unknown_side_effect' ? 'unknown' : 'failed', {
      failureCode: code.slice(0, 512) || 'graph_node_failed'
    });
    state.failures.push({
      nodeId: token.nodeId,
      path: token.path,
      code: code.slice(0, 512) || 'graph_node_failed',
      message: message.slice(0, 4096)
    });
    const node = this.node(token).node;
    const policy = node.failurePolicy;
    if (!fatal && policy.mode === 'defaultValue') {
      try {
        this.finish(
          state,
          token,
          graphObject(
            (policy.defaults ?? []).map((row) => [row.output, graphScalar(row.value)] as const)
          ),
          [
            node.kind === 'Loop' || node.kind === 'Batch' || node.kind === 'ToolLoop'
              ? 'done'
              : 'success'
          ],
          false
        );
        return;
      } catch (error) {
        if (error instanceof GraphDriverError) throw error;
      }
    }
    if (!fatal && policy.mode === 'errorPort') {
      token.outputs = token.outputs.filter((row) => row.name !== token.nodeId);
      token.input = graphObject([
        ['schemaVersion', { kind: 'string', value: 'keeco-graph-error/v1' }],
        ['nodeId', { kind: 'string', value: token.nodeId }],
        ['failureCode', { kind: 'string', value: code }]
      ]);
      this.route(state, token, ['error']);
      return;
    }
    state.status = 'failed';
    state.ready = [];
  }

  private checkProgress(state: GraphDriverState, token: GraphToken): void {
    if (state.status === 'running' && !state.ready.length && !state.pending.length)
      this.fail(
        state,
        token,
        'graph_control_stalled',
        'Graph has no executable node or pending receipt',
        true
      );
  }
}
