import type {
  WorkflowSpec,
  ControlEdge,
  Expression,
  WorkflowNodeSpec,
  ValueSchema,
  WorkflowGraphSpec
} from '@keeco/contracts/graph-definition';
import { parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { EditorDocument } from '@keeco/shared/api/types/agentLifecycle';
import {
  createMemoryAppendRequestExpression,
  createMemoryRecallRequestExpression,
  ensureWorkflowRuntimeSchemas,
  isUnsetResponseExpression,
  isUnsetTransformExpression
} from '../model/agentDraftFactory';
import { controlConnectionIssue } from '../model/workflowGraphEditing';
import { controlInputPorts, controlOutputPorts, supportsSubcanvas } from '../model/workflowPorts';
import {
  createDefaultExpressionForSchema,
  reconcileWorkflowResourceReferences
} from '../model/workflowResourceBinding';
import { workflowFailureText } from '../model/workflowParseFailure';
import {
  FLOWGRAM_NODE_COLUMN_GAP,
  FLOWGRAM_NODE_ROW_GAP,
  FLOWGRAM_NODE_SIZE
} from './flowgramNodeLayout';
import {
  FLOWGRAM_OUTPUT_SCHEMA_META_KEY,
  FLOWGRAM_SCHEMA_REGISTRY_META_KEY,
  flowgramOutputSchema,
  flowgramSchemaRegistry
} from './flowgramVariableSchema';
import {
  flowgramPortDefinitions,
  flowgramPortID,
  semanticPortID,
  type FlowgramPortDefinition
} from './flowgramPorts';

const DEFAULT_NODE_WIDTH = FLOWGRAM_NODE_SIZE.width;
const DEFAULT_NODE_HEIGHT = FLOWGRAM_NODE_SIZE.height;
const DEFAULT_COLUMN_GAP = FLOWGRAM_NODE_COLUMN_GAP;
const DEFAULT_ROW_GAP = FLOWGRAM_NODE_ROW_GAP;
const DEFAULT_COLUMNS = 4;

export interface CanvasNodeView {
  id: string;
  type: 'agentNode';
  position: {
    x: number;
    y: number;
  };
  width: number;
  height: number;
  selected: boolean;
  data: {
    node: WorkflowNodeSpec;
  };
}

export interface CanvasEdgeView {
  id: string;
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle: string;
  selected: boolean;
  data: {
    edgeIndex: number;
  };
}

export interface CanvasEngineDocument {
  nodes: CanvasNodeView[];
  edges: CanvasEdgeView[];
  viewport: EditorDocument['viewport'];
  transient?: {
    engine: 'internal' | 'flowgram';
    history: string[];
    pluginState: Record<string, unknown>;
  };
}

export type WorkflowSemanticCommand =
  | { type: 'add-node'; node: WorkflowNodeSpec }
  | { type: 'replace-node'; node: WorkflowNodeSpec }
  | { type: 'delete-nodes'; nodeIds: string[] }
  | { type: 'connect-port'; edge: ControlEdge }
  | { type: 'delete-edges'; edgeIndexes: number[] };

export type WorkflowLayoutCommand =
  | {
      type: 'move-node';
      nodeId: string;
      position: { x: number; y: number };
    }
  | {
      /**
       * Place a newly inserted semantic node without recalculating the whole
       * canvas. When the next serial column is occupied, only the reachable
       * downstream path moves right.
       */
      type: 'insert-node';
      graph: WorkflowGraphSpec;
      nodeId: string;
      anchorNodeId?: string;
      incomingNodeId?: string;
      outgoingNodeId?: string;
    }
  | { type: 'resize-node'; nodeId: string; width: number; height: number }
  | { type: 'set-viewport'; viewport: EditorDocument['viewport'] }
  | { type: 'select-elements'; elementIds: string[] }
  | { type: 'set-panel'; panel: Partial<EditorDocument['panel']> }
  | {
      type: 'auto-layout';
      graph: WorkflowGraphSpec;
      stack?: { stepById: ReadonlyMap<string, number>; center: number; top: number; gap: number };
    };

// End is a hard workflow boundary. Repair only deterministic legacy bindings:
// a missing input gets the interface output contract, and a Text reference is
// wrapped into Response.answer. Request (or any ambiguous value) remains
// untouched so semantic validation can ask the author to choose again.
export function ensureEndNodesBindWorkflowOutput(spec: WorkflowSpec): WorkflowSpec {
  const schemaRef = spec.interface.outputSchemaRef;
  const schema = workflowSchemaForReference(spec, schemaRef);
  if (!schema) return spec;
  let changed = false;
  const nodeById = new Map(spec.graph.nodes.map((node) => [node.id, node]));
  const nodes = spec.graph.nodes.map((node) => {
    if (node.kind !== 'End') return node;
    const current = node.inputs[0];
    const incoming = spec.graph.controlEdges.filter(
      (edge) => edge.to.nodeId === node.id && edge.to.port === 'control'
    );
    const source = incoming.length === 1 ? nodeById.get(incoming[0]!.from.nodeId) : undefined;
    if (!current) {
      changed = true;
      const expression = source ? autoMapWorkflowEndExpression(spec, source) : undefined;
      return {
        ...node,
        inputs: [
          {
            name: 'result',
            schemaRef,
            expression: expression ?? createDefaultExpressionForSchema(schema)
          }
        ]
      };
    }
    if (current.schemaRef === '#/schemas/Text' && current.expression.kind === 'ref') {
      const wrapped = wrapTextReferenceAsWorkflowOutput(spec, current.expression);
      if (wrapped) {
        changed = true;
        return {
          ...node,
          inputs: [{ ...current, name: current.name || 'result', schemaRef, expression: wrapped }]
        };
      }
    }
    return node;
  });
  return changed ? { ...spec, graph: { ...spec.graph, nodes } } : spec;
}

/**
 * The sole serialization boundary between a replaceable design-time canvas and
 * canonical WorkflowSpec. Engine history/plugin state is intentionally absent from
 * every lifecycle write type.
 */
/** FlowGram Free Layout document — field-aligned with WorkflowSpec + EditorDocument. */
export interface AlignedWorkflowJSON {
  nodes: Array<{
    id: string;
    type: string;
    meta?: {
      position?: { x: number; y: number };
      defaultPorts?: FlowgramPortDefinition[];
      [FLOWGRAM_OUTPUT_SCHEMA_META_KEY]?: ReturnType<typeof flowgramOutputSchema>;
      [key: string]: unknown;
    };
    /** Full NodeSpec — no field remapping. */
    data: WorkflowNodeSpec;
  }>;
  edges: Array<{
    sourceNodeID: string;
    targetNodeID: string;
    sourcePortID?: string;
    targetPortID?: string;
  }>;
}

export interface WorkflowJSONMergeOptions {
  /**
   * Nodes projected into a design-time subcanvas. When present, JSON updates
   * only this scope; hidden nodes and boundary edges remain canonical.
   */
  visibleNodeIds?: ReadonlySet<string>;
}

export const WorkflowCanvasAdapter = {
  /**
   * Project WorkflowSpec + EditorDocument into FlowGram WorkflowJSON with
   * node.data === NodeSpec. FlowGram port entity IDs are graph-global, so
   * semantic control-port names are namespaced by node and decoded on return.
   */
  toWorkflowJSON(spec: WorkflowSpec, editor: EditorDocument): AlignedWorkflowJSON {
    const views = new Map(editor.nodeViews.map((view) => [view.nodeId, view]));
    const stacked =
      spec.graph.controlEdges.length > 0 &&
      spec.graph.controlEdges.every(({ from, to }) => {
        const source = views.get(from.nodeId);
        const target = views.get(to.nodeId);
        return (
          source &&
          target &&
          Math.abs(source.x - target.x) < DEFAULT_NODE_WIDTH / 2 &&
          target.y > source.y
        );
      });
    return {
      nodes: spec.graph.nodes.map((node, index) => {
        const view = views.get(node.id) ?? defaultNodeView(node.id, index);
        return {
          id: node.id,
          type: node.kind,
          meta: {
            position: { x: view.x, y: view.y },
            defaultPorts: [
              ...flowgramPortDefinitions(node.id, 'input', controlInputPorts(node), stacked),
              ...flowgramPortDefinitions(node.id, 'output', controlOutputPorts(node), stacked)
            ],
            [FLOWGRAM_OUTPUT_SCHEMA_META_KEY]: flowgramOutputSchema(node, spec.graph.schemas),
            [FLOWGRAM_SCHEMA_REGISTRY_META_KEY]: flowgramSchemaRegistry(spec.graph.schemas)
          },
          data: structuredClone(node)
        };
      }),
      edges: spec.graph.controlEdges.map((edge) => ({
        sourceNodeID: edge.from.nodeId,
        targetNodeID: edge.to.nodeId,
        sourcePortID: flowgramPortID(edge.from.nodeId, 'output', edge.from.port),
        targetPortID: flowgramPortID(edge.to.nodeId, 'input', edge.to.port)
      }))
    };
  },

  /**
   * Rehydrate WorkflowSpec graph + EditorDocument layout from FlowGram JSON.
   * node.data must already be a NodeSpec (strict alignment).
   */
  fromWorkflowJSON(
    base: WorkflowSpec,
    editorBase: EditorDocument,
    json: AlignedWorkflowJSON,
    options: WorkflowJSONMergeOptions = {}
  ): { spec: WorkflowSpec; editor: EditorDocument } {
    const baseNodeIDs = new Set(base.graph.nodes.map(({ id }) => id));
    const projectedNodes = json.nodes.map(({ data, id, type }) => {
      if (!data || typeof data !== 'object') {
        throw new Error(interfaceCopy('画布节点 {{v0}} 缺少节点数据', { v0: id }));
      }
      const node = structuredClone(data) as WorkflowNodeSpec;
      if (node.id !== id) {
        throw new Error(
          interfaceCopy('画布节点标识不一致：{{v0}} 与 {{v1}}', { v0: id, v1: node.id })
        );
      }
      if (node.kind !== type) {
        throw new Error(
          interfaceCopy('画布节点类型不一致：{{v0}} 与 {{v1}}', { v0: type, v1: node.kind })
        );
      }
      return baseNodeIDs.has(node.id) ? node : alignNodeToWorkflowInterface(base, node);
    });
    const projectedEdges = json.edges.map((edge) => ({
      from: {
        nodeId: edge.sourceNodeID,
        port: semanticPortID(edge.sourceNodeID, 'output', edge.sourcePortID, 'success')
      },
      to: {
        nodeId: edge.targetNodeID,
        port: semanticPortID(edge.targetNodeID, 'input', edge.targetPortID, 'control')
      }
    }));
    const visibleNodeIds = options.visibleNodeIds;
    const projectedNodeByID = new Map(projectedNodes.map((node) => [node.id, node]));
    const nodes = visibleNodeIds
      ? [
          ...base.graph.nodes.flatMap((node) => {
            if (!visibleNodeIds.has(node.id)) return [structuredClone(node)];
            const replacement = projectedNodeByID.get(node.id);
            return replacement ? [replacement] : [];
          }),
          ...projectedNodes.filter((node) => !baseNodeIDs.has(node.id))
        ]
      : projectedNodes;
    const deletedVisibleNodeIDs = visibleNodeIds
      ? new Set([...visibleNodeIds].filter((id) => !projectedNodeByID.has(id)))
      : new Set<string>();
    const candidateControlEdges = visibleNodeIds
      ? [
          ...base.graph.controlEdges
            .filter(
              ({ from, to }) =>
                !deletedVisibleNodeIDs.has(from.nodeId) &&
                !deletedVisibleNodeIDs.has(to.nodeId) &&
                !(visibleNodeIds.has(from.nodeId) && visibleNodeIds.has(to.nodeId))
            )
            .map((edge) => structuredClone(edge)),
          ...projectedEdges
        ]
      : projectedEdges;
    const nodeByID = new Map(nodes.map((node) => [node.id, node]));
    const controlEdges = candidateControlEdges.filter(({ from, to }) => {
      const source = nodeByID.get(from.nodeId);
      const target = nodeByID.get(to.nodeId);
      return Boolean(
        source &&
        target &&
        controlOutputPorts(source).includes(from.port) &&
        controlInputPorts(target).includes(to.port)
      );
    });
    assertControlEdgeSet(controlEdges);
    const entryNodeId = nodes.some((node) => node.id === base.graph.entryNodeId)
      ? base.graph.entryNodeId
      : (nodes.find((node) => node.kind === 'Start')?.id ?? base.graph.entryNodeId);
    const candidate: WorkflowSpec = {
      ...base,
      graph: {
        ...base.graph,
        entryNodeId,
        nodes,
        controlEdges
      }
    };
    const previousEdges = new Set(base.graph.controlEdges.map(controlEdgeIdentity));
    for (const edge of controlEdges) {
      if (!previousEdges.has(controlEdgeIdentity(edge))) {
        autoBindConnectedNodeInput(candidate, edge);
      }
    }
    const spec = ensureEndNodesBindWorkflowOutput(
      parseWorkflowSpecOrThrow(ensureRequiredRuntimeSchemas(normalizeAuthoringDraft(candidate)))
    );
    const previousViews = new Map(editorBase.nodeViews.map((view) => [view.nodeId, view]));
    const projectedJSONByID = new Map(json.nodes.map((node) => [node.id, node]));
    const editor: EditorDocument = {
      ...editorBase,
      nodeViews: nodes.map((node, index) => {
        const previous = previousViews.get(node.id);
        const projected = projectedJSONByID.get(node.id);
        if (visibleNodeIds && !projected && previous) {
          return structuredClone(previous);
        }
        const fallback = defaultNodeView(node.id, index);
        const position = projected?.meta?.position ?? {
          x: previous?.x ?? fallback.x,
          y: previous?.y ?? fallback.y
        };
        return {
          nodeId: node.id,
          x: position.x,
          y: position.y,
          width: DEFAULT_NODE_WIDTH,
          height: DEFAULT_NODE_HEIGHT
        };
      }),
      selectedElementIds: editorBase.selectedElementIds.filter((id) =>
        nodes.some((node) => node.id === id)
      )
    };
    return { spec, editor };
  },

  toCanvas(spec: WorkflowSpec, editor: EditorDocument): CanvasEngineDocument {
    const views = new Map(editor.nodeViews.map((view) => [view.nodeId, view]));
    const selected = new Set(editor.selectedElementIds);
    const nodes = spec.graph.nodes.map((node, index) => {
      const view = views.get(node.id) ?? defaultNodeView(node.id, index);
      return {
        id: node.id,
        type: 'agentNode' as const,
        position: { x: view.x, y: view.y },
        width: view.width,
        height: view.height,
        selected: selected.has(node.id),
        data: { node: structuredClone(node) }
      };
    });
    const edges = spec.graph.controlEdges.map((edge, index) => ({
      id: canvasEdgeID(edge, index),
      source: edge.from.nodeId,
      target: edge.to.nodeId,
      sourceHandle: edge.from.port,
      targetHandle: edge.to.port,
      selected: selected.has(canvasEdgeID(edge, index)),
      data: { edgeIndex: index }
    }));
    return {
      nodes,
      edges,
      viewport: { ...editor.viewport }
    };
  },

  toWorkflowSpec(base: WorkflowSpec, canvas: CanvasEngineDocument): WorkflowSpec {
    const baseNodeIDs = new Set(base.graph.nodes.map(({ id }) => id));
    const candidate: WorkflowSpec = {
      ...base,
      graph: {
        ...base.graph,
        nodes: canvas.nodes.map(({ data }) => {
          const node = structuredClone(data.node);
          return baseNodeIDs.has(node.id) ? node : alignNodeToWorkflowInterface(base, node);
        }),
        controlEdges: canvas.edges.map((edge) => ({
          from: {
            nodeId: edge.source,
            port: edge.sourceHandle
          },
          to: {
            nodeId: edge.target,
            port: edge.targetHandle
          }
        }))
      }
    };
    return ensureEndNodesBindWorkflowOutput(
      parseWorkflowSpecOrThrow(ensureRequiredRuntimeSchemas(normalizeAuthoringDraft(candidate)))
    );
  },

  applySemanticCommands(
    current: WorkflowSpec,
    commands: readonly WorkflowSemanticCommand[]
  ): WorkflowSpec {
    const next = structuredClone(current);
    for (const command of commands) {
      switch (command.type) {
        case 'add-node': {
          const node = alignNodeToWorkflowInterface(next, command.node);
          const terminalIndex = next.graph.nodes.findIndex(({ kind }) => kind === 'End');
          if (terminalIndex < 0) {
            next.graph.nodes.push(node);
          } else {
            next.graph.nodes.splice(terminalIndex, 0, node);
          }
          break;
        }
        case 'replace-node': {
          const index = next.graph.nodes.findIndex(({ id }) => id === command.node.id);
          if (index < 0) {
            throw new Error(`无法更新不存在的节点：${command.node.id}`);
          }
          next.graph.nodes[index] = structuredClone(command.node);
          break;
        }
        case 'delete-nodes': {
          const deleted = new Set(command.nodeIds);
          if (deleted.has(next.graph.entryNodeId)) {
            throw new Error('不能删除工作流入口节点。');
          }
          const endNodeCount = next.graph.nodes.filter(({ kind }) => kind === 'End').length;
          const deletedEndNodeCount = next.graph.nodes.filter(
            ({ id, kind }) => deleted.has(id) && kind === 'End'
          ).length;
          if (deletedEndNodeCount > 0 && endNodeCount - deletedEndNodeCount < 1) {
            throw new Error('至少需要保留一个结束节点。');
          }
          next.graph.nodes = next.graph.nodes
            .filter(({ id }) => !deleted.has(id))
            .map((node) => resetInputsReferencingDeletedNodes(next, node, deleted));
          next.graph.controlEdges = next.graph.controlEdges.filter(
            ({ from, to }) => !deleted.has(from.nodeId) && !deleted.has(to.nodeId)
          );
          break;
        }
        case 'connect-port': {
          const issue = controlConnectionIssue(command.edge, next.graph.controlEdges);
          if (issue) throw new Error(issue);
          next.graph.controlEdges.push(structuredClone(command.edge));
          autoBindConnectedNodeInput(next, command.edge);
          break;
        }
        case 'delete-edges': {
          const deleted = new Set(command.edgeIndexes);
          next.graph.controlEdges = next.graph.controlEdges.filter(
            (_edge, index) => !deleted.has(index)
          );
          break;
        }
      }
    }
    return reconcileWorkflowResourceReferences(
      ensureEndNodesBindWorkflowOutput(
        parseWorkflowSpecOrThrow(ensureRequiredRuntimeSchemas(normalizeAuthoringDraft(next)))
      )
    );
  },

  applyLayoutCommand(current: EditorDocument, command: WorkflowLayoutCommand): EditorDocument {
    switch (command.type) {
      case 'move-node': {
        const currentView = current.nodeViews.find(({ nodeId }) => nodeId === command.nodeId);
        if (
          currentView &&
          sameCanvasNumber(currentView.x, command.position.x) &&
          sameCanvasNumber(currentView.y, command.position.y)
        ) {
          return current;
        }
        const next = structuredClone(current);
        patchNodeView(next, command.nodeId, command.position);
        return next;
      }
      case 'insert-node':
        return insertNodeView(current, command);
      case 'resize-node': {
        const width = Math.max(120, command.width);
        const height = Math.max(64, command.height);
        const currentView = current.nodeViews.find(({ nodeId }) => nodeId === command.nodeId);
        if (
          currentView &&
          sameCanvasNumber(currentView.width, width) &&
          sameCanvasNumber(currentView.height, height)
        ) {
          return current;
        }
        const next = structuredClone(current);
        patchNodeView(next, command.nodeId, {
          width,
          height
        });
        return next;
      }
      case 'set-viewport': {
        const viewport = {
          x: command.viewport.x,
          y: command.viewport.y,
          zoom: Math.max(0.01, command.viewport.zoom)
        };
        if (
          sameCanvasNumber(current.viewport.x, viewport.x) &&
          sameCanvasNumber(current.viewport.y, viewport.y) &&
          sameCanvasNumber(current.viewport.zoom, viewport.zoom)
        ) {
          return current;
        }
        return {
          ...current,
          viewport
        };
      }
      case 'select-elements': {
        const elementIds = [...new Set(command.elementIds)];
        if (sameStringSet(current.selectedElementIds, elementIds)) return current;
        const next = structuredClone(current);
        next.selectedElementIds = elementIds;
        return next;
      }
      case 'set-panel': {
        const panel = { ...current.panel, ...command.panel };
        if (
          panel.activePanel === current.panel.activePanel &&
          panel.leftCollapsed === current.panel.leftCollapsed &&
          panel.rightCollapsed === current.panel.rightCollapsed
        ) {
          return current;
        }
        const next = structuredClone(current);
        next.panel = panel;
        return next;
      }
      case 'auto-layout': {
        const { stack } = command;
        const nodeViews =
          stack && command.graph.nodes.every(({ id }) => stack.stepById.has(id))
            ? command.graph.nodes.map(({ id }, index) => ({
                ...defaultNodeView(id, index),
                x: stack.center,
                y: stack.top + (stack.stepById.get(id)! - 1) * stack.gap
              }))
            : autoLayoutNodeViews(command.graph);
        if (sameNodeViews(current.nodeViews, nodeViews)) return current;
        const next = structuredClone(current);
        next.nodeViews = nodeViews;
        return next;
      }
    }
  }
};

function expressionReferencesDeletedNode(
  expression: Expression,
  deletedNodeIds: ReadonlySet<string>
): boolean {
  switch (expression.kind) {
    case 'ref':
      return deletedNodeIds.has(expression.ref.reference.split('.', 1)[0] ?? '');
    case 'object':
      return expression.object.fields.some(({ value }) =>
        expressionReferencesDeletedNode(value, deletedNodeIds)
      );
    case 'array':
      return expression.array.items.some((item) =>
        expressionReferencesDeletedNode(item, deletedNodeIds)
      );
    case 'select':
      return expressionReferencesDeletedNode(expression.select.source, deletedNodeIds);
    case 'coalesce':
      return expression.coalesce.values.some((value) =>
        expressionReferencesDeletedNode(value, deletedNodeIds)
      );
    case 'compare':
      return (
        expressionReferencesDeletedNode(expression.compare.left, deletedNodeIds) ||
        expressionReferencesDeletedNode(expression.compare.right, deletedNodeIds)
      );
    case 'boolean':
      return expression.boolean.operands.some((value) =>
        expressionReferencesDeletedNode(value, deletedNodeIds)
      );
    case 'map':
      return (
        expressionReferencesDeletedNode(expression.map.source, deletedNodeIds) ||
        expressionReferencesDeletedNode(expression.map.value, deletedNodeIds)
      );
    case 'literal':
      return false;
  }
}

function resetInputsReferencingDeletedNodes(
  spec: WorkflowSpec,
  node: WorkflowNodeSpec,
  deletedNodeIds: ReadonlySet<string>
): WorkflowNodeSpec {
  const resetExpression = (schemaRef: string, fallback: Expression) => {
    const schema = workflowSchemaForReference(spec, schemaRef);
    return schema ? createDefaultExpressionForSchema(schema) : fallback;
  };
  const inputs = node.inputs.flatMap((input) => {
    if (!expressionReferencesDeletedNode(input.expression, deletedNodeIds)) return [input];
    // End must always bind exactly one workflow output. Its prior producer may
    // disappear, but preserving a same-schema blank binding keeps the graph
    // valid and makes the missing response explicit instead of dangling.
    if (node.kind === 'End') {
      return [{ ...input, expression: resetExpression(input.schemaRef, input.expression) }];
    }
    return [];
  });
  if (node.kind !== 'End' || inputs.length > 0) return { ...node, inputs };

  const schemaRef = spec.interface.outputSchemaRef;
  return {
    ...node,
    inputs: [
      {
        name: 'result',
        schemaRef,
        expression: resetExpression(schemaRef, {
          kind: 'literal',
          literal: { value: { kind: 'null' } }
        })
      }
    ]
  };
}

function ensureRequiredRuntimeSchemas(spec: WorkflowSpec) {
  return spec.graph.nodes.some(
    ({ kind }) =>
      kind === 'Prompt' ||
      kind === 'ModelCall' ||
      kind === 'KnowledgeRetrieve' ||
      kind === 'MemoryRead' ||
      kind === 'MemoryWrite' ||
      kind === 'MessageReply'
  )
    ? ensureWorkflowRuntimeSchemas(spec)
    : spec;
}

function parseWorkflowSpecOrThrow(spec: WorkflowSpec): WorkflowSpec {
  try {
    return parseWorkflowSpec(spec);
  } catch (error) {
    throw new Error(workflowFailureText(error, '配置不符合工作流规则'), { cause: error });
  }
}

/** Keep legacy authoring drafts parseable without weakening the strict schema. */
function normalizeAuthoringDraft(spec: WorkflowSpec): WorkflowSpec {
  const next = structuredClone(spec);
  next.graph.nodes = next.graph.nodes.map((node) => {
    if (node.kind === 'Text' && node.config.text.op === 'replace') {
      node.config.text.newValue ??= '';
    }
    return node;
  });
  return next;
}

function alignNodeToWorkflowInterface(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec
): WorkflowNodeSpec {
  const node = structuredClone(source);
  const alignPassThrough = (schemaRef: string) => {
    const schema = workflowSchemaForReference(spec, schemaRef);
    if (!schema) return;
    node.inputs = node.inputs.map((input) => ({
      ...input,
      schemaRef,
      expression: createDefaultExpressionForSchema(schema)
    }));
    node.outputs = node.outputs.map((output) => ({ ...output, schemaRef }));
  };

  if (
    node.kind === 'Start' &&
    spec.interface.inputSchemaRef !== '#/schemas/Request' &&
    node.outputs.every(({ schemaRef }) => schemaRef === '#/schemas/Request')
  ) {
    node.outputs = node.outputs.map((output) => ({
      ...output,
      schemaRef: spec.interface.inputSchemaRef
    }));
  } else if (
    node.kind === 'Input' &&
    spec.interface.inputSchemaRef !== '#/schemas/Request' &&
    [...node.inputs, ...node.outputs].every(({ schemaRef }) => schemaRef === '#/schemas/Request')
  ) {
    alignPassThrough(spec.interface.inputSchemaRef);
  } else if (
    node.kind === 'Output' &&
    spec.interface.outputSchemaRef !== '#/schemas/Response' &&
    [...node.inputs, ...node.outputs].every(({ schemaRef }) => schemaRef === '#/schemas/Response')
  ) {
    alignPassThrough(spec.interface.outputSchemaRef);
  }
  return node;
}

function workflowSchemaForReference(spec: WorkflowSpec, reference: string) {
  const prefix = '#/schemas/';
  if (!reference.startsWith(prefix)) return undefined;
  return spec.graph.schemas.find(({ name }) => name === reference.slice(prefix.length))?.schema;
}

function autoBindConnectedNodeInput(spec: WorkflowSpec, edge: ControlEdge) {
  const source = spec.graph.nodes.find(({ id }) => id === edge.from.nodeId);
  const target = spec.graph.nodes.find(({ id }) => id === edge.to.nodeId);
  if (!source || !target) return;

  if (target.kind === 'ModelCall') {
    autoBindModelPrompt(spec, source, target);
    return;
  }
  if (target.kind === 'Output') {
    autoBindWorkflowOutput(spec, source, target);
    return;
  }
  if (target.kind === 'End') {
    autoBindWorkflowEnd(spec, source, target);
    return;
  }
  if (target.kind === 'Transform') {
    autoBindTransformExpression(spec, source, target);
    autoBindSingleCompatibleInput(spec, source, target);
    return;
  }
  autoBindSingleCompatibleInput(spec, source, target);
}

function autoBindModelPrompt(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  target: WorkflowNodeSpec
) {
  if (target.kind !== 'ModelCall' || target.inputs.length !== 1) {
    return;
  }
  const [input] = target.inputs;
  if (!input || !isBlankModelPromptExpression(input.expression)) {
    return;
  }
  const compatibleOutputs = source.outputs.filter(({ schemaRef }) => schemaRef === input.schemaRef);
  if (compatibleOutputs.length === 1) {
    input.expression = {
      kind: 'ref',
      ref: { reference: `${source.id}.${compatibleOutputs[0]!.name}` }
    };
    return;
  }
  if (compatibleOutputs.length > 1) return;

  const expectedSchema = workflowSchemaForReference(spec, input.schemaRef);
  if (!expectedSchema) return;
  const compatibleReferences = source.outputs.flatMap((output) => {
    const outputSchema = workflowSchemaForReference(spec, output.schemaRef);
    return outputSchema
      ? compatibleLeafReferences(outputSchema, expectedSchema, `${source.id}.${output.name}`)
      : [];
  });
  if (compatibleReferences.length === 1) {
    input.expression = {
      kind: 'ref',
      ref: { reference: compatibleReferences[0]! }
    };
  }
}

function compatibleLeafReferences(
  actual: ValueSchema,
  expected: ValueSchema,
  reference: string
): string[] {
  if (scalarSchemaAssignable(actual, expected)) return [reference];
  if (actual.type !== 'object') return [];
  return actual.properties.flatMap(({ name, schema }) =>
    compatibleLeafReferences(schema, expected, `${reference}.${name}`)
  );
}

function scalarSchemaAssignable(actual: ValueSchema, expected: ValueSchema) {
  if (actual.type !== expected.type || actual.type === 'object' || actual.type === 'array') {
    return false;
  }
  return !expected.format || !actual.format || expected.format === actual.format;
}

function autoBindTransformExpression(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  target: Extract<WorkflowNodeSpec, { kind: 'Transform' }>
) {
  if (
    !isUnsetTransformExpression(target.config.transform.expression) ||
    target.outputs.length !== 1
  ) {
    return;
  }
  const targetOutput = target.outputs[0]!;
  const expression = autoMapUniqueOutputExpression(spec, source, targetOutput.schemaRef);
  if (expression) target.config.transform.expression = expression;
}

function autoBindWorkflowOutput(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  target: WorkflowNodeSpec
) {
  if (target.kind !== 'Output' || target.inputs.length !== 1) {
    return;
  }
  const input = target.inputs[0]!;
  if (!isUnsetResponseExpression(input.expression)) return;
  const expression = autoMapUniqueOutputExpression(spec, source, input.schemaRef);
  if (expression) input.expression = expression;
}

function autoMapUniqueOutputExpression(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  targetSchemaRef: string
): WorkflowNodeSpec['inputs'][number]['expression'] | undefined {
  const exactOutputs = source.outputs.filter(({ schemaRef }) => schemaRef === targetSchemaRef);
  if (exactOutputs.length === 1) {
    return {
      kind: 'ref',
      ref: { reference: `${source.id}.${exactOutputs[0]!.name}` }
    };
  }
  if (exactOutputs.length > 1) return undefined;

  const expectedSchema = workflowSchemaForReference(spec, targetSchemaRef);
  if (!expectedSchema) return undefined;
  const compatibleReferences = source.outputs.flatMap((output) => {
    const outputSchema = workflowSchemaForReference(spec, output.schemaRef);
    return outputSchema
      ? compatibleLeafReferences(outputSchema, expectedSchema, `${source.id}.${output.name}`)
      : [];
  });
  if (compatibleReferences.length === 1) {
    return {
      kind: 'ref',
      ref: { reference: compatibleReferences[0]! }
    };
  }
  if (expectedSchema.type !== 'object' || expectedSchema.required.length !== 1) return undefined;

  const requiredName = expectedSchema.required[0]!;
  const requiredSchema = expectedSchema.properties.find(
    ({ name }) => name === requiredName
  )?.schema;
  if (!requiredSchema) return undefined;
  const fieldReferences = source.outputs.flatMap((output) => {
    const outputSchema = workflowSchemaForReference(spec, output.schemaRef);
    return outputSchema
      ? compatibleLeafReferences(outputSchema, requiredSchema, `${source.id}.${output.name}`)
      : [];
  });
  if (fieldReferences.length !== 1) return undefined;
  return {
    kind: 'object',
    object: {
      fields: [
        {
          name: requiredName,
          value: {
            kind: 'ref',
            ref: { reference: fieldReferences[0]! }
          }
        }
      ]
    }
  };
}

function autoBindWorkflowEnd(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  target: WorkflowNodeSpec
) {
  if (target.kind !== 'End' || target.inputs.length > 1) return;
  const currentInput = target.inputs[0];
  if (
    currentInput?.schemaRef === spec.interface.outputSchemaRef &&
    !isUnsetResponseExpression(currentInput.expression)
  ) {
    return;
  }
  const expression = autoMapWorkflowEndExpression(spec, source);
  if (!expression) return;
  target.inputs = [
    {
      name: currentInput?.name || 'result',
      schemaRef: spec.interface.outputSchemaRef,
      expression
    }
  ];
}

function autoMapWorkflowEndExpression(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec
): WorkflowNodeSpec['inputs'][number]['expression'] | undefined {
  const targetSchemaRef = spec.interface.outputSchemaRef;
  const exactOutputs = source.outputs.filter(({ schemaRef }) => schemaRef === targetSchemaRef);
  if (exactOutputs.length === 1) {
    return { kind: 'ref', ref: { reference: `${source.id}.${exactOutputs[0]!.name}` } };
  }
  if (exactOutputs.length > 1) return undefined;
  const targetSchema = workflowSchemaForReference(spec, targetSchemaRef);
  if (!targetSchema || targetSchema.type !== 'object' || targetSchema.required.length !== 1) {
    return undefined;
  }
  const answerName = targetSchema.required[0]!;
  const answerSchema = targetSchema.properties.find(({ name }) => name === answerName)?.schema;
  if (!answerSchema) return undefined;
  const textOutputs = source.outputs.filter(({ schemaRef }) => {
    const outputSchema = workflowSchemaForReference(spec, schemaRef);
    return outputSchema?.type === 'string' && answerSchema.type === 'string';
  });
  if (textOutputs.length !== 1) return undefined;
  return {
    kind: 'object',
    object: {
      fields: [
        {
          name: answerName,
          value: { kind: 'ref', ref: { reference: `${source.id}.${textOutputs[0]!.name}` } }
        }
      ]
    }
  };
}

function wrapTextReferenceAsWorkflowOutput(
  spec: WorkflowSpec,
  expression: Extract<Expression, { kind: 'ref' }>
): Expression | undefined {
  const targetSchema = workflowSchemaForReference(spec, spec.interface.outputSchemaRef);
  if (!targetSchema || targetSchema.type !== 'object' || targetSchema.required.length !== 1) {
    return undefined;
  }
  const answerName = targetSchema.required[0]!;
  const answerSchema = targetSchema.properties.find(({ name }) => name === answerName)?.schema;
  if (answerSchema?.type !== 'string') return undefined;
  return {
    kind: 'object',
    object: { fields: [{ name: answerName, value: expression }] }
  };
}

function autoBindSingleCompatibleInput(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  target: WorkflowNodeSpec
) {
  const schemas = new Map(
    spec.graph.schemas.map(({ name, schema }) => [`#/schemas/${name}`, schema])
  );
  const candidates = target.inputs.flatMap((input) => {
    const schema = schemas.get(input.schemaRef);
    if (!schema) return [];

    const exactOutputs = sameExpression(
      input.expression,
      defaultInputExpression(target, input, schema)
    )
      ? source.outputs.filter(({ schemaRef }) => schemaRef === input.schemaRef)
      : [];
    if (exactOutputs.length > 0) {
      return exactOutputs.map((output) => ({
        input,
        expression: {
          kind: 'ref' as const,
          ref: { reference: `${source.id}.${output.name}` }
        }
      }));
    }

    const compatibleReferences = sameExpression(
      input.expression,
      defaultInputExpression(target, input, schema)
    )
      ? source.outputs.flatMap((output) => {
          const outputSchema = workflowSchemaForReference(spec, output.schemaRef);
          return outputSchema
            ? compatibleLeafReferences(outputSchema, schema, `${source.id}.${output.name}`)
            : [];
        })
      : [];
    if (compatibleReferences.length > 0) {
      return compatibleReferences.map((reference) => ({
        input,
        expression: {
          kind: 'ref' as const,
          ref: { reference }
        }
      }));
    }

    const expression = autoFillUniqueBlankObjectField(spec, source, schema, input.expression);
    return expression ? [{ input, expression }] : [];
  });
  if (candidates.length !== 1) return;

  const [{ input, expression }] = candidates;
  input.expression = expression;
}

function defaultInputExpression(
  target: WorkflowNodeSpec,
  input: WorkflowNodeSpec['inputs'][number],
  schema: ValueSchema
) {
  if (target.kind === 'MemoryRead' && input.name === 'request') {
    return createMemoryRecallRequestExpression();
  }
  if (target.kind === 'MemoryWrite' && input.name === 'message') {
    return createMemoryAppendRequestExpression();
  }
  return createDefaultExpressionForSchema(schema);
}

function autoFillUniqueBlankObjectField(
  spec: WorkflowSpec,
  source: WorkflowNodeSpec,
  targetSchema: ValueSchema,
  expression: WorkflowNodeSpec['inputs'][number]['expression']
): WorkflowNodeSpec['inputs'][number]['expression'] | undefined {
  if (targetSchema.type !== 'object' || expression.kind !== 'object') return undefined;

  const properties = new Map(targetSchema.properties.map(({ name, schema }) => [name, schema]));
  const candidates = expression.object.fields.flatMap((field, fieldIndex) => {
    if (!isBlankModelPromptExpression(field.value)) return [];
    const expectedSchema = properties.get(field.name);
    if (!expectedSchema) return [];
    return source.outputs.flatMap((output) => {
      const outputSchema = workflowSchemaForReference(spec, output.schemaRef);
      return outputSchema
        ? compatibleLeafReferences(outputSchema, expectedSchema, `${source.id}.${output.name}`).map(
            (reference) => ({ fieldIndex, reference })
          )
        : [];
    });
  });
  if (candidates.length !== 1) return undefined;

  const [{ fieldIndex, reference }] = candidates;
  return {
    kind: 'object',
    object: {
      fields: expression.object.fields.map((field, index) =>
        index === fieldIndex
          ? {
              ...field,
              value: {
                kind: 'ref',
                ref: { reference }
              }
            }
          : structuredClone(field)
      )
    }
  };
}

function sameExpression(
  left: WorkflowNodeSpec['inputs'][number]['expression'],
  right: typeof left
) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isBlankModelPromptExpression(
  expression: WorkflowNodeSpec['inputs'][number]['expression']
) {
  return (
    expression.kind === 'literal' &&
    expression.literal.value.kind === 'string' &&
    (expression.literal.value.string ?? '').trim() === ''
  );
}

function assertControlEdgeSet(edges: readonly ControlEdge[]) {
  const accepted: ControlEdge[] = [];
  for (const edge of edges) {
    const issue = controlConnectionIssue(edge, accepted);
    if (issue) {
      throw new Error(`工作流连线无效：${issue}`);
    }
    accepted.push(edge);
  }
}

export function createDefaultEditorDocument(graph: {
  nodes: readonly Pick<WorkflowNodeSpec, 'id'>[];
}): EditorDocument {
  return {
    nodeViews: graph.nodes.map((node, index) => defaultNodeView(node.id, index)),
    viewport: { x: 24, y: 40, zoom: 1 },
    collapsedGroupIds: [],
    selectedElementIds: [],
    panel: {
      activePanel: 'node',
      leftCollapsed: false,
      rightCollapsed: false
    }
  };
}

export function autoLayoutNodeViews(graph: WorkflowGraphSpec): EditorDocument['nodeViews'] {
  const nodeByID = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!nodeByID.has(graph.entryNodeId)) {
    return graph.nodes.map((node, index) => defaultNodeView(node.id, index));
  }
  const outgoing = new Map<string, string[]>();
  graph.controlEdges.forEach((edge) => {
    if (!nodeByID.has(edge.from.nodeId) || !nodeByID.has(edge.to.nodeId)) return;
    const target = nodeByID.get(edge.to.nodeId);
    if (
      (target?.kind === 'Loop' || target?.kind === 'Batch' || target?.kind === 'ToolLoop') &&
      edge.to.port === 'continue'
    ) {
      return;
    }
    outgoing.set(edge.from.nodeId, [...(outgoing.get(edge.from.nodeId) ?? []), edge.to.nodeId]);
  });

  const depthByID = new Map<string, number>([[graph.entryNodeId, 0]]);
  const pending = [graph.entryNodeId];
  while (pending.length > 0) {
    const current = pending.shift();
    if (!current) continue;
    const nextDepth = (depthByID.get(current) ?? 0) + 1;
    for (const target of outgoing.get(current) ?? []) {
      if (depthByID.has(target)) continue;
      depthByID.set(target, nextDepth);
      pending.push(target);
    }
  }

  const maximumDepth = Math.max(0, ...depthByID.values());
  let unreachableIndex = 0;
  graph.nodes.forEach((node) => {
    if (depthByID.has(node.id)) return;
    depthByID.set(node.id, maximumDepth + 1 + Math.floor(unreachableIndex / DEFAULT_COLUMNS));
    unreachableIndex += 1;
  });
  const rowByDepth = new Map<number, number>();
  return graph.nodes.map((node) => {
    const depth = depthByID.get(node.id) ?? 0;
    const row = rowByDepth.get(depth) ?? 0;
    rowByDepth.set(depth, row + 1);
    return {
      nodeId: node.id,
      x: depth * DEFAULT_COLUMN_GAP + 72,
      y: row * DEFAULT_ROW_GAP + 72,
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT
    };
  });
}

