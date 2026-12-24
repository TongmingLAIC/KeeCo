import type {
  WorkflowSpec,
  ControlEdge,
  Expression,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { controlInputPorts, controlOutputPorts, structuredJoinBranchNames } from './workflowPorts';

export type SerialInsertionMode = 'after-anchor' | 'before-end' | 'on-edge' | 'unconnected';

export interface SerialInsertionPlan {
  mode: SerialInsertionMode;
  edgeIndexesToDelete: number[];
  edgesToAdd: ControlEdge[];
  reason?: string;
}

export interface SerialGraphConnectionPlan {
  orderedNodeIds: string[];
  edgeIndexesToDelete: number[];
  edgesToAdd: ControlEdge[];
}

export interface WorkflowControlFlowPresentation {
  /** Every node that can actually receive a control token from the entry. */
  reachableNodeIds: ReadonlySet<string>;
  /**
   * Exact execution steps are exposed only for a complete, unambiguous serial
   * chain. Branches and loops deliberately receive no misleading step number.
   */
  serialStepByNodeId: ReadonlyMap<string, number>;
  serialNodeCount: number;
}

export interface SerialInsertionOptions {
  /**
   * The currently selected node is the user's strongest insertion intent.
   * It is ignored when it is outside the active subcanvas.
   */
  anchorNodeId?: string;
  /**
   * A concrete output selected by dragging a canvas line. When present, the
   * insertion uses this exact branch instead of the node's conventional
   * serial output.
   */
  anchorOutputPort?: string;
  /**
   * The downstream endpoint of a concrete line-center insertion. Keeping both
   * endpoints prevents fan-out from turning a clicked line back into an
   * ambiguous source-port insertion.
   */
  anchorTarget?: { nodeId: string; inputPort: string };
  /** Restrict automatic insertion to the active subcanvas. */
  visibleNodeIds?: ReadonlySet<string>;
  /**
   * Preserve an intentional free placement. The node stays detached from the
   * surrounding graph while loop and branch materials still receive their
   * required internal control-flow scaffold.
   */
  detached?: boolean;
}

export interface NodeDuplicationPlan extends SerialInsertionPlan {
  node: WorkflowNodeSpec;
}

export interface WorkflowSubgraphClipboard {
  nodes: readonly WorkflowNodeSpec[];
  edges: readonly ControlEdge[];
}

export interface WorkflowSubgraphPastePlan {
  nodes: WorkflowNodeSpec[];
  edges: ControlEdge[];
}

export interface NodeDeletionPlan {
  nodeId: string;
  mode: 'reconnect' | 'detach';
  incidentEdgeCount: number;
  edgeToAdd?: ControlEdge;
}

export interface NodeGroupDeletionPlan {
  nodeIds: string[];
  mode: 'reconnect' | 'detach';
  incidentEdgeCount: number;
  edgeToAdd?: ControlEdge;
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface DroppedNodeInsertionOptions extends Omit<
  SerialInsertionOptions,
  'anchorNodeId' | 'anchorOutputPort'
> {
  position: CanvasPoint;
  nodePositions: ReadonlyMap<string, CanvasPoint>;
  maxEdgeDistance?: number;
}

/**
 * Pick the conventional serial input without guessing a branch or join port.
 */
export function serialInputPort(node: WorkflowNodeSpec): string | undefined {
  const ports = controlInputPorts(node);
  if (ports.includes('control')) return 'control';
  return ports.length === 1 ? ports[0] : undefined;
}

/**
 * Pick the conventional continuation output. Structured branching nodes use
 * their explicit default branch; Parallel deliberately requires user intent.
 */
export function serialOutputPort(node: WorkflowNodeSpec): string | undefined {
  const ports = controlOutputPorts(node);
  if (ports.length === 0) return undefined;
  switch (node.kind) {
    case 'Condition':
      return node.config.condition.defaultPort;
    case 'Router':
      return node.config.router.defaultPort;
    case 'IntentDetector':
      return node.config.intentDetector.defaultPort;
    case 'Loop':
    case 'Batch':
    case 'ToolLoop':
      return 'done';
    case 'Parallel':
      return undefined;
    default:
      return ports.includes('success') ? 'success' : ports.length === 1 ? ports[0] : undefined;
  }
}

/**
 * Describe what the control edges mean to a canvas user.
 *
 * Reachability is useful even for branch graphs, while numbered steps are
 * intentionally limited to one complete Start → ... → End chain.
 */
export function workflowControlFlowStructureKey(spec: WorkflowSpec): string {
  return JSON.stringify([
    spec.graph.entryNodeId,
    spec.graph.nodes.map((node) => [
      node.id,
      node.kind,
      controlInputPorts(node),
      controlOutputPorts(node)
    ]),
    spec.graph.controlEdges.map(({ from, to }) => [from.nodeId, from.port, to.nodeId, to.port])
  ]);
}

export function workflowControlFlowPresentation(
  spec: WorkflowSpec
): WorkflowControlFlowPresentation {
  const nodeById = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, ControlEdge[]>();
  const incoming = new Map<string, ControlEdge[]>();
  for (const edge of spec.graph.controlEdges) {
    const source = nodeById.get(edge.from.nodeId);
    const target = nodeById.get(edge.to.nodeId);
    if (!source || !target) continue;
    if (
      (target.kind === 'Loop' || target.kind === 'Batch' || target.kind === 'ToolLoop') &&
      edge.to.port === 'continue'
    ) {
      continue;
    }
    const sourceEdges = outgoing.get(source.id);
    if (sourceEdges) sourceEdges.push(edge);
    else outgoing.set(source.id, [edge]);
    const targetEdges = incoming.get(target.id);
    if (targetEdges) targetEdges.push(edge);
    else incoming.set(target.id, [edge]);
  }

  const reachableNodeIds = new Set<string>();
  const pending = nodeById.has(spec.graph.entryNodeId) ? [spec.graph.entryNodeId] : [];
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    const current = pending[cursor]!;
    if (reachableNodeIds.has(current)) continue;
    reachableNodeIds.add(current);
    pending.push(...(outgoing.get(current) ?? []).map((edge) => edge.to.nodeId));
  }

  const serialStepByNodeId = new Map<string, number>();
  const entry = nodeById.get(spec.graph.entryNodeId);
  const serialPortShape =
    Boolean(entry) &&
    spec.graph.nodes.every((node) => {
      if (node.id === spec.graph.entryNodeId) {
        return controlInputPorts(node).length === 0 && controlOutputPorts(node).length === 1;
      }
      if (node.kind === 'End') {
        return controlInputPorts(node).length === 1 && controlOutputPorts(node).length === 0;
      }
      return controlInputPorts(node).length === 1 && controlOutputPorts(node).length === 1;
    });

  if (entry && serialPortShape && reachableNodeIds.size === nodeById.size) {
    const ordered: string[] = [];
    const visited = new Set<string>();
    let current: WorkflowNodeSpec | undefined = entry;
    let complete = true;
    while (current) {
      if (visited.has(current.id)) {
        complete = false;
        break;
      }
      visited.add(current.id);
      ordered.push(current.id);
      const nextEdges = outgoing.get(current.id) ?? [];
      if (current.kind === 'End') {
        complete = nextEdges.length === 0;
        break;
      }
      if (nextEdges.length !== 1) {
        complete = false;
        break;
      }
      const next = nodeById.get(nextEdges[0]!.to.nodeId);
      if (!next || (incoming.get(next.id) ?? []).length !== 1) {
        complete = false;
        break;
      }
      current = next;
    }
    if (
      complete &&
      ordered.length === nodeById.size &&
      nodeById.get(ordered.at(-1) ?? '')?.kind === 'End'
    ) {
      ordered.forEach((nodeId, index) => serialStepByNodeId.set(nodeId, index + 1));
    }
  }

  return {
    reachableNodeIds,
    serialStepByNodeId,
    serialNodeCount: serialStepByNodeId.size
  };
}

/**
 * Repair a simple disconnected canvas into one explicit serial chain.
 *
 * This deliberately refuses to guess when any node has multiple control
 * inputs or outputs. Conditions, routers, parallel blocks, joins and loops
 * must keep their user-authored branch semantics.
 */
export function planSerialGraphConnection(
  spec: WorkflowSpec,
  nodePositions: ReadonlyMap<string, CanvasPoint>
): SerialGraphConnectionPlan | undefined {
  const starts = spec.graph.nodes.filter(({ kind }) => kind === 'Start');
  const ends = spec.graph.nodes.filter(({ kind }) => kind === 'End');
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    spec.graph.entryNodeId !== starts[0]!.id ||
    starts[0]!.id === ends[0]!.id
  ) {
    return undefined;
  }

  const start = starts[0]!;
  const end = ends[0]!;
  const middle = spec.graph.nodes.filter(({ id }) => id !== start.id && id !== end.id);
  const seriallyCompatible =
    controlInputPorts(start).length === 0 &&
    controlOutputPorts(start).length === 1 &&
    controlInputPorts(end).length === 1 &&
    controlOutputPorts(end).length === 0 &&
    middle.every(
      (node) => controlInputPorts(node).length === 1 && controlOutputPorts(node).length === 1
    );
  if (!seriallyCompatible) return undefined;

  const originalIndex = new Map(spec.graph.nodes.map(({ id }, index) => [id, index]));
  middle.sort((left, right) => {
    const leftPosition = nodePositions.get(left.id);
    const rightPosition = nodePositions.get(right.id);
    if (leftPosition && rightPosition) {
      if (leftPosition.x !== rightPosition.x) return leftPosition.x - rightPosition.x;
      if (leftPosition.y !== rightPosition.y) return leftPosition.y - rightPosition.y;
    } else if (leftPosition) {
      return -1;
    } else if (rightPosition) {
      return 1;
    }
    return (originalIndex.get(left.id) ?? 0) - (originalIndex.get(right.id) ?? 0);
  });

  const orderedNodes = [start, ...middle, end];
  const desiredEdges: ControlEdge[] = [];
  for (let index = 0; index < orderedNodes.length - 1; index += 1) {
    const source = orderedNodes[index]!;
    const target = orderedNodes[index + 1]!;
    const sourcePort = serialOutputPort(source);
    const targetPort = serialInputPort(target);
    if (!sourcePort || !targetPort) return undefined;
    desiredEdges.push(edgeBetween(source.id, sourcePort, target.id, targetPort));
  }

  const matchedDesiredIndexes = new Set<number>();
  const edgeIndexesToDelete: number[] = [];
  spec.graph.controlEdges.forEach((edge, edgeIndex) => {
    const desiredIndex = desiredEdges.findIndex(
      (candidate, index) => !matchedDesiredIndexes.has(index) && sameControlEdge(candidate, edge)
    );
    if (desiredIndex === -1) {
      edgeIndexesToDelete.push(edgeIndex);
      return;
    }
    matchedDesiredIndexes.add(desiredIndex);
  });
  const edgesToAdd = desiredEdges.filter((_, index) => !matchedDesiredIndexes.has(index));
  if (edgeIndexesToDelete.length === 0 && edgesToAdd.length === 0) return undefined;

  return {
    orderedNodeIds: orderedNodes.map(({ id }) => id),
    edgeIndexesToDelete,
    edgesToAdd
  };
}

