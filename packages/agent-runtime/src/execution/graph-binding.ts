import type { BoundModel, ExecutionBinding } from './binding.js';
import { graphNodeRequestKey, graphSequenceCallKey } from '../graph/request-key.js';
import type { GraphPathSegment } from '../graph/driver-state.js';
import type { ModelParameters } from '@keeco/contracts/graph-definition';
import { compileGenerationParameters } from '@keeco/model-adapters/providers/generation-parameters';

export const GRAPH_BINDING_VERSION = 'execution-graph/v1';

/** Non-secret graph execution closure. Absent on historical agent-loop runs. */
export interface BoundGraph {
  readonly version: typeof GRAPH_BINDING_VERSION;
  readonly fragment?: {
    version: 'session-fragment/v1';
    parentRunId: string;
    callId: string;
    proposal: import('@keeco/contracts').SessionPlan;
    /** The reads the plan may make, as declared when it was submitted. */
    operations: import('@keeco/contracts').SessionPlanOperations;
    schemaDigest: string;
    capabilityDigest: string;
  };
  readonly planDigest: string;
  readonly definitionDigest: string;
  readonly artifactRevisionDigest: string;
  readonly models: readonly {
    readonly dependencyId: string;
    readonly revisionDigest: string;
    readonly model: BoundModel;
  }[];
  readonly nodes: readonly {
    readonly nodeId: string;
    readonly dependencyId: string;
    readonly parameters?: ModelParameters;
  }[];
}

const digest = (value: string) => /^sha256:[a-f0-9]{64}$/.test(value);
const id = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 256;
export function assertBoundGraph(graph: BoundGraph, checkModel: (model: BoundModel) => void): void {
  if (
    graph.version !== GRAPH_BINDING_VERSION ||
    !digest(graph.planDigest) ||
    !digest(graph.definitionDigest) ||
    !digest(graph.artifactRevisionDigest) ||
    !Array.isArray(graph.models) ||
    !Array.isArray(graph.nodes) ||
    graph.models.length > 1024 ||
    graph.nodes.length > 1024
  )
    throw new Error('execution binding: invalid graph closure');
  if (
    graph.fragment &&
    (graph.fragment.version !== 'session-fragment/v1' ||
      !id(graph.fragment.parentRunId) ||
      !id(graph.fragment.callId) ||
      !digest(graph.fragment.schemaDigest) ||
      !digest(graph.fragment.capabilityDigest) ||
      !graph.fragment.operations ||
      graph.models.length ||
      graph.nodes.length)
  )
    throw new Error('invalid_session_fragment_binding');
  const dependencies = new Set<string>();
  for (const pin of graph.models) {
    if (!id(pin.dependencyId) || dependencies.has(pin.dependencyId) || !digest(pin.revisionDigest))
      throw new Error('execution binding: invalid graph model dependency');
    dependencies.add(pin.dependencyId);
    checkModel(pin.model);
  }
  const nodes = new Set<string>();
  for (const node of graph.nodes) {
    if (!id(node.nodeId) || nodes.has(node.nodeId) || !dependencies.has(node.dependencyId))
      throw new Error('execution binding: invalid graph model node');
    nodes.add(node.nodeId);
    if (node.parameters !== undefined)
      compileGenerationParameters(
        graph.models.find((pin) => pin.dependencyId === node.dependencyId)!.model.routing
          ?.protocol ??
          graph.models.find((pin) => pin.dependencyId === node.dependencyId)!.model.routeProtocol,
        node.parameters,
        {}
      );
  }
}

/** Select only from persisted graph facts, never a model name in tool input. */
export function modelForBoundCall(
  binding: ExecutionBinding | null,
  call: { input?: Record<string, unknown>; idempotencyKey?: string; generation?: number },
  capabilityId: string,
  runId?: string
): (BoundModel & { readonly generationParameters?: ModelParameters }) | null {
  if (!binding?.graph) return binding?.model ?? null;
  if (capabilityId !== 'model.generate') return null;
  const request = call.input?.graphRequest;
  if (!request || typeof request !== 'object' || Array.isArray(request))
    throw new Error('Graph model call has no sealed node identity');
  const row = request as Record<string, unknown>;
  if (row.version !== 'keeco-graph-driver/v1' || row.planDigest !== binding.graph.planDigest)
    throw new Error('Graph model call belongs to another plan');
  if (
    !runId ||
    !Number.isSafeInteger(call.generation) ||
    call.generation! < 1 ||
    !Number.isSafeInteger(row.attempt) ||
    Number(row.attempt) < 1 ||
    Number(row.attempt) > 100 ||
    typeof row.nodeId !== 'string' ||
    !Array.isArray(row.path) ||
    row.path.length > 64 ||
    !row.path.every((segment: unknown) => {
      if (!segment || typeof segment !== 'object') return false;
      const part = segment as Record<string, unknown>;
      return (
        id(part.nodeId as string) &&
        ['branch', 'iteration'].includes(String(part.kind)) &&
        typeof part.key === 'string' &&
        part.key.length <= 1024
      );
    })
  )
    throw new Error('Graph model call path identity is invalid');
  const key = graphNodeRequestKey({
    runId,
    generation: call.generation!,
    planDigest: binding.graph.planDigest,
    path: row.path as GraphPathSegment[],
    nodeId: row.nodeId,
    attempt: Number(row.attempt)
  });
  const callKey =
    row.sequence === undefined ? key : graphSequenceCallKey(key, Number(row.sequence));
  if (row.sequence !== undefined && typeof row.sequence !== 'number')
    throw new Error('Graph model call sequence is invalid');
  if (row.key !== key || call.idempotencyKey !== callKey)
    throw new Error('Graph model call path does not match its ledger key');
  const node = binding.graph.nodes.find((entry) => entry.nodeId === row.nodeId);
  const pin =
    node && binding.graph.models.find((entry) => entry.dependencyId === node.dependencyId);
  if (!pin) throw new Error('Graph model node has no sealed model dependency');
  return node?.parameters ? { ...pin.model, generationParameters: node.parameters } : pin.model;
}