/**
 * A subcanvas is a design-time focus over the same flat canonical graph. It
 * never creates a nested runtime graph or a second behavior model.
 */
export function resolveSubcanvasNodeIds(
  graph: WorkflowGraphSpec,
  rootNodeId: string
): ReadonlySet<string> {
  const nodeByID = new Map(graph.nodes.map((node) => [node.id, node]));
  const root = nodeByID.get(rootNodeId);
  if (!root || !supportsSubcanvas(root)) return new Set();

  const outgoing = new Map<string, ControlEdge[]>();
  graph.controlEdges.forEach((edge) => {
    outgoing.set(edge.from.nodeId, [...(outgoing.get(edge.from.nodeId) ?? []), edge]);
  });
  const boundaryNodeID = root.kind === 'Parallel' ? root.config.parallel.joinNodeId : undefined;
  const rootPorts =
    root.kind === 'Loop' || root.kind === 'Batch' || root.kind === 'ToolLoop'
      ? new Set(['body'])
      : new Set((outgoing.get(root.id) ?? []).map(({ from }) => from.port));
  const visible = new Set<string>([root.id]);
  const pending = (outgoing.get(root.id) ?? [])
    .filter(({ from }) => rootPorts.has(from.port))
    .map(({ to }) => to.nodeId);

  while (pending.length > 0) {
    const currentID = pending.shift();
    if (!currentID || currentID === root.id || visible.has(currentID)) continue;
    const current = nodeByID.get(currentID);
    if (!current) continue;
    visible.add(currentID);
    if (currentID === boundaryNodeID || current.kind === 'Join' || current.kind === 'End') {
      continue;
    }
    for (const edge of outgoing.get(currentID) ?? []) {
      if (edge.to.nodeId !== root.id) pending.push(edge.to.nodeId);
    }
  }
  return visible;
}