/**
 * Plan a Coze-style serial insertion while keeping graph mutation atomic.
 *
 * - A selected node is used as the anchor.
 * - With no selection on the main canvas, insert immediately before End.
 * - Never guess across a subcanvas boundary or choose among ambiguous branches.
 */
export function planSerialNodeInsertion(
  spec: WorkflowSpec,
  newNode: WorkflowNodeSpec,
  options: SerialInsertionOptions = {}
): SerialInsertionPlan {
  const visibleNodeIds = options.visibleNodeIds;
  const inScope = (nodeId: string) => !visibleNodeIds || visibleNodeIds.has(nodeId);
  const nodeById = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const anchor =
    options.anchorNodeId && inScope(options.anchorNodeId)
      ? nodeById.get(options.anchorNodeId)
      : undefined;

  if (options.detached) {
    return withLoopControlScaffold(
      newNode,
      unconnectedPlan(
        visibleNodeIds
          ? '节点已添加到当前子流程，尚未连接。拖动端口可建立执行路径。'
          : '节点已添加到画布，尚未连接。拖动端口可建立执行路径。'
      )
    );
  }

  if (anchor) {
    const requestedOutput = options.anchorOutputPort?.trim();
    if (requestedOutput && !controlOutputPorts(anchor).includes(requestedOutput)) {
      return withLoopControlScaffold(
        newNode,
        unconnectedPlan('所选出口已不存在，请从当前节点的有效出口重新连线。')
      );
    }
    if (
      !requestedOutput &&
      visibleNodeIds &&
      (anchor.kind === 'Loop' || anchor.kind === 'Batch' || anchor.kind === 'ToolLoop')
    ) {
      return withLoopControlScaffold(
        newNode,
        planInsertionIntoLoopBody(spec, newNode, anchor, inScope)
      );
    }
    if (anchor.kind === 'End') {
      return withLoopControlScaffold(
        newNode,
        planInsertionBefore(spec, newNode, anchor, inScope, 'after-anchor')
      );
    }
    return withLoopControlScaffold(
      newNode,
      planInsertionAfter(spec, newNode, anchor, inScope, requestedOutput, options.anchorTarget)
    );
  }

  // A global End is not a meaningful insertion target while editing a branch
  // subcanvas. The newly added node remains available for an explicit line.
  if (visibleNodeIds) {
    return withLoopControlScaffold(newNode, unconnectedPlan('节点已添加，请从端口拖动连线。'));
  }

  const endNodes = spec.graph.nodes.filter((node) => node.kind === 'End');
  if (endNodes.length === 1) {
    return withLoopControlScaffold(
      newNode,
      planInsertionBefore(spec, newNode, endNodes[0]!, inScope, 'before-end')
    );
  }
  return withLoopControlScaffold(newNode, unconnectedPlan('节点已添加，请从端口拖动连线。'));
}

