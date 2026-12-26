import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  FloatingControls,
  FloatingControlGroup,
  FloatingControlDivider
} from '@keeco/components/advanced/FloatingControls';
import { prefersCompactFormSurface } from '@keeco/components/advanced/AdaptiveFormPanel';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import 'reflect-metadata';
import { App, Button, Tooltip } from '@keeco/components/basic';
import {
  Hand,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  PanelLeftOpen,
  Plus,
  Scan,
  Unlink2
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react';
import {
  EditorRenderer,
  type FlowNodeMeta,
  FreeLayoutEditorProvider,
  InteractiveType,
  type FreeLayoutPluginContext,
  type FreeLayoutProps,
  WorkflowContentChangeType,
  WorkflowDragService,
  WorkflowNodeRenderer,
  type WorkflowNodeProps,
  type WorkflowPortEntity,
  useClientContext,
  useNodeRender,
  usePlaygroundTools,
  useService
} from '@flowgram.ai/free-layout-editor';
import { JsonSchemaTypePresetProvider } from '@flowgram.ai/form-materials';
import { type LineRenderProps, WorkflowLinesLayer } from '@flowgram.ai/free-lines-plugin';
import type {
  WorkflowSpec,
  ControlEdge,
  WorkflowNativeNodeKind,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import type {
  AuthorizationGroup,
  EditorDocument,
  WorkflowSecurityMaterial
} from '@keeco/shared/api/types/agentLifecycle';
import {
  controlConnectionIssue,
  copyWorkflowSubgraph,
  planDroppedNodeInsertion,
  planDroppedStructuredNodeInsertion,
  planNodeDuplication,
  planWorkflowSubgraphPaste,
  workflowControlFlowPresentation,
  workflowControlFlowStructureKey,
  type SerialInsertionPlan,
  type WorkflowSubgraphClipboard,
  type WorkflowControlFlowPresentation
} from '../model/workflowGraphEditing';
import { createCatalogNode } from '../model/agentDraftFactory';
import { bindWorkflowStructuredJoin } from '../model/workflowResourceBinding';
import {
  buildWorkflowNodeDisplayLabels,
  workflowRuntimeEdgeKey,
  workflowNodeRuntimePresentation,
  type WorkflowEdgeRuntimeState,
  type WorkflowNodeRuntimeState,
  type WorkflowRuntimeSnapshot
} from '../model/workflowExecutionPresentation';
import { presentWorkflowIssue } from '../model/workflowIssuePresentation';
import { workflowFailureText } from '../model/workflowParseFailure';
import type { WorkflowValidationIssue } from '../model/workflowValidation';
import {
  controlInputPorts,
  controlOutputPorts,
  isStructuredJoinSourceKind,
  isWorkflowBranchPort,
  workflowAmbiguousControlTargets,
  workflowControlPortLabel,
  type WorkflowCatalogInsertionContext
} from '../model/workflowPorts';
import { nodeTitle, type WorkflowCatalogMaterialKey } from '../components/NodeCatalog';
import { FlowgramConnectionPicker } from './FlowgramConnectionPicker';
import { FlowgramMaterialPanel } from './FlowgramMaterialPanel';
import {
  FlowgramNodeResourcesContext,
  type FlowgramNodeResources
} from './FlowgramNodeConfiguration';
import { FlowgramNodeRenderContext } from './FlowgramNodeForm';
import {
  FLOWGRAM_NODE_SIZE,
  flowgramNodeRegistries,
  transformFlowgramLoopLocals
} from './flowgramNodeRegistries';
import { semanticPortID } from './flowgramPorts';
import {
  FLOWGRAM_SCHEMA_REGISTRY_META_KEY,
  flowgramSchemaRegistry,
  type FlowgramSchemaRegistry
} from './flowgramVariableSchema';
import {
  WorkflowCanvasAdapter,
  type AlignedWorkflowJSON,
  type WorkflowSemanticCommand
} from './WorkflowCanvasAdapter';
import {
  UCP_DAP_AUTHORIZATION_MATERIAL_KEY,
  applyUCPDAPAuthorizationRecipe,
  createUCPDAPAuthorizationRecipe
} from '../model/ucpDapAuthorizationRecipe';
import {
  appendAuthorizationGroup,
  authorizationGroups,
  authorizationGroupDeletionNodeIDs,
  authorizationGroupForNode,
  collapsedAuthorizationVisibleNodeIDs,
  createUCPDAPAuthorizationGroup,
  isAuthorizationGroupCollapsed,
  projectCollapsedAuthorizationGroups,
  recognizeUCPDAPAuthorizationGroup,
  restoreCollapsedAuthorizationControlEdge,
  restoreCollapsedAuthorizationProjection,
  updateAuthorizationGroupCollapse
} from '../model/ucpDapAuthorizationGroup';
import {
  createWorkflowRuntimeNodeStore,
  type WorkflowRuntimeNodeStore
} from './workflowRuntimeNodeStore';
import '@flowgram.ai/free-layout-editor/index.css';

interface WorkflowNodeRevealRequest {
  nodeId: string;
  requestKey: string;
}

interface PendingConnectionInsertion {
  sourceNodeId: string;
  sourcePort: string;
  sourceTitle: string;
  targetNodeId?: string;
  targetPort?: string;
  position: { x: number; y: number };
}

interface WorkflowCanvasSubgraphClipboard {
  subgraph: WorkflowSubgraphClipboard;
  nodeViews: EditorDocument['nodeViews'];
  expandedSourceNodeIds: ReadonlySet<string>;
  pasteSequence: number;
}

const WorkflowCanvasIssueContext = createContext<
  ReadonlyMap<string, readonly WorkflowValidationIssue[]>
>(new Map());
const EMPTY_WORKFLOW_RUNTIME_NODES = new Map<string, WorkflowNodeRuntimeState>();
const WorkflowCanvasRuntimeContext = createContext<ReadonlyMap<string, WorkflowNodeRuntimeState>>(
  EMPTY_WORKFLOW_RUNTIME_NODES
);
const EMPTY_WORKFLOW_RUNTIME_NODE_STORE = createWorkflowRuntimeNodeStore(
  EMPTY_WORKFLOW_RUNTIME_NODES
);
const WorkflowCanvasRuntimeNodeStoreContext = createContext<WorkflowRuntimeNodeStore>(
  EMPTY_WORKFLOW_RUNTIME_NODE_STORE
);
const EMPTY_WORKFLOW_RUNTIME_EDGES = new Map<string, WorkflowEdgeRuntimeState>();
const WorkflowCanvasRuntimeEdgesContext = createContext<
  ReadonlyMap<string, WorkflowEdgeRuntimeState>
>(EMPTY_WORKFLOW_RUNTIME_EDGES);
const EMPTY_NODE_ID_SET = new Set<string>();
const WorkflowCanvasAmbiguousRuntimeTargetsContext =
  createContext<ReadonlySet<string>>(EMPTY_NODE_ID_SET);
const EMPTY_CONTROL_FLOW_PRESENTATION: WorkflowControlFlowPresentation = {
  reachableNodeIds: new Set(),
  serialStepByNodeId: new Map(),
  serialNodeCount: 0
};
const WorkflowCanvasControlFlowContext = createContext<WorkflowControlFlowPresentation>(
  EMPTY_CONTROL_FLOW_PRESENTATION
);
const EMPTY_FLOWGRAM_SCHEMAS: WorkflowSpec['graph']['schemas'] = [];
const EMPTY_FLOWGRAM_NODE_RESOURCES: FlowgramNodeResources = { models: [] };
const WorkflowCanvasSchemaRegistryContext = createContext<FlowgramSchemaRegistry>(
  flowgramSchemaRegistry(EMPTY_FLOWGRAM_SCHEMAS)
);

interface WorkflowCanvasNodeActions {
  inspectorTarget?: HTMLElement | null;
  inspectorNodeId?: string;
  readOnly: boolean;
  endNodeCount: number;
  nodeLabels: ReadonlyMap<string, string>;
  onDuplicateNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onContinueFromPort?: (
    port: WorkflowPortEntity,
    pointer: { clientX: number; clientY: number },
    targetPort?: WorkflowPortEntity
  ) => void;
  onDeleteEdge?: (edge: ControlEdge) => void;
  onToggleAuthorizationGroup?: (groupId: string) => void;
  onCollapseLegacyAuthorizationGroup?: (entryNodeId: string) => void;
}

const WorkflowCanvasNodeActionsContext = createContext<WorkflowCanvasNodeActions>({
  readOnly: true,
  endNodeCount: 0,
  nodeLabels: new Map()
});
interface WorkflowCanvasAuthorizationGroupState {
  group: AuthorizationGroup;
  collapsed: boolean;
}

const WorkflowCanvasAuthorizationGroupsContext = createContext<
  ReadonlyMap<string, WorkflowCanvasAuthorizationGroupState>
>(new Map());
const WorkflowCanvasLegacyAuthorizationEntriesContext =
  createContext<ReadonlySet<string>>(EMPTY_NODE_ID_SET);

function useWorkflowRuntimeNode(nodeId: string) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const store = useContext(WorkflowCanvasRuntimeNodeStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(nodeId, listener),
    [nodeId, store]
  );
  const getSnapshot = useCallback(() => store.get(nodeId), [nodeId, store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

interface WorkflowCanvasProps {
  inspectorTarget?: HTMLElement | null;
  inspectorNodeId?: string;
  spec: WorkflowSpec;
  editor: EditorDocument;
  issues: WorkflowValidationIssue[];
  readOnly?: boolean;
  visibleNodeIds?: ReadonlySet<string>;
  /** Latest real execution observation for the exact canonical draft currently on screen. */
  runtimeSnapshot?: WorkflowRuntimeSnapshot;
  /** Reveal a node; compact surfaces open its form because canvas controls may be offscreen. */
  revealRequest?: WorkflowNodeRevealRequest;
  resources?: FlowgramNodeResources;
  /** Informational HUD rendered over the editor area, never over the material rail. */
  overlay?: ReactNode;
  /** Page-level actions rendered in the floating canvas toolbar. */
  toolbar?: ReactNode;
  commandBar?: ReactNode;
  commandPanel?: ReactNode;
  /** Reports the floating toolbar element so the page can collapse what does not fit. */
  onToolbarElement?: (element: HTMLElement | null) => void;
  /** Keep the material rail on canvas when the viewport can afford it. */
  showCatalog?: boolean;
  /** Icon launcher used when the material rail is hidden. */
  showCatalogLauncher?: boolean;
  /** Explain whether a material click appends, continues a selected path, or stays detached. */
  catalogInsertionContext?: WorkflowCatalogInsertionContext;
  securityMaterial?: WorkflowSecurityMaterial;
  currentUserId?: string;
  /** Drawer fallback used when the material rail is hidden. */
  onOpenCatalog?: () => void;
  /** Add a node using the page's current unambiguous control-flow insertion intent. */
  onAddNode: (key: WorkflowCatalogMaterialKey) => void;
  onInsertFromPort?: (
    kind: WorkflowCatalogMaterialKey,
    source: {
      sourceNodeId: string;
      sourcePort: string;
      targetNodeId?: string;
      targetPort?: string;
    }
  ) => void;
  onNodeAdded?: (nodeId: string, options?: { select?: boolean }) => void;
  onSelect: (elementIds: string[]) => void;
  onDuplicateNode?: (nodeId: string) => void;
  onDeleteNodes: (nodeIds: string[]) => void;
  onDeleteEdges: (edgeIndexes: number[]) => void;
  onViewportChange: (viewport: EditorDocument['viewport']) => void;
  onSave?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  /** Mark the page dirty before the debounced canonical document commit runs. */
  onPendingDocumentChange?: () => void;
  onAlignedDocumentChange?: (next: { spec: WorkflowSpec; editor: EditorDocument }) => void;
}

function NodeCard(props: WorkflowNodeProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { node, form, id, data, selected, expanded, toggleExpand } = useNodeRender();
  const meta = node.getNodeMeta<FlowNodeMeta>();
  const schemaRegistry = useContext(WorkflowCanvasSchemaRegistryContext);
  meta[FLOWGRAM_SCHEMA_REGISTRY_META_KEY] = schemaRegistry;
  const nodeIssues = useContext(WorkflowCanvasIssueContext).get(String(id)) ?? [];
  const runtime = useWorkflowRuntimeNode(String(id));
  const controlFlow = useContext(WorkflowCanvasControlFlowContext);
  const runtimePresentation = runtime ? workflowNodeRuntimePresentation(runtime.status) : undefined;
  const nodeActions = useContext(WorkflowCanvasNodeActionsContext);
  const authorizationGroups = useContext(WorkflowCanvasAuthorizationGroupsContext);
  const legacyAuthorizationEntries = useContext(WorkflowCanvasLegacyAuthorizationEntriesContext);
  const nodeData = data as WorkflowNodeSpec;
  const authorizationGroup = authorizationGroups.get(String(id));
  const isLegacyAuthorizationEntry = legacyAuthorizationEntries.has(String(id));
  const isBoundary = nodeData.kind === 'Start' || nodeData.kind === 'End';
  const deleteDisabled =
    nodeData.kind === 'Start' || (nodeData.kind === 'End' && nodeActions.endNodeCount <= 1);
  return (
    <FlowgramNodeRenderContext.Provider
      value={{
        id,
        displayName: nodeData.displayName,
        i18n: nodeData.i18n,
        inspectorTarget: nodeActions.inspectorNodeId === id ? nodeActions.inspectorTarget : null,
        readOnly: nodeActions.readOnly,
        selected,
        expanded,
        toggleExpand,
        inputPorts: controlInputPorts(nodeData),
        outputPorts: controlOutputPorts(nodeData),
        issueCount: nodeIssues.length,
        issueSummary: nodeIssues[0]
          ? presentWorkflowIssue(nodeIssues[0], nodeData.kind).title
          : undefined,
        issues: nodeIssues,
        runtime,
        connectionState: controlFlow.reachableNodeIds.has(String(id))
          ? 'connected'
          : 'disconnected',
        serialStep: controlFlow.serialStepByNodeId.get(String(id)),
        serialStepCount: controlFlow.serialNodeCount,
        onDuplicate:
          !nodeActions.readOnly && !isBoundary && nodeActions.onDuplicateNode
            ? () => nodeActions.onDuplicateNode?.(String(id))
            : undefined,
        onDelete:
          !nodeActions.readOnly && !deleteDisabled && nodeActions.onDeleteNode
            ? () =>
                nodeActions.onDeleteNode?.(
                  authorizationGroup ? authorizationGroup.group.entryNodeId : String(id)
                )
            : undefined,
        authorizationGroup: authorizationGroup
          ? {
              groupId: authorizationGroup.group.id,
              collapsed: authorizationGroup.collapsed,
              onToggle: () => nodeActions.onToggleAuthorizationGroup?.(authorizationGroup.group.id)
            }
          : isLegacyAuthorizationEntry
            ? {
                groupId: `legacy-authorization-group:${String(id)}`,
                collapsed: false,
                legacy: true,
                onToggle: () => nodeActions.onCollapseLegacyAuthorizationGroup?.(String(id))
              }
            : undefined
      }}
    >
      <WorkflowNodeRenderer
        className={[
          'agent-design-canvas-node',
          form?.state.invalid || nodeIssues.length > 0 ? 'has-error' : '',
          runtimePresentation ? `has-runtime-${runtimePresentation.tone.slice(3)}` : ''
        ]
          .filter(Boolean)
          .join(' ')}
        node={props.node}
        onPortClick={(port, event) => {
          if (nodeActions.readOnly || port.portType !== 'output' || typeof event === 'function') {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          nodeActions.onContinueFromPort?.(port, {
            clientX: event.clientX,
            clientY: event.clientY
          });
        }}
        style={meta.wrapperStyle}
      >
        {form?.render()}
      </WorkflowNodeRenderer>
    </FlowgramNodeRenderContext.Provider>
  );
}

function FlowgramLineAddButton({
  line,
  selected,
  hovered,
  nodeActions
}: LineRenderProps & { nodeActions: WorkflowCanvasNodeActions }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const context = useClientContext();
  const runtimeNodes = useContext(WorkflowCanvasRuntimeContext);
  const runtimeEdges = useContext(WorkflowCanvasRuntimeEdgesContext);
  const ambiguousRuntimeTargets = useContext(WorkflowCanvasAmbiguousRuntimeTargetsContext);
  const fromPort = line.fromPort;
  const toPort = line.toPort;
  const active =
    selected ||
    hovered ||
    context.selection.selection.some((entity) => String(entity.id) === String(line.id));
  if (line.disposed || !fromPort || !toPort) {
    return null;
  }
  const center = line.center;
  const sourceNodeId = String(fromPort.node.id);
  const targetNodeId = String(toPort.node.id);
  const sourceLabel = nodeActions.nodeLabels.get(sourceNodeId) ?? '步骤';
  const targetLabel = nodeActions.nodeLabels.get(targetNodeId) ?? '步骤';
  const edge = controlEdgeFromFlowgramPorts(fromPort, toPort);
  const portLabel = workflowControlPortLabel(edge.from.port);
  const showPortLabel = isWorkflowBranchPort(edge.from.port);
  const runtimeState = workflowLineRuntimeState(
    runtimeEdges.get(workflowRuntimeEdgeKey(runtimeEdgeIdentity(edge))),
    runtimeNodes.get(targetNodeId),
    ambiguousRuntimeTargets.has(targetNodeId)
  );
  const runtimeLabel = runtimeState ? workflowLineRuntimeLabel(runtimeState) : undefined;
  if (nodeActions.readOnly && !showPortLabel) return null;
  return (
    <div
      className={[
        'agent-workbench-line-actions',
        active ? 'is-active' : 'is-idle',
        showPortLabel ? 'has-label' : '',
        runtimeState ? `has-runtime-${runtimeState}` : ''
      ]
        .filter(Boolean)
        .join(' ')}
      data-edge-from-port={edge.from.port}
      data-edge-to-port={edge.to.port}
      data-edge-runtime-state={runtimeState}
      style={{
        transform: `translate(-50%, -50%) translate(${center.labelX}px, ${center.labelY}px)`
      }}
    >
      {showPortLabel ? (
        <span
          className="agent-workbench-line-port-label"
          aria-label={interfaceCopy('{{v0}}的{{v1}}分支连接到{{v2}}{{v3}}', {
            v0: sourceLabel,
            v1: portLabel,
            v2: targetLabel,
            v3: runtimeLabel ? `，${runtimeLabel}` : ''
          })}
          title={`${sourceLabel} · ${portLabel}`}
        >
          <span className="agent-workbench-line-port-dot" aria-hidden />
          <span>{portLabel}</span>
        </span>
      ) : null}
      {!nodeActions.readOnly ? (
        <ControlButton
          htmlType="button"
          className="agent-workbench-line-add-button"
          data-flowgram-line-add
          data-line-id={line.id}
          aria-label={interfaceCopy('在 {{v0}} 到 {{v1}} 的连线中添加节点', {
            v0: sourceLabel,
            v1: targetLabel
          })}
          title={interfaceCopy('在这条连线中插入节点')}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const bounds = event.currentTarget.getBoundingClientRect();
            nodeActions.onContinueFromPort?.(
              fromPort,
              {
                clientX: bounds.left + bounds.width / 2,
                clientY: bounds.top + bounds.height / 2
              },
              toPort
            );
          }}
        >
          <Plus size={14} strokeWidth={2.4} aria-hidden />
        </ControlButton>
      ) : null}
      {!nodeActions.readOnly && active && nodeActions.onDeleteEdge ? (
        <ControlButton
          htmlType="button"
          className="agent-workbench-line-delete-button"
          aria-label={interfaceCopy('断开 {{v0}} 到 {{v1}} 的连线', {
            v0: sourceNodeId,
            v1: targetNodeId
          })}
          title={interfaceCopy('断开这条连线（可撤销）')}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            nodeActions.onDeleteEdge?.(edge);
          }}
        >
          <Unlink2 size={13} strokeWidth={2.2} aria-hidden />
        </ControlButton>
      ) : null}
    </div>
  );
}

type WorkflowLineRuntimeState = 'running' | 'waiting' | 'taken' | 'skipped' | 'not-run' | 'failed';

function workflowLineRuntimeState(
  edge: WorkflowEdgeRuntimeState | undefined,
  target: WorkflowNodeRuntimeState | undefined,
  targetIsAmbiguous = false
): WorkflowLineRuntimeState | undefined {
  if (edge) {
    if (edge.status === 'skipped') return 'skipped';
    if (target?.status === 'failed') return 'failed';
    if (target?.status === 'waiting' || target?.status === 'compensating') return 'waiting';
    if (edge.status === 'active' || target?.status === 'ready' || target?.status === 'running') {
      return 'running';
    }
    return 'taken';
  }
  if (targetIsAmbiguous) return undefined;
  if (!target || target.status === 'pending' || target.status === 'unrecorded') return undefined;
  if (target.status === 'skipped') return 'skipped';
  if (target.status === 'not_run') return 'not-run';
  if (target.status === 'failed') return 'failed';
  if (target.status === 'waiting' || target.status === 'compensating') return 'waiting';
  if (target.status === 'ready' || target.status === 'running') return 'running';
  return 'taken';
}

function workflowLineRuntimeLabel(state: WorkflowLineRuntimeState) {
  switch (state) {
    case 'running':
      return '正在传递';
    case 'waiting':
      return '正在等待';
    case 'taken':
      return '已经过';
    case 'skipped':
      return '未选择';
    case 'not-run':
      return '未运行';
    case 'failed':
      return '在此处失败';
  }
}

function installFlowgramLineAddButton(
  context: FreeLayoutPluginContext,
  renderInsideLine: FC<LineRenderProps>
) {
  const linesLayer = context.playground.getLayer(WorkflowLinesLayer);
  if (!linesLayer || linesLayer.options.renderInsideLine === renderInsideLine) return;
  linesLayer.options.renderInsideLine = renderInsideLine;
  context.document.linesManager.forceUpdate();
}

function FlowgramLineLayerBridge({ renderInsideLine }: { renderInsideLine: FC<LineRenderProps> }) {
  const context = useClientContext();

  useEffect(() => {
    installFlowgramLineAddButton(context, renderInsideLine);
  }, [context, renderInsideLine]);

  return null;
}

function PortDragBridge({
  shellRef,
  readOnly
}: {
  shellRef: { current: HTMLDivElement | null };
  readOnly: boolean;
}) {
  const context = useClientContext();
  const dragService = useService(WorkflowDragService);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const startPortDrag = (event: MouseEvent) => {
      if (readOnly || event.button !== 0 || dragService.isDragging) return;
      const target = event.target instanceof Element ? event.target : null;
      const portElement = target?.closest<HTMLElement>('[data-port-entity-id]');
      const portEntityId = portElement?.dataset.portEntityId;
      if (!portElement || !portEntityId || !shell.contains(portElement)) return;
      const port = context.document.linesManager.getPortById(portEntityId);
      if (!port || port.portType !== 'output') return;
      event.stopPropagation();
      void dragService
        .startDrawingLine(port, {
          clientX: event.clientX,
          clientY: event.clientY
        })
        .catch((error: unknown) => {
          console.error('FlowGram 端口连线启动失败', error);
        });
    };
    shell.addEventListener('mousedown', startPortDrag, true);
    return () => shell.removeEventListener('mousedown', startPortDrag, true);
  }, [context, dragService, readOnly, shellRef]);

  return null;
}

