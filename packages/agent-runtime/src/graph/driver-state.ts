import { z } from 'zod';
import { GraphPlanBudget, GraphPlanError, type GraphPlan } from './plan-types.js';
import { snapshotGraphData } from './snapshot.js';
import {
  chargeGraphValue,
  GraphEvaluationBudget,
  GraphEvaluationError,
  type GraphValue
} from './value.js';

export const GRAPH_DRIVER_VERSION = 'keeco-graph-driver/v1';
export const GRAPH_DRIVER_LIMITS = { maxBytes: 8 * 1024 * 1024, maxTransitions: 100_000 };

export class GraphDriverError extends Error {
  constructor(
    readonly code: 'graph_state_invalid' | 'graph_state_budget' | 'graph_receipt_conflict',
    message: string
  ) {
    super(message);
    this.name = 'GraphDriverError';
  }
}

/** The reducer types everything it rejects. Raised over an admitted checkpoint,
 * the same plan, state and receipts raise it again on every step. */
export function graphReducerFailure(
  error: unknown
): { code: GraphDriverError['code'] | GraphEvaluationError['code']; message: string } | null {
  if (error instanceof GraphDriverError || error instanceof GraphEvaluationError)
    return { code: error.code, message: error.message };
  return null;
}

export interface GraphPathSegment {
  nodeId: string;
  kind: 'branch' | 'iteration';
  key: string;
}
export interface GraphNamedValue {
  name: string;
  value: GraphValue;
}
export interface GraphToken {
  nodeId: string;
  path: GraphPathSegment[];
  input: GraphValue;
  outputs: GraphNamedValue[];
  locals: GraphNamedValue[];
  frames: { id: string; branch: string | null }[];
}
export interface GraphForkFrame {
  kind: 'fork';
  id: string;
  parent: GraphToken;
  joinNodeId: string;
  branches: string[];
  arrivals: { branch: string; token: GraphToken }[];
}
export interface GraphLoopFrame {
  kind: 'loop';
  id: string;
  parent: GraphToken;
  index: number;
  /** null is a model-directed ToolLoop; a collection loop snapshots its items. */
  items: GraphValue[] | null;
  aggregates: { name: string; values: GraphValue[] }[];
  stopped: boolean;
}
export interface GraphPendingNode {
  key: string;
  attempt: number;
  token: GraphToken;
  input: GraphValue;
}
export interface GraphNodeFailure {
  nodeId: string;
  path: GraphPathSegment[];
  code: string;
  message: string;
}
export interface GraphDriverState {
  version: typeof GRAPH_DRIVER_VERSION;
  runId: string;
  generation: number;
  planDigest: string;
  status: 'running' | 'succeeded' | 'failed';
  transitions: number;
  ready: GraphToken[];
  pending: GraphPendingNode[];
  frames: (GraphForkFrame | GraphLoopFrame)[];
  settled: { key: string; digest: string }[];
  failures: GraphNodeFailure[];
  output: GraphValue | null;
  /** Session supplements accepted for one exact live AgentStep attempt. */
  steers?:
    | {
        inputId: string;
        text: string;
        requestKey: string;
        ready?: boolean | undefined;
        /**
         * Attachment-sourced supplement parts (WP09 §10.3 step 4), shaped by
         * the checkpoint's own strict schema below — the persisted form is
         * authoritative.
         */
        parts?: readonly import('../domain/driver.js').SteerSupplementPart[] | undefined;
      }[]
    | undefined;
}

const nonempty = z.string().min(1).max(512);
const value = z.custom<GraphValue>((item) => {
  try {
    chargeGraphValue(item as GraphValue, new GraphEvaluationBudget());
    return true;
  } catch {
    return false;
  }
});
const path = z
  .array(
    z.strictObject({
      nodeId: nonempty,
      kind: z.enum(['branch', 'iteration']),
      key: z.string().max(1024)
    })
  )
  .max(64);
const named = z.array(z.strictObject({ name: nonempty, value }));
const token = z.strictObject({
  nodeId: nonempty,
  path,
  input: value,
  outputs: named,
  locals: named,
  frames: z.array(z.strictObject({ id: nonempty, branch: z.string().nullable() })).max(64)
});
const frame = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fork'),
    id: nonempty,
    parent: token,
    joinNodeId: nonempty,
    branches: z.array(nonempty),
    arrivals: z.array(z.strictObject({ branch: nonempty, token }))
  }),
  z.strictObject({
    kind: z.literal('loop'),
    id: nonempty,
    parent: token,
    index: z.number().int().nonnegative(),
    items: z.array(value).nullable(),
    aggregates: z.array(z.strictObject({ name: nonempty, values: z.array(value) })),
    stopped: z.boolean()
  })
]);
/**
 * Steer supplement parts (WP09 §10.3 step 4): the attachment-only subset the
 * delivery seam prepares. Strict on purpose — a checkpoint is durable, so
 * everything it admits must round-trip byte-exact.
 */