/**
 * Insert a complete branching block into the serial spine.
 *
 * Every named branch starts as a direct source → Join line. Users can then
 * drop work nodes onto an individual branch without first repairing an
 * incomplete graph.
 */
export function planStructuredNodeInsertion(
  spec: WorkflowSpec,
  sourceNode: WorkflowNodeSpec,
  joinNode: WorkflowNodeSpec,
  options: SerialInsertionOptions = {}
): SerialInsertionPlan {
  const sourceBranches = structuredJoinBranchNames(sourceNode);
  if (!sourceBranches) throw new Error('该节点没有可汇聚的分支出口。');
  if (joinNode.kind !== 'Join') {
    throw new Error('分支流程必须使用汇聚节点闭合。');
  }

  const sourceInput = serialInputPort(sourceNode);
  const joinOutput = serialOutputPort(joinNode);
  const sourceOutputs = new Set(controlOutputPorts(sourceNode));
  const branchPorts = controlInputPorts(joinNode);
  const validBranchPorts =
    branchPorts.length === sourceBranches.length &&
    new Set(branchPorts).size === branchPorts.length &&
    branchPorts.every((port) => sourceOutputs.has(port));
  if (!sourceInput || !joinOutput || !validBranchPorts) {
    return structuredUnconnectedPlan('分支节点已添加，但分支定义尚不完整，请先完成节点配置。', []);
  }

  const internalEdges = branchPorts.map((port) =>
    edgeBetween(sourceNode.id, port, joinNode.id, port)
  );
  const visibleNodeIds = options.visibleNodeIds;
  const inScope = (nodeId: string) => !visibleNodeIds || visibleNodeIds.has(nodeId);
  const nodeById = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const anchor =
    options.anchorNodeId && inScope(options.anchorNodeId)
      ? nodeById.get(options.anchorNodeId)
      : undefined;

  if (options.detached) {
    return structuredUnconnectedPlan(
      visibleNodeIds
        ? '分支框架已创建，请从具体端口接入当前子流程。'
        : '分支框架已创建，请从端口接入主流程。',
      internalEdges
    );
  }

  if (anchor) {
    const requestedOutput = options.anchorOutputPort?.trim();
    if (requestedOutput && !controlOutputPorts(anchor).includes(requestedOutput)) {
      return structuredUnconnectedPlan(
        '所选出口已不存在，请从当前节点的有效出口重新连线。',
        internalEdges
      );
    }
    if (
      !requestedOutput &&
      visibleNodeIds &&
      (anchor.kind === 'Loop' || anchor.kind === 'Batch' || anchor.kind === 'ToolLoop')
    ) {
      return planStructuredInsertionIntoLoopBody(
        spec,
        sourceNode,
        joinNode,
        anchor,
        internalEdges,
        inScope
      );
    }
    if (anchor.kind === 'End') {
      return planStructuredInsertionBefore(
        spec,
        sourceNode,
        joinNode,
        anchor,
        internalEdges,
        inScope,
        'after-anchor'
      );
    }
    const anchorOutput = requestedOutput ?? serialOutputPort(anchor);
    if (!anchorOutput) {
      return structuredUnconnectedPlan(
        '分支框架已创建，请从具体出口连接到新分支节点。',
        internalEdges
      );
    }
    const outgoingFromPort = spec.graph.controlEdges
      .map((edge, index) => ({ edge, index }))
      .filter(
        ({ edge }) =>
          edge.from.nodeId === anchor.id &&
          edge.from.port === anchorOutput &&
          inScope(edge.to.nodeId)
      );
    const requestedTarget = options.anchorTarget;
    const outgoing = requestedTarget
      ? outgoingFromPort.filter(
          ({ edge }) =>
            edge.to.nodeId === requestedTarget.nodeId && edge.to.port === requestedTarget.inputPort
        )
      : outgoingFromPort;
    if (requestedTarget && outgoing.length === 0) {
      return structuredUnconnectedPlan(
        '所选连线已不存在，请在当前画布重新选择需要插入的位置。',
        internalEdges
      );
    }
    if (outgoing.length > 1) {
      return structuredUnconnectedPlan(
        requestedTarget
          ? '所选位置存在重复连线，请先整理后再插入节点。'
          : '所选出口存在多条连线，请选择具体分支后再接入。',
        internalEdges
      );
    }
    if (outgoing.length === 0) {
      return {
        mode: 'after-anchor',
        edgeIndexesToDelete: [],
        edgesToAdd: [
          edgeBetween(anchor.id, anchorOutput, sourceNode.id, sourceInput),
          ...internalEdges
        ]
      };
    }
    const current = outgoing[0]!;
    return {
      mode: requestedTarget ? 'on-edge' : 'after-anchor',
      edgeIndexesToDelete: [current.index],
      edgesToAdd: [
        edgeBetween(anchor.id, anchorOutput, sourceNode.id, sourceInput),
        ...internalEdges,
        edgeBetween(joinNode.id, joinOutput, current.edge.to.nodeId, current.edge.to.port)
      ]
    };
  }

  if (visibleNodeIds) {
    return structuredUnconnectedPlan('分支框架已创建，请从具体端口接入当前子流程。', internalEdges);
  }
  const endNodes = spec.graph.nodes.filter((node) => node.kind === 'End');
  if (endNodes.length === 1) {
    return planStructuredInsertionBefore(
      spec,
      sourceNode,
      joinNode,
      endNodes[0]!,
      internalEdges,
      inScope,
      'before-end'
    );
  }
  return structuredUnconnectedPlan('分支框架已创建，请从端口接入主流程。', internalEdges);
}