function SelectionBridge({ onSelect }: { onSelect: (elementIds: string[]) => void }) {
  const context = useClientContext();

  useEffect(() => {
    const publishSelection = () => {
      // FlowGram does not always invalidate custom line content when selection is
      // changed programmatically. Keep the line-center insertion affordance in
      // sync for keyboard selection, node finder actions and test probes alike.
      context.document.linesManager.forceUpdate();
      onSelect(context.selection.selection.map((entity) => String(entity.id)).filter(Boolean));
    };
    const disposable = context.selection.onSelectionChanged(publishSelection);
    return () => disposable.dispose();
  }, [context, onSelect]);

  return null;
}

function readWorkflowCanvasViewport(context: FreeLayoutPluginContext): EditorDocument['viewport'] {
  const { scrollX, scrollY } = context.playground.config.scrollData;
  return {
    x: scrollX,
    y: scrollY,
    zoom: context.playground.config.zoom
  };
}

function sameWorkflowCanvasViewport(
  left: EditorDocument['viewport'],
  right: EditorDocument['viewport']
): boolean {
  return (
    Math.abs(left.x - right.x) < 0.01 &&
    Math.abs(left.y - right.y) < 0.01 &&
    Math.abs(left.zoom - right.zoom) < 0.001
  );
}

function ViewportChangeBridge({
  applyingRef,
  persistedViewport,
  onViewportChange
}: {
  applyingRef: RefObject<boolean>;
  persistedViewport: EditorDocument['viewport'];
  onViewportChange: (viewport: EditorDocument['viewport']) => void;
}) {
  const context = useClientContext();
  const frameRef = useRef<number | undefined>(undefined);
  const persistedViewportRef = useRef(persistedViewport);
  persistedViewportRef.current = persistedViewport;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;

  useEffect(() => {
    let disposed = false;
    const commitWhenReady = () => {
      if (disposed) return;
      if (applyingRef.current) {
        frameRef.current = window.requestAnimationFrame(commitWhenReady);
        return;
      }
      frameRef.current = undefined;
      const viewport = readWorkflowCanvasViewport(context);
      if (sameWorkflowCanvasViewport(viewport, persistedViewportRef.current)) return;
      onViewportChangeRef.current(viewport);
    };
    const scheduleCommit = () => {
      window.cancelAnimationFrame(frameRef.current ?? 0);
      frameRef.current = window.requestAnimationFrame(commitWhenReady);
    };
    const scrollDisposable = context.playground.onScroll(scheduleCommit);
    const zoomDisposable = context.playground.onZoom(scheduleCommit);
    return () => {
      disposed = true;
      scrollDisposable.dispose();
      zoomDisposable.dispose();
      window.cancelAnimationFrame(frameRef.current ?? 0);
      frameRef.current = undefined;
    };
  }, [applyingRef, context]);

  return null;
}