function patchNodeView(
  document: EditorDocument,
  nodeID: string,
  patch: Partial<Omit<EditorDocument['nodeViews'][number], 'nodeId'>>
) {
  const index = document.nodeViews.findIndex(({ nodeId }) => nodeId === nodeID);
  if (index < 0) {
    document.nodeViews.push({
      ...defaultNodeView(nodeID, document.nodeViews.length),
      ...patch
    });
    return;
  }
  document.nodeViews[index] = { ...document.nodeViews[index]!, ...patch };
}

function insertNodeView(
  current: EditorDocument,
  command: Extract<WorkflowLayoutCommand, { type: 'insert-node' }>
): EditorDocument {
  const next = structuredClone(current);
  const graphNodeIDs = new Set(command.graph.nodes.map(({ id }) => id));
  next.nodeViews = next.nodeViews.filter(
    ({ nodeId }) => nodeId !== command.nodeId && graphNodeIDs.has(nodeId)
  );
  const viewByID = new Map(next.nodeViews.map((view) => [view.nodeId, view]));
  const incoming = command.incomingNodeId ? viewByID.get(command.incomingNodeId) : undefined;
  const anchor = command.anchorNodeId ? viewByID.get(command.anchorNodeId) : undefined;
  const outgoing = command.outgoingNodeId ? viewByID.get(command.outgoingNodeId) : undefined;
  const predecessor = incoming ?? anchor;
  const fallback = defaultNodeView(command.nodeId, next.nodeViews.length);
  const preferred = predecessor
    ? {
        x: predecessor.x + DEFAULT_COLUMN_GAP,
        y: predecessor.y
      }
    : outgoing
      ? {
          x: outgoing.x - DEFAULT_COLUMN_GAP,
          y: outgoing.y
        }
      : rightmostNodePosition(next.nodeViews, fallback);
  const candidate = {
    ...fallback,
    x: preferred.x,
    y: preferred.y
  };

  if (outgoing && overlapsCanvasNode(candidate, outgoing)) {
    const downstreamIDs = reachableNodeIDs(
      command.graph,
      command.outgoingNodeId,
      new Set(
        [command.nodeId, command.incomingNodeId, command.anchorNodeId].filter(
          (nodeId): nodeId is string => Boolean(nodeId)
        )
      )
    );
    if (canShiftNodeViews(next.nodeViews, downstreamIDs)) {
      next.nodeViews = next.nodeViews.map((view) =>
        downstreamIDs.has(view.nodeId)
          ? {
              ...view,
              x: view.x + DEFAULT_COLUMN_GAP
            }
          : view
      );
    }
  }

  const position = firstAvailableNodePosition(candidate, next.nodeViews);
  patchNodeView(next, command.nodeId, position);
  return next;
}