/**
 * Insert a dropped node into the closest visible control line. When no line is
 * close enough, retain the same predictable fallback as a palette click.
 */
export function planDroppedNodeInsertion(
  spec: WorkflowSpec,
  newNode: WorkflowNodeSpec,
  options: DroppedNodeInsertionOptions
): SerialInsertionPlan {
  const newInput = serialInputPort(newNode);
  const newOutput = serialOutputPort(newNode);
  if (!newInput || !newOutput) {
    return unconnectedPlan(serialInsertionHint(newNode));
  }

  const visibleNodeIds = options.visibleNodeIds;
  const inScope = (nodeId: string) => !visibleNodeIds || visibleNodeIds.has(nodeId);
  const closest = spec.graph.controlEdges
    .map((edge, index) => {
      const source = options.nodePositions.get(edge.from.nodeId);
      const target = options.nodePositions.get(edge.to.nodeId);
      if (!source || !target || !inScope(edge.from.nodeId) || !inScope(edge.to.nodeId)) {
        return undefined;
      }
      return {
        edge,
        index,
        distance: distanceToSegment(options.position, source, target)
      };
    })
    .filter(
      (
        candidate
      ): candidate is {
        edge: ControlEdge;
        index: number;
        distance: number;
      } => Boolean(candidate)
    )
    .sort((left, right) => left.distance - right.distance)[0];

  if (closest && closest.distance <= (options.maxEdgeDistance ?? 180)) {
    return withLoopControlScaffold(newNode, {
      mode: 'on-edge',
      edgeIndexesToDelete: [closest.index],
      edgesToAdd: [
        edgeBetween(closest.edge.from.nodeId, closest.edge.from.port, newNode.id, newInput),
        edgeBetween(newNode.id, newOutput, closest.edge.to.nodeId, closest.edge.to.port)
      ]
    });
  }

  return planSerialNodeInsertion(spec, newNode, {
    visibleNodeIds,
    detached: true
  });
}

export function planDroppedStructuredNodeInsertion(
  spec: WorkflowSpec,
  sourceNode: WorkflowNodeSpec,
  joinNode: WorkflowNodeSpec,
  options: DroppedNodeInsertionOptions
): SerialInsertionPlan {
  const sourceBranches = structuredJoinBranchNames(sourceNode);
  const sourceInput = serialInputPort(sourceNode);
  const joinOutput = serialOutputPort(joinNode);
  const sourceOutputs = new Set(controlOutputPorts(sourceNode));
  const branchPorts = controlInputPorts(joinNode);
  const validBranchPorts =
    Boolean(sourceBranches) &&
    branchPorts.length === sourceBranches?.length &&
    new Set(branchPorts).size === branchPorts.length &&
    branchPorts.every((port) => sourceOutputs.has(port));
  if (!sourceInput || !joinOutput || !validBranchPorts) {
    return planStructuredNodeInsertion(spec, sourceNode, joinNode, {
      visibleNodeIds: options.visibleNodeIds
    });
  }

  const visibleNodeIds = options.visibleNodeIds;
  const inScope = (nodeId: string) => !visibleNodeIds || visibleNodeIds.has(nodeId);
  const closest = spec.graph.controlEdges
    .map((edge, index) => {
      const source = options.nodePositions.get(edge.from.nodeId);
      const target = options.nodePositions.get(edge.to.nodeId);
      if (!source || !target || !inScope(edge.from.nodeId) || !inScope(edge.to.nodeId)) {
        return undefined;
      }
      return {
        edge,
        index,
        distance: distanceToSegment(options.position, source, target)
      };
    })
    .filter(
      (
        candidate
      ): candidate is {
        edge: ControlEdge;
        index: number;
        distance: number;
      } => Boolean(candidate)
    )
    .sort((left, right) => left.distance - right.distance)[0];

  if (closest && closest.distance <= (options.maxEdgeDistance ?? 180)) {
    return {
      mode: 'on-edge',
      edgeIndexesToDelete: [closest.index],
      edgesToAdd: [
        edgeBetween(closest.edge.from.nodeId, closest.edge.from.port, sourceNode.id, sourceInput),
        ...branchPorts.map((port) => edgeBetween(sourceNode.id, port, joinNode.id, port)),
        edgeBetween(joinNode.id, joinOutput, closest.edge.to.nodeId, closest.edge.to.port)
      ]
    };
  }

  return planStructuredNodeInsertion(spec, sourceNode, joinNode, {
    visibleNodeIds,
    detached: true
  });
}

/**
 * Clone a node's user configuration and place the copy immediately after the
 * source when the surrounding control flow is unambiguous.
 */
export function planNodeDuplication(
  spec: WorkflowSpec,
  sourceNodeId: string,
  duplicateNodeId: string,
  options: Omit<SerialInsertionOptions, 'anchorNodeId'> = {}
): NodeDuplicationPlan {
  const source = spec.graph.nodes.find(({ id }) => id === sourceNodeId);
  if (!source) {
    throw new Error(`无法复制不存在的节点：${sourceNodeId}`);
  }
  if (source.kind === 'Start' || source.kind === 'End') {
    throw new Error(source.kind === 'Start' ? '开始节点不能复制。' : '结束节点不能复制。');
  }
  if (spec.graph.nodes.some(({ id }) => id === duplicateNodeId)) {
    throw new Error(`节点 ID 已存在：${duplicateNodeId}`);
  }

  const node = structuredClone(source);
  node.id = duplicateNodeId;
  return {
    node,
    ...planSerialNodeInsertion(spec, node, {
      ...options,
      anchorNodeId: sourceNodeId
    })
  };
}

/**
 * Capture a self-contained snapshot of the selected business nodes. Boundary
 * nodes are intentionally excluded by the caller because a workflow can only
 * have one entry and terminal contract.
 */
export function copyWorkflowSubgraph(
  spec: WorkflowSpec,
  sourceNodeIds: readonly string[]
): WorkflowSubgraphClipboard {
  const requested = new Set(sourceNodeIds);
  if (requested.size === 0) throw new Error('请先选择要复制的节点。');
  const sourceNodes = spec.graph.nodes.filter(({ id }) => requested.has(id));
  if (sourceNodes.length !== requested.size) {
    const known = new Set(sourceNodes.map(({ id }) => id));
    const missing = [...requested].find((id) => !known.has(id));
    throw new Error(`无法复制不存在的节点：${missing ?? '未知节点'}`);
  }
  const boundary = sourceNodes.find(({ kind }) => kind === 'Start' || kind === 'End');
  if (boundary) {
    throw new Error(boundary.kind === 'Start' ? '开始节点不能复制。' : '结束节点不能复制。');
  }
  return {
    nodes: structuredClone(sourceNodes),
    edges: structuredClone(
      spec.graph.controlEdges.filter(
        ({ from, to }) => requested.has(from.nodeId) && requested.has(to.nodeId)
      )
    )
  };
}