function CanonicalNodeShortcutBridge({
  nodeIds,
  duplicableNodeIds,
  readOnly,
  onDuplicateNode,
  onDuplicateNodes,
  onCopyNodes,
  onPasteNodes,
  onDeleteEdges,
  onDeleteNodes
}: {
  nodeIds: ReadonlySet<string>;
  duplicableNodeIds: ReadonlySet<string>;
  readOnly: boolean;
  onDuplicateNode?: (nodeId: string) => void;
  onDuplicateNodes?: (nodeIds: string[]) => void;
  onCopyNodes?: (nodeIds: string[]) => void;
  onPasteNodes?: () => void;
  onDeleteEdges?: (edges: ControlEdge[]) => void;
  onDeleteNodes: (nodeIds: string[]) => void;
}) {
  const context = useClientContext();

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const deleteRequested = event.key === 'Backspace' || event.key === 'Delete';
      const duplicateRequested =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'd';
      const copyRequested =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'c';
      const pasteRequested =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'v';
      if (
        readOnly ||
        event.repeat ||
        event.isComposing ||
        (!deleteRequested && !duplicateRequested && !copyRequested && !pasteRequested)
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.agent-workbench-design-canvas-shell')) return;
      if (
        target.closest(
          'input, textarea, select, button, [contenteditable="true"], [role="combobox"]'
        )
      ) {
        return;
      }
      if (pasteRequested) {
        if (!onPasteNodes) return;
        event.preventDefault();
        event.stopPropagation();
        onPasteNodes();
        return;
      }
      const selectedEntityIds = new Set(
        context.selection.selection.map((entity) => String(entity.id))
      );
      const selectedNodeIds = [...selectedEntityIds].filter((id) => nodeIds.has(id));
      const selectedDuplicableNodeIds = selectedNodeIds.filter((id) => duplicableNodeIds.has(id));

      if (duplicateRequested) {
        if (selectedDuplicableNodeIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (selectedDuplicableNodeIds.length === 1) {
          onDuplicateNode?.(selectedDuplicableNodeIds[0]!);
        } else {
          onDuplicateNodes?.(selectedDuplicableNodeIds);
        }
        return;
      }

      if (copyRequested) {
        if (selectedDuplicableNodeIds.length === 0 || !onCopyNodes) return;
        event.preventDefault();
        event.stopPropagation();
        onCopyNodes(selectedDuplicableNodeIds);
        return;
      }

      // Capture before FlowGram's raw delete shortcut so node removal stays in
      // the same Canonical transaction as node actions, undo and draft saving.
      const selectedEdges = context.document.linesManager
        .getAllAvailableLines()
        .flatMap((line) =>
          selectedEntityIds.has(String(line.id)) && line.fromPort && line.toPort
            ? [controlEdgeFromFlowgramPorts(line.fromPort, line.toPort)]
            : []
        );
      if (selectedNodeIds.length === 0 && (selectedEdges.length === 0 || !onDeleteEdges)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (selectedNodeIds.length > 0) {
        onDeleteNodes(selectedNodeIds);
        return;
      }
      onDeleteEdges?.(selectedEdges);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    context,
    duplicableNodeIds,
    nodeIds,
    onCopyNodes,
    onDeleteEdges,
    onDeleteNodes,
    onDuplicateNode,
    onDuplicateNodes,
    onPasteNodes,
    readOnly
  ]);

  return null;
}

function CanvasControl({
  label,
  icon,
  active,
  onClick
}: {
  label: string;
  icon: ReactNode;
  active?: boolean;
  onClick: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Tooltip title={label} placement="top">
      <span className="agent-workbench-tool-button">
        <Button
          type="text"
          color={active ? 'primary' : undefined}
          variant={active ? 'filled' : undefined}
          size="small"
          icon={icon}
          aria-label={label}
          aria-pressed={active}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onClick();
          }}
        />
      </span>
    </Tooltip>
  );
}

function CanvasToolbar({
  children,
  fullscreenTarget,
  onToolbarElement,
  onViewportChange
}: {
  children?: ReactNode;
  fullscreenTarget: RefObject<HTMLElement | null>;
  onToolbarElement?: (element: HTMLElement | null) => void;
  onViewportChange: (viewport: EditorDocument['viewport']) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const context = useClientContext();
  const tools = usePlaygroundTools({ minZoom: 0.1, maxZoom: 2 });
  const zoomPercent = Math.round(tools.zoom * 100);
  const [interactiveType, setInteractiveType] = useState(tools.interactiveType);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    setInteractiveType(tools.interactiveType);
  }, [tools.interactiveType]);

  useEffect(() => {
    const syncFullscreen = () =>
      setFullscreen(document.fullscreenElement === fullscreenTarget.current);
    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, [fullscreenTarget]);

  async function toggleFullscreen() {
    const target = fullscreenTarget.current;
    if (!target) return;
    try {
      if (document.fullscreenElement === target) {
        await document.exitFullscreen();
        return;
      }
      if (!target.requestFullscreen) {
        message.warning('当前浏览器不支持全屏编辑');
        return;
      }
      await target.requestFullscreen();
    } catch {
      message.error('无法进入全屏，请检查浏览器权限后重试');
    }
  }

  function runViewportCommand(command: () => void) {
    command();
    onViewportChange(readWorkflowCanvasViewport(context));
  }

  return (
    <FloatingControls label={interfaceCopy('画布工具栏')} ref={onToolbarElement}>
      <FloatingControlGroup>
        <CanvasControl
          label={interfaceCopy('选择节点')}
          icon={<MousePointer2 size={16} aria-hidden />}
          active={interactiveType === InteractiveType.PAD}
          onClick={() => {
            tools.setInteractiveType(InteractiveType.PAD);
            setInteractiveType(InteractiveType.PAD);
          }}
        />
        <CanvasControl
          label={interfaceCopy('拖拽画布')}
          icon={<Hand size={16} aria-hidden />}
          active={interactiveType === InteractiveType.MOUSE}
          onClick={() => {
            tools.setInteractiveType(InteractiveType.MOUSE);
            setInteractiveType(InteractiveType.MOUSE);
          }}
        />
      </FloatingControlGroup>
      <FloatingControlDivider />
      <FloatingControlGroup>
        <CanvasControl
          label={interfaceCopy('缩小画布（当前 {{v0}}%）', { v0: zoomPercent })}
          icon={<Minus size={16} aria-hidden />}
          onClick={() => runViewportCommand(() => tools.zoomout(false))}
        />
        <span className="workflow-canvas-zoom" aria-hidden>
          {zoomPercent}%
        </span>
        <CanvasControl
          label={interfaceCopy('放大画布（当前 {{v0}}%）', { v0: zoomPercent })}
          icon={<Plus size={16} aria-hidden />}
          onClick={() => runViewportCommand(() => tools.zoomin(false))}
        />
      </FloatingControlGroup>
      <FloatingControlDivider />
      <FloatingControlGroup>
        <CanvasControl
          label={interfaceCopy('适应画布内容')}
          icon={<Scan size={16} aria-hidden />}
          onClick={() =>
            runViewportCommand(() => {
              tools.fitView(false);
              context.document.linesManager.forceUpdate();
            })
          }
        />
        <CanvasControl
          label={fullscreen ? interfaceCopy('退出全屏（Esc）') : interfaceCopy('全屏编辑')}
          icon={
            fullscreen ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />
          }
          active={fullscreen}
          onClick={() => void toggleFullscreen()}
        />
      </FloatingControlGroup>
      {children ? (
        <>
          <FloatingControlDivider />
          <FloatingControlGroup>{children}</FloatingControlGroup>
        </>
      ) : null}
    </FloatingControls>
  );
}