function rightmostNodePosition(
  views: EditorDocument['nodeViews'],
  fallback: ReturnType<typeof defaultNodeView>
) {
  const rightmost = views.reduce<(typeof views)[number] | undefined>(
    (current, view) => (!current || view.x > current.x ? view : current),
    undefined
  );
  return rightmost
    ? {
        x: rightmost.x + DEFAULT_COLUMN_GAP,
        y: rightmost.y
      }
    : {
        x: fallback.x,
        y: fallback.y
      };
}

function reachableNodeIDs(
  graph: WorkflowGraphSpec,
  startNodeID: string | undefined,
  excluded: ReadonlySet<string>
) {
  const reachable = new Set<string>();
  if (!startNodeID) return reachable;
  const outgoing = new Map<string, string[]>();
  graph.controlEdges.forEach((edge) => {
    outgoing.set(edge.from.nodeId, [...(outgoing.get(edge.from.nodeId) ?? []), edge.to.nodeId]);
  });
  const pending = [startNodeID];
  while (pending.length > 0) {
    const nodeID = pending.shift();
    if (!nodeID || excluded.has(nodeID) || reachable.has(nodeID)) continue;
    reachable.add(nodeID);
    pending.push(...(outgoing.get(nodeID) ?? []));
  }
  return reachable;
}