const steerPartSource = z.strictObject({
  kind: z.literal('attachment'),
  attachmentId: nonempty,
  mediaType: nonempty,
  digest: z.string().max(512).optional(),
  name: z.string().max(512).optional(),
  byteSize: z.number().int().nonnegative().optional()
});
const steerPart = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('text'),
    text: z.string().min(1).max(20_000),
    source: steerPartSource.optional()
  }),
  z.strictObject({
    type: z.enum(['image', 'audio', 'video', 'file']),
    source: steerPartSource,
    name: z.string().max(512).optional(),
    detail: z.enum(['auto', 'low', 'high', 'original']).optional()
  })
]) as z.ZodType<import('../domain/driver.js').SteerSupplementPart>;
const stateSchema = z.strictObject({
  version: z.literal(GRAPH_DRIVER_VERSION),
  runId: nonempty,
  generation: z.number().int().positive(),
  planDigest: nonempty,
  status: z.enum(['running', 'succeeded', 'failed']),
  transitions: z.number().int().min(0).max(GRAPH_DRIVER_LIMITS.maxTransitions),
  ready: z.array(token),
  pending: z.array(
    z.strictObject({
      key: nonempty,
      attempt: z.number().int().min(1).max(100),
      token,
      input: value
    })
  ),
  frames: z.array(frame),
  settled: z.array(z.strictObject({ key: nonempty, digest: nonempty })),
  failures: z.array(
    z.strictObject({ nodeId: nonempty, path, code: nonempty, message: z.string().max(4096) })
  ),
  output: value.nullable(),
  steers: z
    .array(
      z.strictObject({
        inputId: nonempty,
        text: z.string().min(1).max(100_000),
        requestKey: nonempty,
        ready: z.boolean().optional(),
        parts: z.array(steerPart).max(8).optional()
      })
    )
    .max(1000)
    .optional()
});

const receiptIdentity = {
  key: nonempty,
  runId: nonempty,
  generation: z.number().int().positive(),
  planDigest: nonempty
};
const receiptSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...receiptIdentity,
    outcome: z.literal('succeeded'),
    outputs: value,
    port: nonempty
  }),
  z.strictObject({
    ...receiptIdentity,
    outcome: z.literal('failed'),
    retryable: z.boolean().optional(),
    attempts: z.number().int().min(1).max(100).optional(),
    code: nonempty,
    message: z.string().max(4096)
  }),
  z.strictObject({
    ...receiptIdentity,
    outcome: z.literal('unknown'),
    code: nonempty,
    message: z.string().max(4096)
  })
]);
export function readGraphNodeReceipt(source: unknown): z.infer<typeof receiptSchema> {
  try {
    return receiptSchema.parse(
      snapshotGraphData(source, new GraphPlanBudget(), GRAPH_DRIVER_LIMITS.maxBytes, 96)
    );
  } catch (error) {
    throw new GraphDriverError(
      error instanceof GraphPlanError && error.code === 'graph_plan_budget'
        ? 'graph_state_budget'
        : 'graph_state_invalid',
      'Graph receipt is malformed or exceeds storage bounds'
    );
  }
}

/** State is persisted plain data; accessors, cycles, unexpected versions and oversized copies fail closed. */
export function readGraphDriverState(plan: GraphPlan, source: unknown): GraphDriverState {
  let state: GraphDriverState;
  try {
    const snapshot = snapshotGraphData(
      source,
      new GraphPlanBudget(),
      GRAPH_DRIVER_LIMITS.maxBytes,
      96
    );
    state = stateSchema.parse(snapshot);
  } catch (error) {
    throw new GraphDriverError(
      error instanceof GraphPlanError && error.code === 'graph_plan_budget'
        ? 'graph_state_budget'
        : 'graph_state_invalid',
      'Graph driver state is malformed or exceeds storage bounds'
    );
  }
  const invalid = () => {
    throw new GraphDriverError(
      'graph_state_invalid',
      'Graph driver state does not match its plan or active scopes'
    );
  };
  if (state.planDigest !== plan.digest) invalid();
  const nodes = new Set(plan.nodes.map(({ node }) => node.id));
  const frames = new Map(state.frames.map((row) => [row.id, row]));
  const unique = (keys: string[]) => new Set(keys).size === keys.length;
  if (
    !unique(state.frames.map((row) => row.id)) ||
    !unique(state.pending.map((row) => row.key)) ||
    !unique(state.settled.map((row) => row.key)) ||
    !unique((state.steers ?? []).map((row) => row.inputId))
  )
    invalid();
  const checkToken = (row: GraphToken) => {
    if (
      !nodes.has(row.nodeId) ||
      !unique(row.outputs.map((v) => v.name)) ||
      !unique(row.locals.map((v) => v.name)) ||
      row.outputs.some((v) => !nodes.has(v.name)) ||
      row.path.some((p) => !nodes.has(p.nodeId)) ||
      !unique(row.frames.map((f) => f.id))
    )
      invalid();
    for (const ref of row.frames) {
      const owner = frames.get(ref.id);
      if (
        !owner ||
        (owner.kind === 'fork' ? !owner.branches.includes(ref.branch ?? '') : ref.branch !== null)
      )
        invalid();
    }
  };
  state.ready.forEach(checkToken);
  state.pending.forEach((row) => checkToken(row.token));
  for (const owner of state.frames) {
    checkToken(owner.parent);
    if (owner.parent.frames.some((ref) => ref.id === owner.id)) invalid();
    if (owner.kind === 'fork') {
      const region = plan.joins.find(
        (j) => j.nodeId === owner.joinNodeId && j.sourceNodeId === owner.parent.nodeId
      );
      if (
        !region ||
        !owner.branches.length ||
        !unique(owner.branches) ||
        owner.branches.some((branch) => !region.branches.some((b) => b.name === branch)) ||
        !unique(owner.arrivals.map((a) => a.branch)) ||
        owner.arrivals.some((a) => !owner.branches.includes(a.branch))
      )
        invalid();
      owner.arrivals.forEach((a) => checkToken(a.token));
    } else if (
      !plan.loops.some((loop) => loop.nodeId === owner.parent.nodeId) ||
      (owner.items && owner.index >= owner.items.length)
    )
      invalid();
  }
  if (
    state.status === 'succeeded' &&
    (state.output === null || state.ready.length || state.pending.length || state.frames.length)
  )
    invalid();
  if (state.status === 'running' && state.output !== null) invalid();
  if (state.status === 'failed' && !state.failures.length) invalid();
  return state;
}