export function WorkflowCanvas({
  inspectorTarget,
  inspectorNodeId,
  spec,
  editor,
  issues,
  readOnly = false,
  visibleNodeIds,
  runtimeSnapshot,
  revealRequest,
  resources,
  overlay,
  toolbar,
  commandBar,
  commandPanel,
  onToolbarElement,
  showCatalog = true,
  showCatalogLauncher = true,
  catalogInsertionContext,
  securityMaterial,
  currentUserId,
  onOpenCatalog,
  onAddNode,
  onInsertFromPort,
  onNodeAdded,
  onDuplicateNode,
  onDeleteNodes,
  onDeleteEdges,
  onPendingDocumentChange,
  onAlignedDocumentChange,
  onViewportChange,
  onSave,
  onUndo,
  onRedo,
  onSelect
}: WorkflowCanvasProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const keyboardHintId = useId();
  const ref = useRef<FreeLayoutPluginContext | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const applyingRef = useRef(false);
  const pendingContentChangeRef = useRef(false);
  const pendingConnectionChangeRef = useRef<'added' | 'removed' | 'changed' | undefined>(undefined);
  const saveTimerRef = useRef<number | undefined>(undefined);
  const saveCommandTimerRef = useRef<number | undefined>(undefined);
  const historyCommandTimerRef = useRef<number | undefined>(undefined);
  const applyingViewportRef = useRef(false);
  const subgraphClipboardRef = useRef<WorkflowCanvasSubgraphClipboard | undefined>(undefined);
  const lastRevealRequestKeyRef = useRef<string | undefined>(undefined);
  const initialViewportRef = useRef({ ...editor.viewport });
  const locallyCommittedDocumentRef = useRef<
    | {
        spec: WorkflowSpec;
        nodeViews: EditorDocument['nodeViews'];
      }
    | undefined
  >(undefined);
  const [catalogExpanded, setCatalogExpanded] = useState(false);
  const [pendingConnectionInsertion, setPendingConnectionInsertion] =
    useState<PendingConnectionInsertion>();
  const latestRef = useRef({
    spec,
    editor,
    issues,
    visibleNodeIds,
    runtimeSnapshot,
    onOpenCatalog,
    onPendingDocumentChange,
    onAlignedDocumentChange,
    onInsertFromPort,
    onNodeAdded,
    onDuplicateNode,
    onDeleteNodes,
    onDeleteEdges,
    onViewportChange,
    onSave,
    onUndo,
    onRedo,
    message
  });
  latestRef.current = {
    spec,
    editor,
    issues,
    visibleNodeIds,
    runtimeSnapshot,
    onOpenCatalog,
    onPendingDocumentChange,
    onAlignedDocumentChange,
    onInsertFromPort,
    onNodeAdded,
    onDuplicateNode,
    onDeleteNodes,
    onDeleteEdges,
    onViewportChange,
    onSave,
    onUndo,
    onRedo,
    message
  };
  const runtimeNodeStoreRef = useRef<WorkflowRuntimeNodeStore | undefined>(undefined);
  if (!runtimeNodeStoreRef.current) {
    runtimeNodeStoreRef.current = createWorkflowRuntimeNodeStore(
      runtimeSnapshot?.nodes ?? EMPTY_WORKFLOW_RUNTIME_NODES
    );
  }
  const runtimeNodeStore = runtimeNodeStoreRef.current;

  const canvasProjection = useMemo(() => {
    return projectWorkflowCanvasDocument(spec, editor, visibleNodeIds);
  }, [editor, spec, visibleNodeIds]);
  const baseline = useMemo(() => workflowCanvasJSON(canvasProjection), [canvasProjection]);
  const authorizationGroupStates = useMemo(
    () =>
      new Map(
        authorizationGroups(editor, spec).map((group) => [
          group.entryNodeId,
          { group, collapsed: isAuthorizationGroupCollapsed(group, editor) }
        ])
      ),
    [editor, spec]
  );
  const legacyAuthorizationEntryNodeIds = useMemo(() => {
    const result = new Set<string>();
    for (const node of spec.graph.nodes) {
      if (authorizationGroupStates.has(node.id)) continue;
      const view = editor.nodeViews.find(({ nodeId }) => nodeId === node.id);
      if (recognizeUCPDAPAuthorizationGroup(spec, node.id, view ?? { x: 0, y: 0 })) {
        result.add(node.id);
      }
    }
    return result;
  }, [authorizationGroupStates, editor.nodeViews, spec]);
  const nodeResources = useMemo<FlowgramNodeResources>(
    () => ({
      ...(resources ?? EMPTY_FLOWGRAM_NODE_RESOURCES),
      workflowOutputSchemaRef: resources?.workflowOutputSchemaRef ?? spec.interface.outputSchemaRef,
      schemas: resources?.schemas ?? spec.graph.schemas,
      nodes: resources?.nodes ?? spec.graph.nodes
    }),
    [resources, spec.graph.nodes, spec.graph.schemas, spec.interface.outputSchemaRef]
  );
  const schemaRegistry = useMemo(
    () => flowgramSchemaRegistry(nodeResources.schemas ?? EMPTY_FLOWGRAM_SCHEMAS),
    [nodeResources.schemas]
  );
  const controlFlowStructureKey = workflowControlFlowStructureKey(spec);
  const controlFlowPresentationRef = useRef<
    { key: string; value: WorkflowControlFlowPresentation } | undefined
  >(undefined);
  if (controlFlowPresentationRef.current?.key !== controlFlowStructureKey) {
    controlFlowPresentationRef.current = {
      key: controlFlowStructureKey,
      value: workflowControlFlowPresentation(spec)
    };
  }
  const controlFlowPresentation = controlFlowPresentationRef.current.value;
  const ambiguousRuntimeTargetIds = useMemo(
    () => workflowAmbiguousControlTargets(spec.graph.controlEdges),
    [spec.graph.controlEdges]
  );
  const ambiguousRuntimeTargetIdsRef = useRef(ambiguousRuntimeTargetIds);
  ambiguousRuntimeTargetIdsRef.current = ambiguousRuntimeTargetIds;
  const issuesByNodeId = useMemo(() => {
    const grouped = new Map<string, WorkflowValidationIssue[]>();
    for (const issue of issues) {
      if (!issue.nodeId) continue;
      grouped.set(issue.nodeId, [...(grouped.get(issue.nodeId) ?? []), issue]);
    }
    return grouped;
  }, [issues]);
  const visibleCanvasNodeIds = useMemo(
    () =>
      new Set(
        canvasProjection.spec.graph.nodes
          .filter(
            ({ id }) => !canvasProjection.visibleNodeIds || canvasProjection.visibleNodeIds.has(id)
          )
          .map(({ id }) => id)
      ),
    [canvasProjection]
  );
  const duplicableCanvasNodeIds = useMemo(
    () =>
      new Set(
        canvasProjection.spec.graph.nodes
          .filter(
            ({ id, kind }) =>
              kind !== 'Start' &&
              kind !== 'End' &&
              (!canvasProjection.visibleNodeIds || canvasProjection.visibleNodeIds.has(id))
          )
          .map(({ id }) => id)
      ),
    [canvasProjection]
  );
  const duplicateNodeWithinCanvasRef = useRef<(nodeId: string) => void>(() => undefined);
  duplicateNodeWithinCanvasRef.current = duplicateNodeWithinCanvas;
  const deleteEdgesWithinCanvasRef = useRef<(edges: ControlEdge[]) => void>(() => undefined);
  deleteEdgesWithinCanvasRef.current = deleteEdgesWithinCanvas;

  function openConnectionInsertion(
    fromPort: WorkflowPortEntity,
    clientX: number,
    clientY: number,
    context = ref.current,
    toPort?: WorkflowPortEntity
  ) {
    if (!context || fromPort.portType !== 'output' || context.playground.config.readonly) return;
    const sourceNodeId = String(fromPort.node.id);
    const source = latestRef.current.spec.graph.nodes.find(({ id }) => id === sourceNodeId);
    if (!source) return;
    context.selection.selection = [fromPort.node];

    if (!latestRef.current.onInsertFromPort) {
      latestRef.current.onOpenCatalog?.();
      latestRef.current.message.info('已选中上游节点，请从节点库选择下一步。');
      return;
    }
    const shell = shellRef.current;
    if (!shell) return;
    setPendingConnectionInsertion({
      sourceNodeId,
      sourcePort: semanticPortID(sourceNodeId, 'output', String(fromPort.portID), 'success'),
      sourceTitle: nodeTitle(source.kind),
      ...(toPort?.portType === 'input'
        ? {
            targetNodeId: String(toPort.node.id),
            targetPort: semanticPortID(
              String(toPort.node.id),
              'input',
              String(toPort.portID),
              'control'
            )
          }
        : {}),
      position: connectionPickerPosition(shell, clientX, clientY)
    });
  }

  function commitAuthorizationGroupEditorChange(nextEditor: EditorDocument) {
    const context = ref.current;
    const {
      spec: currentSpec,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!commit) return;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = undefined;
    pendingContentChangeRef.current = false;
    pendingConnectionChangeRef.current = undefined;
    if (context) {
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(currentSpec, nextEditor, currentVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
    }
    commitCanvasDocument(commit, { spec: currentSpec, editor: nextEditor });
  }

  function toggleAuthorizationGroup(groupId: string) {
    const group = authorizationGroups(latestRef.current.editor, latestRef.current.spec).find(
      (candidate) => candidate.id === groupId
    );
    if (!group) return;
    commitAuthorizationGroupEditorChange(
      updateAuthorizationGroupCollapse(
        latestRef.current.editor,
        group.id,
        !isAuthorizationGroupCollapsed(group, latestRef.current.editor)
      )
    );
  }

  function collapseLegacyAuthorizationGroup(entryNodeId: string) {
    const currentEditor = latestRef.current.editor;
    const view = currentEditor.nodeViews.find(({ nodeId }) => nodeId === entryNodeId);
    const group = recognizeUCPDAPAuthorizationGroup(
      latestRef.current.spec,
      entryNodeId,
      view ?? { x: 0, y: 0 }
    );
    if (!group) {
      message.warning?.('该子流程已被修改，无法收起为授权 SDK');
      return;
    }
    commitAuthorizationGroupEditorChange(appendAuthorizationGroup(currentEditor, group));
  }

  const endNodeCount = spec.graph.nodes.filter(({ kind }) => kind === 'End').length;
  const nodeLabels = useMemo(
    () => buildWorkflowNodeDisplayLabels(spec.graph.nodes),
    [spec.graph.nodes]
  );
  const nodeActions = useMemo<WorkflowCanvasNodeActions>(
    () => ({
      inspectorTarget,
      inspectorNodeId,
      readOnly,
      endNodeCount,
      nodeLabels,
      onDuplicateNode: (nodeId) => {
        const group = authorizationGroupForNode(
          latestRef.current.editor,
          latestRef.current.spec,
          nodeId
        );
        if (group) {
          duplicateAuthorizationGroup(group);
          return;
        }
        const externalAction = latestRef.current.onDuplicateNode;
        if (externalAction) {
          externalAction(nodeId);
          return;
        }
        duplicateNodeWithinCanvasRef.current(nodeId);
      },
      onDeleteNode: (nodeId) =>
        latestRef.current.onDeleteNodes(
          authorizationGroupDeletionNodeIDs(
            latestRef.current.editor,
            latestRef.current.spec,
            nodeId
          )
        ),
      onDeleteEdge: readOnly ? undefined : (edge) => deleteEdgesWithinCanvasRef.current([edge]),
      onToggleAuthorizationGroup: (groupId) => toggleAuthorizationGroup(groupId),
      onCollapseLegacyAuthorizationGroup: (entryNodeId) =>
        collapseLegacyAuthorizationGroup(entryNodeId),
      onContinueFromPort: readOnly
        ? undefined
        : (port, pointer, targetPort) =>
            openConnectionInsertion(port, pointer.clientX, pointer.clientY, ref.current, targetPort)
    }),
    [endNodeCount, readOnly, nodeLabels, inspectorTarget, inspectorNodeId]
  );
  const nodeActionsRef = useRef(nodeActions);
  nodeActionsRef.current = nodeActions;
  const lineRendererRef = useRef<FC<LineRenderProps> | undefined>(undefined);
  if (!lineRendererRef.current) {
    lineRendererRef.current = (props) => (
      <FlowgramLineAddButton {...props} nodeActions={nodeActionsRef.current} />
    );
  }
  const lineRenderer = lineRendererRef.current;
  const initialDataRef = useRef(baseline);

  function flushPendingDocumentChange(context = ref.current) {
    if (!context || !pendingContentChangeRef.current) return;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = undefined;
    pendingContentChangeRef.current = false;
    const connectionChange = pendingConnectionChangeRef.current;
    pendingConnectionChangeRef.current = undefined;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!commit) return;
    try {
      const json = context.document.toJSON() as AlignedWorkflowJSON;
      const next = alignWorkflowCanvasDocument(
        currentSpec,
        currentEditor,
        json,
        currentVisibleNodeIds
      );
      commitCanvasDocument(commit, next);
      if (connectionChange === 'added') {
        latestRef.current.message.success?.('连线已建立，执行顺序已更新。');
      } else if (connectionChange === 'removed') {
        latestRef.current.message.success?.('连线已断开，可使用撤销恢复。');
      } else if (connectionChange === 'changed') {
        latestRef.current.message.success?.('连线已调整，执行顺序已更新。');
      }
    } catch (error) {
      console.error('FlowGram → WorkflowSpec 对齐失败', error);
      const reason = workflowFailureText(error, '配置不符合工作流规则');
      latestRef.current.message.error(
        connectionChange
          ? interfaceCopy('连线未能写入工作流：{{v0}}', { v0: reason })
          : interfaceCopy('修改未能保存：{{v0}}', { v0: reason })
      );
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(currentSpec, currentEditor, currentVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
    }
  }

  function commitCanvasDocument(
    commit: NonNullable<WorkflowCanvasProps['onAlignedDocumentChange']>,
    next: { spec: WorkflowSpec; editor: EditorDocument }
  ) {
    locallyCommittedDocumentRef.current = {
      spec: next.spec,
      nodeViews: next.editor.nodeViews
    };
    commit(next);
  }

  function completeDroppedMaterial(
    materialKey: WorkflowCatalogMaterialKey,
    nodeId: string,
    position: { x: number; y: number }
  ) {
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!context || !commit) return;

    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = undefined;
    pendingContentChangeRef.current = false;
    pendingConnectionChangeRef.current = undefined;

    try {
      const kind: WorkflowNativeNodeKind =
        materialKey === UCP_DAP_AUTHORIZATION_MATERIAL_KEY ? 'PluginCall' : materialKey;
      const alignedCurrent = alignWorkflowCanvasDocument(
        currentSpec,
        currentEditor,
        context.document.toJSON() as AlignedWorkflowJSON,
        currentVisibleNodeIds
      );
      const droppedNode = alignedCurrent.spec.graph.nodes.find((node) => node.id === nodeId);
      if (!droppedNode || droppedNode.kind !== kind) {
        throw new Error('拖入的节点未能与工作流物料对齐');
      }
      const nodePositions = new Map(
        alignedCurrent.editor.nodeViews.map((view) => [
          view.nodeId,
          {
            x: view.x,
            y: view.y
          }
        ])
      );
      let joinNodeId: string | undefined;
      let insertion: SerialInsertionPlan;
      let commands: WorkflowSemanticCommand[];

      if (materialKey === UCP_DAP_AUTHORIZATION_MATERIAL_KEY) {
        if (!securityMaterial?.available) {
          throw new Error(securityMaterial?.unavailableReason || 'UCP/DAP 授权服务当前不可用');
        }
        const baseSpec: WorkflowSpec = {
          ...alignedCurrent.spec,
          graph: {
            ...alignedCurrent.spec.graph,
            nodes: alignedCurrent.spec.graph.nodes.filter(({ id }) => id !== nodeId),
            controlEdges: alignedCurrent.spec.graph.controlEdges.filter(
              (edge) => edge.from.nodeId !== nodeId && edge.to.nodeId !== nodeId
            )
          }
        };
        const recipe = createUCPDAPAuthorizationRecipe(
          baseSpec,
          {
            definitionRevisionDigest: securityMaterial.definitionRevisionDigest,
            approverUserId: currentUserId ?? ''
          },
          nodeId
        );
        insertion = planDroppedNodeInsertion(alignedCurrent.spec, recipe.nodes[0]!, {
          position,
          nodePositions,
          visibleNodeIds: currentVisibleNodeIds
        });
        const nextSpec = applyUCPDAPAuthorizationRecipe(baseSpec, recipe, insertion);
        let nextEditor: EditorDocument = {
          ...alignedCurrent.editor,
          nodeViews: alignedCurrent.editor.nodeViews.filter((view) => view.nodeId !== nodeId)
        };
        for (const [index, node] of recipe.nodes.entries()) {
          nextEditor = WorkflowCanvasAdapter.applyLayoutCommand(nextEditor, {
            type: 'insert-node',
            graph: nextSpec.graph,
            nodeId: node.id,
            anchorNodeId: index === 0 ? undefined : recipe.nodes[index - 1]?.id
          });
        }
        nextEditor = appendAuthorizationGroup(
          { ...nextEditor, selectedElementIds: [recipe.entryNodeId] },
          createUCPDAPAuthorizationGroup(recipe, position)
        );
        const nextVisibleNodeIds = currentVisibleNodeIds
          ? new Set([...currentVisibleNodeIds, ...recipe.nodes.map(({ id }) => id)])
          : undefined;
        applyingRef.current = true;
        context.operation.fromJSON(
          workflowCanvasJSON(
            projectWorkflowCanvasDocument(nextSpec, nextEditor, nextVisibleNodeIds)
          ) as Parameters<typeof context.operation.fromJSON>[0]
        );
        window.setTimeout(() => {
          applyingRef.current = false;
        }, 50);
        commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
        recipe.nodes.forEach(({ id }, index) =>
          latestRef.current.onNodeAdded?.(id, { select: index === 0 })
        );
        message.success?.('已插入完整 UCP/DAP 授权子流程，可使用一次撤销整体删除');
        return;
      }

      if (isStructuredJoinSourceKind(kind)) {
        const createdJoinNodeId = uniqueNodeID(alignedCurrent.spec, `${nodeId}-join`);
        joinNodeId = createdJoinNodeId;
        const stagedJoin = createCatalogNode('Join', createdJoinNodeId);
        const stagedSpec = bindWorkflowStructuredJoin(
          {
            ...alignedCurrent.spec,
            graph: {
              ...alignedCurrent.spec.graph,
              nodes: [...alignedCurrent.spec.graph.nodes, stagedJoin]
            }
          },
          {
            sourceNodeId: nodeId,
            joinNodeId: createdJoinNodeId
          }
        );
        const sourceNode = stagedSpec.graph.nodes.find((node) => node.id === nodeId);
        const joinNode = stagedSpec.graph.nodes.find((node) => node.id === createdJoinNodeId);
        if (!sourceNode || !joinNode) throw new Error('无法创建完整的分支结构');
        insertion = planDroppedStructuredNodeInsertion(alignedCurrent.spec, sourceNode, joinNode, {
          position,
          nodePositions,
          visibleNodeIds: currentVisibleNodeIds
        });
        commands = [
          { type: 'replace-node' as const, node: sourceNode },
          { type: 'add-node' as const, node: joinNode },
          ...(insertion.edgeIndexesToDelete.length > 0
            ? [
                {
                  type: 'delete-edges' as const,
                  edgeIndexes: insertion.edgeIndexesToDelete
                }
              ]
            : []),
          ...insertion.edgesToAdd.map((edge) => ({
            type: 'connect-port' as const,
            edge
          }))
        ];
      } else {
        insertion = planDroppedNodeInsertion(alignedCurrent.spec, droppedNode, {
          position,
          nodePositions,
          visibleNodeIds: currentVisibleNodeIds
        });
        commands = [
          ...(insertion.edgeIndexesToDelete.length > 0
            ? [
                {
                  type: 'delete-edges' as const,
                  edgeIndexes: insertion.edgeIndexesToDelete
                }
              ]
            : []),
          ...insertion.edgesToAdd.map((edge) => ({
            type: 'connect-port' as const,
            edge
          }))
        ];
      }

      const nextSpec = WorkflowCanvasAdapter.applySemanticCommands(alignedCurrent.spec, commands);
      const laidOutEditor = joinNodeId
        ? WorkflowCanvasAdapter.applyLayoutCommand(alignedCurrent.editor, {
            type: 'insert-node',
            graph: nextSpec.graph,
            nodeId: joinNodeId,
            anchorNodeId: nodeId,
            incomingNodeId: nodeId,
            outgoingNodeId: insertion.edgesToAdd.find(({ from }) => from.nodeId === joinNodeId)?.to
              .nodeId
          })
        : alignedCurrent.editor;
      const nextEditor: EditorDocument = {
        ...laidOutEditor,
        selectedElementIds: [nodeId]
      };
      const nextVisibleNodeIds = currentVisibleNodeIds
        ? new Set([...currentVisibleNodeIds, nodeId, ...(joinNodeId ? [joinNodeId] : [])])
        : undefined;

      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(nextSpec, nextEditor, nextVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      const droppedEntity = context.document.getNode(nodeId);
      context.selection.selection = droppedEntity ? [droppedEntity] : [];
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);

      commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
      latestRef.current.onNodeAdded?.(nodeId);
      if (joinNodeId) {
        latestRef.current.onNodeAdded?.(joinNodeId, { select: false });
      }
      if (insertion.mode === 'on-edge') {
        message.success?.(joinNodeId ? '分支框架已插入这条执行连线' : '节点已插入最近的执行连线');
      } else {
        message.info?.(insertion.reason ?? '节点已自由放置，拖动端口可建立执行路径。');
      }
    } catch (error) {
      console.error('FlowGram 物料拖拽对齐失败', error);
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(currentSpec, currentEditor, currentVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
      message.error?.(workflowFailureText(error, '节点未能添加到画布'));
    }
  }

  function duplicateNodeWithinCanvas(nodeId: string) {
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!context || !commit) return;

    try {
      const alignedCurrent = alignWorkflowCanvasDocument(
        currentSpec,
        currentEditor,
        context.document.toJSON() as AlignedWorkflowJSON,
        currentVisibleNodeIds
      );
      const duplicateId = uniqueCopyNodeID(alignedCurrent.spec, nodeId);
      const duplication = planNodeDuplication(alignedCurrent.spec, nodeId, duplicateId, {
        visibleNodeIds: currentVisibleNodeIds
      });
      const commands = [
        { type: 'add-node' as const, node: duplication.node },
        ...(duplication.edgeIndexesToDelete.length > 0
          ? [
              {
                type: 'delete-edges' as const,
                edgeIndexes: duplication.edgeIndexesToDelete
              }
            ]
          : []),
        ...duplication.edgesToAdd.map((edge) => ({
          type: 'connect-port' as const,
          edge
        }))
      ];
      const nextSpec = WorkflowCanvasAdapter.applySemanticCommands(alignedCurrent.spec, commands);
      const placedEditor = WorkflowCanvasAdapter.applyLayoutCommand(alignedCurrent.editor, {
        type: 'insert-node',
        graph: nextSpec.graph,
        nodeId: duplicateId,
        anchorNodeId: nodeId,
        incomingNodeId: duplication.edgesToAdd.find(({ to }) => to.nodeId === duplicateId)?.from
          .nodeId,
        outgoingNodeId: duplication.edgesToAdd.find(({ from }) => from.nodeId === duplicateId)?.to
          .nodeId
      });
      const nextEditor: EditorDocument = {
        ...placedEditor,
        selectedElementIds: [duplicateId]
      };
      const nextVisibleNodeIds = currentVisibleNodeIds
        ? new Set([...currentVisibleNodeIds, duplicateId])
        : undefined;

      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      pendingContentChangeRef.current = false;
      pendingConnectionChangeRef.current = undefined;
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(nextSpec, nextEditor, nextVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      const duplicatedNode = context.document.getNode(duplicateId);
      if (duplicatedNode) {
        duplicatedNode.renderData.expanded = true;
        context.selection.selection = [duplicatedNode];
        void context.playground.scrollToView({
          entities: [duplicatedNode],
          scrollToCenter: true,
          ...canvasScrollOptions(context.playground.config.zoom)
        });
      }
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
      commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
      latestRef.current.onNodeAdded?.(duplicateId);
      message.success(
        duplication.mode === 'unconnected'
          ? '节点副本已创建，请拖动端口完成连线'
          : '节点已复制并接入当前流程'
      );
    } catch (error) {
      applyingRef.current = false;
      message.error(workflowFailureText(error, '复制节点失败'));
    }
  }

  function duplicateAuthorizationGroup(group: AuthorizationGroup) {
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!context || !commit) return;
    try {
      const source = copyWorkflowSubgraph(currentSpec, group.nodeIds);
      const reserved = new Set(currentSpec.graph.nodes.map(({ id }) => id));
      const nodeIDs = new Map(
        source.nodes.map(({ id }) => [id, uniqueCopyNodeIDFromSet(reserved, id)])
      );
      const paste = planWorkflowSubgraphPaste(currentSpec, source, nodeIDs);
      const nextSpec = WorkflowCanvasAdapter.applySemanticCommands(currentSpec, [
        ...paste.nodes.map((node) => ({ type: 'add-node' as const, node })),
        ...paste.edges.map((edge) => ({ type: 'connect-port' as const, edge }))
      ]);
      const sourceViews = new Map(currentEditor.nodeViews.map((view) => [view.nodeId, view]));
      const nextNodeViews = [
        ...currentEditor.nodeViews,
        ...group.nodeIds.flatMap((sourceID) => {
          const targetID = nodeIDs.get(sourceID);
          const sourceView = sourceViews.get(sourceID);
          return targetID && sourceView
            ? [{ ...sourceView, nodeId: targetID, x: sourceView.x + 48, y: sourceView.y + 48 }]
            : [];
        })
      ];
      const duplicateEntryNodeID = nodeIDs.get(group.entryNodeId)!;
      const duplicateExitNodeID = nodeIDs.get(group.exitNodeId)!;
      const duplicateGroup: AuthorizationGroup = {
        ...group,
        id: `authorization-group:${duplicateEntryNodeID}`,
        nodeIds: group.nodeIds.map((sourceID) => nodeIDs.get(sourceID)!),
        entryNodeId: duplicateEntryNodeID,
        exitNodeId: duplicateExitNodeID,
        x: group.x + 48,
        y: group.y + 48
      };
      const nextEditor = appendAuthorizationGroup(
        { ...currentEditor, nodeViews: nextNodeViews, selectedElementIds: [duplicateEntryNodeID] },
        duplicateGroup
      );
      const projection = projectWorkflowCanvasDocument(
        nextSpec,
        nextEditor,
        latestRef.current.visibleNodeIds
      );
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(projection) as Parameters<typeof context.operation.fromJSON>[0]
      );
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
      commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
      message.success?.('授权 SDK 子流程已整体复制。');
    } catch (error) {
      applyingRef.current = false;
      message.error?.(workflowFailureText(error, '复制授权 SDK 失败'));
    }
  }

  function deleteEdgesWithinCanvas(edges: readonly ControlEdge[]) {
    if (edges.length === 0) return;
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;

    if (!context || !commit) {
      const canonicalEdges = edges.map((edge) =>
        restoreCollapsedAuthorizationControlEdge(currentSpec, currentEditor, edge)
      );
      const edgeIndexes = currentSpec.graph.controlEdges.flatMap((candidate, index) =>
        canonicalEdges.some((edge) => sameControlEdge(candidate, edge)) ? [index] : []
      );
      if (edgeIndexes.length === 0) {
        message.warning?.('所选连线已经不存在。');
        return;
      }
      latestRef.current.onDeleteEdges(edgeIndexes);
      message.success?.(edgeIndexes.length === 1 ? '连线已断开，可使用撤销恢复' : '所选连线已断开');
      return;
    }

    try {
      const alignedCurrent = alignWorkflowCanvasDocument(
        currentSpec,
        currentEditor,
        context.document.toJSON() as AlignedWorkflowJSON,
        currentVisibleNodeIds
      );
      const canonicalEdges = edges.map((edge) =>
        restoreCollapsedAuthorizationControlEdge(currentSpec, currentEditor, edge)
      );
      const edgeIndexes = alignedCurrent.spec.graph.controlEdges.flatMap((candidate, index) =>
        canonicalEdges.some((edge) => sameControlEdge(candidate, edge)) ? [index] : []
      );
      if (edgeIndexes.length === 0) {
        message.warning?.('所选连线已经不存在。');
        return;
      }
      const nextSpec = WorkflowCanvasAdapter.applySemanticCommands(alignedCurrent.spec, [
        { type: 'delete-edges', edgeIndexes }
      ]);
      const nextEditor: EditorDocument = {
        ...alignedCurrent.editor,
        selectedElementIds: []
      };

      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      pendingContentChangeRef.current = false;
      pendingConnectionChangeRef.current = undefined;
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(nextSpec, nextEditor, currentVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );
      context.selection.selection = [];
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
      commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
      message.success?.(edgeIndexes.length === 1 ? '连线已断开，可使用撤销恢复' : '所选连线已断开');
    } catch (error) {
      applyingRef.current = false;
      message.error?.(workflowFailureText(error, '断开连线失败'));
    }
  }

  function captureSubgraphClipboard(nodeIds: readonly string[]): WorkflowCanvasSubgraphClipboard {
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds
    } = latestRef.current;
    if (!context) throw new Error('画布尚未准备好。');

    const alignedCurrent = alignWorkflowCanvasDocument(
      currentSpec,
      currentEditor,
      context.document.toJSON() as AlignedWorkflowJSON,
      currentVisibleNodeIds
    );
    const requested = new Set(nodeIds);
    const selectedNodeIds = alignedCurrent.spec.graph.nodes
      .filter(
        ({ id, kind }) =>
          requested.has(id) &&
          kind !== 'Start' &&
          kind !== 'End' &&
          (!currentVisibleNodeIds || currentVisibleNodeIds.has(id))
      )
      .map(({ id }) => id);
    if (selectedNodeIds.length === 0) {
      throw new Error('请先选择要复制的业务节点。');
    }
    if (selectedNodeIds.length !== requested.size) {
      throw new Error('开始和结束节点不能复制。');
    }

    const selected = new Set(selectedNodeIds);
    return {
      subgraph: copyWorkflowSubgraph(alignedCurrent.spec, selectedNodeIds),
      nodeViews: structuredClone(
        alignedCurrent.editor.nodeViews.filter(({ nodeId }) => selected.has(nodeId))
      ),
      expandedSourceNodeIds: new Set(
        selectedNodeIds.filter(
          (nodeId) => context.document.getNode(nodeId)?.renderData.expanded === true
        )
      ),
      pasteSequence: 0
    };
  }

  function copySubgraphWithinCanvas(nodeIds: string[]) {
    try {
      const clipboard = captureSubgraphClipboard(nodeIds);
      subgraphClipboardRef.current = clipboard;
      const nodeCount = clipboard.subgraph.nodes.length;
      const edgeCount = clipboard.subgraph.edges.length;
      message.success(
        edgeCount > 0
          ? `已复制 ${nodeCount} 个节点和 ${edgeCount} 条组内连线`
          : `已复制 ${nodeCount} 个节点`
      );
    } catch (error) {
      message.error(workflowFailureText(error, '复制节点失败'));
    }
  }

  function duplicateSubgraphWithinCanvas(nodeIds: string[]) {
    try {
      pasteSubgraphWithinCanvas(captureSubgraphClipboard(nodeIds));
    } catch (error) {
      message.error(workflowFailureText(error, '复制节点组失败'));
    }
  }

  function pasteSubgraphWithinCanvas(suppliedClipboard = subgraphClipboardRef.current) {
    const context = ref.current;
    const {
      spec: currentSpec,
      editor: currentEditor,
      visibleNodeIds: currentVisibleNodeIds,
      onAlignedDocumentChange: commit
    } = latestRef.current;
    if (!suppliedClipboard) {
      message.info('还没有复制可粘贴的节点。');
      return;
    }
    if (!context || !commit) return;

    try {
      const alignedCurrent = alignWorkflowCanvasDocument(
        currentSpec,
        currentEditor,
        context.document.toJSON() as AlignedWorkflowJSON,
        currentVisibleNodeIds
      );
      const reservedNodeIds = new Set(alignedCurrent.spec.graph.nodes.map(({ id }) => id));
      const duplicateNodeIds = new Map(
        suppliedClipboard.subgraph.nodes.map(({ id }) => [
          id,
          uniqueCopyNodeIDFromSet(reservedNodeIds, id)
        ])
      );
      const pastePlan = planWorkflowSubgraphPaste(
        alignedCurrent.spec,
        suppliedClipboard.subgraph,
        duplicateNodeIds
      );
      const nextSpec = WorkflowCanvasAdapter.applySemanticCommands(alignedCurrent.spec, [
        ...pastePlan.nodes.map((node) => ({ type: 'add-node' as const, node })),
        ...pastePlan.edges.map((edge) => ({ type: 'connect-port' as const, edge }))
      ]);
      const pastedNodeViews = createPastedSubgraphNodeViews(
        suppliedClipboard,
        duplicateNodeIds,
        alignedCurrent.editor.nodeViews
      );
      const pastedNodeIds = pastePlan.nodes.map(({ id }) => id);
      const nextEditor: EditorDocument = {
        ...alignedCurrent.editor,
        nodeViews: [...alignedCurrent.editor.nodeViews, ...pastedNodeViews],
        selectedElementIds: pastedNodeIds
      };
      const nextVisibleNodeIds = currentVisibleNodeIds
        ? new Set([...currentVisibleNodeIds, ...pastedNodeIds])
        : undefined;

      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      pendingContentChangeRef.current = false;
      pendingConnectionChangeRef.current = undefined;
      applyingRef.current = true;
      context.operation.fromJSON(
        workflowCanvasJSON(
          projectWorkflowCanvasDocument(nextSpec, nextEditor, nextVisibleNodeIds)
        ) as Parameters<typeof context.operation.fromJSON>[0]
      );

      const sourceIdByDuplicateId = new Map(
        [...duplicateNodeIds].map(([sourceId, duplicateId]) => [duplicateId, sourceId])
      );
      const pastedEntities = pastedNodeIds.flatMap((nodeId) => {
        const entity = context.document.getNode(nodeId);
        if (!entity) return [];
        const sourceId = sourceIdByDuplicateId.get(nodeId);
        entity.renderData.expanded = Boolean(
          sourceId && suppliedClipboard.expandedSourceNodeIds.has(sourceId)
        );
        return [entity];
      });
      if (pastedEntities.length > 0) {
        context.selection.selection = pastedEntities;
        void context.playground.scrollToView({
          entities: pastedEntities,
          scrollToCenter: true,
          ...canvasScrollOptions(context.playground.config.zoom)
        });
      }
      window.setTimeout(() => {
        applyingRef.current = false;
      }, 50);
      commitCanvasDocument(commit, { spec: nextSpec, editor: nextEditor });
      pastedNodeIds.forEach((nodeId, index) => {
        latestRef.current.onNodeAdded?.(nodeId, { select: index === 0 });
      });
      suppliedClipboard.pasteSequence += 1;
      message.success(
        pastedNodeIds.length === 1
          ? '节点副本已粘贴，请连接到流程'
          : `已粘贴 ${pastedNodeIds.length} 个节点，${pastePlan.edges.length} 条组内连线已保留；请连接入口和出口`
      );
    } catch (error) {
      applyingRef.current = false;
      message.error(workflowFailureText(error, '粘贴节点失败'));
    }
  }

  function restoreCanvasViewport(
    context: FreeLayoutPluginContext,
    viewport: EditorDocument['viewport']
  ) {
    if (sameWorkflowCanvasViewport(readWorkflowCanvasViewport(context), viewport)) return;
    applyingViewportRef.current = true;
    void context.playground.config
      .scroll(
        {
          scrollX: viewport.x,
          scrollY: viewport.y,
          zoom: viewport.zoom
        },
        false,
        0
      )
      .finally(() => {
        window.requestAnimationFrame(() => {
          applyingViewportRef.current = false;
        });
      });
  }

  function handleCanvasCommandShortcut(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (readOnly || event.repeat || !(event.metaKey || event.ctrlKey) || event.altKey) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === 's' && !event.shiftKey) {
      const action = latestRef.current.onSave;
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      const hadPendingChange = pendingContentChangeRef.current;
      flushPendingDocumentChange();
      if (!hadPendingChange) {
        action();
        return;
      }

      window.clearTimeout(saveCommandTimerRef.current);
      saveCommandTimerRef.current = window.setTimeout(() => {
        saveCommandTimerRef.current = undefined;
        latestRef.current.onSave?.();
      }, 0);
      return;
    }
    if (key !== 'z') return;
    const target = event.target as HTMLElement;
    if (
      target.closest(
        'input, textarea, select, button, a, [contenteditable="true"], [role="combobox"]'
      )
    ) {
      return;
    }
    const redo = event.shiftKey;
    const action = redo ? latestRef.current.onRedo : latestRef.current.onUndo;
    if (!action) return;

    event.preventDefault();
    event.stopPropagation();
    const hadPendingChange = pendingContentChangeRef.current;
    flushPendingDocumentChange();
    if (!hadPendingChange) {
      action();
      return;
    }

    window.clearTimeout(historyCommandTimerRef.current);
    historyCommandTimerRef.current = window.setTimeout(() => {
      historyCommandTimerRef.current = undefined;
      const latestAction = redo ? latestRef.current.onRedo : latestRef.current.onUndo;
      latestAction?.();
    }, 0);
  }

  /**
   * Keep FreeLayout props identity stable. Unstable callbacks from the parent
   * previously rebuilt editorProps every render and crashed the page boundary.
   * `readonly` is applied live via playground.config — do not freeze it here.
   */
  const editorProps = useMemo<FreeLayoutProps>(
    () => ({
      background: {
        gridSize: 24,
        dotSize: 1,
        dotColor: 'none',
        dotFillColor: 'var(--keeco-color-text-tertiary)',
        dotOpacity: 0.34
      },
      readonly: false,
      initialData: initialDataRef.current as FreeLayoutProps['initialData'],
      nodeRegistries: flowgramNodeRegistries,
      fromNodeJSON(_node, json) {
        return json;
      },
      toNodeJSON(_node, json) {
        return json;
      },
      materials: {
        renderDefaultNode: (props) => <NodeCard {...props} />
      },
      nodeEngine: { enable: true },
      variableEngine: {
        enable: true,
        chainConfig: { transformDeps: transformFlowgramLoopLocals }
      },
      allNodesDefaultExpanded: false,
      twoWayConnection: false,
      lineColor: {
        hidden: 'transparent',
        default: 'var(--ant-color-primary)',
        drawing: 'var(--ant-color-primary)',
        hovered: 'var(--ant-color-primary-hover)',
        selected: 'var(--ant-color-primary)',
        error: 'var(--ant-color-error)',
        flowing: 'var(--ant-color-primary)'
      },
      history: { enable: true, enableChangeNode: true, disableShortcuts: true },
      setLineClassName(_ctx, line) {
        const { from, to, fromPort, toPort } = line.info;
        if (!from || !to || fromPort === undefined || toPort === undefined) return undefined;
        const edge = restoreCollapsedAuthorizationControlEdge(
          latestRef.current.spec,
          latestRef.current.editor,
          controlEdgeFromLineInfo({ from, to, fromPort, toPort })
        );
        const target = edge.to.nodeId;
        const snapshot = latestRef.current.runtimeSnapshot;
        return workflowRuntimeLineClassName(
          workflowLineRuntimeState(
            snapshot?.edges?.get(workflowRuntimeEdgeKey(runtimeEdgeIdentity(edge))),
            snapshot?.nodes.get(target),
            ambiguousRuntimeTargetIdsRef.current.has(target)
          )
        );
      },
      isFlowingLine(_ctx, line) {
        const { from, to, fromPort, toPort } = line.info;
        if (!from || !to || fromPort === undefined || toPort === undefined) return false;
        const edge = restoreCollapsedAuthorizationControlEdge(
          latestRef.current.spec,
          latestRef.current.editor,
          controlEdgeFromLineInfo({ from, to, fromPort, toPort })
        );
        const target = edge.to.nodeId;
        const snapshot = latestRef.current.runtimeSnapshot;
        return (
          workflowLineRuntimeState(
            snapshot?.edges?.get(workflowRuntimeEdgeKey(runtimeEdgeIdentity(edge))),
            snapshot?.nodes.get(target),
            ambiguousRuntimeTargetIdsRef.current.has(target)
          ) === 'running'
        );
      },
      isErrorLine(_ctx, fromPort, toPort) {
        if (!toPort) return false;
        const candidate = restoreCollapsedAuthorizationControlEdge(
          latestRef.current.spec,
          latestRef.current.editor,
          controlEdgeFromFlowgramPorts(fromPort, toPort)
        );
        const matchingIndexes = latestRef.current.spec.graph.controlEdges.flatMap((edge, index) =>
          sameControlEdge(edge, candidate) ? [index] : []
        );
        return latestRef.current.issues.some(
          ({ edgeIndex, severity }) =>
            severity === 'error' && edgeIndex !== undefined && matchingIndexes.includes(edgeIndex)
        );
      },
      isErrorPort(_ctx, port) {
        const nodeId = String(port.node.id);
        const direction = port.portType;
        const semanticPort = semanticPortID(
          nodeId,
          direction,
          String(port.portID),
          direction === 'input' ? 'control' : 'success'
        );
        return latestRef.current.issues.some(
          ({ code, nodeId: issueNodeId, path, severity }) =>
            severity === 'error' &&
            code === 'incomplete_control_flow' &&
            issueNodeId === nodeId &&
            path.endsWith(`.${semanticPort}`)
        );
      },
      canAddLine(_ctx, fromPort, toPort, lines, silent = false) {
        const directionIssue =
          fromPort.portType !== 'output' || toPort.portType !== 'input'
            ? '请从节点出口连接到另一个节点的入口。'
            : undefined;
        const edge = controlEdgeFromFlowgramPorts(fromPort, toPort);
        const issue =
          directionIssue ??
          controlConnectionIssue(edge, controlEdgesFromFlowgramLines(lines.getAllAvailableLines()));
        if (issue && !silent) latestRef.current.message.warning(issue);
        return !issue;
      },
      canResetLine(_ctx, oldLine, newLineInfo, lines) {
        const edge = controlEdgeFromLineInfo(newLineInfo);
        const existing = controlEdgesFromFlowgramLines(
          lines.getAllAvailableLines().filter((line) => line !== oldLine)
        );
        const issue = controlConnectionIssue(edge, existing);
        if (issue) latestRef.current.message.warning(issue);
        return !issue;
      },
      async onDragLineEnd(ctx, { fromPort, toPort, originLine, event }) {
        if (toPort) {
          setPendingConnectionInsertion(undefined);
          return;
        }
        if (
          originLine ||
          !fromPort ||
          fromPort.portType !== 'output' ||
          ctx.playground.config.readonly
        ) {
          return;
        }

        openConnectionInsertion(fromPort, event.clientX, event.clientY, ctx);
      },
      canDeleteNode(_ctx, node, silent = false) {
        const kind = latestRef.current.spec.graph.nodes.find(
          ({ id }) => id === String(node.id)
        )?.kind;
        const endNodeCount = latestRef.current.spec.graph.nodes.filter(
          ({ kind }) => kind === 'End'
        ).length;
        const protectedBoundary = kind === 'Start' || (kind === 'End' && endNodeCount <= 1);
        if (protectedBoundary && !silent) {
          latestRef.current.message.warning(
            kind === 'Start' ? '开始节点不能删除。' : '至少需要保留一个结束节点。'
          );
        }
        return !protectedBoundary;
      },
      onContentChange(ctx, event) {
        if (applyingRef.current) return;
        if (!pendingContentChangeRef.current) {
          latestRef.current.onPendingDocumentChange?.();
        }
        pendingContentChangeRef.current = true;
        const connectionChange =
          event.type === WorkflowContentChangeType.ADD_LINE
            ? 'added'
            : event.type === WorkflowContentChangeType.DELETE_LINE
              ? 'removed'
              : event.type === WorkflowContentChangeType.LINE_DATA_CHANGE
                ? 'changed'
                : undefined;
        if (connectionChange) pendingConnectionChangeRef.current = connectionChange;
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(
          () => {
            flushPendingDocumentChange(ctx);
          },
          connectionChange ? 0 : 400
        );
      },
      onAllLayersRendered(ctx) {
        installFlowgramLineAddButton(ctx, lineRenderer);
        restoreCanvasViewport(ctx, initialViewportRef.current);
      }
    }),
    []
  );

  useEffect(() => {
    const ctx = ref.current;
    if (!ctx) return;
    const localDocument = locallyCommittedDocumentRef.current;
    const requiresReload =
      localDocument?.spec !== spec || localDocument.nodeViews !== editor.nodeViews;
    let timer: number | undefined;
    try {
      if (requiresReload) {
        applyingRef.current = true;
        pendingContentChangeRef.current = false;
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = undefined;
        ctx.operation.fromJSON(baseline as Parameters<typeof ctx.operation.fromJSON>[0]);
        timer = window.setTimeout(() => {
          applyingRef.current = false;
        }, 50);
      }
      ctx.playground.config.readonly = readOnly;
    } catch (error) {
      applyingRef.current = false;
      console.error('FlowGram fromJSON 失败', error);
    }
    return () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        applyingRef.current = false;
      }
      window.clearTimeout(saveTimerRef.current);
    };
  }, [baseline, editor.nodeViews, readOnly, spec]);

  useEffect(() => {
    const context = ref.current;
    if (!context) return;
    restoreCanvasViewport(context, editor.viewport);
  }, [editor.viewport.x, editor.viewport.y, editor.viewport.zoom]);

  useEffect(() => {
    ref.current?.document.linesManager.forceUpdate();
  }, [runtimeSnapshot]);

  useEffect(() => {
    runtimeNodeStore.replace(runtimeSnapshot?.nodes ?? EMPTY_WORKFLOW_RUNTIME_NODES);
  }, [runtimeNodeStore, runtimeSnapshot?.nodes]);

  useEffect(
    () => () => {
      window.clearTimeout(saveCommandTimerRef.current);
      window.clearTimeout(historyCommandTimerRef.current);
    },
    []
  );

  const pendingRevealRequest = revealRequest;
  useEffect(() => {
    const ctx = ref.current;
    if (
      !ctx ||
      !pendingRevealRequest ||
      lastRevealRequestKeyRef.current === pendingRevealRequest.requestKey
    ) {
      return;
    }
    let revealFrame: number | undefined;
    const timer = window.setTimeout(() => {
      const node = ctx.document.getNode(pendingRevealRequest.nodeId);
      if (!node) return;
      lastRevealRequestKeyRef.current = pendingRevealRequest.requestKey;
      revealFrame = window.requestAnimationFrame(() => {
        ctx.selection.selection = [node];
        shellRef.current?.focus({ preventScroll: true });
        void ctx.playground.scrollToView({
          entities: [node],
          scrollToCenter: true,
          ...canvasScrollOptions(ctx.playground.config.zoom)
        });
        if (prefersCompactFormSurface()) {
          for (const entry of latestRef.current.spec.graph.nodes) {
            const other = ctx.document.getNode(entry.id);
            if (other && other !== node) other.renderData.expanded = false;
          }
          node.renderData.expanded = true;
        }
      });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      if (revealFrame !== undefined) window.cancelAnimationFrame(revealFrame);
    };
  }, [baseline, pendingRevealRequest]);

  return (
    <div
      className="agent-workbench-canvas agent-workbench-design-canvas"
      aria-label={interfaceCopy('工作流编辑画布')}
    >
      <JsonSchemaTypePresetProvider types={[]}>
        <WorkflowCanvasIssueContext.Provider value={issuesByNodeId}>
          <WorkflowCanvasControlFlowContext.Provider value={controlFlowPresentation}>
            <WorkflowCanvasRuntimeNodeStoreContext.Provider value={runtimeNodeStore}>
              <WorkflowCanvasRuntimeContext.Provider
                value={runtimeSnapshot?.nodes ?? EMPTY_WORKFLOW_RUNTIME_NODES}
              >
                <WorkflowCanvasRuntimeEdgesContext.Provider
                  value={runtimeSnapshot?.edges ?? EMPTY_WORKFLOW_RUNTIME_EDGES}
                >
                  <WorkflowCanvasAmbiguousRuntimeTargetsContext.Provider
                    value={ambiguousRuntimeTargetIds}
                  >
                    <WorkflowCanvasSchemaRegistryContext.Provider value={schemaRegistry}>
                      <FlowgramNodeResourcesContext.Provider value={nodeResources}>
                        <WorkflowCanvasNodeActionsContext.Provider value={nodeActions}>
                          <WorkflowCanvasAuthorizationGroupsContext.Provider
                            value={authorizationGroupStates}
                          >
                            <WorkflowCanvasLegacyAuthorizationEntriesContext.Provider
                              value={legacyAuthorizationEntryNodeIds}
                            >
                              <FreeLayoutEditorProvider ref={ref} {...editorProps}>
                                <div className="workflow-console-canvas-frame">
                                  {commandBar ? (
                                    <div className="workflow-canvas-command-stack">
                                      <div
                                        className="workflow-console-canvas-commands"
                                        role="group"
                                        aria-label={interfaceCopy('编辑')}
                                      >
                                        {commandBar}
                                      </div>
                                      {commandPanel}
                                    </div>
                                  ) : null}
                                  <div
                                    ref={shellRef}
                                    className={[
                                      'agent-workbench-design-canvas-shell',
                                      showCatalog
                                        ? 'agent-workbench-design-canvas-shell--with-catalog'
                                        : '',
                                      showCatalog && catalogExpanded
                                        ? 'agent-workbench-design-canvas-shell--catalog-expanded'
                                        : ''
                                    ]
                                      .filter(Boolean)
                                      .join(' ')}
                                    tabIndex={0}
                                    aria-label={interfaceCopy('工作流画布操作区')}
                                    aria-describedby={keyboardHintId}
                                    onKeyDown={handleCanvasCommandShortcut}
                                    onPointerDownCapture={(event) => {
                                      const target = event.target as HTMLElement;
                                      if (
                                        pendingConnectionInsertion &&
                                        !target.closest('[data-flowgram-connection-picker]')
                                      ) {
                                        setPendingConnectionInsertion(undefined);
                                      }
                                      if (
                                        !target.closest(
                                          'input, textarea, select, button, a, [contenteditable="true"], [role="combobox"], [data-flowgram-node-interactive]'
                                        )
                                      ) {
                                        event.currentTarget.focus({ preventScroll: true });
                                      }
                                      if (target.closest('[data-flowgram-node-interactive]'))
                                        return;
                                      flushPendingDocumentChange();
                                    }}
                                    onBlurCapture={(event) => {
                                      const source = (event.target as HTMLElement).closest(
                                        '[data-flowgram-node-interactive]'
                                      );
                                      if (!source) return;
                                      const destination = event.relatedTarget as Node | null;
                                      if (destination && source.contains(destination)) return;
                                      flushPendingDocumentChange();
                                    }}
                                  >
                                    <span id={keyboardHintId} className="agent-workbench-sr-only">
                                      {interfaceCopy(
                                        '可使用节点定位选择步骤；选中后支持删除、复制、粘贴、创建副本、撤销和重做快捷键。'
                                      )}
                                    </span>
                                    {showCatalog ? (
                                      <FlowgramMaterialPanel
                                        disabled={readOnly}
                                        expanded={catalogExpanded}
                                        insertionContext={catalogInsertionContext}
                                        securityMaterial={securityMaterial}
                                        onExpandedChange={setCatalogExpanded}
                                        onAdded={completeDroppedMaterial}
                                        onAdd={onAddNode}
                                      />
                                    ) : null}
                                    {/*
                FlowGram's .gedit-playground is position:absolute;z-index:10.
                It must be contained inside this relative host or it covers the rails.
              */}
                                    <div className="agent-workbench-design-canvas-editor-host">
                                      <EditorRenderer className="agent-workbench-design-canvas-editor" />
                                      {overlay}
                                    </div>
                                    {pendingConnectionInsertion ? (
                                      <FlowgramConnectionPicker
                                        securityMaterial={securityMaterial}
                                        sourceTitle={pendingConnectionInsertion.sourceTitle}
                                        sourcePort={pendingConnectionInsertion.sourcePort}
                                        hasDownstream={Boolean(
                                          pendingConnectionInsertion.targetNodeId &&
                                          pendingConnectionInsertion.targetPort
                                        )}
                                        position={pendingConnectionInsertion.position}
                                        onClose={() => setPendingConnectionInsertion(undefined)}
                                        onSelect={(kind) => {
                                          const source = pendingConnectionInsertion;
                                          setPendingConnectionInsertion(undefined);
                                          onInsertFromPort?.(kind, {
                                            sourceNodeId: source.sourceNodeId,
                                            sourcePort: source.sourcePort,
                                            ...(source.targetNodeId && source.targetPort
                                              ? {
                                                  targetNodeId: source.targetNodeId,
                                                  targetPort: source.targetPort
                                                }
                                              : {})
                                          });
                                        }}
                                      />
                                    ) : null}
                                    {!showCatalog && showCatalogLauncher && onOpenCatalog ? (
                                      <FloatingControls
                                        label={interfaceCopy('节点库入口')}
                                        placement="start"
                                        surface={false}
                                      >
                                        <Tooltip
                                          title={interfaceCopy('打开节点库')}
                                          placement="right"
                                        >
                                          <Button
                                            type="default"
                                            size="small"
                                            icon={<PanelLeftOpen size={16} aria-hidden />}
                                            aria-label={interfaceCopy('打开节点库')}
                                            onClick={onOpenCatalog}
                                          />
                                        </Tooltip>
                                      </FloatingControls>
                                    ) : null}
                                    <FlowgramLineLayerBridge renderInsideLine={lineRenderer} />
                                    <PortDragBridge shellRef={shellRef} readOnly={readOnly} />
                                    <SelectionBridge onSelect={onSelect} />
                                    <ViewportChangeBridge
                                      applyingRef={applyingViewportRef}
                                      persistedViewport={editor.viewport}
                                      onViewportChange={onViewportChange}
                                    />
                                    <CanonicalNodeShortcutBridge
                                      nodeIds={visibleCanvasNodeIds}
                                      duplicableNodeIds={duplicableCanvasNodeIds}
                                      readOnly={readOnly}
                                      onDuplicateNode={nodeActions.onDuplicateNode}
                                      onDuplicateNodes={duplicateSubgraphWithinCanvas}
                                      onCopyNodes={copySubgraphWithinCanvas}
                                      onPasteNodes={pasteSubgraphWithinCanvas}
                                      onDeleteEdges={deleteEdgesWithinCanvas}
                                      onDeleteNodes={onDeleteNodes}
                                    />
                                    <CanvasToolbar
                                      fullscreenTarget={shellRef}
                                      onToolbarElement={onToolbarElement}
                                      onViewportChange={onViewportChange}
                                    >
                                      {toolbar}
                                    </CanvasToolbar>
                                  </div>
                                </div>
                              </FreeLayoutEditorProvider>
                            </WorkflowCanvasLegacyAuthorizationEntriesContext.Provider>
                          </WorkflowCanvasAuthorizationGroupsContext.Provider>
                        </WorkflowCanvasNodeActionsContext.Provider>
                      </FlowgramNodeResourcesContext.Provider>
                    </WorkflowCanvasSchemaRegistryContext.Provider>
                  </WorkflowCanvasAmbiguousRuntimeTargetsContext.Provider>
                </WorkflowCanvasRuntimeEdgesContext.Provider>
              </WorkflowCanvasRuntimeContext.Provider>
            </WorkflowCanvasRuntimeNodeStoreContext.Provider>
          </WorkflowCanvasControlFlowContext.Provider>
        </WorkflowCanvasIssueContext.Provider>
      </JsonSchemaTypePresetProvider>
    </div>
  );
}