function canShiftNodeViews(
  views: EditorDocument['nodeViews'],
  shiftedNodeIDs: ReadonlySet<string>
) {
  if (shiftedNodeIDs.size === 0) return false;
  const stationary = views.filter(({ nodeId }) => !shiftedNodeIDs.has(nodeId));
  return views
    .filter(({ nodeId }) => shiftedNodeIDs.has(nodeId))
    .every((view) => {
      const shifted = { ...view, x: view.x + DEFAULT_COLUMN_GAP };
      return stationary.every((candidate) => !overlapsCanvasNode(shifted, candidate));
    });
}

function firstAvailableNodePosition(
  preferred: EditorDocument['nodeViews'][number],
  views: EditorDocument['nodeViews']
) {
  for (let rowOffset = 0; rowOffset < 40; rowOffset += 1) {
    const candidate = {
      ...preferred,
      y: preferred.y + rowOffset * DEFAULT_ROW_GAP
    };
    if (views.every((view) => !overlapsCanvasNode(candidate, view))) {
      return { x: candidate.x, y: candidate.y };
    }
  }
  return {
    x: preferred.x + DEFAULT_COLUMN_GAP,
    y: preferred.y
  };
}

function overlapsCanvasNode(
  left: EditorDocument['nodeViews'][number],
  right: EditorDocument['nodeViews'][number]
) {
  const horizontalClearance = 48;
  const verticalClearance = 24;
  return (
    left.x < right.x + right.width + horizontalClearance &&
    left.x + left.width + horizontalClearance > right.x &&
    left.y < right.y + right.height + verticalClearance &&
    left.y + left.height + verticalClearance > right.y
  );
}