/**
 * Paste a captured subgraph without guessing its external entry or exit.
 *
 * Internal control edges and every closed WorkflowNodeSpec reference are remapped to
 * the new IDs. References to nodes outside the copied selection stay external,
 * which preserves intentional reads from an existing upstream node.
 */
export function planWorkflowSubgraphPaste(
  spec: WorkflowSpec,
  clipboard: WorkflowSubgraphClipboard,
  duplicateNodeIds: ReadonlyMap<string, string>
): WorkflowSubgraphPastePlan {
  if (clipboard.nodes.length === 0) throw new Error('没有可粘贴的节点。');
  const sourceIds = new Set(clipboard.nodes.map(({ id }) => id));
  if (sourceIds.size !== clipboard.nodes.length) {
    throw new Error('复制内容包含重复节点，无法粘贴。');
  }
  const existingIds = new Set(spec.graph.nodes.map(({ id }) => id));
  const allocatedIds = new Set<string>();
  for (const sourceId of sourceIds) {
    const duplicateId = duplicateNodeIds.get(sourceId)?.trim();
    if (!duplicateId) throw new Error(`节点 ${sourceId} 缺少新的标识。`);
    if (existingIds.has(duplicateId) || allocatedIds.has(duplicateId)) {
      throw new Error(`节点 ID 已存在：${duplicateId}`);
    }
    allocatedIds.add(duplicateId);
  }
  for (const edge of clipboard.edges) {
    if (!sourceIds.has(edge.from.nodeId) || !sourceIds.has(edge.to.nodeId)) {
      throw new Error('复制内容包含选择范围外的连线，无法安全粘贴。');
    }
  }

  return {
    nodes: clipboard.nodes.map((node) => remapWorkflowNode(node, duplicateNodeIds)),
    edges: clipboard.edges.map((edge) => ({
      from: {
        nodeId: duplicateNodeIds.get(edge.from.nodeId)!,
        port: edge.from.port
      },
      to: {
        nodeId: duplicateNodeIds.get(edge.to.nodeId)!,
        port: edge.to.port
      }
    }))
  };
}

function remapWorkflowNode(
  node: WorkflowNodeSpec,
  nodeIds: ReadonlyMap<string, string>
): WorkflowNodeSpec {
  const next = structuredClone(node);
  next.id = nodeIds.get(node.id)!;
  next.inputs = next.inputs.map((input) => ({
    ...input,
    expression: remapWorkflowExpression(input.expression, nodeIds)
  }));

  switch (next.kind) {
    case 'Prompt':
      next.config.prompt.template = remapPromptReferences(next.config.prompt.template, nodeIds);
      break;
    case 'Transform':
      next.config.transform.expression = remapWorkflowExpression(
        next.config.transform.expression,
        nodeIds
      );
      break;
    case 'Text':
      next.config.text.input = remapWorkflowExpression(next.config.text.input, nodeIds);
      break;
    case 'Json':
      next.config.json.input = remapWorkflowExpression(next.config.json.input, nodeIds);
      break;
    case 'Condition':
      next.config.condition.branches = next.config.condition.branches.map((branch) => ({
        ...branch,
        predicate: remapWorkflowExpression(branch.predicate, nodeIds)
      }));
      break;
    case 'Router':
      next.config.router.routes = next.config.router.routes.map((route) => ({
        ...route,
        predicate: remapWorkflowExpression(route.predicate, nodeIds)
      }));
      break;
    case 'Loop':
      next.config.loop.collection = remapWorkflowExpression(next.config.loop.collection, nodeIds);
      next.config.loop.itemKey = remapWorkflowExpression(next.config.loop.itemKey, nodeIds);
      next.config.loop.aggregations = next.config.loop.aggregations.map((aggregation) => ({
        ...aggregation,
        sourceReference: remapWorkflowReference(aggregation.sourceReference, nodeIds)
      }));
      break;
    case 'Batch':
      next.config.batch.collection = remapWorkflowExpression(next.config.batch.collection, nodeIds);
      next.config.batch.aggregations = next.config.batch.aggregations.map((aggregation) => ({
        ...aggregation,
        sourceReference: remapWorkflowReference(aggregation.sourceReference, nodeIds)
      }));
      break;
    case 'ToolLoop':
      next.config.toolLoop.toolCalls = remapWorkflowExpression(
        next.config.toolLoop.toolCalls,
        nodeIds
      );
      break;
    case 'VariableAggregator':
      next.config.variableAggregator.groups = next.config.variableAggregator.groups.map(
        (group) => ({
          ...group,
          sources: group.sources.map((source) => remapWorkflowReference(source, nodeIds))
        })
      );
      break;
    case 'Parallel':
      next.config.parallel.joinNodeId =
        nodeIds.get(next.config.parallel.joinNodeId) ?? next.config.parallel.joinNodeId;
      break;
    case 'Join':
      next.config.join.sourceNodeId =
        nodeIds.get(next.config.join.sourceNodeId) ?? next.config.join.sourceNodeId;
      next.config.join.merges = next.config.join.merges.map((merge) => ({
        ...merge,
        sources: merge.sources.map((source) => ({
          ...source,
          sourceReference: remapWorkflowReference(source.sourceReference, nodeIds)
        }))
      }));
      break;
    case 'Compensate':
      next.config.compensate.targetNodeId =
        nodeIds.get(next.config.compensate.targetNodeId) ?? next.config.compensate.targetNodeId;
      break;
    case 'ArtifactExecution':
      next.config.artifactExecution.configuration = next.config.artifactExecution.configuration.map(
        (binding) =>
          binding.value
            ? {
                ...binding,
                value: remapWorkflowExpression(binding.value, nodeIds)
              }
            : binding
      );
      break;
  }
  return next;
}