interface FlowgramPortLike {
  node: { id: string | number };
  portID: string | number;
}

interface FlowgramLineLike {
  fromPort?: FlowgramPortLike;
  toPort?: FlowgramPortLike;
}

function controlEdgeFromFlowgramPorts(
  fromPort: FlowgramPortLike,
  toPort: FlowgramPortLike
): ControlEdge {
  const fromNodeId = String(fromPort.node.id);
  const toNodeId = String(toPort.node.id);
  return {
    from: {
      nodeId: fromNodeId,
      port: semanticPortID(fromNodeId, 'output', String(fromPort.portID), 'success')
    },
    to: {
      nodeId: toNodeId,
      port: semanticPortID(toNodeId, 'input', String(toPort.portID), 'control')
    }
  };
}

function controlEdgeFromLineInfo(line: {
  from: string;
  to: string;
  fromPort: string | number;
  toPort: string | number;
}): ControlEdge {
  return {
    from: {
      nodeId: line.from,
      port: semanticPortID(line.from, 'output', String(line.fromPort), 'success')
    },
    to: {
      nodeId: line.to,
      port: semanticPortID(line.to, 'input', String(line.toPort), 'control')
    }
  };
}

function controlEdgesFromFlowgramLines(lines: readonly FlowgramLineLike[]) {
  return lines.flatMap((line) =>
    line.fromPort && line.toPort ? [controlEdgeFromFlowgramPorts(line.fromPort, line.toPort)] : []
  );
}