function sameCanvasNumber(left: number, right: number) {
  return Math.abs(left - right) < 0.000001;
}

function sameStringSet(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined
) {
  const leftValues = left ?? [];
  const rightValues = new Set(right ?? []);
  if (leftValues.length !== rightValues.size) return false;
  return leftValues.every((value) => rightValues.has(value));
}

function sameNodeViews(left: EditorDocument['nodeViews'], right: EditorDocument['nodeViews']) {
  if (left.length !== right.length) return false;
  return left.every((view, index) => {
    const candidate = right[index];
    return (
      candidate?.nodeId === view.nodeId &&
      sameCanvasNumber(candidate.x, view.x) &&
      sameCanvasNumber(candidate.y, view.y) &&
      sameCanvasNumber(candidate.width, view.width) &&
      sameCanvasNumber(candidate.height, view.height)
    );
  });
}

function defaultNodeView(nodeID: string, index: number) {
  return {
    nodeId: nodeID,
    x: (index % DEFAULT_COLUMNS) * DEFAULT_COLUMN_GAP + 72,
    y: Math.floor(index / DEFAULT_COLUMNS) * DEFAULT_ROW_GAP + 72,
    width: DEFAULT_NODE_WIDTH,
    height: DEFAULT_NODE_HEIGHT
  };
}

function canvasEdgeID(edge: ControlEdge, index: number) {
  return `edge:${index}:${edge.from.nodeId}:${edge.from.port}:${edge.to.nodeId}:${edge.to.port}`;
}

function controlEdgeIdentity(edge: ControlEdge) {
  return `${edge.from.nodeId}\u0000${edge.from.port}\u0000${edge.to.nodeId}\u0000${edge.to.port}`;
}