function remapWorkflowExpression(
  expression: Expression,
  nodeIds: ReadonlyMap<string, string>
): Expression {
  switch (expression.kind) {
    case 'literal':
      return expression;
    case 'ref':
      return {
        ...expression,
        ref: {
          ...expression.ref,
          reference: remapWorkflowReference(expression.ref.reference, nodeIds)
        }
      };
    case 'object':
      return {
        ...expression,
        object: {
          ...expression.object,
          fields: expression.object.fields.map((field) => ({
            ...field,
            value: remapWorkflowExpression(field.value, nodeIds)
          }))
        }
      };
    case 'array':
      return {
        ...expression,
        array: {
          ...expression.array,
          items: expression.array.items.map((item) => remapWorkflowExpression(item, nodeIds))
        }
      };
    case 'select':
      return {
        ...expression,
        select: {
          ...expression.select,
          source: remapWorkflowExpression(expression.select.source, nodeIds)
        }
      };
    case 'coalesce':
      return {
        ...expression,
        coalesce: {
          ...expression.coalesce,
          values: expression.coalesce.values.map((value) => remapWorkflowExpression(value, nodeIds))
        }
      };
    case 'compare':
      return {
        ...expression,
        compare: {
          ...expression.compare,
          left: remapWorkflowExpression(expression.compare.left, nodeIds),
          right: remapWorkflowExpression(expression.compare.right, nodeIds)
        }
      };
    case 'boolean':
      return {
        ...expression,
        boolean: {
          ...expression.boolean,
          operands: expression.boolean.operands.map((operand) =>
            remapWorkflowExpression(operand, nodeIds)
          )
        }
      };
    case 'map':
      return {
        ...expression,
        map: {
          ...expression.map,
          source: remapWorkflowExpression(expression.map.source, nodeIds),
          value: remapWorkflowExpression(expression.map.value, nodeIds)
        }
      };
  }
}

function remapWorkflowReference(reference: string, nodeIds: ReadonlyMap<string, string>): string {
  const separator = reference.indexOf('.');
  const sourceNodeId = separator === -1 ? reference : reference.slice(0, separator);
  const duplicateNodeId = nodeIds.get(sourceNodeId);
  return duplicateNodeId ? `${duplicateNodeId}${reference.slice(sourceNodeId.length)}` : reference;
}

function remapPromptReferences(template: string, nodeIds: ReadonlyMap<string, string>): string {
  return template.replace(/\{\{([^{}]+)\}\}/g, (placeholder, content: string) => {
    const reference = content.trim();
    const remapped = remapWorkflowReference(reference, nodeIds);
    return remapped === reference ? placeholder : placeholder.replace(reference, remapped);
  });
}

/**
 * Delete a single node without silently breaking a simple serial chain.
 *
 * Only an exact one-in/one-out control path is reconnected. Branching,
 * structured-loop and failure paths are detached so the editor never guesses
 * which branch the user meant to preserve.
 */
export function planNodeDeletion(spec: WorkflowSpec, nodeId: string): NodeDeletionPlan {
  const group = planNodeGroupDeletion(spec, [nodeId]);
  return {
    nodeId,
    mode: group.mode,
    incidentEdgeCount: group.incidentEdgeCount,
    ...(group.edgeToAdd ? { edgeToAdd: group.edgeToAdd } : {})
  };
}

/**
 * Reconnect a deleted selection only when it is one exact serial segment.
 * Branches and partial structured blocks are detached instead of guessing.
 */
export function planNodeGroupDeletion(
  spec: WorkflowSpec,
  requestedNodeIds: readonly string[]
): NodeGroupDeletionPlan {
  const nodeIds = [...new Set(requestedNodeIds)];
  const nodeById = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const endNodeCount = spec.graph.nodes.filter(({ kind }) => kind === 'End').length;
  const deletedEndNodeCount = nodeIds.reduce((count, nodeId) => {
    return count + (nodeById.get(nodeId)?.kind === 'End' ? 1 : 0);
  }, 0);
  if (deletedEndNodeCount > 0 && endNodeCount - deletedEndNodeCount < 1) {
    throw new Error('至少需要保留一个结束节点。');
  }
  for (const nodeId of nodeIds) {
    const node = nodeById.get(nodeId);
    if (!node) throw new Error(`无法删除不存在的节点：${nodeId}`);
    if (node.id === spec.graph.entryNodeId || node.kind === 'Start') {
      throw new Error('开始节点不能删除。');
    }
  }
  const deleted = new Set(nodeIds);
  const incident = spec.graph.controlEdges.filter(
    ({ from, to }) => deleted.has(from.nodeId) || deleted.has(to.nodeId)
  );
  const serialIncident = incident.filter(
    ({ from, to }) =>
      !(
        from.nodeId === to.nodeId &&
        deleted.has(from.nodeId) &&
        from.port === 'body' &&
        to.port === 'continue'
      )
  );
  const validSerialPorts = serialIncident.every(({ from, to }) => {
    const source = deleted.has(from.nodeId) ? nodeById.get(from.nodeId) : undefined;
    const target = deleted.has(to.nodeId) ? nodeById.get(to.nodeId) : undefined;
    return (
      (!source || serialOutputPort(source) === from.port) &&
      (!target || serialInputPort(target) === to.port)
    );
  });
  const incoming = serialIncident.filter(
    ({ from, to }) => !deleted.has(from.nodeId) && deleted.has(to.nodeId)
  );
  const outgoing = serialIncident.filter(
    ({ from, to }) => deleted.has(from.nodeId) && !deleted.has(to.nodeId)
  );
  const internal = serialIncident.filter(
    ({ from, to }) => deleted.has(from.nodeId) && deleted.has(to.nodeId)
  );
  const everyNodeIsLinear = nodeIds.every(
    (nodeId) =>
      serialIncident.filter(({ to }) => to.nodeId === nodeId).length === 1 &&
      serialIncident.filter(({ from }) => from.nodeId === nodeId).length === 1
  );

  if (
    validSerialPorts &&
    incoming.length === 1 &&
    outgoing.length === 1 &&
    internal.length === Math.max(0, nodeIds.length - 1) &&
    everyNodeIsLinear &&
    serialSelectionIsContiguous(deleted, incoming[0]!, outgoing[0]!, internal)
  ) {
    const edgeToAdd = edgeBetween(
      incoming[0]!.from.nodeId,
      incoming[0]!.from.port,
      outgoing[0]!.to.nodeId,
      outgoing[0]!.to.port
    );
    const remaining = spec.graph.controlEdges.filter(
      ({ from, to }) => !deleted.has(from.nodeId) && !deleted.has(to.nodeId)
    );
    if (!controlConnectionIssue(edgeToAdd, remaining)) {
      return {
        nodeIds,
        mode: 'reconnect',
        incidentEdgeCount: incident.length,
        edgeToAdd
      };
    }
  }

  return {
    nodeIds,
    mode: 'detach',
    incidentEdgeCount: incident.length
  };
}