function sameControlEdge(left: ControlEdge, right: ControlEdge) {
  return (
    left.from.nodeId === right.from.nodeId &&
    left.from.port === right.from.port &&
    left.to.nodeId === right.to.nodeId &&
    left.to.port === right.to.port
  );
}

function runtimeEdgeIdentity(edge: ControlEdge) {
  return {
    fromNodeId: edge.from.nodeId,
    fromPort: edge.from.port,
    toNodeId: edge.to.nodeId,
    toPort: edge.to.port
  };
}

function uniqueNodeID(spec: WorkflowSpec, base: string) {
  const ids = new Set(spec.graph.nodes.map(({ id }) => id));
  if (!ids.has(base)) return base;
  let suffix = 2;
  while (ids.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function uniqueCopyNodeID(spec: WorkflowSpec, sourceNodeId: string) {
  return uniqueCopyNodeIDFromSet(new Set(spec.graph.nodes.map(({ id }) => id)), sourceNodeId);
}

function uniqueCopyNodeIDFromSet(ids: Set<string>, sourceNodeId: string) {
  const base = `${sourceNodeId}-copy`;
  if (!ids.has(base)) {
    ids.add(base);
    return base;
  }
  let suffix = 2;
  while (ids.has(`${base}-${suffix}`)) suffix += 1;
  const nodeId = `${base}-${suffix}`;
  ids.add(nodeId);
  return nodeId;
}

function createPastedSubgraphNodeViews(
  clipboard: WorkflowCanvasSubgraphClipboard,
  duplicateNodeIds: ReadonlyMap<string, string>,
  existingViews: EditorDocument['nodeViews']
): EditorDocument['nodeViews'] {
  const sourceViews = new Map(clipboard.nodeViews.map((view) => [view.nodeId, view]));
  const baseViews = clipboard.subgraph.nodes.map((node, index) => {
    const sourceView = sourceViews.get(node.id) ?? {
      nodeId: node.id,
      x: index * (FLOWGRAM_NODE_SIZE.width + 72),
      y: 0,
      width: FLOWGRAM_NODE_SIZE.width,
      height: FLOWGRAM_NODE_SIZE.height
    };
    return { node, sourceView };
  });
  let sequence = clipboard.pasteSequence + 1;
  while (
    sequence < clipboard.pasteSequence + 100 &&
    baseViews.some(({ sourceView }) =>
      existingViews.some(
        (existing) =>
          Math.abs(existing.x - (sourceView.x + 48 * sequence)) < 1 &&
          Math.abs(existing.y - (sourceView.y + 48 * sequence)) < 1
      )
    )
  ) {
    sequence += 1;
  }
  const offset = 48 * sequence;
  return baseViews.map(({ node, sourceView }) => {
    return {
      ...sourceView,
      nodeId: duplicateNodeIds.get(node.id)!,
      x: sourceView.x + offset,
      y: sourceView.y + offset
    };
  });
}

function workflowRuntimeLineClassName(state: WorkflowLineRuntimeState | undefined) {
  if (state === 'running') return 'agent-workbench-line--active';
  if (state === 'waiting') return 'agent-workbench-line--waiting';
  if (state === 'taken') return 'agent-workbench-line--success';
  if (state === 'failed') return 'agent-workbench-line--error';
  if (state === 'skipped') return 'agent-workbench-line--muted';
  if (state === 'not-run') return 'agent-workbench-line--idle';
  return undefined;
}

function connectionPickerPosition(shell: HTMLElement, clientX: number, clientY: number) {
  const bounds = shell.getBoundingClientRect();
  return {
    x: clientX - bounds.left,
    y: clientY - bounds.top
  };
}

interface WorkflowCanvasDocumentProjection {
  spec: WorkflowSpec;
  editor: EditorDocument;
  collapsedGroups: AuthorizationGroup[];
  visibleNodeIds?: ReadonlySet<string>;
}

function projectWorkflowCanvasDocument(
  spec: WorkflowSpec,
  editor: EditorDocument,
  visibleNodeIds?: ReadonlySet<string>
): WorkflowCanvasDocumentProjection {
  const projection = projectCollapsedAuthorizationGroups(spec, editor);
  return {
    ...projection,
    visibleNodeIds: collapsedAuthorizationVisibleNodeIDs(visibleNodeIds, projection.collapsedGroups)
  };
}

function workflowCanvasJSON(projection: WorkflowCanvasDocumentProjection): AlignedWorkflowJSON {
  return WorkflowCanvasAdapter.toWorkflowJSON(
    filterVisible(projection.spec, projection.visibleNodeIds),
    projection.editor
  );
}

function alignWorkflowCanvasDocument(
  canonicalSpec: WorkflowSpec,
  canonicalEditor: EditorDocument,
  json: AlignedWorkflowJSON,
  visibleNodeIds?: ReadonlySet<string>
): { spec: WorkflowSpec; editor: EditorDocument } {
  const projection = projectWorkflowCanvasDocument(canonicalSpec, canonicalEditor, visibleNodeIds);
  const aligned = WorkflowCanvasAdapter.fromWorkflowJSON(
    projection.spec,
    projection.editor,
    json,
    projection.visibleNodeIds ? { visibleNodeIds: projection.visibleNodeIds } : undefined
  );
  return restoreCollapsedAuthorizationProjection(
    canonicalSpec,
    canonicalEditor,
    aligned.spec,
    aligned.editor
  );
}

function filterVisible(spec: WorkflowSpec, visibleNodeIds?: ReadonlySet<string>): WorkflowSpec {
  if (!visibleNodeIds) return spec;
  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes: spec.graph.nodes.filter((node) => visibleNodeIds.has(node.id)),
      controlEdges: spec.graph.controlEdges.filter(
        ({ from, to }) => visibleNodeIds.has(from.nodeId) && visibleNodeIds.has(to.nodeId)
      )
    }
  };
}

function canvasScrollOptions(zoom: number) {
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return {
    // A non-animated FlowGram scroll writes an omitted zoom back as undefined.
    zoom,
    easing: !reduceMotion,
    easingDuration: reduceMotion ? 0 : 240
  };
}
