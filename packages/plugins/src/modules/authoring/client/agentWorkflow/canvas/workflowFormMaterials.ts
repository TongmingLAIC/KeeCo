import type { WorkflowNativeNodeKind } from '@keeco/contracts/graph-definition';

export type WorkflowFormMaterial = keyof typeof import('@flowgram.ai/form-materials');

const EXPRESSION_MATERIALS = [
  'VariableSelector',
  'JsonCodeEditor'
] as const satisfies readonly WorkflowFormMaterial[];

/**
 * FlowGram form materials that are actually rendered by each node form.
 *
 * Keep this explicit: the catalog uses it as plugin metadata, so claiming
 * a generic JSON editor for an Ant Design-only form would make the material
 * library and the canvas disagree.
 */
export const WORKFLOW_FORM_MATERIALS_BY_NODE_KIND = {
  Start: [],
  Input: EXPRESSION_MATERIALS,
  Output: EXPRESSION_MATERIALS,
  End: EXPRESSION_MATERIALS,
  Prompt: ['PromptEditor', ...EXPRESSION_MATERIALS],
  ModelCall: EXPRESSION_MATERIALS,
  Transform: EXPRESSION_MATERIALS,
  Text: EXPRESSION_MATERIALS,
  Json: EXPRESSION_MATERIALS,
  Condition: EXPRESSION_MATERIALS,
  Router: EXPRESSION_MATERIALS,
  Loop: EXPRESSION_MATERIALS,
  Batch: EXPRESSION_MATERIALS,
  Parallel: EXPRESSION_MATERIALS,
  Join: EXPRESSION_MATERIALS,
  PluginCall: EXPRESSION_MATERIALS,
  WebhookCall: EXPRESSION_MATERIALS,
  SendEmail: EXPRESSION_MATERIALS,
  SendMessage: EXPRESSION_MATERIALS,
  DocumentOperation: EXPRESSION_MATERIALS,
  SpreadsheetOperation: EXPRESSION_MATERIALS,
  KnowledgeRetrieve: EXPRESSION_MATERIALS,
  MemoryRead: EXPRESSION_MATERIALS,
  MemoryWrite: EXPRESSION_MATERIALS,
  AgentCall: EXPRESSION_MATERIALS,
  SubWorkflow: EXPRESSION_MATERIALS,
  HumanApproval: EXPRESSION_MATERIALS,
  Wait: [],
  Schedule: [],
  EventReceive: [],
  Question: EXPRESSION_MATERIALS,
  Checkpoint: EXPRESSION_MATERIALS,
  Compensate: EXPRESSION_MATERIALS,
  ArtifactExecution: EXPRESSION_MATERIALS,
  ToolLoop: EXPRESSION_MATERIALS,
  VariableAggregator: [],
  Break: [],
  Continue: [],
  IntentDetector: EXPRESSION_MATERIALS,
  MessageReply: EXPRESSION_MATERIALS,
  AuthorizationProbe: []
} as const satisfies Readonly<Record<WorkflowNativeNodeKind, readonly WorkflowFormMaterial[]>>;
