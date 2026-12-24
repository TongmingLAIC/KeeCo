import {
  WORKFLOW_NATIVE_NODE_KINDS,
  type WorkflowNativeNodeKind
} from '@keeco/contracts/graph-definition';

export const NON_AUTHORABLE_WORKFLOW_NODE_KINDS: ReadonlySet<WorkflowNativeNodeKind> = new Set([
  'Start',
  'Schedule',
  'Compensate',
  'ToolLoop'
]);

export const WORKFLOW_AUTHORABLE_NODE_KINDS = WORKFLOW_NATIVE_NODE_KINDS.filter(
  (kind) => !NON_AUTHORABLE_WORKFLOW_NODE_KINDS.has(kind)
);

export const WORKFLOW_AUTHORABLE_NODE_KIND_SET: ReadonlySet<WorkflowNativeNodeKind> = new Set(
  WORKFLOW_AUTHORABLE_NODE_KINDS
);

/**
 * Executable building blocks intended for precise, low-level orchestration.
 * They stay searchable and available behind progressive disclosure, while the
 * default rail focuses on complete product concepts an ordinary builder can
 * choose without understanding the runtime implementation. Business-shaped
 * concepts (prompt assembly, variable aggregation, loop control, plugin calls,
 * knowledge retrieval) live on the default rail like their Coze counterparts.
 */
export const WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS: ReadonlySet<WorkflowNativeNodeKind> = new Set([
  'Transform',
  'Router',
  'Parallel',
  'Join',
  'EventReceive',
  'Checkpoint',
  'MemoryRead',
  'MemoryWrite'
]);

export const WORKFLOW_RECOMMENDED_NODE_KINDS = WORKFLOW_AUTHORABLE_NODE_KINDS.filter(
  (kind) => !WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS.has(kind)
);

export const WORKFLOW_RECOMMENDED_NODE_KIND_SET: ReadonlySet<WorkflowNativeNodeKind> = new Set(
  WORKFLOW_RECOMMENDED_NODE_KINDS
);