function serialSelectionIsContiguous(
  deleted: ReadonlySet<string>,
  incoming: ControlEdge,
  outgoing: ControlEdge,
  internal: readonly ControlEdge[]
) {
  const nextByNode = new Map(internal.map((edge) => [edge.from.nodeId, edge.to.nodeId]));
  const visited = new Set<string>();
  let current: string | undefined = incoming.to.nodeId;
  while (current && deleted.has(current) && !visited.has(current)) {
    visited.add(current);
    if (current === outgoing.from.nodeId) return visited.size === deleted.size;
    current = nextByNode.get(current);
  }
  return false;
}

function planInsertionAfter(
  spec: WorkflowSpec,
  newNode: WorkflowNodeSpec,
  anchor: WorkflowNodeSpec,
  inScope: (nodeId: string) => boolean,
  requestedOutput?: string,
  requestedTarget?: SerialInsertionOptions['anchorTarget']
): SerialInsertionPlan {
  const anchorOutput = requestedOutput ?? serialOutputPort(anchor);
  const newInput = serialInputPort(newNode);
  if (!anchorOutput || !newInput) {
    return unconnectedPlan(serialInsertionHint(newNode));
  }

  const outgoingFromPort = spec.graph.controlEdges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.from.nodeId === anchor.id && edge.from.port === anchorOutput && inScope(edge.to.nodeId)
    );
  const outgoing = requestedTarget
    ? outgoingFromPort.filter(
        ({ edge }) =>
          edge.to.nodeId === requestedTarget.nodeId && edge.to.port === requestedTarget.inputPort
      )
    : outgoingFromPort;
  if (requestedTarget && outgoing.length === 0) {
    return unconnectedPlan('所选连线已不存在，请在当前画布重新选择需要插入的位置。');
  }
  if (outgoing.length === 0) {
    return {
      mode: 'after-anchor',
      edgeIndexesToDelete: [],
      edgesToAdd: [edgeBetween(anchor.id, anchorOutput, newNode.id, newInput)]
    };
  }
  if (outgoing.length > 1) {
    return unconnectedPlan(
      requestedTarget
        ? '所选位置存在重复连线，请先整理后再插入节点。'
        : '所选出口存在多条连线，请先整理分支后再连接新节点。'
    );
  }

  const newOutput = serialOutputPort(newNode);
  if (!newOutput) {
    return unconnectedPlan(serialInsertionHint(newNode));
  }
  const current = outgoing[0]!;
  return {
    mode: requestedTarget ? 'on-edge' : 'after-anchor',
    edgeIndexesToDelete: [current.index],
    edgesToAdd: [
      edgeBetween(anchor.id, anchorOutput, newNode.id, newInput),
      edgeBetween(newNode.id, newOutput, current.edge.to.nodeId, current.edge.to.port)
    ]
  };
}

function planInsertionBefore(
  spec: WorkflowSpec,
  newNode: WorkflowNodeSpec,
  target: WorkflowNodeSpec,
  inScope: (nodeId: string) => boolean,
  mode: Extract<SerialInsertionMode, 'after-anchor' | 'before-end'>
): SerialInsertionPlan {
  const newInput = serialInputPort(newNode);
  const newOutput = serialOutputPort(newNode);
  const targetInput = serialInputPort(target);
  if (!newInput || !newOutput || !targetInput) {
    return unconnectedPlan(serialInsertionHint(newNode));
  }
  const incoming = spec.graph.controlEdges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.to.nodeId === target.id && edge.to.port === targetInput && inScope(edge.from.nodeId)
    );
  if (incoming.length !== 1) {
    return unconnectedPlan(
      incoming.length > 1
        ? '目标入口存在多条连线，请先整理流程后再连接新节点。'
        : '节点已添加，请从端口拖动连线。'
    );
  }
  const current = incoming[0]!;
  return {
    mode,
    edgeIndexesToDelete: [current.index],
    edgesToAdd: [
      edgeBetween(current.edge.from.nodeId, current.edge.from.port, newNode.id, newInput),
      edgeBetween(newNode.id, newOutput, target.id, targetInput)
    ]
  };
}

function planInsertionIntoLoopBody(
  spec: WorkflowSpec,
  newNode: WorkflowNodeSpec,
  loopNode: Extract<WorkflowNodeSpec, { kind: 'Loop' | 'Batch' | 'ToolLoop' }>,
  inScope: (nodeId: string) => boolean
): SerialInsertionPlan {
  const newInput = serialInputPort(newNode);
  const newOutput = serialOutputPort(newNode);
  if (!newInput || !newOutput) {
    return unconnectedPlan(serialInsertionHint(newNode));
  }
  const outgoing = spec.graph.controlEdges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.from.nodeId === loopNode.id && edge.from.port === 'body' && inScope(edge.to.nodeId)
    );
  if (outgoing.length > 1) {
    return unconnectedPlan('循环体出口存在多条连线，请先整理循环路径。');
  }
  const continuation =
    outgoing[0]?.edge.to ??
    ({
      nodeId: loopNode.id,
      port: 'continue'
    } as const);
  return {
    mode: 'after-anchor',
    edgeIndexesToDelete: outgoing.length === 1 ? [outgoing[0]!.index] : [],
    edgesToAdd: [
      edgeBetween(loopNode.id, 'body', newNode.id, newInput),
      edgeBetween(newNode.id, newOutput, continuation.nodeId, continuation.port)
    ]
  };
}

function planStructuredInsertionIntoLoopBody(
  spec: WorkflowSpec,
  sourceNode: WorkflowNodeSpec,
  joinNode: WorkflowNodeSpec,
  loopNode: Extract<WorkflowNodeSpec, { kind: 'Loop' | 'Batch' | 'ToolLoop' }>,
  internalEdges: readonly ControlEdge[],
  inScope: (nodeId: string) => boolean
): SerialInsertionPlan {
  const sourceInput = serialInputPort(sourceNode);
  const joinOutput = serialOutputPort(joinNode);
  if (!sourceInput || !joinOutput) {
    return structuredUnconnectedPlan('分支框架已创建，请从循环体出口接入当前流程。', internalEdges);
  }
  const outgoing = spec.graph.controlEdges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.from.nodeId === loopNode.id && edge.from.port === 'body' && inScope(edge.to.nodeId)
    );
  if (outgoing.length > 1) {
    return structuredUnconnectedPlan('循环体出口存在多条连线，请先整理循环路径。', internalEdges);
  }
  const continuation =
    outgoing[0]?.edge.to ??
    ({
      nodeId: loopNode.id,
      port: 'continue'
    } as const);
  return {
    mode: 'after-anchor',
    edgeIndexesToDelete: outgoing.length === 1 ? [outgoing[0]!.index] : [],
    edgesToAdd: [
      edgeBetween(loopNode.id, 'body', sourceNode.id, sourceInput),
      ...internalEdges,
      edgeBetween(joinNode.id, joinOutput, continuation.nodeId, continuation.port)
    ]
  };
}

