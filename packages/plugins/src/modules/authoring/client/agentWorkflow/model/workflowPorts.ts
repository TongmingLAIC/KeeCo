import type { ControlEdge, NodeSpec } from '@keeco/contracts/graph-definition';

export interface WorkflowCatalogInsertionIntent {
  connectToFlow?: boolean;
  anchorNodeId?: string;
  anchorOutputPort?: string;
  targetNodeId?: string;
  targetInputPort?: string;
}

export interface WorkflowCatalogInsertionContext {
  mode: 'free' | 'before-end' | 'after-selection';
  text: string;
  intent: WorkflowCatalogInsertionIntent;
}

export interface WorkflowCatalogInsertionOptions {
  nodes: readonly NodeSpec[];
  controlEdges: readonly ControlEdge[];
  selectedNodeId?: string;
  visibleNodeIds?: ReadonlySet<string>;
}

export type StructuredJoinSourceKind =
  | 'Condition'
  | 'Router'
  | 'IntentDetector'
  | 'Parallel'
  | 'Wait'
  | 'HumanApproval'
  | 'EventReceive'
  | 'Question';

const CONTROL_PORT_LABELS: Readonly<Record<string, string>> = {
  control: '进入',
  success: '下一步',
  timeout: '超时',
  error: '失败',
  body: '循环体',
  done: '完成',
  continue: '继续',
  if: '满足条件',
  else: '否则',
  default: '否则',
  other: '其他'
};

/**
 * Keep control-port identifiers stable for persistence while presenting them
 * as workflow language on nodes and lines.
 */
export function workflowControlPortLabel(port: string, direction: 'input' | 'output' = 'output') {
  const normalized = port.trim();
  const known = CONTROL_PORT_LABELS[normalized];
  if (known) return known;
  const numbered = /^(branch|route)-(\d+)$/.exec(normalized);
  if (numbered) return `${numbered[1] === 'branch' ? '分支' : '路由'} ${numbered[2]}`;
  return direction === 'input' ? `进入 · ${normalized}` : normalized;
}

export function isWorkflowBranchPort(port: string) {
  return !['control', 'success'].includes(port.trim());
}

/**
 * A downstream node with multiple incoming control edges does not reveal
 * which individual edge fired. Keep that ambiguity explicit instead of
 * painting every converged branch as executed from the node-level snapshot.
 */
export function workflowAmbiguousControlTargets(edges: readonly ControlEdge[]) {
  const incomingCounts = new Map<string, number>();
  for (const edge of edges) {
    incomingCounts.set(edge.to.nodeId, (incomingCounts.get(edge.to.nodeId) ?? 0) + 1);
  }
  return new Set(
    [...incomingCounts.entries()].flatMap(([nodeId, count]) => (count > 1 ? [nodeId] : []))
  );
}

/**
 * Keep design-time handles byte-for-byte aligned with the closed AgentSpec
 * control-port contract implemented by Agent Lifecycle.
 */
export function controlInputPorts(node: NodeSpec): string[] {
  switch (node.kind) {
    case 'Start':
      return [];
    case 'Loop':
    case 'Batch':
    case 'ToolLoop':
      return ['control', 'continue'];
    case 'Join':
      return [...node.config.join.branches];
    default:
      return ['control'];
  }
}

export function controlOutputPorts(node: NodeSpec): string[] {
  let ports: string[];
  switch (node.kind) {
    case 'End':
      return [];
    case 'Condition':
      ports = [
        ...node.config.condition.branches.map(({ name }) => name),
        node.config.condition.defaultPort
      ];
      break;
    case 'Router':
      ports = [
        ...node.config.router.routes.map(({ name }) => name),
        node.config.router.defaultPort
      ];
      break;
    case 'IntentDetector':
      ports = [
        ...node.config.intentDetector.intents.map(({ name }) => name),
        node.config.intentDetector.defaultPort
      ];
      break;
    case 'Loop':
    case 'Batch':
    case 'ToolLoop':
      ports = ['body', 'done'];
      break;
    case 'Parallel':
      ports = [...node.config.parallel.branches];
      break;
    case 'Wait':
    case 'HumanApproval':
    case 'EventReceive':
    case 'Question':
      ports = ['success', 'timeout'];
      break;
    default:
      ports = ['success'];
  }
  if (node.failurePolicy.mode === 'errorPort') ports.push('error');
  return [...new Set(ports)];
}

const FREE_CATALOG_INSERTION_TEXT = '单击独立添加，不会自动连线；拖到连线上可直接插入';

function freeCatalogInsertionContext() {
  return {
    mode: 'free',
    text: FREE_CATALOG_INSERTION_TEXT,
    intent: {}
  } satisfies WorkflowCatalogInsertionContext;
}

/**
 * A palette click expresses only which material to place, not where it belongs
 * in the control flow. Keep it detached regardless of selection or graph shape;
 * explicit port and line insertion carry the separate intent to connect it.
 */
export function workflowCatalogInsertionContext(
  options?: WorkflowCatalogInsertionOptions
): WorkflowCatalogInsertionContext {
  void options;
  return freeCatalogInsertionContext();
}

export function isStructuredJoinSourceKind(
  kind: NodeSpec['kind']
): kind is StructuredJoinSourceKind {
  return (
    kind === 'Condition' ||
    kind === 'Router' ||
    kind === 'IntentDetector' ||
    kind === 'Parallel' ||
    kind === 'Wait' ||
    kind === 'HumanApproval' ||
    kind === 'EventReceive' ||
    kind === 'Question'
  );
}

export function structuredJoinBranchNames(node: NodeSpec): string[] | undefined {
  let branches: string[];
  switch (node.kind) {
    case 'Condition':
      branches = [
        ...node.config.condition.branches.map(({ name }) => name),
        node.config.condition.defaultPort
      ];
      break;
    case 'Router':
      branches = [
        ...node.config.router.routes.map(({ name }) => name),
        node.config.router.defaultPort
      ];
      break;
    case 'IntentDetector':
      branches = [
        ...node.config.intentDetector.intents.map(({ name }) => name),
        node.config.intentDetector.defaultPort
      ];
      break;
    case 'Parallel':
      return [...node.config.parallel.branches];
    case 'Wait':
    case 'HumanApproval':
    case 'EventReceive':
    case 'Question':
      branches = ['success', 'timeout'];
      break;
    default:
      return undefined;
  }
  return node.failurePolicy.mode === 'errorPort' ? [...branches, 'error'] : branches;
}

export function supportsSubcanvas(node: NodeSpec): boolean {
  return [
    'Condition',
    'Router',
    'IntentDetector',
    'Loop',
    'Batch',
    'ToolLoop',
    'Parallel'
  ].includes(node.kind);
}