function planStructuredInsertionBefore(
  spec: WorkflowSpec,
  sourceNode: WorkflowNodeSpec,
  joinNode: WorkflowNodeSpec,
  target: WorkflowNodeSpec,
  internalEdges: readonly ControlEdge[],
  inScope: (nodeId: string) => boolean,
  mode: Extract<SerialInsertionMode, 'after-anchor' | 'before-end'>
): SerialInsertionPlan {
  const sourceInput = serialInputPort(sourceNode);
  const joinOutput = serialOutputPort(joinNode);
  const targetInput = serialInputPort(target);
  if (!sourceInput || !joinOutput || !targetInput) {
    return structuredUnconnectedPlan('分支框架已创建，请从端口接入主流程。', internalEdges);
  }
  const incoming = spec.graph.controlEdges
    .map((edge, index) => ({ edge, index }))
    .filter(
      ({ edge }) =>
        edge.to.nodeId === target.id && edge.to.port === targetInput && inScope(edge.from.nodeId)
    );
  if (incoming.length !== 1) {
    return structuredUnconnectedPlan(
      incoming.length > 1
        ? '目标入口存在多条连线，请选择具体路径后再接入。'
        : '分支框架已创建，请从端口接入主流程。',
      internalEdges
    );
  }
  const current = incoming[0]!;
  return {
    mode,
    edgeIndexesToDelete: [current.index],
    edgesToAdd: [
      edgeBetween(current.edge.from.nodeId, current.edge.from.port, sourceNode.id, sourceInput),
      ...internalEdges,
      edgeBetween(joinNode.id, joinOutput, target.id, targetInput)
    ]
  };
}

function edgeBetween(
  sourceNodeId: string,
  sourcePort: string,
  targetNodeId: string,
  targetPort: string
): ControlEdge {
  return {
    from: { nodeId: sourceNodeId, port: sourcePort },
    to: { nodeId: targetNodeId, port: targetPort }
  };
}

function withLoopControlScaffold(
  node: WorkflowNodeSpec,
  plan: SerialInsertionPlan
): SerialInsertionPlan {
  if (node.kind !== 'Loop' && node.kind !== 'Batch' && node.kind !== 'ToolLoop') return plan;

  const continuation = edgeBetween(node.id, 'body', node.id, 'continue');
  if (plan.edgesToAdd.some((edge) => sameControlEdge(edge, continuation))) return plan;
  return {
    ...plan,
    edgesToAdd: [...plan.edgesToAdd, continuation]
  };
}

function distanceToSegment(point: CanvasPoint, start: CanvasPoint, end: CanvasPoint) {
  const deltaX = end.x - start.x;
  const deltaY = end.y - start.y;
  if (deltaX === 0 && deltaY === 0) {
    return Math.hypot(point.x - start.x, point.y - start.y);
  }
  const projection = Math.max(
    0,
    Math.min(
      1,
      ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) /
        (deltaX * deltaX + deltaY * deltaY)
    )
  );
  return Math.hypot(
    point.x - (start.x + projection * deltaX),
    point.y - (start.y + projection * deltaY)
  );
}

function serialInsertionHint(node: WorkflowNodeSpec) {
  return node.kind === 'Parallel' || node.kind === 'Condition' || node.kind === 'Router'
    ? '节点已添加，请从对应的分支端口拖动连线。'
    : '节点已添加，请从端口拖动连线。';
}

function unconnectedPlan(reason: string): SerialInsertionPlan {
  return {
    mode: 'unconnected',
    edgeIndexesToDelete: [],
    edgesToAdd: [],
    reason
  };
}

function structuredUnconnectedPlan(
  reason: string,
  edgesToAdd: readonly ControlEdge[]
): SerialInsertionPlan {
  return {
    mode: 'unconnected',
    edgeIndexesToDelete: [],
    edgesToAdd: [...edgesToAdd],
    reason
  };
}

/**
 * Canonical connection invariant shared by manual canvas lines, page
 * commands and AI-generated semantic commands.
 */
export function controlConnectionIssue(
  candidate: ControlEdge,
  existingEdges: readonly ControlEdge[]
): string | undefined {
  const duplicate = existingEdges.some((edge) => sameControlEdge(edge, candidate));
  if (duplicate) return '这两个端口已经连接。';

  if (
    existingEdges.some(
      (edge) => edge.from.nodeId === candidate.from.nodeId && edge.from.port === candidate.from.port
    )
  ) {
    return '该出口已有连线；如需多条执行路径，请使用多路分支节点。';
  }
  if (
    existingEdges.some(
      (edge) => edge.to.nodeId === candidate.to.nodeId && edge.to.port === candidate.to.port
    )
  ) {
    return '该入口已有连线，请先移除原连线。';
  }

  const isStructuredLoopContinuation = candidate.to.port === 'continue';
  if (candidate.from.nodeId === candidate.to.nodeId) {
    return isStructuredLoopContinuation && candidate.from.port === 'body'
      ? undefined
      : '节点不能连接到自身。';
  }
  if (isStructuredLoopContinuation) return undefined;

  if (hasForwardPath(candidate.to.nodeId, candidate.from.nodeId, existingEdges)) {
    return '这条连线会形成环路；需要循环时请使用循环节点。';
  }
  return undefined;
}

function hasForwardPath(startNodeId: string, goalNodeId: string, edges: readonly ControlEdge[]) {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    // Loop continuation is a declared back-edge and does not make the
    // surrounding workflow cyclic for authoring validation.
    if (edge.to.port === 'continue') continue;
    adjacency.set(edge.from.nodeId, [...(adjacency.get(edge.from.nodeId) ?? []), edge.to.nodeId]);
  }
  const visited = new Set<string>();
  const pending = [startNodeId];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current === goalNodeId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    pending.push(...(adjacency.get(current) ?? []));
  }
  return false;
}

function sameControlEdge(left: ControlEdge, right: ControlEdge) {
  return (
    left.from.nodeId === right.from.nodeId &&
    left.from.port === right.from.port &&
    left.to.nodeId === right.to.nodeId &&
    left.to.port === right.to.port
  );
}
