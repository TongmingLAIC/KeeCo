import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { viewportPopupPlacements } from '@keeco/components/basic';
import { ModelLabel } from '@keeco/components/basic/ModelLabel';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  JsonCodeEditor,
  PromptEditor,
  VariableSelector
} from '@keeco/components/advanced/WorkflowFields';
import { Field, type FieldRenderProps } from '@flowgram.ai/free-layout-editor';
import { type IJsonSchema } from '@flowgram.ai/json-schema';
import Editor from '@keeco/components/advanced/CodeEditor';
import type {
  AgentCallConfig,
  ArtifactConfigurationBinding,
  ArtifactExecutionConfig,
  AuthorizationProbeConfig,
  AuthorizationProbeScenario,
  BatchConfig,
  CheckpointConfig,
  CompensateConfig,
  ConditionBranch,
  ConditionConfig,
  EnterpriseActionConfig,
  EventReceiveConfig,
  Expression,
  FailureDefault,
  FailurePolicy,
  HumanApprovalConfig,
  InputBinding,
  IntentDetectorConfig,
  JoinConfig,
  JoinMerge,
  JsonOperation,
  JsonOperationConfig,
  KnowledgeRetrieveConfig,
  LoopAggregation,
  LoopConfig,
  ModelCallConfig,
  ModelParameters,
  NamedSchema,
  OutputPort,
  ParallelConfig,
  PluginCallConfig,
  QuestionConfig,
  RouterConfig,
  ScalarValue,
  ScheduleConfig,
  SubWorkflowConfig,
  TextOperation,
  TextOperationConfig,
  ToolLoopConfig,
  TransformConfig,
  ValueSchema,
  VariableAggregatorConfig,
  WaitConfig,
  WorkflowNativeNodeKind,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { parseValueSchema } from '@keeco/contracts/graph-definition-parser';
import type { AuthorizedModelAuthoringView, MemberGovernanceItem } from '@keeco/shared/api';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import {
  Button,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Typography
} from '@keeco/components/basic';
import { ChevronDown, ChevronRight, Maximize2, Plus, Trash2 } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  createMemoryAppendRequestExpression,
  createMemoryRecallRequestExpression,
  DOCUMENT_REQUEST_SCHEMA_REF,
  EMAIL_REQUEST_SCHEMA_REF,
  JOIN_SOURCE_UNRESOLVED_REFERENCE,
  MEMORY_APPEND_REQUEST_SCHEMA_REF,
  MEMORY_RECALL_REQUEST_SCHEMA_REF,
  MESSAGE_REQUEST_SCHEMA_REF,
  PROMPT_TEMPLATE_PLACEHOLDER,
  SPREADSHEET_REQUEST_SCHEMA_REF,
  TENANT_APPROVAL_POLICY_REF,
  WEBHOOK_REQUEST_SCHEMA_REF
} from '../model/agentDraftFactory';
import { buildWorkflowNodeDisplayLabels } from '../model/workflowExecutionPresentation';
import { workflowFailureText } from '../model/workflowParseFailure';
import { isStructuredJoinSourceKind, workflowControlPortLabel } from '../model/workflowPorts';
import {
  createDefaultExpressionForSchema,
  workflowPluginOperationForResource,
  workflowPluginResourcesForOperation,
  type WorkflowPluginResource
} from '../model/workflowResourceBinding';
import {
  isUnsetDecisionPredicate,
  type WorkflowValidationReason
} from '../model/workflowValidation';
import { flowgramSchemaForReference } from './flowgramVariableSchema';
import { normalizePromptTemplate } from './promptTemplateBinding';
import { PromptVariableTree } from './PromptVariableTree';

const { Text } = Typography;
const STRUCTURED_SOURCE_LABELS: Partial<Record<WorkflowNativeNodeKind, string>> = {
  Condition: '条件',
  Router: '路由',
  Parallel: '多路分支',
  Wait: '等待',
  HumanApproval: '人工审批',
  EventReceive: '事件接收',
  Question: '人机问答'
};

const LOOP_AGGREGATION_MODE_OPTIONS: Array<{ label: string; value: LoopAggregation['mode'] }> = [
  {
    get label() {
      return interfaceCopy('收集为数组');
    },
    value: 'collect'
  },
  {
    get label() {
      return interfaceCopy('拼接为文本');
    },
    value: 'join'
  },
  {
    get label() {
      return interfaceCopy('求和');
    },
    value: 'sum'
  },
  {
    get label() {
      return interfaceCopy('取末次值');
    },
    value: 'last'
  },
  {
    get label() {
      return interfaceCopy('合并数组');
    },
    value: 'concat'
  }
];

const LOOP_AGGREGATION_MODE_LABELS: Record<LoopAggregation['mode'], string> = {
  collect: '收集为数组',
  join: '拼接为文本',
  sum: '求和',
  last: '取末次值',
  concat: '合并数组'
};

type JsonShape = 'array' | 'object';
type FieldChange<T> = (next: T) => void;

export function PromptEditorInteractionBoundary({ children }: { children: ReactNode }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const focusEditor = (target: EventTarget | null) => {
    const targetElement = target instanceof HTMLElement ? target : null;
    const editor = targetElement
      ?.closest<HTMLElement>('.agent-flow-node-prompt-editor, .agent-prompt-template-large-editor')
      ?.querySelector<HTMLElement>('.cm-content[contenteditable="true"]');
    editor?.focus({ preventScroll: true });
  };

  return (
    <div
      style={{ display: 'contents' }}
      onClick={(event) => {
        event.stopPropagation();
        focusEditor(event.target);
      }}
    >
      {children}
    </div>
  );
}

export interface NodeFormProfile {
  signature: string;
  summary: string;
  configTitle?: string;
  configMeta?: string;
  inputTitle?: string;
  outputTitle?: string;
  failurePolicy: boolean;
}

export const NODE_FORM_PROFILES: Record<WorkflowNativeNodeKind, NodeFormProfile> = {
  Start: {
    signature: 'trigger-entry',
    summary: '触发入口',
    outputTitle: '触发输出',
    failurePolicy: false
  },
  Input: {
    signature: 'structured-input',
    summary: '数据入口',
    inputTitle: '输入映射',
    outputTitle: '输入声明',
    failurePolicy: false
  },
  Output: {
    signature: 'structured-output',
    summary: '数据出口',
    inputTitle: '输出映射',
    outputTitle: '输出声明',
    failurePolicy: false
  },
  End: {
    signature: 'flow-terminal',
    summary: '流程终点',
    inputTitle: '结束输入',
    failurePolicy: false
  },
  Prompt: {
    signature: 'prompt-template',
    summary: '可复用文本模板',
    configTitle: '编写模板',
    configMeta: '支持引用变量',
    inputTitle: '变量输入',
    outputTitle: '文本输出',
    failurePolicy: false
  },
  ModelCall: {
    signature: 'model-generation',
    summary: '模型生成',
    configTitle: '配置生成任务',
    configMeta: '任务说明 · 模型',
    inputTitle: '上下文输入',
    outputTitle: '模型响应',
    failurePolicy: true
  },
  Transform: {
    signature: 'data-expression',
    summary: '表达式转换',
    configTitle: '转换数据',
    configMeta: '表达式',
    inputTitle: '数据输入',
    outputTitle: '转换结果',
    failurePolicy: true
  },
  Text: {
    signature: 'text-operation',
    summary: '文本处理',
    configTitle: '处理文本',
    configMeta: '操作 · 参数',
    inputTitle: '文本输入',
    outputTitle: '处理结果',
    failurePolicy: true
  },
  Json: {
    signature: 'json-operation',
    summary: 'JSON 处理',
    configTitle: '处理 JSON',
    configMeta: '解析 · 序列化',
    inputTitle: '数据输入',
    outputTitle: '处理结果',
    failurePolicy: true
  },
  Condition: {
    signature: 'condition-branches',
    summary: '条件分支',
    configTitle: '设置条件',
    configMeta: '首个匹配',
    inputTitle: '判断输入',
    failurePolicy: true
  },
  Router: {
    signature: 'priority-router',
    summary: '优先级路由',
    configTitle: '设置路由',
    configMeta: '按序匹配',
    inputTitle: '路由输入',
    failurePolicy: true
  },
  Loop: {
    signature: 'bounded-loop',
    summary: '有界循环',
    configTitle: '设置循环',
    configMeta: '集合 · 次数',
    inputTitle: '循环输入',
    failurePolicy: true
  },
  Batch: {
    signature: 'chunked-batch',
    summary: '分批处理',
    configTitle: '设置分批',
    configMeta: '集合 · 分块',
    inputTitle: '批量输入',
    failurePolicy: true
  },
  Parallel: {
    signature: 'parallel-branches',
    summary: '多路分支',
    configTitle: '设置独立路径',
    configMeta: '分别执行',
    inputTitle: '共享输入',
    failurePolicy: true
  },
  Join: {
    signature: 'parallel-join',
    summary: '结果汇聚',
    configTitle: '汇聚结果',
    configMeta: '全部 / 任一',
    inputTitle: '分支结果',
    outputTitle: '汇聚输出',
    failurePolicy: true
  },
  PluginCall: {
    signature: 'plugin-operation',
    summary: '插件调用',
    configTitle: '选择插件',
    configMeta: '插件 · 技能 · MCP',
    inputTitle: '调用参数',
    outputTitle: '调用结果',
    failurePolicy: true
  },
  WebhookCall: {
    signature: 'governed-webhook',
    summary: '受控 Webhook',
    configTitle: '配置 Webhook',
    configMeta: '直接地址 · 企业连接',
    inputTitle: '请求参数',
    outputTitle: '响应结果',
    failurePolicy: true
  },
  SendEmail: {
    signature: 'enterprise-email',
    summary: '企业邮件',
    configTitle: '配置企业邮件',
    configMeta: '按需连接',
    inputTitle: '邮件内容',
    outputTitle: '发送结果',
    failurePolicy: true
  },
  SendMessage: {
    signature: 'enterprise-message',
    summary: '企业消息',
    configTitle: '配置企业消息',
    configMeta: '飞书 · 企业微信 · 钉钉',
    inputTitle: '消息内容',
    outputTitle: '发送结果',
    failurePolicy: true
  },
  DocumentOperation: {
    signature: 'enterprise-document',
    summary: '企业文档',
    configTitle: '配置企业文档',
    configMeta: '创建 · 读取 · 更新',
    inputTitle: '文档参数',
    outputTitle: '操作结果',
    failurePolicy: true
  },
  SpreadsheetOperation: {
    signature: 'enterprise-spreadsheet',
    summary: '企业表格',
    configTitle: '配置企业表格',
    configMeta: '读取 · 追加 · 更新',
    inputTitle: '表格参数',
    outputTitle: '操作结果',
    failurePolicy: true
  },
  KnowledgeRetrieve: {
    signature: 'knowledge-retrieval',
    summary: '知识检索',
    configTitle: '选择知识源',
    configMeta: '检索',
    inputTitle: '检索查询',
    outputTitle: '召回结果',
    failurePolicy: true
  },
  MemoryRead: {
    signature: 'session-memory-recall',
    summary: '召回会话记忆',
    configTitle: '会话记忆',
    configMeta: '只读召回',
    inputTitle: '召回条件',
    outputTitle: '召回结果',
    failurePolicy: true
  },
  MemoryWrite: {
    signature: 'session-memory-append',
    summary: '写入会话记忆',
    configTitle: '会话记忆',
    configMeta: '追加消息',
    inputTitle: '记忆内容',
    failurePolicy: true
  },
  AgentCall: {
    signature: 'agent-delegation',
    summary: '调用智能体',
    configTitle: '选择智能体',
    configMeta: '委派任务',
    inputTitle: '任务输入',
    outputTitle: '调用结果',
    failurePolicy: true
  },
  SubWorkflow: {
    signature: 'workflow-delegation',
    summary: '调用子工作流',
    configTitle: '选择工作流',
    configMeta: '同步等待',
    inputTitle: '子流程输入',
    outputTitle: '子流程输出',
    failurePolicy: true
  },
  HumanApproval: {
    signature: 'human-approval',
    summary: '人工决策',
    configTitle: '设置审批',
    configMeta: '等待人工决定',
    inputTitle: '审批内容',
    failurePolicy: true
  },
  Wait: {
    signature: 'durable-wait',
    summary: '持久等待',
    configTitle: '设置等待',
    configMeta: '到时继续',
    failurePolicy: true
  },
  Schedule: {
    signature: 'cron-schedule',
    summary: '定时触发',
    configTitle: '设置执行周期',
    configMeta: '定时触发',
    failurePolicy: true
  },
  EventReceive: {
    signature: 'event-subscription',
    summary: '事件订阅',
    configTitle: '订阅事件',
    configMeta: '收到后继续',
    failurePolicy: true
  },
  Question: {
    signature: 'human-question',
    summary: '人机问答',
    configTitle: '设置问题',
    configMeta: '收到回答或超时后继续',
    failurePolicy: true
  },
  Checkpoint: {
    signature: 'state-checkpoint',
    summary: '执行快照',
    configTitle: '保存检查点',
    configMeta: '便于恢复',
    inputTitle: '快照输入',
    failurePolicy: false
  },
  Compensate: {
    signature: 'side-effect-compensation',
    summary: '撤销外部操作',
    configTitle: '选择要撤销的步骤',
    configMeta: '撤销外部影响',
    inputTitle: '撤销条件',
    failurePolicy: true
  },
  ArtifactExecution: {
    signature: 'artifact-service',
    summary: '执行服务',
    configTitle: '选择执行服务',
    configMeta: '执行服务',
    inputTitle: '服务请求',
    outputTitle: '执行结果',
    failurePolicy: true
  },
  ToolLoop: {
    signature: 'tool-turn-loop',
    summary: '工具轮次',
    configTitle: '设置工具循环',
    configMeta: '轮次预算',
    inputTitle: '模型与工具输入',
    failurePolicy: true
  },
  VariableAggregator: {
    signature: 'variable-aggregation',
    summary: '变量聚合',
    configTitle: '设置聚合分组',
    configMeta: '按序取首个有值的来源',
    outputTitle: '聚合输出',
    failurePolicy: false
  },
  Break: {
    signature: 'loop-break',
    summary: '终止所在循环',
    failurePolicy: false
  },
  Continue: {
    signature: 'loop-continue',
    summary: '跳到下一轮',
    failurePolicy: false
  },
  IntentDetector: {
    signature: 'intent-detection',
    summary: '意图识别',
    configTitle: '设置识别意图',
    configMeta: '用模型把输入归类到已声明意图',
    inputTitle: '识别输入',
    outputTitle: '识别结果',
    failurePolicy: true
  },
  MessageReply: {
    signature: 'message-reply',
    summary: '回复当前会话',
    inputTitle: '回复内容',
    outputTitle: '内容回显',
    failurePolicy: true
  },
  AuthorizationProbe: {
    signature: 'authorization-probe',
    summary: '验证工具权限',
    configTitle: '选择验证场景',
    configMeta: '真实授权裁决',
    outputTitle: '验证结果',
    failurePolicy: true
  }
};

const EMPTY_EXPRESSION: Expression = {
  kind: 'literal',
  literal: { value: { kind: 'null' } }
};

const FALSE_EXPRESSION: Expression = {
  kind: 'literal',
  literal: { value: { kind: 'boolean', boolean: false } }
};

const NodeAdvancedContext = createContext<ReactNode>(null);
const EMPTY_NODE_VALIDATION_REASONS: ReadonlySet<WorkflowValidationReason> = new Set();
export const FlowgramNodeValidationContext = createContext<ReadonlySet<WorkflowValidationReason>>(
  EMPTY_NODE_VALIDATION_REASONS
);

export interface WorkflowAgentRevisionResource {
  revisionId: string;
  revisionDigest: string;
  agentId: string;
  agentName: string;
  releaseChannel: 'stable' | 'beta' | 'canary';
}

export interface WorkflowWorkflowRevisionResource {
  revisionId: string;
  revisionDigest: string;
  workflowId: string;
  workflowName: string;
}

export interface WorkflowArtifactResource {
  dependencyId: string;
  name: string;
}

export interface FlowgramNodeResources {
  fixedModelCatalogIds?: Record<string, string>;
  models: readonly AuthorizedModelAuthoringView[];
  workflowOutputSchemaRef?: string;
  members?: readonly Pick<MemberGovernanceItem, 'id' | 'email' | 'displayName' | 'status'>[];
  agentRevisions?: readonly WorkflowAgentRevisionResource[];
  workflowRevisions?: readonly WorkflowWorkflowRevisionResource[];
  plugins?: readonly WorkflowPluginResource[];
  artifacts?: readonly WorkflowArtifactResource[];
  schemas?: readonly NamedSchema[];
  nodes?: readonly (Pick<WorkflowNodeSpec, 'id' | 'kind' | 'displayName'> &
    Partial<Pick<WorkflowNodeSpec, 'outputs'>>)[];
  managementUrls?: {
    models?: string;
    agents?: string;
    plugins?: string;
    skills?: string;
    workflows?: string;
  };
  modelsLoading?: boolean;
  membersLoading?: boolean;
  modelsError?: string;
  membersError?: string;
  agentRevisionsLoading?: boolean;
  agentRevisionsError?: string;
  workflowRevisionsLoading?: boolean;
  workflowRevisionsError?: string;
  pluginsLoading?: boolean;
  pluginsError?: string;
  onRetryModels?: () => void;
  onRetryMembers?: () => void;
  onRetryAgentRevisions?: () => void;
  onRetryWorkflowRevisions?: () => void;
  onRetryPlugins?: () => void;
  modelBindingNodeIds?: ReadonlySet<string>;
  modelBindingErrors?: ReadonlyMap<string, string>;
  agentBindingErrors?: ReadonlyMap<string, string>;
  workflowBindingErrors?: ReadonlyMap<string, string>;
  pluginBindingErrors?: ReadonlyMap<string, string>;
  onSelectModel?: (nodeId: string, modelCatalogId: string) => void;
  onSelectAgent?: (nodeId: string, revisionId: string) => void;
  onSelectWorkflow?: (nodeId: string, revisionId: string) => void;
  onSelectWorkflowCompensation?: (nodeId: string, revisionId: string) => void;
  onSelectPlugin?: (nodeId: string, bindingId: string, operation: string) => void;
  onChangeExtensionInputSchema?: (nodeId: string, schema: ValueSchema) => string | undefined;
  onPairStructuredJoin?: (sourceNodeId: string, joinNodeId: string) => void;
  onChangeParallelBranches?: (parallelNodeId: string, branches: readonly string[]) => void;
  onChangeDecisionBranches?: (
    nodeId: string,
    branches: readonly ConditionBranch[],
    defaultPort: string
  ) => void;
}

export const FlowgramNodeResourcesContext = createContext<FlowgramNodeResources>({
  models: []
});

export function NodeConfiguration({
  kind,
  nodeId,
  advanced,
  validationReasons = EMPTY_NODE_VALIDATION_REASONS
}: {
  kind: WorkflowNativeNodeKind;
  nodeId: string;
  advanced?: ReactNode;
  validationReasons?: ReadonlySet<WorkflowValidationReason>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FlowgramNodeValidationContext.Provider value={validationReasons}>
      <NodeAdvancedContext.Provider value={advanced}>
        <NodeConfigurationContent kind={kind} nodeId={nodeId} />
      </NodeAdvancedContext.Provider>
    </FlowgramNodeValidationContext.Provider>
  );
}

function NodeConfigurationContent({
  kind,
  nodeId
}: {
  kind: WorkflowNativeNodeKind;
  nodeId: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  switch (kind) {
    case 'Prompt':
      return <PromptConfiguration />;
    case 'ModelCall':
      return <ModelCallConfiguration nodeId={nodeId} />;
    case 'Transform':
      return <TransformConfiguration />;
    case 'Text':
      return <TextOperationConfiguration />;
    case 'Json':
      return <JsonOperationConfiguration />;
    case 'Condition':
      return <ConditionConfiguration nodeId={nodeId} />;
    case 'Router':
      return <RouterConfiguration nodeId={nodeId} />;
    case 'Loop':
      return <LoopConfiguration />;
    case 'Batch':
      return <BatchConfiguration />;
    case 'Parallel':
      return <ParallelConfiguration nodeId={nodeId} />;
    case 'Join':
      return <JoinConfiguration nodeId={nodeId} />;
    case 'PluginCall':
      return <PluginConfiguration nodeId={nodeId} />;
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation':
      return <EnterpriseActionConfiguration kind={kind} nodeId={nodeId} />;
    case 'KnowledgeRetrieve':
      return <KnowledgeConfiguration nodeId={nodeId} />;
    case 'MemoryRead':
      return <MemoryReadConfiguration />;
    case 'MemoryWrite':
      return <MemoryWriteConfiguration />;
    case 'AgentCall':
      return <AgentCallConfiguration nodeId={nodeId} />;
    case 'SubWorkflow':
      return <SubWorkflowConfiguration nodeId={nodeId} />;
    case 'HumanApproval':
      return <HumanApprovalConfiguration />;
    case 'Wait':
      return <WaitConfiguration />;
    case 'Schedule':
      return <ScheduleConfiguration />;
    case 'EventReceive':
      return <EventReceiveConfiguration />;
    case 'Question':
      return <QuestionConfiguration />;
    case 'Checkpoint':
      return <CheckpointConfiguration />;
    case 'Compensate':
      return <CompensateConfiguration nodeId={nodeId} />;
    case 'ArtifactExecution':
      return <ArtifactExecutionConfiguration />;
    case 'ToolLoop':
      return <ToolLoopConfiguration />;
    case 'VariableAggregator':
      return <VariableAggregatorConfiguration />;
    case 'IntentDetector':
      return <IntentDetectorConfiguration nodeId={nodeId} />;
    case 'AuthorizationProbe':
      return <AuthorizationProbeConfiguration />;
    default:
      return null;
  }
}

const AUTHORIZATION_PROBE_SCENARIOS: Array<{
  value: AuthorizationProbeScenario;
  label: string;
}> = [
  {
    value: 'allow',
    get label() {
      return interfaceCopy('自动允许（只读能力）');
    }
  },
  {
    value: 'ask',
    get label() {
      return interfaceCopy('用户确认（写入能力）');
    }
  },
  {
    value: 'deny',
    get label() {
      return interfaceCopy('强制拒绝（删除能力）');
    }
  }
];

function AuthorizationProbeConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<AuthorizationProbeConfig>
      name="config.authorizationProbe"
      signature="authorization-probe-scenario"
      render={(value, onChange) => (
        <FormControl label={interfaceCopy('授权场景')}>
          <Select<AuthorizationProbeScenario>
            value={value.scenario}
            options={AUTHORIZATION_PROBE_SCENARIOS}
            onChange={(scenario) => onChange({ scenario })}
          />
        </FormControl>
      )}
    />
  );
}

function PromptConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const advanced = useContext(NodeAdvancedContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const promptRequired = validationReasons.has('prompt_template_required');
  return (
    <div className="agent-flow-node-semantic-form" data-node-form-signature="prompt-template">
      <div
        className={`agent-flow-node-form-control agent-flow-node-prompt-editor flow-canvas-not-draggable${
          promptRequired ? ' has-validation-error' : ''
        }`}
        role="group"
        aria-label={interfaceCopy('提示词模板')}
        aria-invalid={promptRequired}
        data-flowgram-material="PromptEditor"
        data-workflow-validation-reason={promptRequired ? 'prompt_template_required' : undefined}
        tabIndex={promptRequired ? -1 : undefined}
      >
        <Field<string>
          name="config.prompt.template"
          render={({ field, fieldState }: FieldRenderProps<string>) => (
            <PromptTemplateEditorField
              field={field}
              fieldState={fieldState}
              promptRequired={promptRequired}
            />
          )}
        />
        {promptRequired ? (
          <StatusNotice as="span" tone="error" className="agent-flow-node-field-error" role="alert">
            {interfaceCopy('写下要交给后续步骤的内容。')}
          </StatusNotice>
        ) : null}
      </div>
      {advanced ? <MoreSettings>{advanced}</MoreSettings> : null}
    </div>
  );
}

function promptEditorDraft(value: string | undefined): string {
  if (value === PROMPT_TEMPLATE_PLACEHOLDER || value === '请配置提示词。') return '';
  return normalizePromptTemplate(value ?? '');
}

function PromptTemplateEditorField({
  field,
  fieldState,
  promptRequired
}: {
  field: FieldRenderProps<string>['field'];
  fieldState: FieldRenderProps<string>['fieldState'];
  promptRequired: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const externalDraft = promptEditorDraft(field.value);
  const [draft, setDraft] = useState(externalDraft);
  const [largeEditorOpen, setLargeEditorOpen] = useState(false);
  const [largeEditorDraft, setLargeEditorDraft] = useState(externalDraft);
  const draftRef = useRef(draft);
  const largeEditorDraftRef = useRef(largeEditorDraft);
  const pendingValueRef = useRef<string | undefined>(undefined);
  const lastHandledContentRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (pendingValueRef.current !== undefined) {
      if (pendingValueRef.current === field.value) pendingValueRef.current = undefined;
      return;
    }
    if (draftRef.current !== externalDraft) {
      draftRef.current = externalDraft;
      setDraft(externalDraft);
    }
  }, [externalDraft, field.value]);

  const handleChange = (value: { content?: string } | undefined) => {
    const rawContent = value?.content ?? '';
    const content = normalizePromptTemplate(rawContent);
    if (lastHandledContentRef.current === content) return;
    lastHandledContentRef.current = content;
    const nextFieldValue = content.trim() ? content : PROMPT_TEMPLATE_PLACEHOLDER;
    draftRef.current = content;
    setDraft(content);
    pendingValueRef.current = nextFieldValue;
    if (field.value !== nextFieldValue) field.onChange(nextFieldValue);
  };

  const updateLargeEditorDraft = (value: { content?: string } | undefined) => {
    const content = normalizePromptTemplate(value?.content ?? '');
    largeEditorDraftRef.current = content;
    setLargeEditorDraft(content);
  };

  const openLargeEditor = () => {
    const content = draftRef.current;
    largeEditorDraftRef.current = content;
    setLargeEditorDraft(content);
    setLargeEditorOpen(true);
  };

  const closeLargeEditor = () => {
    handleChange({ content: largeEditorDraftRef.current });
    setLargeEditorOpen(false);
  };

  return (
    <>
      <div className="agent-flow-node-prompt-editor-toolbar">
        <span>{interfaceCopy('提示词内容')}</span>
        <Button
          type="text"
          size="small"
          icon={<Maximize2 size={13} />}
          aria-label={interfaceCopy('大屏编辑提示词模板')}
          onClick={openLargeEditor}
        >
          {interfaceCopy('大屏编辑')}
        </Button>
      </div>
      <PromptEditorInteractionBoundary>
        <PromptEditor
          value={{ type: 'template', content: draft }}
          onChange={handleChange}
          hasError={fieldState.invalid || promptRequired}
          placeholder={interfaceCopy('输入提示词，可引用上游变量')}
        >
          <PromptVariableTree
            onInserted={(content) => {
              handleChange({ content });
            }}
          />
        </PromptEditor>
      </PromptEditorInteractionBoundary>
      <Modal
        open={largeEditorOpen}
        title={interfaceCopy('编辑提示词模板')}
        overlaySize="wide"
        className="agent-prompt-template-large-editor-modal"
        bodyLayout="canvas"
        okText={interfaceCopy('完成')}
        okButtonProps={{ 'aria-label': '完成' }}
        cancelButtonProps={{ style: { display: 'none' } }}
        destroyOnHidden
        keyboard
        onCancel={closeLargeEditor}
        onOk={closeLargeEditor}
      >
        <PromptEditorInteractionBoundary>
          <div
            className="agent-prompt-template-large-editor"
            role="group"
            aria-label={interfaceCopy('提示词模板大屏编辑器')}
          >
            <PromptEditor
              value={{ type: 'template', content: largeEditorDraft }}
              onChange={updateLargeEditorDraft}
              hasError={fieldState.invalid || promptRequired}
              placeholder={interfaceCopy('输入提示词，可引用上游变量')}
              expanded
            >
              <PromptVariableTree
                onInserted={(content) => {
                  updateLargeEditorDraft({ content });
                }}
              />
            </PromptEditor>
          </div>
        </PromptEditorInteractionBoundary>
      </Modal>
    </>
  );
}

function ModelCallConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const advanced = useContext(NodeAdvancedContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  return (
    <div className="agent-flow-node-semantic-form" data-node-form-signature="model-generation">
      <Field<string>
        name="config.modelCall.instructions"
        render={({ field }: FieldRenderProps<string>) => (
          <ModelInstructionsControl
            nodeId={nodeId}
            value={field.value ?? ''}
            onChange={field.onChange}
          />
        )}
      />
      <Field<string>
        name="config.modelCall.modelDependencyId"
        render={({ field }: FieldRenderProps<string>) => (
          <ModelResourceControl
            nodeId={nodeId}
            label={interfaceCopy('使用哪个模型')}
            validationReason="model_required"
            value={field.value ?? ''}
            resources={resources}
          />
        )}
      />
      <Field<ModelParameters | undefined>
        name="config.modelCall.parameters"
        render={({ field }: FieldRenderProps<ModelParameters | undefined>) => (
          <MoreSettings label={interfaceCopy('采样与格式')}>
            <ConfigAdvancedGroup title={interfaceCopy('模型采样参数')}>
              <ModelParametersControl value={field.value} onChange={field.onChange} />
            </ConfigAdvancedGroup>
          </MoreSettings>
        )}
      />
      {advanced ? (
        <MoreSettings revealForValidation={validationReasons.has('model_input_required')}>
          {advanced}
        </MoreSettings>
      ) : null}
    </div>
  );
}

function ModelInstructionsControl({
  nodeId,
  value,
  onChange
}: {
  nodeId: string;
  value: string;
  onChange: FieldChange<string>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [draft, setDraft] = useState(value);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const focusedRef = useRef(false);
  const composingRef = useRef(false);
  const draftRef = useRef(value);
  const externalValueRef = useRef(value);

  useEffect(() => {
    externalValueRef.current = value;
    if (!focusedRef.current && !composingRef.current && !fullscreenOpen) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [fullscreenOpen, value]);

  const commit = (next: string) => {
    if (next === externalValueRef.current) return;
    externalValueRef.current = next;
    onChange(next);
  };

  const updateDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };

  const closeFullscreen = () => {
    commit(draftRef.current);
    setFullscreenOpen(false);
  };

  return (
    <>
      <FormControl
        label={interfaceCopy('这一步要做什么')}
        extra={
          <Button
            type="text"
            size="small"
            icon={<Maximize2 size={13} />}
            aria-label={interfaceCopy('大屏编辑系统提示词')}
            onClick={() => setFullscreenOpen(true)}
          >
            {interfaceCopy('大屏编辑')}
          </Button>
        }
      >
        <Input.TextArea
          value={draft}
          autoSize={{ minRows: 4, maxRows: 10 }}
          aria-label={interfaceCopy('这一步要做什么')}
          placeholder={interfaceCopy('输入任务要求')}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const next = event.currentTarget.value;
            updateDraft(next);
            commit(next);
          }}
          onChange={(event) => {
            const next = event.target.value;
            updateDraft(next);
            if (!composingRef.current) commit(next);
          }}
          onBlur={(event) => {
            focusedRef.current = false;
            composingRef.current = false;
            commit(event.currentTarget.value);
          }}
        />
      </FormControl>
      <Modal
        open={fullscreenOpen}
        title={interfaceCopy('编辑系统提示词')}
        overlaySize="wide"
        className="agent-model-instructions-modal"
        bodyLayout="canvas"
        okText={interfaceCopy('完成')}
        okButtonProps={{ 'aria-label': '完成' }}
        cancelButtonProps={{ style: { display: 'none' } }}
        destroyOnHidden
        keyboard
        onCancel={closeFullscreen}
        onOk={closeFullscreen}
      >
        <Editor
          height="100%"
          language="plaintext"
          path={`workflow-node-${nodeId}-system-prompt.txt`}
          value={draft}
          options={{
            ariaLabel: '系统提示词大屏编辑器',
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: 'on'
          }}
          onChange={(next) => updateDraft(next ?? '')}
        />
      </Modal>
    </>
  );
}

export function patchModelParameters<T extends ModelCallConfig>(
  value: T,
  patch: Partial<ModelParameters>
): T {
  const parameters: ModelParameters = { ...(value.parameters ?? {}) };
  const apply = <K extends keyof ModelParameters>(key: K, next: ModelParameters[K]) => {
    if (!(key in patch)) return;
    if (next === undefined) {
      delete parameters[key];
    } else {
      parameters[key] = next;
    }
  };
  apply('temperatureMilli', patch.temperatureMilli);
  apply('topPMilli', patch.topPMilli);
  apply('maxOutputTokens', patch.maxOutputTokens);
  apply('frequencyPenaltyMilli', patch.frequencyPenaltyMilli);
  apply('presencePenaltyMilli', patch.presencePenaltyMilli);
  apply('topK', patch.topK);
  apply('responseFormat', patch.responseFormat);
  const result = { ...value };
  if (Object.keys(parameters).length === 0) {
    delete result.parameters;
  } else {
    result.parameters = parameters;
  }
  return result as T;
}

// Milli-int controls mirror the governed wire contract: 700 means 0.7. Clearing
// a field deletes the key, so canonical JSON and digests stay identical to an
// unset parameter.
export function ModelParametersControl({
  value,
  onChange
}: {
  value?: ModelParameters;
  onChange: FieldChange<ModelParameters | undefined>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const patch = (change: Partial<ModelParameters>) => {
    onChange(patchModelParameters({ modelDependencyId: '', parameters: value }, change).parameters);
  };
  return (
    <>
      <NumberControl
        label={interfaceCopy('温度 temperature')}
        hint="0–2000，相当于 0–2.0；越高回答越发散"
        min={0}
        max={2000}
        step={50}
        value={value?.temperatureMilli}
        onChange={(temperatureMilli) => patch({ temperatureMilli })}
      />
      <NumberControl
        label={interfaceCopy('核采样 top_p')}
        hint="0–1000，相当于 0–1.0"
        min={0}
        max={1000}
        step={50}
        value={value?.topPMilli}
        onChange={(topPMilli) => patch({ topPMilli })}
      />
      <NumberControl
        label={interfaceCopy('频率惩罚 frequency_penalty')}
        hint="-2000–2000，相当于 -2.0–2.0；负值更容易重复用词"
        min={-2000}
        max={2000}
        step={50}
        value={value?.frequencyPenaltyMilli}
        onChange={(frequencyPenaltyMilli) => patch({ frequencyPenaltyMilli })}
      />
      <NumberControl
        label={interfaceCopy('话题惩罚 presence_penalty')}
        hint="-2000–2000，相当于 -2.0–2.0；正值更容易切换话题"
        min={-2000}
        max={2000}
        step={50}
        value={value?.presencePenaltyMilli}
        onChange={(presencePenaltyMilli) => patch({ presencePenaltyMilli })}
      />
      <NumberControl
        label={interfaceCopy('候选 token 数 top_k')}
        hint="留空跟随模型默认"
        min={0}
        max={1000}
        value={value?.topK}
        onChange={(topK) => patch({ topK })}
      />
      <ChoiceControl
        label={interfaceCopy('输出格式')}
        value={value?.responseFormat ?? ''}
        options={[
          { label: interfaceCopy('跟随服务默认'), value: '' },
          { label: interfaceCopy('纯文本'), value: 'text' },
          { label: interfaceCopy('JSON 对象'), value: 'json_object' }
        ]}
        onChange={(responseFormat) =>
          patch({ responseFormat: responseFormat === '' ? undefined : responseFormat })
        }
      />
    </>
  );
}

// Mirrors Coze's per-node SettingOnError block: one bounded policy editor that
// applies to every executable node kind flagged in NODE_FORM_PROFILES.
export function FailurePolicyControl() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // The outputs subscription wraps the policy field so the mode switch can
  // seed one default per declared output without an effect-driven form write.
  return (
    <Field<WorkflowNodeSpec['outputs']>
      name="outputs"
      render={({ field: outputsField }: FieldRenderProps<WorkflowNodeSpec['outputs']>) => {
        const outputs = (outputsField.value ?? []).map(({ name }) => name);
        return (
          <Field<FailurePolicy>
            name="failurePolicy"
            render={({ field }: FieldRenderProps<FailurePolicy>) => {
              const policy = field.value ?? {};
              const patch = (change: Partial<FailurePolicy>) => {
                const next: FailurePolicy = { ...policy, ...change };
                // Keep the normalize default explicit so the form always shows
                // the effective mode.
                next.mode ??= 'fail';
                if (next.mode !== 'defaultValue') {
                  // Other modes must not carry defaults: the schema rejects
                  // them and stale values would block the save.
                  delete next.defaults;
                } else if (next.defaults === undefined && outputs.length > 0) {
                  next.defaults = outputs.map((output) => ({
                    output,
                    value: { kind: 'null' } as ScalarValue
                  }));
                }
                field.onChange(next);
              };
              return (
                <>
                  <ChoiceControl
                    label={interfaceCopy('失败时如何处理')}
                    value={policy.mode ?? 'fail'}
                    options={[
                      { label: interfaceCopy('终止流程'), value: 'fail' },
                      { label: interfaceCopy('转到错误出口'), value: 'errorPort' },
                      { label: interfaceCopy('用默认值继续'), value: 'defaultValue' }
                    ]}
                    onChange={(mode) => patch({ mode })}
                  />
                  <NumberControl
                    label={interfaceCopy('最多尝试次数')}
                    hint="包含首次执行；留空只执行 1 次，上限 100"
                    min={1}
                    max={100}
                    value={policy.maxAttempts}
                    onChange={(maxAttempts) => patch({ maxAttempts })}
                  />
                  <DurationControl
                    label={interfaceCopy('节点超时时间')}
                    hint="0 表示不限制"
                    min={0}
                    max={86_400}
                    value={policy.timeoutSeconds}
                    onChange={(timeoutSeconds) => patch({ timeoutSeconds })}
                  />
                  {policy.mode === 'defaultValue' ? (
                    <FailureDefaultsControl
                      outputs={outputs}
                      defaults={policy.defaults}
                      onDefaults={(defaults) => patch({ defaults })}
                    />
                  ) : null}
                </>
              );
            }}
          />
        );
      }}
    />
  );
}

// One scalar editor per declared output: exhausting the attempt budget in
// defaultValue mode publishes exactly this envelope on the success port.
function FailureDefaultsControl({
  outputs,
  defaults,
  onDefaults
}: {
  outputs: string[];
  defaults: FailureDefault[] | undefined;
  onDefaults: (defaults: FailureDefault[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (outputs.length === 0) {
    return <Text type="secondary">{interfaceCopy('该节点没有声明输出，无法用默认值继续。')}</Text>;
  }
  const byOutput = new Map((defaults ?? []).map((entry) => [entry.output, entry.value]));
  const update = (output: string, value: ScalarValue) => {
    byOutput.set(output, value);
    onDefaults(
      outputs
        .map((name) => ({ output: name, value: byOutput.get(name) ?? { kind: 'null' as const } }))
        .sort((left, right) => (left.output < right.output ? -1 : 1))
    );
  };
  return (
    <div className="agent-flow-node-field-grid">
      {outputs.flatMap((output) => {
        const value = byOutput.get(output) ?? { kind: 'null' as const };
        return [
          <FormControl
            key={`${output}-kind`}
            label={interfaceCopy('默认值类型 · {{v0}}', { v0: output })}
          >
            <Select<ScalarValue['kind']>
              size="small"
              value={value.kind}
              aria-label={interfaceCopy('{{v0}} 默认值类型', { v0: output })}
              options={[
                { label: interfaceCopy('文本'), value: 'string' },
                { label: interfaceCopy('整数'), value: 'integer' },
                { label: interfaceCopy('小数'), value: 'number' },
                { label: interfaceCopy('是 / 否'), value: 'boolean' },
                { label: interfaceCopy('空值'), value: 'null' }
              ]}
              onChange={(kind) => update(output, defaultScalarValue(kind))}
            />
          </FormControl>,
          <FormControl
            key={`${output}-value`}
            label={interfaceCopy('默认值 · {{v0}}', { v0: output })}
          >
            {value.kind === 'string' ? (
              <Input
                value={value.string ?? ''}
                aria-label={interfaceCopy('{{v0}} 默认值', { v0: output })}
                onChange={(event) => update(output, { kind: 'string', string: event.target.value })}
              />
            ) : null}
            {value.kind === 'integer' ? (
              <InputNumber
                value={value.integer}
                precision={0}
                aria-label={interfaceCopy('{{v0}} 默认值', { v0: output })}
                onChange={(integer) =>
                  update(output, { kind: 'integer', integer: integer ?? undefined })
                }
              />
            ) : null}
            {value.kind === 'number' ? (
              <Input
                value={value.number}
                inputMode="decimal"
                aria-label={interfaceCopy('{{v0}} 默认值', { v0: output })}
                placeholder="0.0"
                onChange={(event) => update(output, { kind: 'number', number: event.target.value })}
              />
            ) : null}
            {value.kind === 'boolean' ? (
              <Segmented
                block
                size="small"
                value={value.boolean === false ? 'false' : 'true'}
                aria-label={interfaceCopy('{{v0}} 默认值', { v0: output })}
                options={[
                  { label: interfaceCopy('是'), value: 'true' },
                  { label: interfaceCopy('否'), value: 'false' }
                ]}
                onChange={(next) => update(output, { kind: 'boolean', boolean: next === 'true' })}
              />
            ) : null}
            {value.kind === 'null' ? <Text type="secondary">{interfaceCopy('空值')}</Text> : null}
          </FormControl>
        ];
      })}
    </div>
  );
}

function ModelResourceControl({
  nodeId,
  label,
  hint,
  validationReason,
  value,
  resources
}: {
  nodeId: string;
  label: string;
  hint?: string;
  validationReason: 'model_required';
  value: string;
  resources: FlowgramNodeResources;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const normalizedValue = (resources.fixedModelCatalogIds?.[value] ?? value).trim().toLowerCase();
  const resolvedValue =
    normalizedValue && normalizedValue !== 'model-unresolved' ? normalizedValue : undefined;
  // Authoring view omits protocol-graph fields; openai.chat pin is resolved on
  // model selection via revisions, not by filtering the picker list here.
  const options: {
    value: string;
    label: import('react').ReactNode;
    searchLabel?: string;
    disabled?: boolean;
  }[] = resources.models.flatMap((model) => {
    const catalogId = model.modelCatalogId?.trim();
    if (!catalogId) return [];
    return [
      {
        value: catalogId.toLowerCase(),
        label: (
          <ModelLabel
            model={model}
          >{`${model.displayName || model.modelId} · ${model.providerName}`}</ModelLabel>
        ),
        searchLabel: `${model.displayName || model.modelId} ${model.providerName}`
      }
    ];
  });
  const currentAvailable = resolvedValue
    ? options.some((option) => option.value === resolvedValue)
    : true;
  if (resolvedValue && !currentAvailable) {
    options.unshift({
      value: resolvedValue,
      label:
        !resources.modelsLoading && !resources.modelsError ? interfaceCopy('模型已失效') : value,
      disabled: true
    });
  }
  const pending = resources.modelBindingNodeIds?.has(nodeId) ?? false;
  const error = resources.modelBindingErrors?.get(nodeId);
  const missing = !resolvedValue;
  const validationActive = validationReasons.has(validationReason);

  return (
    <FormControl
      label={label}
      hint={hint}
      validationReason={validationActive ? validationReason : undefined}
      error={validationActive ? '选择一个已授权模型。' : undefined}
    >
      <Select
        showSearch={{ optionFilterProp: 'searchLabel' }}
        value={resolvedValue}
        placeholder={interfaceCopy('选择已授权模型')}
        aria-label={label}
        options={options}
        loading={Boolean(resources.modelsLoading) || pending}
        disabled={pending}
        status={
          validationActive || error
            ? 'error'
            : resources.modelsError || missing || (!currentAvailable && !resources.modelsLoading)
              ? 'warning'
              : undefined
        }
        aria-invalid={validationActive || Boolean(error)}
        notFoundContent={
          resources.modelsLoading
            ? '正在加载模型…'
            : resources.modelsError
              ? '模型列表暂时不可用'
              : '当前没有已授权模型'
        }
        popupMatchSelectWidth={360}
        onChange={(modelCatalogId) => {
          resources.onSelectModel?.(nodeId, modelCatalogId);
        }}
      />
      <ResourceLoadWarning
        message={resources.modelsError}
        retryLabel="模型"
        onRetry={resources.onRetryModels}
      />
      {error ? (
        <StatusNotice
          as="span"
          tone="error"
          className="agent-flow-node-resource-error"
          role="alert"
        >
          {error}
        </StatusNotice>
      ) : missing && !resources.modelsLoading && !validationActive ? (
        <span className="agent-flow-node-field-guidance">
          {interfaceCopy('先选择模型，这一步才能运行。')}
        </span>
      ) : null}
      {!resources.modelsLoading &&
      !resources.modelsError &&
      options.length === 0 &&
      resources.managementUrls?.models ? (
        <span className="agent-flow-node-resource-action">
          <ResourceManagementLink href={resources.managementUrls.models}>
            {interfaceCopy('去授权模型')}
          </ResourceManagementLink>
        </span>
      ) : null}
    </FormControl>
  );
}

function TransformConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const transformReason = (
    ['transform_expression_required', 'transform_output_invalid'] as const
  ).find((reason) => validationReasons.has(reason));
  return (
    <ConfigObject<TransformConfig>
      name="config.transform"
      signature="data-expression"
      render={(value, onChange) => (
        <ExpressionControl
          label={interfaceCopy('结果表达式')}
          value={value.expression}
          onChange={(expression) => onChange({ ...value, expression })}
          validationReason={transformReason}
          validationError={
            transformReason === 'transform_expression_required'
              ? '选择上游内容并设置转换结果。'
              : transformReason
                ? '转换结果与输出数据结构不一致。'
                : undefined
          }
        />
      )}
    />
  );
}

const TEXT_OPERATION_OPTIONS: Array<{ label: string; value: TextOperation }> = [
  {
    get label() {
      return interfaceCopy('拆分（文本 → 数组）');
    },
    value: 'split'
  },
  {
    get label() {
      return interfaceCopy('合并（数组 → 文本）');
    },
    value: 'join'
  },
  {
    get label() {
      return interfaceCopy('替换内容');
    },
    value: 'replace'
  },
  {
    get label() {
      return interfaceCopy('正则提取');
    },
    value: 'regexExtract'
  },
  {
    get label() {
      return interfaceCopy('去除首尾空白');
    },
    value: 'trim'
  },
  {
    get label() {
      return interfaceCopy('转大写');
    },
    value: 'upper'
  },
  {
    get label() {
      return interfaceCopy('转小写');
    },
    value: 'lower'
  }
];

const TEXT_REGEX_FLAG_OPTIONS = [
  {
    get label() {
      return interfaceCopy('区分大小写');
    },
    value: ''
  },
  {
    get label() {
      return interfaceCopy('忽略大小写');
    },
    value: 'i'
  }
];

// Switching operations reclaims the argument block: only the owning operation
// keeps its fields, so a saved config never carries arguments that backend
// validation would reject as belonging to another operation.
function changeTextOperation(value: TextOperationConfig, op: TextOperation): TextOperationConfig {
  const next: TextOperationConfig = { input: value.input, op };
  if (op === 'split' || op === 'join') {
    next.separator = value.separator ?? '';
  }
  if (op === 'replace') {
    next.oldValue = value.oldValue ?? '';
    next.newValue = value.newValue ?? '';
  }
  if (op === 'regexExtract') {
    next.pattern = value.pattern ?? '';
    next.flags = value.flags ?? '';
  }
  return next;
}

function TextOperationConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const inputReason = (['text_input_required', 'text_input_invalid'] as const).find((reason) =>
    validationReasons.has(reason)
  );
  const operationErrorReason = (['text_args_invalid', 'text_output_invalid'] as const).find(
    (reason) => validationReasons.has(reason)
  );
  return (
    <ConfigObject<TextOperationConfig>
      name="config.text"
      signature="text-operation"
      render={(value, onChange) => (
        <>
          <ExpressionControl
            label={interfaceCopy('要处理的文本')}
            value={value.input}
            onChange={(input) => onChange({ ...value, input })}
            validationReason={inputReason}
            validationError={
              inputReason === 'text_input_required'
                ? '先选择上游内容。'
                : inputReason
                  ? '当前内容不是可处理的文本或数组。'
                  : undefined
            }
          />
          <FormControl
            label={interfaceCopy('处理方式')}
            validationReason={operationErrorReason}
            error={
              operationErrorReason === 'text_args_invalid'
                ? '参数与所选处理方式不匹配。'
                : operationErrorReason
                  ? '输出数据类型与该处理方式不匹配，请调整输出结构。'
                  : undefined
            }
          >
            <Select<TextOperation>
              value={value.op}
              options={TEXT_OPERATION_OPTIONS}
              onChange={(op) => onChange(changeTextOperation(value, op))}
            />
          </FormControl>
          {(value.op === 'split' || value.op === 'join') && (
            <TextControl
              label={interfaceCopy('分隔符')}
              hint={value.op === 'split' ? '留空则逐字拆分' : '留空则直接拼接'}
              value={value.separator ?? ''}
              onChange={(separator) => onChange({ ...value, separator })}
            />
          )}
          {value.op === 'replace' && (
            <>
              <TextControl
                label={interfaceCopy('查找内容')}
                value={value.oldValue ?? ''}
                onChange={(oldValue) => onChange({ ...value, oldValue })}
              />
              <TextControl
                label={interfaceCopy('替换为')}
                hint="留空即删除查找内容"
                value={value.newValue ?? ''}
                onChange={(newValue) => onChange({ ...value, newValue })}
              />
            </>
          )}
          {value.op === 'regexExtract' && (
            <>
              <TextControl
                label={interfaceCopy('正则表达式')}
                hint="支持 Go 与 JavaScript 的公共子集"
                value={value.pattern ?? ''}
                placeholder={interfaceCopy('例如 ([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)')}
                mono
                onChange={(pattern) => onChange({ ...value, pattern })}
              />
              <FormControl label={interfaceCopy('匹配选项')}>
                <Select
                  value={value.flags ?? ''}
                  options={TEXT_REGEX_FLAG_OPTIONS}
                  onChange={(flags) => onChange({ ...value, flags })}
                />
              </FormControl>
            </>
          )}
        </>
      )}
    />
  );
}

const JSON_OPERATION_OPTIONS: Array<{ label: string; value: JsonOperation }> = [
  {
    get label() {
      return interfaceCopy('解析（文本 → 数据）');
    },
    value: 'parse'
  },
  {
    get label() {
      return interfaceCopy('序列化（数据 → 文本）');
    },
    value: 'stringify'
  }
];

function JsonOperationConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const inputReason = (['json_input_required', 'json_input_invalid'] as const).find((reason) =>
    validationReasons.has(reason)
  );
  const schemaInvalid = validationReasons.has('json_schema_invalid');
  return (
    <ConfigObject<JsonOperationConfig>
      name="config.json"
      signature="json-operation"
      render={(value, onChange) => (
        <>
          <ExpressionControl
            label={
              value.op === 'parse'
                ? interfaceCopy('要解析的 JSON 文本')
                : interfaceCopy('要序列化的数据')
            }
            value={value.input}
            onChange={(input) => onChange({ ...value, input })}
            validationReason={inputReason}
            validationError={
              inputReason === 'json_input_required'
                ? '先选择上游内容。'
                : inputReason
                  ? '当前内容类型与所选操作不匹配。'
                  : undefined
            }
          />
          <FormControl
            label={interfaceCopy('处理方式')}
            validationReason={
              validationReasons.has('json_output_invalid') ? 'json_output_invalid' : undefined
            }
            error={
              validationReasons.has('json_output_invalid')
                ? '「序列化」的输出需要是文本，请调整输出结构。'
                : undefined
            }
          >
            <Select<JsonOperation>
              value={value.op}
              options={JSON_OPERATION_OPTIONS}
              onChange={(op) => {
                if (op === value.op) {
                  return;
                }
                if (op === 'stringify') {
                  // stringify forbids the inline schema; drop it on switch.
                  const next: JsonOperationConfig = { ...value, op };
                  delete next.schema;
                  onChange(next);
                  return;
                }
                onChange({ ...value, op, schema: value.schema ?? EMPTY_JSON_SCHEMA });
              }}
            />
          </FormControl>
          {value.op === 'parse' && (
            <SchemaJsonControl
              value={value.schema ?? EMPTY_JSON_SCHEMA}
              onChange={(schema) => onChange({ ...value, schema })}
              validationError={schemaInvalid ? '数据结构不是有效的结构声明。' : undefined}
            />
          )}
        </>
      )}
    />
  );
}

const EMPTY_JSON_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [],
  required: []
};

/**
 * The inline parse schema is a closed structural declaration, so it is edited
 * as JSON in a plain textarea. Local draft state keeps half-typed JSON from
 * thrashing the node config; only a complete parse updates the field.
 */
function SchemaJsonControl({
  value,
  onChange,
  validationError,
  label = '解析后的数据结构',
  hint = '声明期望的字段与类型，解析结果不符合时节点失败'
}: {
  value: ValueSchema;
  onChange: FieldChange<ValueSchema>;
  validationError?: string;
  label?: string;
  hint?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [draft, setDraft] = useState(() => JSON.stringify(value, null, 2));
  const [parseError, setParseError] = useState<string>();
  const error = validationError ?? parseError;
  useEffect(() => {
    const nextDraft = JSON.stringify(value, null, 2);
    setDraft((currentDraft) => (currentDraft === nextDraft ? currentDraft : nextDraft));
    setParseError(undefined);
  }, [value]);
  function changeDraft(next: string) {
    setDraft(next);
    try {
      onChange(parseValueSchema(JSON.parse(next)));
      setParseError(undefined);
    } catch (error) {
      setParseError(
        interfaceCopy('结构声明无效：{{v0}}', {
          v0: workflowFailureText(error, 'JSON 结构无效，修正前不会保存。')
        })
      );
    }
  }
  return (
    <FormControl
      label={label}
      hint={hint}
      validationReason={error ? 'json_schema_invalid' : undefined}
      error={error}
    >
      <Input.TextArea
        className="agent-flow-node-json-schema"
        aria-label={label}
        value={draft}
        rows={8}
        spellCheck={false}
        onChange={(event) => changeDraft(event.target.value)}
      />
    </FormControl>
  );
}

function ConditionConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <ConfigObject<ConditionConfig>
      name="config.condition"
      signature="condition-branches"
      render={(value, onChange) => (
        <div className="agent-flow-node-decision">
          <PredicateList
            label={interfaceCopy('条件分支')}
            addLabel="添加条件分支"
            items={value.branches}
            onChange={(branches) => {
              onChange({ ...value, branches });
              resources.onChangeDecisionBranches?.(nodeId, branches, value.defaultPort);
            }}
          />
          <DecisionFallback port={value.defaultPort} />
        </div>
      )}
    />
  );
}

function RouterConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <ConfigObject<RouterConfig>
      name="config.router"
      signature="priority-router"
      render={(value, onChange) => (
        <div className="agent-flow-node-decision">
          <PredicateList
            label={interfaceCopy('路由规则')}
            addLabel="添加路由规则"
            items={value.routes}
            onChange={(routes) => {
              onChange({ ...value, routes });
              resources.onChangeDecisionBranches?.(nodeId, routes, value.defaultPort);
            }}
          />
          <DecisionFallback port={value.defaultPort} />
        </div>
      )}
    />
  );
}

function LoopConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const collectionReason = (['loop_collection_required', 'loop_collection_invalid'] as const).find(
    (reason) => validationReasons.has(reason)
  );
  return (
    <ConfigObject<LoopConfig>
      name="config.loop"
      signature="bounded-loop"
      render={(value, onChange) => (
        <>
          <ExpressionControl
            label={interfaceCopy('要逐项处理的数据')}
            value={value.collection}
            onChange={(collection) => onChange({ ...value, collection })}
            validationReason={collectionReason}
            validationError={
              collectionReason === 'loop_collection_required'
                ? '选择一个上游数组，或填写至少一项固定数据。'
                : collectionReason
                  ? '当前内容不是数组，请重新选择。'
                  : undefined
            }
          />
        </>
      )}
      advancedTitle="当前项变量与聚合"
      renderAdvanced={(value, onChange) => (
        <>
          <TextControl
            label={interfaceCopy('当前项变量名')}
            value={value.itemName}
            placeholder="item"
            onChange={(itemName) => onChange({ ...value, itemName })}
          />
          <IterativeAggregationList
            label={interfaceCopy('循环聚合')}
            empty="暂无聚合；循环体内的输出仅在单轮内可用。"
            hint="聚合名需与「数据输出」一一对应；每一轮结束时按所选模式归并来源值"
            sourceHint="循环体内节点的输出，格式：节点ID.输出名，例如 model-call.response"
            aggregations={value.aggregations}
            onChange={(aggregations) => onChange({ ...value, aggregations })}
          />
        </>
      )}
    />
  );
}

// IterativeAggregationList is the shared done-run aggregation editor of every
// iterative node (Loop and Batch): one row per declared output, closed mode
// family, separator owned by join alone.
function IterativeAggregationList({
  label,
  empty,
  hint,
  sourceHint,
  aggregations,
  onChange
}: {
  label: string;
  empty: string;
  hint: string;
  sourceHint: string;
  aggregations: LoopAggregation[];
  onChange: (aggregations: LoopAggregation[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ListControl
      label={label}
      count={aggregations.length}
      empty={empty}
      hint={hint}
      addLabel="添加聚合"
      onAdd={() =>
        onChange([
          ...aggregations,
          {
            outputName: `aggregated-${aggregations.length + 1}`,
            mode: 'collect',
            sourceReference: ''
          }
        ])
      }
    >
      {aggregations.map((aggregation, index) => (
        <div className="agent-flow-node-list-item" key={`${aggregation.outputName}-${index}`}>
          <div className="agent-flow-node-list-item-heading">
            <span>
              {interfaceCopy('聚合 #')}
              {index + 1} · {LOOP_AGGREGATION_MODE_LABELS[aggregation.mode]}
            </span>
            <ConfirmActionButton
              type="text"
              size="small"
              icon={<Trash2 size={13} />}
              aria-label={interfaceCopy('删除聚合{{v0}}', { v0: index + 1 })}
              onConfirm={() => onChange(aggregations.filter((_, candidate) => candidate !== index))}
            />
          </div>
          <TextControl
            label={interfaceCopy('聚合输出名')}
            value={aggregation.outputName}
            onChange={(outputName) =>
              onChange(replaceAt(aggregations, index, { ...aggregation, outputName }))
            }
          />
          <ChoiceControl
            label={interfaceCopy('聚合方式')}
            value={aggregation.mode}
            options={LOOP_AGGREGATION_MODE_OPTIONS}
            onChange={(mode) => {
              const next = { ...aggregation, mode: mode as LoopAggregation['mode'] };
              // A stale separator on other modes blocks the save; join
              // starts from the most common newline join.
              if (mode === 'join') {
                next.separator ??= '\n';
              } else {
                delete next.separator;
              }
              onChange(replaceAt(aggregations, index, next));
            }}
          />
          {aggregation.mode === 'join' ? (
            <TextControl
              label={interfaceCopy('拼接分隔符')}
              hint="留空直接拼接；常用换行或逗号"
              value={aggregation.separator ?? ''}
              onChange={(separator) =>
                onChange(replaceAt(aggregations, index, { ...aggregation, separator }))
              }
            />
          ) : null}
          <TextControl
            label={interfaceCopy('来源引用')}
            hint={sourceHint}
            value={aggregation.sourceReference}
            onChange={(sourceReference) =>
              onChange(replaceAt(aggregations, index, { ...aggregation, sourceReference }))
            }
          />
        </div>
      ))}
    </ListControl>
  );
}

function BatchConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const collectionReason = (
    ['batch_collection_required', 'batch_collection_invalid'] as const
  ).find((reason) => validationReasons.has(reason));
  return (
    <ConfigObject<BatchConfig>
      name="config.batch"
      signature="chunked-batch"
      render={(value, onChange) => (
        <>
          <ExpressionControl
            label={interfaceCopy('要分批处理的数据')}
            value={value.collection}
            onChange={(collection) => onChange({ ...value, collection })}
            validationReason={collectionReason}
            validationError={
              collectionReason === 'batch_collection_required'
                ? '选择一个上游数组，或填写至少一项固定数据。'
                : collectionReason
                  ? '当前内容不是数组，请重新选择。'
                  : undefined
            }
          />
          <NumberControl
            label={interfaceCopy('每批处理多少项')}
            min={1}
            max={64}
            value={value.batchSize}
            onChange={(batchSize) => onChange({ ...value, batchSize: batchSize ?? 1 })}
          />
        </>
      )}
      advancedTitle="当前批变量与聚合"
      renderAdvanced={(value, onChange) => (
        <>
          <TextControl
            label={interfaceCopy('当前批变量名')}
            value={value.itemName}
            placeholder="items"
            onChange={(itemName) => onChange({ ...value, itemName })}
          />
          <IterativeAggregationList
            label={interfaceCopy('批量聚合')}
            empty="暂无聚合；批量体内的输出仅在单批内可用。"
            hint="聚合名需与「数据输出」一一对应；每批结束时按所选模式归并来源值"
            sourceHint="批量体内节点的输出，格式：节点ID.输出名，例如 model-call.response"
            aggregations={value.aggregations}
            onChange={(aggregations) => onChange({ ...value, aggregations })}
          />
        </>
      )}
    />
  );
}

function ToolLoopConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const toolCallsReason = (['tool_loop_calls_required', 'tool_loop_calls_invalid'] as const).find(
    (reason) => validationReasons.has(reason)
  );
  return (
    <ConfigObject<ToolLoopConfig>
      name="config.toolLoop"
      signature="tool-turn-loop"
      render={(value, onChange) => (
        <>
          <ExpressionControl
            label={interfaceCopy('工具调用表达式')}
            value={value.toolCalls}
            onChange={(toolCalls) => onChange({ ...value, toolCalls })}
            expectedSchemaRef="#/schemas/ModelToolCalls"
            validationReason={toolCallsReason}
            validationError={
              toolCallsReason === 'tool_loop_calls_required'
                ? '选择循环体内模型步骤输出的工具调用数组。'
                : toolCallsReason
                  ? '当前内容不是工具调用数组，请重新选择。'
                  : undefined
            }
          />
        </>
      )}
    />
  );
}

function VariableAggregatorConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<VariableAggregatorConfig>
      name="config.variableAggregator"
      signature="variable-aggregation"
      render={(value, onChange) => (
        <ListControl
          label={interfaceCopy('聚合分组')}
          count={value.groups.length}
          empty="暂无聚合分组；每个分组按来源顺序取第一个有值的上游输出。"
          hint="聚合名需与「数据输出」一一对应；来源按从上到下的顺序命中"
          addLabel="添加分组"
          onAdd={() =>
            onChange({
              ...value,
              groups: [
                ...value.groups,
                { outputName: `aggregated-${value.groups.length + 1}`, sources: [''] }
              ]
            })
          }
        >
          {value.groups.map((group, index) => (
            <div className="agent-flow-node-list-item" key={`${group.outputName}-${index}`}>
              <div className="agent-flow-node-list-item-heading">
                <span>
                  {interfaceCopy('分组 #')}
                  {index + 1}
                  {interfaceCopy(' · 取首个有值的来源')}
                </span>
                <ConfirmActionButton
                  type="text"
                  size="small"
                  icon={<Trash2 size={13} />}
                  aria-label={interfaceCopy('删除分组{{v0}}', { v0: index + 1 })}
                  onConfirm={() =>
                    onChange({
                      ...value,
                      groups: value.groups.filter((_, candidate) => candidate !== index)
                    })
                  }
                />
              </div>
              <TextControl
                label={interfaceCopy('聚合输出名')}
                value={group.outputName}
                onChange={(outputName) =>
                  onChange({
                    ...value,
                    groups: replaceAt(value.groups, index, { ...group, outputName })
                  })
                }
              />
              <StringListControl
                label={interfaceCopy('来源引用')}
                value={group.sources}
                placeholder={interfaceCopy('例如：model-call.response')}
                onChange={(sources) =>
                  onChange({
                    ...value,
                    groups: replaceAt(value.groups, index, { ...group, sources })
                  })
                }
              />
            </div>
          ))}
        </ListControl>
      )}
    />
  );
}

function IntentDetectorConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <ConfigObject<IntentDetectorConfig>
      name="config.intentDetector"
      signature="intent-detection"
      render={(value, onChange) => (
        <>
          <ModelResourceControl
            nodeId={nodeId}
            label={interfaceCopy('使用哪个模型识别意图')}
            hint="模型把输入归类到下方声明的意图"
            validationReason="model_required"
            value={value.modelDependencyId}
            resources={resources}
          />
          <ListControl
            label={interfaceCopy('识别意图')}
            count={value.intents.length}
            empty="暂无意图；每个意图对应一个输出分支，识别失败会走未识别分支。"
            hint="意图名称会生成同名分支；说明与示例语句帮助模型理解每种意图"
            addLabel="添加意图"
            onAdd={() =>
              onChange({
                ...value,
                intents: [
                  ...value.intents,
                  { name: `intent-${value.intents.length + 1}`, description: '', examples: [] }
                ]
              })
            }
          >
            {value.intents.map((intent, index) => (
              <div className="agent-flow-node-list-item" key={`${intent.name}-${index}`}>
                <div className="agent-flow-node-list-item-heading">
                  <span>
                    {interfaceCopy('意图 #')}
                    {index + 1}
                    {interfaceCopy(' · 生成分支「')}
                    {intent.name}」
                  </span>
                  <ConfirmActionButton
                    type="text"
                    size="small"
                    icon={<Trash2 size={13} />}
                    aria-label={interfaceCopy('删除意图{{v0}}', { v0: index + 1 })}
                    onConfirm={() =>
                      onChange({
                        ...value,
                        intents: value.intents.filter((_, candidate) => candidate !== index)
                      })
                    }
                  />
                </div>
                <TextControl
                  label={interfaceCopy('意图名称')}
                  hint="小写字母、数字、- 或 _；修改后需重新连接同名分支"
                  mono
                  value={intent.name}
                  onChange={(name) =>
                    onChange({
                      ...value,
                      intents: replaceAt(value.intents, index, { ...intent, name })
                    })
                  }
                />
                <TextControl
                  label={interfaceCopy('意图说明')}
                  hint="描述什么样的话属于这个意图"
                  value={intent.description ?? ''}
                  placeholder={interfaceCopy('例如：客户要求退回款项')}
                  onChange={(description) =>
                    onChange({
                      ...value,
                      intents: replaceAt(value.intents, index, {
                        ...intent,
                        description: description || undefined
                      })
                    })
                  }
                />
                <StringListControl
                  label={interfaceCopy('示例语句')}
                  value={intent.examples ?? []}
                  placeholder={interfaceCopy('例如：我要退款')}
                  onChange={(examples) =>
                    onChange({
                      ...value,
                      intents: replaceAt(value.intents, index, { ...intent, examples })
                    })
                  }
                />
              </div>
            ))}
          </ListControl>
          <section
            className="agent-flow-node-decision-fallback"
            aria-label={interfaceCopy('未识别分支')}
            title={interfaceCopy('控制出口：{{v0}}', { v0: value.defaultPort })}
          >
            <span>{interfaceCopy('未识别时进入')}</span>
            <div>
              <strong>{workflowControlPortLabel(value.defaultPort)}</strong>
            </div>
          </section>
        </>
      )}
    />
  );
}

function ParallelConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const nodeDisplayLabels = buildWorkflowNodeDisplayLabels(resources.nodes ?? []);
  const joinOptions = (resources.nodes ?? []).flatMap((node) =>
    node.id !== nodeId && node.kind === 'Join'
      ? [{ value: node.id, label: nodeDisplayLabels.get(node.id) ?? interfaceCopy('汇聚') }]
      : []
  );
  return (
    <ConfigObject<ParallelConfig>
      name="config.parallel"
      signature="parallel-branches"
      render={(value, onChange) => (
        <>
          <StringListControl
            label={interfaceCopy('独立路径')}
            value={value.branches}
            placeholder={interfaceCopy('例如：research')}
            onChange={(branches) => {
              onChange({ ...value, branches });
              resources.onChangeParallelBranches?.(nodeId, branches);
            }}
          />
          <ResourceSelectControl
            label={interfaceCopy('结果汇聚到')}
            value={value.joinNodeId}
            placeholder={interfaceCopy('选择汇聚节点')}
            emptyText="先添加一个汇聚节点"
            unresolvedValues={['join-unresolved']}
            unavailableLabel="原汇聚节点已不可用"
            options={joinOptions}
            onChange={(joinNodeId) => {
              onChange({ ...value, joinNodeId });
              resources.onPairStructuredJoin?.(nodeId, joinNodeId);
            }}
          />
        </>
      )}
    />
  );
}

function JoinConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const nodeDisplayLabels = buildWorkflowNodeDisplayLabels(resources.nodes ?? []);
  const sourceOptions = (resources.nodes ?? []).flatMap((node) => {
    if (node.id === nodeId) return [];
    if (!isStructuredJoinSourceKind(node.kind)) return [];
    return [
      {
        value: node.id,
        label:
          nodeDisplayLabels.get(node.id) ??
          STRUCTURED_SOURCE_LABELS[node.kind] ??
          interfaceCopy('分支节点')
      }
    ];
  });
  return (
    <ConfigObject<JoinConfig>
      name="config.join"
      signature="structured-join"
      render={(value, onChange) => {
        const sourceKind = resources.nodes?.find((node) => node.id === value.sourceNodeId)?.kind;
        const exclusiveSource =
          sourceKind !== undefined &&
          sourceKind !== 'Parallel' &&
          isStructuredJoinSourceKind(sourceKind);
        return (
          <>
            <ResourceSelectControl
              label={interfaceCopy('分支来源')}
              value={value.sourceNodeId}
              placeholder={interfaceCopy('选择有分支出口的节点')}
              emptyText="先添加一个分支节点"
              unresolvedValues={['parallel-unresolved']}
              unavailableLabel="原分支来源已不可用"
              options={sourceOptions}
              onChange={(sourceNodeId) => {
                const nextSourceKind = resources.nodes?.find(
                  (node) => node.id === sourceNodeId
                )?.kind;
                const mode =
                  nextSourceKind !== undefined &&
                  nextSourceKind !== 'Parallel' &&
                  isStructuredJoinSourceKind(nextSourceKind)
                    ? 'any'
                    : value.mode;
                onChange({ ...value, sourceNodeId, mode });
                resources.onPairStructuredJoin?.(sourceNodeId, nodeId);
              }}
            />
            <ChoiceControl
              label={interfaceCopy('完成条件')}
              value={value.mode}
              options={
                exclusiveSource
                  ? [{ label: interfaceCopy('任一分支完成'), value: 'any' }]
                  : [
                      { label: interfaceCopy('等待全部'), value: 'all' },
                      { label: interfaceCopy('任一完成'), value: 'any' }
                    ]
              }
              onChange={(mode) => onChange({ ...value, mode: mode as JoinConfig['mode'] })}
            />
            <BranchSummary
              branches={value.branches}
              sourceSelected={value.sourceNodeId !== 'parallel-unresolved'}
            />
          </>
        );
      }}
      advancedTitle="分支结果合并"
      renderAdvanced={(value, onChange) => (
        <ListControl
          label={interfaceCopy('合并规则')}
          count={value.merges.length}
          empty="暂无合并；分支结果不会写入节点输出。"
          hint="合并名需与「数据输出」一一对应"
          addLabel="添加合并"
          onAdd={() =>
            onChange({
              ...value,
              merges: [
                ...value.merges,
                {
                  outputName: `merged-${value.merges.length + 1}`,
                  strategy: value.mode === 'any' ? 'select' : 'object',
                  sources: []
                }
              ]
            })
          }
        >
          {value.merges.map((merge, index) => {
            const patchMerge = (next: JoinMerge) =>
              onChange({ ...value, merges: replaceAt(value.merges, index, next) });
            return (
              <div className="agent-flow-node-list-item" key={`${merge.outputName}-${index}`}>
                <div className="agent-flow-node-list-item-heading">
                  <span>
                    {interfaceCopy('合并 #')}
                    {index + 1}
                  </span>
                  <ConfirmActionButton
                    type="text"
                    size="small"
                    icon={<Trash2 size={13} />}
                    aria-label={interfaceCopy('删除合并{{v0}}', { v0: index + 1 })}
                    onConfirm={() =>
                      onChange({
                        ...value,
                        merges: value.merges.filter((_, candidate) => candidate !== index)
                      })
                    }
                  />
                </div>
                <TextControl
                  label={interfaceCopy('合并输出名')}
                  value={merge.outputName}
                  onChange={(outputName) => patchMerge({ ...merge, outputName })}
                />
                <ChoiceControl
                  label={interfaceCopy('合并策略')}
                  value={merge.strategy}
                  options={
                    value.mode === 'any'
                      ? [{ label: interfaceCopy('取首先完成的分支'), value: 'select' }]
                      : [{ label: interfaceCopy('组合全部分支结果'), value: 'object' }]
                  }
                  onChange={(strategy) => patchMerge({ ...merge, strategy })}
                />
                <ListControl
                  label={interfaceCopy('分支来源')}
                  count={merge.sources.length}
                  empty="尚未选择分支来源。"
                  hint={value.branches.length === 0 ? '请先配置至少一条分支。' : undefined}
                  addLabel="添加来源"
                  addDisabled={value.branches.length === 0}
                  onAdd={() =>
                    patchMerge({
                      ...merge,
                      sources: [
                        ...merge.sources,
                        {
                          branch: value.branches[0]!,
                          sourceReference: JOIN_SOURCE_UNRESOLVED_REFERENCE
                        }
                      ]
                    })
                  }
                >
                  {merge.sources.map((source, sourceIndex) => (
                    <div
                      className="agent-flow-node-list-item"
                      key={`${source.branch}-${sourceIndex}`}
                    >
                      <div className="agent-flow-node-list-item-heading">
                        <span>
                          {interfaceCopy('来源 #')}
                          {sourceIndex + 1}
                        </span>
                        <ConfirmActionButton
                          type="text"
                          size="small"
                          icon={<Trash2 size={13} />}
                          aria-label={interfaceCopy('删除合并{{v0}}的来源{{v1}}', {
                            v0: index + 1,
                            v1: sourceIndex + 1
                          })}
                          onConfirm={() =>
                            patchMerge({
                              ...merge,
                              sources: merge.sources.filter(
                                (_, candidate) => candidate !== sourceIndex
                              )
                            })
                          }
                        />
                      </div>
                      <FormControl label={interfaceCopy('分支')}>
                        <Select
                          value={source.branch || undefined}
                          placeholder={interfaceCopy('选择分支')}
                          aria-label={interfaceCopy('合并{{v0}}来源{{v1}}的分支', {
                            v0: index + 1,
                            v1: sourceIndex + 1
                          })}
                          options={value.branches.map((branch) => ({
                            value: branch,
                            label: branch
                          }))}
                          onChange={(branch) =>
                            patchMerge({
                              ...merge,
                              sources: replaceAt(merge.sources, sourceIndex, {
                                ...source,
                                branch
                              })
                            })
                          }
                        />
                      </FormControl>
                      <TextControl
                        label={interfaceCopy('来源引用')}
                        hint="分支内节点的输出，格式：节点ID.输出名，例如 model-call.response"
                        value={
                          source.sourceReference === JOIN_SOURCE_UNRESOLVED_REFERENCE
                            ? ''
                            : source.sourceReference
                        }
                        onChange={(sourceReference) =>
                          patchMerge({
                            ...merge,
                            sources: replaceAt(merge.sources, sourceIndex, {
                              ...source,
                              sourceReference:
                                sourceReference.trim() === ''
                                  ? JOIN_SOURCE_UNRESOLVED_REFERENCE
                                  : sourceReference
                            })
                          })
                        }
                      />
                    </div>
                  ))}
                </ListControl>
              </div>
            );
          })}
        </ListControl>
      )}
    />
  );
}

function BranchSummary({
  branches,
  sourceSelected
}: {
  branches: readonly string[];
  sourceSelected: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={interfaceCopy('参与分支')}>
      <div className="agent-flow-node-branch-summary">
        {branches.length > 0 ? (
          branches.map((branch, index) => <span key={`${branch}:${index}`}>{branch}</span>)
        ) : (
          <small>
            {sourceSelected ? interfaceCopy('未添加分支') : interfaceCopy('未选择来源')}
          </small>
        )}
      </div>
    </FormControl>
  );
}

function pluginResourceOptions(
  resources: readonly WorkflowPluginResource[] | undefined,
  operation?: string
) {
  const available = operation
    ? workflowPluginResourcesForOperation(resources ?? [], operation)
    : (resources ?? []);
  return available.map((resource) => ({
    value: resource.bindingId,
    label: `${resource.name} · ${resource.kind === 'plugin' ? '插件' : resource.kind === 'native' ? '平台' : '技能'}`
  }));
}

function PluginConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const pluginRequired = validationReasons.has('plugin_required');
  const operationUnavailable = validationReasons.has('plugin_operation_unavailable');
  const options = pluginResourceOptions(resources.plugins);
  return (
    <ConfigObject<PluginCallConfig>
      name="config.pluginCall"
      signature="plugin-operation"
      sharedAdvancedPlacement="inline"
      render={(value, onChange) => {
        const selectedResource = resources.plugins?.find(
          ({ bindingId }) => bindingId === value.pluginBindingId
        );
        const operationOptions = (selectedResource?.operations ?? []).map((operation) => ({
          value: operation,
          label: pluginOperationLabel(operation)
        }));
        return (
          <>
            <ResourceSelectControl
              label={interfaceCopy('插件')}
              value={value.pluginBindingId}
              placeholder={interfaceCopy('选择插件或技能')}
              emptyText="当前没有可运行的插件或技能"
              loading={resources.pluginsLoading}
              loadError={resources.pluginsError}
              retryLabel="插件"
              onRetry={resources.onRetryPlugins}
              error={resources.pluginBindingErrors?.get(nodeId)}
              validationReason={pluginRequired ? 'plugin_required' : undefined}
              validationError={pluginRequired ? '先选择要调用的插件。' : undefined}
              unresolvedValues={['plugin-unresolved']}
              unavailableLabel="原插件已不可用"
              options={options}
              onChange={(pluginBindingId) => {
                const resource = resources.plugins?.find(
                  ({ bindingId }) => bindingId === pluginBindingId
                );
                const operation = resource
                  ? workflowPluginOperationForResource(resource, value.operation)
                  : value.operation;
                if (resources.onSelectPlugin)
                  resources.onSelectPlugin(nodeId, pluginBindingId, operation);
                else onChange({ ...value, pluginBindingId, operation });
              }}
              action={
                !resources.pluginsLoading && options.length === 0 ? (
                  <ResourceManagementLinks resources={resources} />
                ) : undefined
              }
            />
            <FormControl
              label={interfaceCopy('执行操作')}
              validationReason={operationUnavailable ? 'plugin_operation_unavailable' : undefined}
              error={operationUnavailable ? '这个操作已不可用，请重新选择。' : undefined}
            >
              <Select
                value={selectedResource ? value.operation : undefined}
                aria-label={interfaceCopy('执行操作')}
                placeholder={interfaceCopy('选择操作')}
                disabled={!selectedResource}
                options={operationOptions}
                status={operationUnavailable ? 'error' : undefined}
                popupMatchSelectWidth={320}
                onChange={(operation: string) => {
                  if (!selectedResource) return;
                  onChange({ ...value, operation });
                  resources.onSelectPlugin?.(nodeId, selectedResource.bindingId, operation);
                }}
              />
            </FormControl>
          </>
        );
      }}
    />
  );
}

const ENTERPRISE_OPERATION_OPTIONS: Record<
  'WebhookCall' | 'SendEmail' | 'SendMessage' | 'DocumentOperation' | 'SpreadsheetOperation',
  { label: string; value: string }[]
> = {
  WebhookCall: [
    {
      get label() {
        return interfaceCopy('发送请求');
      },
      value: 'request'
    }
  ],
  SendEmail: [
    {
      get label() {
        return interfaceCopy('发送邮件');
      },
      value: 'send-email'
    }
  ],
  SendMessage: [
    {
      get label() {
        return interfaceCopy('发送消息');
      },
      value: 'send-message'
    }
  ],
  DocumentOperation: [
    {
      get label() {
        return interfaceCopy('创建文档');
      },
      value: 'create-document'
    },
    {
      get label() {
        return interfaceCopy('读取文档');
      },
      value: 'read-document'
    },
    {
      get label() {
        return interfaceCopy('更新文档');
      },
      value: 'update-document'
    }
  ],
  SpreadsheetOperation: [
    {
      get label() {
        return interfaceCopy('读取数据');
      },
      value: 'read-rows'
    },
    {
      get label() {
        return interfaceCopy('追加数据');
      },
      value: 'append-rows'
    },
    {
      get label() {
        return interfaceCopy('更新数据');
      },
      value: 'update-rows'
    }
  ]
};

function EnterpriseActionConfiguration({
  kind,
  nodeId
}: {
  kind: keyof typeof ENTERPRISE_OPERATION_OPTIONS;
  nodeId: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const configurationRequired = validationReasons.has('enterprise_configuration_required');
  const operationUnavailable = validationReasons.has('plugin_operation_unavailable');
  return (
    <ConfigObject<EnterpriseActionConfig>
      name="config.enterpriseAction"
      signature={NODE_FORM_PROFILES[kind].signature}
      render={(value, onChange) => {
        const extensionResource = resources.plugins?.find(
          ({ bindingId }) => bindingId === value.pluginBindingId
        );
        return (
          <>
            <ChoiceControl
              label={interfaceCopy('配置方式')}
              value={value.setupMode}
              options={[
                { label: interfaceCopy('企业连接'), value: 'connection' },
                ...(kind === 'WebhookCall'
                  ? [{ label: interfaceCopy('直接配置'), value: 'direct' }]
                  : []),
                { label: interfaceCopy('可选扩展'), value: 'extension' }
              ]}
              onChange={(setupMode) => {
                const nextMode = setupMode as EnterpriseActionConfig['setupMode'];
                onChange({
                  setupMode: nextMode,
                  operation:
                    nextMode === 'extension'
                      ? value.operation
                      : (ENTERPRISE_OPERATION_OPTIONS[kind][0]?.value ?? value.operation),
                  ...(nextMode === 'connection'
                    ? { connectionId: value.connectionId ?? 'connection-unresolved' }
                    : {}),
                  ...(nextMode === 'direct'
                    ? { endpoint: value.endpoint ?? '', method: value.method ?? 'POST' }
                    : {}),
                  ...(nextMode === 'extension'
                    ? { pluginBindingId: value.pluginBindingId ?? 'plugin-unresolved' }
                    : {})
                });
              }}
            />
            {value.setupMode === 'connection' ? (
              <TextControl
                label={interfaceCopy('企业连接')}
                value={value.connectionId ?? ''}
                placeholder={interfaceCopy('例如：feishu-office')}
                validationReason={
                  configurationRequired ? 'enterprise_configuration_required' : undefined
                }
                error={configurationRequired ? '填写一个可用的企业连接标识。' : undefined}
                onChange={(connectionId) => onChange({ ...value, connectionId })}
              />
            ) : null}
            {value.setupMode === 'direct' ? (
              <>
                <TextControl
                  label={interfaceCopy('Webhook 地址')}
                  hint="仅支持 HTTPS"
                  value={value.endpoint ?? ''}
                  placeholder="https://example.com/webhooks/..."
                  validationReason={
                    configurationRequired ? 'enterprise_configuration_required' : undefined
                  }
                  error={configurationRequired ? '填写有效的 HTTPS Webhook 地址。' : undefined}
                  onChange={(endpoint) => onChange({ ...value, endpoint })}
                />
                <ChoiceControl
                  label={interfaceCopy('请求方法')}
                  value={value.method ?? 'POST'}
                  options={[
                    { label: 'POST', value: 'POST' },
                    { label: 'PUT', value: 'PUT' },
                    { label: 'PATCH', value: 'PATCH' }
                  ]}
                  onChange={(method) =>
                    onChange({ ...value, method: method as EnterpriseActionConfig['method'] })
                  }
                />
              </>
            ) : null}
            {value.setupMode === 'extension' ? (
              <ResourceSelectControl
                label={interfaceCopy('扩展插件')}
                value={value.pluginBindingId ?? ''}
                placeholder={interfaceCopy('选择可选扩展')}
                emptyText="当前没有可用扩展"
                loading={resources.pluginsLoading}
                loadError={resources.pluginsError}
                onRetry={resources.onRetryPlugins}
                retryLabel="扩展插件"
                error={resources.pluginBindingErrors?.get(nodeId)}
                validationReason={
                  configurationRequired ? 'enterprise_configuration_required' : undefined
                }
                validationError={configurationRequired ? '选择一个可用的扩展插件。' : undefined}
                unresolvedValues={['plugin-unresolved', '']}
                unavailableLabel="原扩展插件已不可用"
                options={pluginResourceOptions(resources.plugins)}
                onChange={(pluginBindingId) => {
                  const resource = resources.plugins?.find(
                    ({ bindingId }) => bindingId === pluginBindingId
                  );
                  const operation = resource
                    ? workflowPluginOperationForResource(resource, value.operation)
                    : value.operation;
                  if (resources.onSelectPlugin)
                    resources.onSelectPlugin(nodeId, pluginBindingId, operation);
                  else onChange({ ...value, pluginBindingId, operation });
                }}
              />
            ) : null}
            <FormControl
              label={interfaceCopy('业务操作')}
              validationReason={operationUnavailable ? 'plugin_operation_unavailable' : undefined}
              error={operationUnavailable ? '这个操作已不可用，请重新选择。' : undefined}
            >
              <Select
                value={value.operation}
                status={operationUnavailable ? 'error' : undefined}
                options={
                  value.setupMode === 'extension' && extensionResource
                    ? extensionResource.operations.map((operation) => ({
                        label: pluginOperationLabel(operation),
                        value: operation
                      }))
                    : ENTERPRISE_OPERATION_OPTIONS[kind]
                }
                onChange={(operation) => {
                  onChange({ ...value, operation });
                  if (value.setupMode === 'extension' && value.pluginBindingId) {
                    resources.onSelectPlugin?.(nodeId, value.pluginBindingId, operation);
                  }
                }}
              />
            </FormControl>
          </>
        );
      }}
    />
  );
}

function KnowledgeConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const knowledgeRequired = validationReasons.has('knowledge_source_required');
  const options = pluginResourceOptions(resources.plugins, 'retrieve');
  return (
    <ConfigObject<KnowledgeRetrieveConfig>
      name="config.knowledgeRetrieve"
      signature="knowledge-retrieval"
      sharedAdvancedPlacement="inline"
      render={(value, onChange) => (
        <ResourceSelectControl
          label={interfaceCopy('知识插件')}
          value={value.pluginBindingId}
          placeholder={interfaceCopy('选择插件或技能')}
          emptyText="当前没有支持知识检索的插件或技能"
          loading={resources.pluginsLoading}
          loadError={resources.pluginsError}
          retryLabel="插件"
          onRetry={resources.onRetryPlugins}
          error={resources.pluginBindingErrors?.get(nodeId)}
          validationReason={knowledgeRequired ? 'knowledge_source_required' : undefined}
          validationError={knowledgeRequired ? '先选择一个可用的知识检索插件。' : undefined}
          unresolvedValues={['knowledge-unresolved']}
          unavailableLabel="原知识插件已不可用"
          options={options}
          onChange={(pluginBindingId) => {
            if (resources.onSelectPlugin)
              resources.onSelectPlugin(nodeId, pluginBindingId, 'retrieve');
            else onChange({ ...value, pluginBindingId, operation: 'retrieve' });
          }}
          action={
            !resources.pluginsLoading && options.length === 0 ? (
              <ResourceManagementLinks resources={resources} />
            ) : undefined
          }
        />
      )}
    />
  );
}

function pluginOperationLabel(operation: string) {
  switch (operation) {
    case 'invoke':
      return '通用调用 · invoke';
    case 'retrieve':
      return '知识检索 · retrieve';
    case 'search':
      return '搜索 · search';
    case 'summarize':
      return '总结 · summarize';
    case 'recall_context':
      return '召回上下文 · recall_context';
    case 'append_message':
      return '写入消息 · append_message';
    default:
      return operation;
  }
}

function MemoryReadConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const advanced = useContext(NodeAdvancedContext);
  return (
    <div className="agent-flow-node-semantic-form" data-node-form-signature="session-memory-recall">
      <MemoryContractSummary label={interfaceCopy('记忆来源')} value="当前运行会话" />
      {advanced}
    </div>
  );
}

function MemoryWriteConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const advanced = useContext(NodeAdvancedContext);
  return (
    <div className="agent-flow-node-semantic-form" data-node-form-signature="session-memory-append">
      <MemoryContractSummary label={interfaceCopy('写入位置')} value="当前运行会话" />
      {advanced}
    </div>
  );
}

function MemoryContractSummary({ label, value }: { label: string; value: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={label}>
      <div className="agent-flow-node-contract-summary">
        <strong>{value}</strong>
      </div>
    </FormControl>
  );
}

function AgentCallConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const channelLabels: Record<WorkflowAgentRevisionResource['releaseChannel'], string> = {
    stable: '正式',
    beta: '测试',
    canary: '灰度'
  };
  const options = (resources.agentRevisions ?? []).map((revision) => ({
    value: revision.revisionId,
    label: `${revision.agentName} · ${channelLabels[revision.releaseChannel]}`
  }));
  return (
    <ConfigObject<AgentCallConfig>
      name="config.agentCall"
      signature="agent-delegation"
      render={(value, onChange) => (
        <ResourceSelectControl
          label={interfaceCopy('智能体')}
          value={value.agentDependencyId}
          placeholder={interfaceCopy('选择已发布智能体')}
          emptyText="当前没有可调用的已发布智能体"
          loading={resources.agentRevisionsLoading}
          loadError={resources.agentRevisionsError}
          retryLabel="智能体"
          onRetry={resources.onRetryAgentRevisions}
          error={resources.agentBindingErrors?.get(nodeId)}
          unresolvedValues={['agent-unresolved']}
          options={options}
          onChange={(agentDependencyId) => {
            onChange({ ...value, agentDependencyId });
            resources.onSelectAgent?.(nodeId, agentDependencyId);
          }}
          action={
            !resources.agentRevisionsLoading &&
            options.length === 0 &&
            resources.managementUrls?.agents ? (
              <ResourceManagementLink href={resources.managementUrls.agents}>
                {interfaceCopy('去发布智能体')}
              </ResourceManagementLink>
            ) : undefined
          }
        />
      )}
      advancedTitle="调用方式"
      renderAdvanced={(value, onChange) => (
        <ChoiceControl
          label={interfaceCopy('执行方式')}
          value={value.mode}
          options={[
            { label: interfaceCopy('同步等待'), value: 'synchronous' },
            { label: interfaceCopy('异步触发'), value: 'asynchronous' }
          ]}
          onChange={(mode) => onChange({ ...value, mode: mode as AgentCallConfig['mode'] })}
        />
      )}
    />
  );
}

function SubWorkflowConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const options = (resources.workflowRevisions ?? []).map((revision) => ({
    value: revision.revisionId,
    label: revision.workflowName
  }));
  return (
    <ConfigObject<SubWorkflowConfig>
      name="config.subWorkflow"
      signature="workflow-delegation"
      render={(value, onChange) => (
        <ResourceSelectControl
          label={interfaceCopy('工作流')}
          value={value.workflowDependencyId}
          placeholder={interfaceCopy('选择已发布工作流')}
          emptyText="当前没有可调用的已发布工作流"
          loading={resources.workflowRevisionsLoading}
          loadError={resources.workflowRevisionsError}
          retryLabel="工作流"
          onRetry={resources.onRetryWorkflowRevisions}
          error={resources.workflowBindingErrors?.get(nodeId)}
          unresolvedValues={['workflow-unresolved']}
          options={options}
          onChange={(workflowDependencyId) => {
            onChange({ workflowDependencyId });
            resources.onSelectWorkflow?.(nodeId, workflowDependencyId);
          }}
          action={
            !resources.workflowRevisionsLoading &&
            options.length === 0 &&
            resources.managementUrls?.workflows ? (
              <ResourceManagementLink href={resources.managementUrls.workflows}>
                {interfaceCopy('去发布工作流')}
              </ResourceManagementLink>
            ) : undefined
          }
        />
      )}
      advancedTitle="调用方式与补偿"
      renderAdvanced={(value, onChange) => (
        <>
          <ChoiceControl
            label={interfaceCopy('执行方式')}
            value={value.mode ?? 'synchronous'}
            options={[
              { label: interfaceCopy('同步等待'), value: 'synchronous' },
              { label: interfaceCopy('异步触发'), value: 'asynchronous' }
            ]}
            onChange={(mode) =>
              onChange({
                ...value,
                mode: mode as NonNullable<SubWorkflowConfig['mode']>
              })
            }
          />
          <Text type="secondary">
            {interfaceCopy(
              '同步等待：父流程等子流程结束后用其输出端口继续。异步触发：节点立即完成，输出为子流程执行标识。'
            )}
          </Text>
          <ResourceSelectControl
            label={interfaceCopy('补偿工作流')}
            hint="父流程回滚本节点时，取消子流程并派发该补偿流程"
            value={value.compensation?.workflowDependencyId ?? ''}
            placeholder={interfaceCopy('选择补偿工作流（可选）')}
            emptyText="当前没有可调用的已发布工作流"
            loading={resources.workflowRevisionsLoading}
            loadError={resources.workflowRevisionsError}
            retryLabel="工作流"
            onRetry={resources.onRetryWorkflowRevisions}
            unresolvedValues={['workflow-unresolved']}
            options={options.filter((option) => option.value !== value.workflowDependencyId)}
            onChange={(workflowDependencyId) => {
              resources.onSelectWorkflowCompensation?.(nodeId, workflowDependencyId);
            }}
          />
        </>
      )}
    />
  );
}

function HumanApprovalConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<HumanApprovalConfig>
      name="config.humanApproval"
      signature="human-approval"
      render={(value, onChange) => <ApprovalPolicySummary value={value} onChange={onChange} />}
      advancedTitle="等待时限"
      renderAdvanced={(value, onChange) => (
        <DurationControl
          label={interfaceCopy('最长等待')}
          hint="超过后进入超时分支"
          min={1}
          max={2_592_000}
          value={value.timeoutSeconds}
          onChange={(timeoutSeconds) => onChange({ ...value, timeoutSeconds: timeoutSeconds ?? 1 })}
        />
      )}
    />
  );
}

function ApprovalPolicySummary({
  value,
  onChange
}: {
  value: HumanApprovalConfig;
  onChange: FieldChange<HumanApprovalConfig>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const approverRequired = validationReasons.has('approval_approver_required');
  const approverOptions = (resources.members ?? [])
    .filter(({ status }) => status === 'active')
    .map((member) => ({
      value: member.id,
      label: member.displayName ? `${member.displayName} · ${member.email}` : member.email,
      disabled: false
    }));
  // Select otherwise renders the saved user ID while the directory is unavailable.
  for (const id of value.approverUserIds ?? []) {
    if (!approverOptions.some((option) => option.value === id)) {
      approverOptions.push({
        value: id,
        label: resources.membersLoading
          ? interfaceCopy('正在读取审批人…')
          : interfaceCopy('审批人信息不可用'),
        disabled: true
      });
    }
  }
  const unresolved = value.policyRef === 'policy://approval/unresolved' || !value.policyRef.trim();
  useEffect(() => {
    if (!unresolved) return;
    onChange({ ...value, policyRef: TENANT_APPROVAL_POLICY_REF });
  }, [onChange, unresolved, value]);

  return (
    <>
      <FormControl
        label={interfaceCopy('审批人')}
        validationReason={approverRequired ? 'approval_approver_required' : undefined}
        error={approverRequired ? '至少选择一位审批人。' : undefined}
      >
        <Select
          mode="multiple"
          showSearch={{ optionFilterProp: 'label' }}
          allowClear
          aria-label={interfaceCopy('审批人')}
          value={value.approverUserIds ?? []}
          loading={resources.membersLoading}
          status={resources.membersError || approverRequired ? 'error' : undefined}
          placeholder={
            resources.membersLoading
              ? interfaceCopy('正在加载通讯录…')
              : interfaceCopy('@ 选择审批人')
          }
          options={approverOptions}
          onChange={(approverUserIds) => onChange({ ...value, approverUserIds })}
        />
        {resources.membersError ? (
          <Button type="link" size="small" onClick={resources.onRetryMembers}>
            {interfaceCopy('通讯录加载失败，点击重试')}
          </Button>
        ) : null}
      </FormControl>
      <FormControl label={interfaceCopy('签署方式')} hint="或签：任一决定；会签：全部同意">
        <Segmented
          block
          value={value.approvalMode ?? 'any'}
          options={[
            { label: interfaceCopy('或签'), value: 'any' },
            { label: interfaceCopy('会签'), value: 'all' }
          ]}
          onChange={(approvalMode) =>
            onChange({
              ...value,
              approvalMode: approvalMode as HumanApprovalConfig['approvalMode']
            })
          }
        />
      </FormControl>
      <FormControl label={interfaceCopy('治理策略')}>
        <div className="agent-flow-node-policy-summary">
          <strong>
            {unresolved ? interfaceCopy('正在应用租户审批策略') : interfaceCopy('租户默认审批策略')}
          </strong>
        </div>
      </FormControl>
    </>
  );
}

function WaitConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<WaitConfig>
      name="config.wait"
      signature="durable-wait"
      render={(value, onChange) => (
        <DurationControl
          label={interfaceCopy('等待时长')}
          min={0}
          max={31_536_000}
          value={value.durationSeconds}
          onChange={(durationSeconds) =>
            onChange({
              ...value,
              durationSeconds,
              timeoutSeconds: Math.max(value.timeoutSeconds, durationSeconds, 1)
            })
          }
        />
      )}
      advancedTitle="超时分支"
      renderAdvanced={(value, onChange) => (
        <DurationControl
          label={interfaceCopy('最长等待')}
          hint="超过后进入超时分支"
          min={1}
          max={31_536_000}
          value={value.timeoutSeconds}
          onChange={(timeoutSeconds) => onChange({ ...value, timeoutSeconds: timeoutSeconds ?? 1 })}
        />
      )}
    />
  );
}

function ScheduleConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<ScheduleConfig>
      name="config.schedule"
      signature="cron-schedule"
      render={(value, onChange) => (
        <TextControl
          label={interfaceCopy('执行周期')}
          hint="Cron：分 时 日 月 周"
          value={value.cron}
          placeholder="0 * * * *"
          mono
          onChange={(cron) => onChange({ ...value, cron })}
        />
      )}
      advancedTitle="时区"
      renderAdvanced={(value, onChange) => (
        <TextControl
          label={interfaceCopy('执行时区')}
          value={value.timezone}
          placeholder="Asia/Shanghai"
          onChange={(timezone) => onChange({ ...value, timezone })}
        />
      )}
    />
  );
}

function EventReceiveConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<EventReceiveConfig>
      name="config.eventReceive"
      signature="event-subscription"
      render={(value, onChange) => (
        <TextControl
          label={interfaceCopy('事件类型')}
          hint="使用小写字母、数字、- 或 _"
          value={value.eventType}
          placeholder={interfaceCopy('例如 order-paid')}
          onChange={(eventType) => onChange({ ...value, eventType })}
        />
      )}
      advancedTitle="等待时限"
      renderAdvanced={(value, onChange) => (
        <DurationControl
          label={interfaceCopy('最长等待')}
          hint="超过后进入超时分支"
          min={1}
          max={31_536_000}
          value={value.timeoutSeconds}
          onChange={(timeoutSeconds) => onChange({ ...value, timeoutSeconds: timeoutSeconds ?? 1 })}
        />
      )}
    />
  );
}

function CheckpointConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ConfigObject<CheckpointConfig>
      name="config.checkpoint"
      signature="state-checkpoint"
      render={(value, onChange) => (
        <TextControl
          label={interfaceCopy('检查点名称')}
          hint="小写字母、数字、- 或 _，用于恢复与审计"
          value={value.name}
          placeholder={interfaceCopy('例如 before-publish')}
          onChange={(name) => onChange({ ...value, name })}
        />
      )}
    />
  );
}

// Question rides the wait substrate: the question body is an expression, the
// options list is an optional closed choice set, and the deadline converts to
// the timeout branch. Answers arrive through the question-answer endpoint and
// publish the answer envelope as the resumed node's output.
function QuestionConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const questionRequired = validationReasons.has('question_text_required');
  return (
    <ConfigObject<QuestionConfig>
      name="config.question"
      signature="human-question"
      render={(value, onChange) => (
        <QuestionSummary value={value} onChange={onChange} questionRequired={questionRequired} />
      )}
      advancedTitle="等待时限"
      renderAdvanced={(value, onChange) => (
        <DurationControl
          label={interfaceCopy('最长等待')}
          hint="超过后进入超时分支"
          min={1}
          max={86_400}
          value={value.timeoutSeconds}
          onChange={(timeoutSeconds) =>
            onChange({ ...value, timeoutSeconds: timeoutSeconds ?? 60 })
          }
        />
      )}
    />
  );
}

function QuestionSummary({
  value,
  onChange,
  questionRequired
}: {
  value: QuestionConfig;
  onChange: FieldChange<QuestionConfig>;
  questionRequired: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const options = value.options ?? [];
  return (
    <>
      <ExpressionControl
        label={interfaceCopy('要提出的问题')}
        expectedSchemaRef="#/schemas/Text"
        value={value.question}
        validationReason={questionRequired ? 'question_text_required' : undefined}
        validationError={questionRequired ? '请填写要向执行发起人提出的问题。' : undefined}
        onChange={(question) => onChange({ ...value, question })}
      />
      <FormControl label={interfaceCopy('选项列表')} hint="最多 10 个；留空表示自由作答">
        <Select
          mode="tags"
          allowClear
          aria-label={interfaceCopy('问题选项')}
          value={options}
          maxCount={10}
          tokenSeparators={['\n']}
          placeholder={interfaceCopy('输入选项后回车，例如 继续')}
          onChange={(options) => onChange({ ...value, options })}
        />
      </FormControl>
    </>
  );
}

function CompensateConfiguration({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const nodeDisplayLabels = buildWorkflowNodeDisplayLabels(resources.nodes ?? []);
  const options = (resources.nodes ?? []).flatMap((node) => {
    if (node.id === nodeId || (node.kind !== 'AgentCall' && node.kind !== 'ArtifactExecution')) {
      return [];
    }
    return [
      {
        value: node.id,
        label:
          nodeDisplayLabels.get(node.id) ??
          (node.kind === 'AgentCall' ? interfaceCopy('智能体调用') : interfaceCopy('自定义执行'))
      }
    ];
  });
  return (
    <ConfigObject<CompensateConfig>
      name="config.compensate"
      signature="side-effect-compensation"
      render={(value, onChange) => (
        <ResourceSelectControl
          label={interfaceCopy('需要撤销的步骤')}
          value={value.targetNodeId}
          placeholder={interfaceCopy('选择节点')}
          emptyText="当前没有可撤销的步骤"
          unresolvedValues={['node-unresolved']}
          options={options}
          onChange={(targetNodeId) => onChange({ ...value, targetNodeId })}
        />
      )}
    />
  );
}

function ArtifactExecutionConfiguration() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <ConfigObject<ArtifactExecutionConfig>
      name="config.artifactExecution"
      signature="artifact-service"
      render={(value, onChange) => (
        <ResourceSelectControl
          label={interfaceCopy('执行服务')}
          value={value.artifactDependencyId}
          placeholder={interfaceCopy('选择已验证的执行服务')}
          emptyText="当前没有可用的执行服务"
          unresolvedValues={['artifact-unresolved']}
          options={(resources.artifacts ?? []).map((artifact) => ({
            value: artifact.dependencyId,
            label: artifact.name
          }))}
          onChange={(artifactDependencyId) => onChange({ ...value, artifactDependencyId })}
        />
      )}
      advancedTitle="服务与配置"
      renderAdvanced={(value, onChange) => (
        <>
          <TextControl
            label={interfaceCopy('服务名称')}
            value={value.serviceName}
            placeholder={interfaceCopy('例如 api')}
            onChange={(serviceName) => onChange({ ...value, serviceName })}
          />
          <ArtifactConfigurationList
            items={value.configuration}
            onChange={(configuration) => onChange({ ...value, configuration })}
          />
        </>
      )}
    />
  );
}

function ConfigObject<T>({
  name,
  signature,
  render,
  advancedTitle,
  renderAdvanced,
  sharedAdvancedPlacement = 'more'
}: {
  name: string;
  signature: string;
  render: (value: T, onChange: FieldChange<T>) => ReactNode;
  advancedTitle?: string;
  renderAdvanced?: (value: T, onChange: FieldChange<T>) => ReactNode;
  sharedAdvancedPlacement?: 'inline' | 'more';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const sharedAdvanced = useContext(NodeAdvancedContext);
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const revealAdvancedForValidation = validationReasons.has('model_input_required');
  return (
    <Field<T>
      name={name}
      render={({ field }: FieldRenderProps<T>) => (
        <div className="agent-flow-node-semantic-form" data-node-form-signature={signature}>
          {render(field.value, field.onChange)}
          {sharedAdvancedPlacement === 'inline' ? sharedAdvanced : null}
          {renderAdvanced || (sharedAdvancedPlacement === 'more' && sharedAdvanced) ? (
            <MoreSettings revealForValidation={revealAdvancedForValidation}>
              {renderAdvanced ? (
                <ConfigAdvancedGroup title={advancedTitle ?? interfaceCopy('节点参数')}>
                  {renderAdvanced(field.value, field.onChange)}
                </ConfigAdvancedGroup>
              ) : null}
              {sharedAdvancedPlacement === 'more' ? sharedAdvanced : null}
            </MoreSettings>
          ) : null}
        </div>
      )}
    />
  );
}

function MoreSettings({
  children,
  label = '更多设置',
  revealForValidation = false
}: {
  children: ReactNode;
  label?: string;
  revealForValidation?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [open, setOpen] = useState(revealForValidation);
  useEffect(() => {
    if (revealForValidation) setOpen(true);
  }, [revealForValidation]);
  return (
    <Disclosure
      className="agent-flow-node-more-settings"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <Disclosure.Summary aria-label={`${open ? '收起' : '展开'}${label}`}>
        {interfaceCopy(label)}
      </Disclosure.Summary>
      {open ? <div className="agent-flow-node-more-content">{children}</div> : null}
    </Disclosure>
  );
}

function ConfigAdvancedGroup({ title, children }: { title: string; children: ReactNode }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <section className="agent-flow-node-settings-group">
      <div className="agent-flow-node-settings-group-heading">
        <strong>{title}</strong>
      </div>
      <div className="agent-flow-node-settings-group-content">{children}</div>
    </section>
  );
}

function TextControl({
  label,
  hint,
  value,
  placeholder,
  mono,
  validationReason,
  error,
  onChange
}: {
  label: string;
  hint?: string;
  value?: string;
  placeholder?: string;
  mono?: boolean;
  validationReason?: WorkflowValidationReason;
  error?: string;
  onChange: (value: string) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={label} hint={hint} validationReason={validationReason} error={error}>
      <Input
        value={value}
        placeholder={placeholder}
        aria-label={label}
        status={error ? 'error' : undefined}
        className={mono ? 'agent-flow-node-mono-input' : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormControl>
  );
}

function ResourceSelectControl({
  label,
  hint,
  value,
  placeholder,
  emptyText,
  unresolvedValues = [],
  unavailableLabel,
  loading = false,
  loadError,
  retryLabel,
  onRetry,
  error,
  validationReason,
  validationError,
  options,
  onChange,
  action
}: {
  label: string;
  hint?: string;
  value?: string;
  placeholder?: string;
  emptyText: string;
  unresolvedValues?: readonly string[];
  unavailableLabel?: string;
  loading?: boolean;
  loadError?: string;
  retryLabel?: string;
  onRetry?: () => void;
  error?: string;
  validationReason?: WorkflowValidationReason;
  validationError?: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  action?: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const normalizedValue = value?.trim();
  const resolvedValue =
    normalizedValue && !unresolvedValues.includes(normalizedValue) ? normalizedValue : undefined;
  const resolvedOptions = [...options];
  const currentAvailable = resolvedValue
    ? resolvedOptions.some((option) => option.value === resolvedValue)
    : true;
  if (resolvedValue && !currentAvailable) {
    resolvedOptions.unshift({
      value: resolvedValue,
      label: unavailableLabel ?? interfaceCopy('已不可用 · {{v0}}', { v0: resolvedValue })
    });
  }
  return (
    <FormControl
      label={label}
      hint={hint}
      validationReason={validationReason}
      error={validationError}
    >
      <Select
        showSearch={{ optionFilterProp: 'label' }}
        builtinPlacements={viewportPopupPlacements}
        value={resolvedValue}
        placeholder={placeholder}
        aria-label={label}
        options={resolvedOptions}
        loading={loading}
        status={
          error || validationError
            ? 'error'
            : loadError || !currentAvailable
              ? 'warning'
              : undefined
        }
        notFoundContent={loading ? '正在加载…' : emptyText}
        popupMatchSelectWidth={320}
        onChange={onChange}
      />
      <ResourceLoadWarning message={loadError} retryLabel={retryLabel ?? label} onRetry={onRetry} />
      {error ? (
        <StatusNotice
          as="span"
          tone="error"
          className="agent-flow-node-resource-error"
          role="alert"
        >
          {error}
        </StatusNotice>
      ) : null}
      {action ? <span className="agent-flow-node-resource-action">{action}</span> : null}
    </FormControl>
  );
}

function ResourceLoadWarning({
  message,
  retryLabel,
  onRetry
}: {
  message?: string;
  retryLabel: string;
  onRetry?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!message) return null;
  return (
    <StatusNotice as="span" tone="error" className="agent-flow-node-resource-warning" role="alert">
      <span>{message}</span>
      {onRetry ? (
        <Button
          type="link"
          size="small"
          aria-label={interfaceCopy('重新加载{{v0}}', { v0: retryLabel })}
          onClick={onRetry}
        >
          {interfaceCopy('重新加载')}
        </Button>
      ) : null}
    </StatusNotice>
  );
}

function ResourceManagementLinks({ resources }: { resources: FlowgramNodeResources }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!resources.managementUrls?.plugins && !resources.managementUrls?.skills) return null;
  return (
    <>
      {resources.managementUrls.plugins ? (
        <ResourceManagementLink href={resources.managementUrls.plugins}>
          {interfaceCopy('管理插件')}
        </ResourceManagementLink>
      ) : null}
      {resources.managementUrls.skills ? (
        <ResourceManagementLink href={resources.managementUrls.skills}>
          {interfaceCopy('管理技能')}
        </ResourceManagementLink>
      ) : null}
    </>
  );
}

function ResourceManagementLink({ href, children }: { href: string; children: ReactNode }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Button type="link" size="small" href={href} target="_blank" rel="noreferrer">
      {children}
    </Button>
  );
}

function NumberControl({
  label,
  hint,
  value,
  min,
  max,
  step,
  precision,
  validationReason,
  error,
  onChange
}: {
  label: string;
  hint?: string;
  value?: number;
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  validationReason?: WorkflowValidationReason;
  error?: string;
  onChange: (value: number | undefined) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={label} hint={hint} validationReason={validationReason} error={error}>
      <InputNumber
        value={value}
        min={min}
        max={max}
        step={step}
        precision={precision}
        aria-label={label}
        aria-invalid={Boolean(error)}
        status={error ? 'error' : undefined}
        onChange={(next) => onChange(next ?? undefined)}
      />
    </FormControl>
  );
}

type DurationUnit = 'second' | 'minute' | 'hour' | 'day';

const DURATION_UNITS: Array<{ value: DurationUnit; label: string; seconds: number }> = [
  {
    value: 'second',
    get label() {
      return interfaceCopy('秒');
    },
    seconds: 1
  },
  {
    value: 'minute',
    get label() {
      return interfaceCopy('分钟');
    },
    seconds: 60
  },
  {
    value: 'hour',
    get label() {
      return interfaceCopy('小时');
    },
    seconds: 3_600
  },
  {
    value: 'day',
    get label() {
      return interfaceCopy('天');
    },
    seconds: 86_400
  }
];

function DurationControl({
  label,
  hint,
  value,
  min,
  max,
  onChange
}: {
  label: string;
  hint?: string;
  value?: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [unit, setUnit] = useState<DurationUnit>(() => preferredDurationUnit(value));
  const unitSeconds = DURATION_UNITS.find((candidate) => candidate.value === unit)?.seconds ?? 1;
  const displayValue = Math.round(((value ?? 0) / unitSeconds) * 100) / 100;
  return (
    <FormControl label={label} hint={hint}>
      <div className="agent-flow-node-duration">
        <InputNumber
          value={displayValue}
          min={min / unitSeconds}
          max={max / unitSeconds}
          step={1}
          aria-label={label}
          onChange={(next) => onChange(Math.round(Number(next ?? 0) * unitSeconds))}
        />
        <Select
          value={unit}
          aria-label={interfaceCopy('{{v0}}单位', { v0: label })}
          options={DURATION_UNITS.map(({ value: optionValue, label: optionLabel }) => ({
            value: optionValue,
            label: optionLabel
          }))}
          onChange={(next) => setUnit(next)}
        />
      </div>
    </FormControl>
  );
}

function preferredDurationUnit(value?: number): DurationUnit {
  const normalized = Math.max(0, value ?? 0);
  if (normalized >= 86_400 && normalized % 86_400 === 0) return 'day';
  if (normalized >= 3_600 && normalized % 3_600 === 0) return 'hour';
  if (normalized >= 60 && normalized % 60 === 0) return 'minute';
  return 'second';
}

function ChoiceControl<T extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string;
  value: T;
  options: { label: string; value: T }[];
  onChange: (value: T) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={label}>
      <Segmented
        block
        size="small"
        value={value}
        options={options}
        onChange={(next) => onChange(next as T)}
      />
    </FormControl>
  );
}

function StringListControl({
  label,
  hint,
  value,
  placeholder,
  onChange
}: {
  label: string;
  hint?: string;
  value: string[];
  placeholder?: string;
  onChange: (value: string[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <FormControl label={label} hint={hint}>
      <Select
        mode="tags"
        value={value}
        options={value.map((item) => ({ label: item, value: item }))}
        placeholder={placeholder}
        aria-label={label}
        tokenSeparators={[',']}
        onChange={(next) => onChange(next)}
      />
    </FormControl>
  );
}

function FormControl({
  label,
  hint,
  extra,
  validationReason,
  error,
  children
}: {
  label: string;
  hint?: string;
  extra?: ReactNode;
  validationReason?: WorkflowValidationReason;
  error?: string;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div
      className={`agent-flow-node-field${error ? ' has-validation-error' : ''}`}
      data-workflow-validation-reason={error ? validationReason : undefined}
      tabIndex={error ? -1 : undefined}
    >
      <span className="agent-flow-node-field-label">
        <span>{label}</span>
        {extra ?? (hint ? <small>{hint}</small> : null)}
      </span>
      {children}
      {error ? (
        <StatusNotice as="span" tone="error" className="agent-flow-node-inline-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </div>
  );
}

function ExpressionControl({
  label,
  value,
  onChange,
  defaultOpen = false,
  expectedSchemaRef,
  validationReason,
  validationError,
  variableIncludeSchema,
  onReferenceChange
}: {
  label: string;
  value: Expression;
  onChange: FieldChange<Expression>;
  defaultOpen?: boolean;
  expectedSchemaRef?: string;
  validationReason?: WorkflowValidationReason;
  validationError?: string;
  variableIncludeSchema?: IJsonSchema | IJsonSchema[];
  onReferenceChange?: (path: string[], expression: Expression) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const [advancedOpen, setAdvancedOpen] = useState(defaultOpen);
  const [forceAdvanced, setForceAdvanced] = useState(false);
  const [pendingMode, setPendingMode] = useState<ExpressionEditorMode>();
  const [draftReferencePath, setDraftReferencePath] = useState<string[] | null>();
  const expectedSchema = expectedSchemaRef
    ? flowgramSchemaForReference(expectedSchemaRef, resources.schemas ?? [])
    : undefined;
  const emptyTypedArrayPlaceholder =
    expectedSchema?.type === 'array' && value.kind === 'array' && value.array.items.length === 0;
  const mode: ExpressionEditorMode = forceAdvanced
    ? 'advanced'
    : (pendingMode ??
      (emptyTypedArrayPlaceholder
        ? 'ref'
        : value.kind === 'ref' || value.kind === 'literal'
          ? value.kind
          : 'advanced'));
  const variableHint = expectedSchemaRef
    ? expectedSchema
      ? `仅显示可读取且符合 ${schemaName(expectedSchemaRef)} 的变量`
      : '目标数据类型已不可用，请先修复数据结构'
    : '仅显示当前节点可读取的变量';

  function changeMode(nextMode: ExpressionEditorMode) {
    if (nextMode === 'ref') {
      setForceAdvanced(false);
      setAdvancedOpen(false);
      setPendingMode('ref');
      setDraftReferencePath(null);
      return;
    }
    if (nextMode === 'literal') {
      setForceAdvanced(false);
      setAdvancedOpen(false);
      setPendingMode(undefined);
      setDraftReferencePath(undefined);
      onChange({
        kind: 'literal',
        literal: { value: { kind: 'string', string: '' } }
      });
      return;
    }
    setPendingMode(undefined);
    setDraftReferencePath(undefined);
    setForceAdvanced(true);
    setAdvancedOpen(true);
  }

  return (
    <div
      className={`agent-flow-node-expression${validationError ? ' has-validation-error' : ''}`}
      data-workflow-validation-reason={validationError ? validationReason : undefined}
      aria-invalid={Boolean(validationError)}
      tabIndex={validationError ? -1 : undefined}
    >
      <div className="agent-flow-node-expression-primary">
        <FormControl
          label={label}
          hint={
            mode === 'ref' && value.kind !== 'ref' ? '尚未选择上游变量' : summarizeExpression(value)
          }
        >
          <Select<ExpressionEditorMode>
            size="small"
            value={mode}
            aria-label={interfaceCopy('{{v0}}类型', { v0: label })}
            options={[
              { label: interfaceCopy('引用变量'), value: 'ref' },
              { label: interfaceCopy('固定值'), value: 'literal' },
              { label: interfaceCopy('高级表达式'), value: 'advanced' }
            ]}
            onChange={changeMode}
          />
        </FormControl>
        {mode === 'ref' ? (
          <FormControl label={interfaceCopy('上游变量')} hint={variableHint}>
            <div
              className="agent-flow-node-variable-selector"
              role="group"
              aria-label={interfaceCopy('上游变量')}
              data-flowgram-material="VariableSelector"
            >
              <VariableSelector
                value={
                  draftReferencePath === undefined
                    ? value.kind === 'ref'
                      ? referencePath(value.ref.reference)
                      : undefined
                    : (draftReferencePath ?? undefined)
                }
                config={{
                  placeholder: interfaceCopy('选择上游变量'),
                  notFoundContent: '变量已不存在'
                }}
                includeSchema={variableIncludeSchema ?? expectedSchema}
                onChange={(path) => {
                  if (!path || path.length === 0) {
                    setPendingMode('ref');
                    setDraftReferencePath(null);
                    return;
                  }
                  setPendingMode(undefined);
                  setDraftReferencePath(undefined);
                  const nextExpression: Expression = {
                    kind: 'ref',
                    ref: { reference: path.join('.') }
                  };
                  if (onReferenceChange) {
                    onReferenceChange(path, nextExpression);
                  } else {
                    onChange(nextExpression);
                  }
                }}
              />
            </div>
          </FormControl>
        ) : null}
        {mode === 'literal' && value.kind === 'literal' ? (
          <LiteralValueControl
            value={value.literal.value}
            onChange={(nextValue) => onChange({ kind: 'literal', literal: { value: nextValue } })}
          />
        ) : null}
      </div>
      {validationError ? (
        <StatusNotice as="span" tone="error" className="agent-flow-node-inline-error" role="alert">
          {validationError}
        </StatusNotice>
      ) : null}
      {mode === 'advanced' ? (
        <>
          <Button
            type="text"
            size="small"
            className="agent-flow-node-disclosure"
            icon={advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            aria-expanded={advancedOpen}
            aria-label={interfaceCopy('{{v0}}{{v1}}高级表达式', {
              v0: advancedOpen ? interfaceCopy('收起') : interfaceCopy('编辑'),
              v1: label
            })}
            onClick={() => setAdvancedOpen((current) => !current)}
          >
            <span>{advancedOpen ? interfaceCopy('收起表达式') : interfaceCopy('编辑表达式')}</span>
            <small>{summarizeExpression(value)}</small>
          </Button>
          {advancedOpen ? (
            <JsonValueEditor
              value={value}
              label={interfaceCopy('{{v0}}高级表达式', { v0: label })}
              shape="object"
              minHeight={112}
              validate={validateExpression}
              onCommit={onChange}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

type ExpressionEditorMode = 'ref' | 'literal' | 'advanced';

function referencePath(reference: string) {
  const path = reference
    .split('.')
    .map((part) => part.trim())
    .filter(Boolean);
  return path.length > 0 ? path : undefined;
}

function workflowSchemaForReferencePath(
  path: readonly string[],
  resources: FlowgramNodeResources
): ValueSchema | undefined {
  const [nodeId, outputName, ...propertyPath] = path;
  const node = resources.nodes?.find(({ id }) => id === nodeId);
  const output = node?.outputs?.find(({ name }) => name === outputName);
  const schemaName = output?.schemaRef.replace(/^#\/schemas\//, '');
  let schema = resources.schemas?.find(({ name }) => name === schemaName)?.schema;
  for (const segment of propertyPath) {
    schema =
      segment === '[]'
        ? schema?.items
        : schema?.properties.find(({ name }) => name === segment)?.schema;
  }
  return schema;
}

function LiteralValueControl({
  value,
  onChange
}: {
  value: ScalarValue;
  onChange: FieldChange<ScalarValue>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="agent-flow-node-field-grid">
      <FormControl label={interfaceCopy('值类型')}>
        <Select<ScalarValue['kind']>
          size="small"
          value={value.kind}
          aria-label={interfaceCopy('固定值类型')}
          options={[
            { label: interfaceCopy('文本'), value: 'string' },
            { label: interfaceCopy('整数'), value: 'integer' },
            { label: interfaceCopy('小数'), value: 'number' },
            { label: interfaceCopy('是 / 否'), value: 'boolean' },
            { label: interfaceCopy('空值'), value: 'null' }
          ]}
          onChange={(kind) => onChange(defaultScalarValue(kind))}
        />
      </FormControl>
      <FormControl label={interfaceCopy('固定值')}>
        {value.kind === 'string' ? (
          <Input
            value={value.string ?? ''}
            aria-label={interfaceCopy('固定值')}
            onChange={(event) => onChange({ kind: 'string', string: event.target.value })}
          />
        ) : null}
        {value.kind === 'integer' ? (
          <InputNumber
            value={value.integer}
            precision={0}
            aria-label={interfaceCopy('固定值')}
            onChange={(integer) => onChange({ kind: 'integer', integer: integer ?? undefined })}
          />
        ) : null}
        {value.kind === 'number' ? (
          <Input
            value={value.number}
            inputMode="decimal"
            aria-label={interfaceCopy('固定值')}
            placeholder="0.0"
            onChange={(event) => onChange({ kind: 'number', number: event.target.value })}
          />
        ) : null}
        {value.kind === 'boolean' ? (
          <Segmented
            block
            size="small"
            value={value.boolean === false ? 'false' : 'true'}
            aria-label={interfaceCopy('固定值')}
            options={[
              { label: interfaceCopy('是'), value: 'true' },
              { label: interfaceCopy('否'), value: 'false' }
            ]}
            onChange={(next) => onChange({ kind: 'boolean', boolean: next === 'true' })}
          />
        ) : null}
        {value.kind === 'null' ? <Text type="secondary">{interfaceCopy('空值')}</Text> : null}
      </FormControl>
    </div>
  );
}

function defaultScalarValue(kind: ScalarValue['kind']): ScalarValue {
  switch (kind) {
    case 'string':
      return { kind, string: '' };
    case 'integer':
      return { kind, integer: 0 };
    case 'number':
      return { kind, number: '0' };
    case 'boolean':
      return { kind, boolean: true };
    case 'null':
      return { kind };
  }
}

type ComparisonOperator = Extract<Expression, { kind: 'compare' }>['compare']['operator'];

interface VisualPredicate {
  reference: string;
  operator: ComparisonOperator;
  value: ScalarValue;
}

const COMPARISON_OPTIONS: Array<{ label: string; value: ComparisonOperator }> = [
  {
    get label() {
      return interfaceCopy('等于');
    },
    value: 'eq'
  },
  {
    get label() {
      return interfaceCopy('不等于');
    },
    value: 'ne'
  },
  {
    get label() {
      return interfaceCopy('大于');
    },
    value: 'gt'
  },
  {
    get label() {
      return interfaceCopy('大于或等于');
    },
    value: 'gte'
  },
  {
    get label() {
      return interfaceCopy('小于');
    },
    value: 'lt'
  },
  {
    get label() {
      return interfaceCopy('小于或等于');
    },
    value: 'lte'
  }
];

function createVisualPredicate(): VisualPredicate {
  return {
    reference: '',
    operator: 'eq',
    value: { kind: 'string', string: '' }
  };
}

function emptyPredicate(): Expression {
  return {
    kind: 'literal',
    literal: { value: { kind: 'boolean', boolean: false } }
  };
}

function visualPredicate(value: Expression): VisualPredicate | undefined {
  if (
    value.kind !== 'compare' ||
    value.compare.left.kind !== 'ref' ||
    value.compare.right.kind !== 'literal'
  ) {
    return undefined;
  }
  return {
    reference: value.compare.left.ref.reference,
    operator: value.compare.operator,
    value: value.compare.right.literal.value
  };
}

export function WorkflowPredicateControl({
  index,
  value,
  onChange
}: {
  index: number;
  value: Expression;
  onChange: FieldChange<Expression>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const canonicalVisual = visualPredicate(value);
  const [pendingVisual, setPendingVisual] = useState<{
    source: Expression;
    value: VisualPredicate;
  }>();
  const visual = pendingVisual?.source === value ? pendingVisual.value : canonicalVisual;
  const empty = isUnsetDecisionPredicate(value);
  const predicateRequired = empty && validationReasons.has('decision_predicate_required');

  const changeVisual = (next: VisualPredicate) => {
    if (!next.reference.trim()) {
      setPendingVisual({ source: value, value: next });
      return;
    }
    setPendingVisual(undefined);
    onChange({
      kind: 'compare',
      compare: {
        operator: next.operator,
        left: { kind: 'ref', ref: { reference: next.reference } },
        right: { kind: 'literal', literal: { value: next.value } }
      }
    });
  };

  return (
    <div
      className={`agent-flow-node-expression agent-flow-node-predicate${
        predicateRequired ? ' has-validation-error' : ''
      }`}
      data-workflow-validation-reason={
        predicateRequired ? 'decision_predicate_required' : undefined
      }
      tabIndex={predicateRequired ? -1 : undefined}
      aria-invalid={predicateRequired || undefined}
    >
      {visual ? (
        <div className="agent-flow-node-expression-primary">
          <FormControl label={interfaceCopy('判断变量')}>
            <div
              className="agent-flow-node-variable-selector"
              role="group"
              aria-label={interfaceCopy('判断变量')}
              data-flowgram-material="VariableSelector"
            >
              <VariableSelector
                value={referencePath(visual.reference)}
                config={{
                  placeholder: interfaceCopy('选择判断变量'),
                  notFoundContent: '变量已不存在'
                }}
                onChange={(path) => {
                  if (!path || path.length === 0) {
                    if (canonicalVisual) {
                      setPendingVisual(undefined);
                      onChange(emptyPredicate());
                    } else {
                      setPendingVisual({
                        source: value,
                        value: { ...visual, reference: '' }
                      });
                    }
                    return;
                  }
                  changeVisual({
                    ...visual,
                    reference: path.join('.')
                  });
                }}
              />
            </div>
          </FormControl>
          <FormControl label={interfaceCopy('判断关系')}>
            <Select<ComparisonOperator>
              size="small"
              value={visual.operator}
              aria-label={interfaceCopy('判断关系')}
              options={COMPARISON_OPTIONS}
              onChange={(operator) => changeVisual({ ...visual, operator })}
            />
          </FormControl>
          <LiteralValueControl
            value={visual.value}
            onChange={(nextValue) => changeVisual({ ...visual, value: nextValue })}
          />
        </div>
      ) : (
        <div className="agent-flow-node-predicate-summary">
          <div>
            <strong>
              {empty ? interfaceCopy('尚未设置判断条件') : interfaceCopy('正在使用高级条件')}
            </strong>
          </div>
          <Button
            type={empty ? 'primary' : 'default'}
            size="small"
            onClick={() =>
              setPendingVisual({
                source: value,
                value: createVisualPredicate()
              })
            }
          >
            {empty
              ? interfaceCopy('设置第 {{v0}} 条判断条件', { v0: index + 1 })
              : interfaceCopy('改为可视化条件')}
          </Button>
        </div>
      )}
      <Button
        type="text"
        size="small"
        className="agent-flow-node-disclosure"
        icon={advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        aria-expanded={advancedOpen}
        aria-label={interfaceCopy('{{v0}}第 {{v1}} 条高级条件', {
          v0: advancedOpen ? interfaceCopy('收起') : interfaceCopy('编辑'),
          v1: index + 1
        })}
        onClick={() => setAdvancedOpen((current) => !current)}
      >
        <span>{advancedOpen ? interfaceCopy('收起高级条件') : interfaceCopy('高级条件')}</span>
        <small>{summarizeExpression(value)}</small>
      </Button>
      {advancedOpen ? (
        <JsonValueEditor
          value={value}
          label={interfaceCopy('第 {{v0}} 条判断条件高级表达式', { v0: index + 1 })}
          shape="object"
          minHeight={112}
          validate={validateExpression}
          onCommit={onChange}
        />
      ) : null}
      {predicateRequired ? (
        <StatusNotice as="span" tone="error" className="agent-flow-node-inline-error" role="alert">
          {interfaceCopy('请选择上游变量并设置判断关系和值。')}
        </StatusNotice>
      ) : null}
    </div>
  );
}

function DecisionFallback({ port }: { port: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <section
      className="agent-flow-node-decision-fallback"
      aria-label={interfaceCopy('默认分支')}
      title={interfaceCopy('控制出口：{{v0}}', { v0: port })}
    >
      <span>{interfaceCopy('默认')}</span>
      <div>
        <strong>{workflowControlPortLabel(port)}</strong>
      </div>
    </section>
  );
}

function PredicateList({
  label,
  addLabel,
  items,
  onChange
}: {
  label: string;
  addLabel: string;
  items: ConditionBranch[];
  onChange: FieldChange<ConditionBranch[]>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ListControl
      label={label}
      count={items.length}
      empty="无规则"
      hint="按顺序匹配"
      addLabel={addLabel}
      onAdd={() =>
        onChange([
          ...items,
          {
            name: `branch-${items.length + 1}`,
            predicate: FALSE_EXPRESSION
          }
        ])
      }
    >
      {items.map((item, index) => (
        <div className="agent-flow-node-list-item" key={`${item.name}-${index}`}>
          <div className="agent-flow-node-list-item-heading">
            <span>
              {interfaceCopy('分支 ')}
              {index + 1}
            </span>
            <ConfirmActionButton
              type="text"
              size="small"
              className="agent-flow-node-list-delete"
              icon={<Trash2 size={13} />}
              aria-label={interfaceCopy('删除{{v0}}', {
                v0: item.name || interfaceCopy('分支{{v0}}', { v0: index + 1 })
              })}
              onConfirm={() => onChange(items.filter((_, candidate) => candidate !== index))}
            />
          </div>
          <TextControl
            label={interfaceCopy('分支名称')}
            value={item.name}
            placeholder={`branch-${index + 1}`}
            onChange={(name) =>
              onChange(replaceAt(items, index, { ...item, name }) as ConditionBranch[])
            }
          />
          <WorkflowPredicateControl
            index={index}
            value={item.predicate}
            onChange={(predicate) =>
              onChange(replaceAt(items, index, { ...item, predicate }) as ConditionBranch[])
            }
          />
        </div>
      ))}
    </ListControl>
  );
}

function ArtifactConfigurationList({
  items,
  onChange
}: {
  items: ArtifactConfigurationBinding[];
  onChange: FieldChange<ArtifactConfigurationBinding[]>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ListControl
      label={interfaceCopy('配置注入')}
      count={items.length}
      empty="未注入环境配置或密钥。"
      addLabel="添加配置"
      onAdd={() =>
        onChange([
          ...items,
          {
            name: `CONFIG_${items.length + 1}`,
            value: EMPTY_EXPRESSION
          }
        ])
      }
    >
      {items.map((item, index) => {
        const secretMode = 'secretRef' in item && Boolean(item.secretRef);
        return (
          <div className="agent-flow-node-list-item" key={`${item.name}-${index}`}>
            <div className="agent-flow-node-list-item-heading">
              <span>
                {interfaceCopy('配置 #')}
                {index + 1}
              </span>
              <ConfirmActionButton
                type="text"
                size="small"
                icon={<Trash2 size={13} />}
                aria-label={interfaceCopy('删除配置{{v0}}', { v0: index + 1 })}
                onConfirm={() => onChange(items.filter((_, candidate) => candidate !== index))}
              />
            </div>
            <TextControl
              label={interfaceCopy('名称')}
              hint="大写字母、数字或 _"
              value={item.name}
              onChange={(name) => onChange(replaceAt(items, index, { ...item, name }))}
            />
            <ChoiceControl
              label={interfaceCopy('注入方式')}
              value={secretMode ? 'secret' : 'value'}
              options={[
                { label: interfaceCopy('表达式'), value: 'value' },
                { label: interfaceCopy('密钥引用'), value: 'secret' }
              ]}
              onChange={(mode) =>
                onChange(
                  replaceAt(
                    items,
                    index,
                    mode === 'secret'
                      ? { name: item.name, secretRef: '' }
                      : { name: item.name, value: EMPTY_EXPRESSION }
                  )
                )
              }
            />
            {secretMode ? (
              <TextControl
                label={interfaceCopy('密钥引用')}
                hint="使用密钥管理中的受治理引用"
                value={item.secretRef}
                placeholder={interfaceCopy('例如 secret://agent/api-token')}
                onChange={(secretRef) =>
                  onChange(replaceAt(items, index, { name: item.name, secretRef }))
                }
              />
            ) : (
              <ExpressionControl
                label={interfaceCopy('配置值')}
                value={item.value ?? EMPTY_EXPRESSION}
                onChange={(value) => onChange(replaceAt(items, index, { name: item.name, value }))}
              />
            )}
          </div>
        );
      })}
    </ListControl>
  );
}

function ListControl({
  label,
  count,
  empty,
  hint,
  addLabel,
  addDisabled = false,
  onAdd,
  children
}: {
  label: string;
  count: number;
  empty: string;
  hint?: string;
  addLabel: string;
  addDisabled?: boolean;
  onAdd: () => void;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="agent-flow-node-list">
      <div className="agent-flow-node-list-heading">
        <span>
          {label}
          <small>{count}</small>
        </span>
        <Button
          type="text"
          size="small"
          icon={<Plus size={14} />}
          onClick={onAdd}
          disabled={addDisabled}
        >
          {addLabel}
        </Button>
      </div>
      {hint ? (
        <Text type="secondary" className="agent-flow-node-list-hint">
          {hint}
        </Text>
      ) : null}
      {count > 0 ? (
        <div className="agent-flow-node-list-content">{children}</div>
      ) : (
        <Text type="secondary" className="agent-flow-node-list-empty">
          {empty}
        </Text>
      )}
    </div>
  );
}

export function InputBindingsField({
  title,
  hint,
  empty = '当前节点不需要显式输入映射。',
  addLabel = '添加输入',
  itemLabel = '输入',
  nameLabel = '参数名',
  nameHint
}: {
  title: string;
  hint?: string;
  empty?: string;
  addLabel?: string;
  itemLabel?: string;
  nameLabel?: string;
  nameHint?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => (
        <ListControl
          label={title}
          count={field.value?.length ?? 0}
          empty={empty}
          hint={hint}
          addLabel={addLabel}
          onAdd={() =>
            field.onChange([
              ...(field.value ?? []),
              createDefaultInputBinding(resources.schemas ?? [], (field.value?.length ?? 0) + 1)
            ])
          }
        >
          {(field.value ?? []).map((item, index) => (
            <div className="agent-flow-node-list-item" key={`${item.name}-${index}`}>
              <div className="agent-flow-node-list-item-heading">
                <span>
                  {itemLabel} #{index + 1}
                </span>
                <ConfirmActionButton
                  type="text"
                  size="small"
                  icon={<Trash2 size={13} />}
                  aria-label={interfaceCopy('删除输入{{v0}}', { v0: index + 1 })}
                  onConfirm={() =>
                    field.onChange(field.value.filter((_, candidate) => candidate !== index))
                  }
                />
              </div>
              <TextControl
                label={nameLabel}
                hint={nameHint}
                value={item.name}
                onChange={(name) =>
                  field.onChange(replaceAt(field.value, index, { ...item, name }))
                }
              />
              <ExpressionControl
                label={interfaceCopy('取值方式')}
                value={item.expression}
                expectedSchemaRef={item.schemaRef}
                onChange={(expression) =>
                  field.onChange(replaceAt(field.value, index, { ...item, expression }))
                }
              />
              <MoreSettings label={interfaceCopy('数据设置')}>
                <ConfigAdvancedGroup title={interfaceCopy('数据结构')}>
                  <SchemaReferenceControl
                    label={interfaceCopy('输入数据类型')}
                    value={item.schemaRef}
                    onChange={(schemaRef) =>
                      field.onChange(replaceAt(field.value, index, { ...item, schemaRef }))
                    }
                  />
                </ConfigAdvancedGroup>
              </MoreSettings>
            </div>
          ))}
        </ListControl>
      )}
    />
  );
}

export function MessageReplyContentField() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const contentRequired = validationReasons.has('message_reply_content_required');
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding =
          field.value?.length === 1 &&
          input?.name === 'content' &&
          input.schemaRef === '#/schemas/Text'
            ? input
            : {
                name: 'content',
                schemaRef: '#/schemas/Text',
                expression: EMPTY_EXPRESSION
              };
        return (
          <div
            className="agent-flow-node-fixed-contract"
            data-node-form-signature="message-reply-content"
          >
            <ExpressionControl
              label={interfaceCopy('要回复的内容')}
              value={current.expression}
              expectedSchemaRef="#/schemas/Text"
              validationReason={contentRequired ? 'message_reply_content_required' : undefined}
              validationError={
                contentRequired ? '选择一个上游文本，或直接填写固定回复内容。' : undefined
              }
              onChange={(expression) =>
                field.onChange([
                  {
                    name: 'content',
                    schemaRef: '#/schemas/Text',
                    expression
                  }
                ])
              }
            />
          </div>
        );
      }}
    />
  );
}

export function KnowledgeRetrieveQueryField() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const queryRequired = validationReasons.has('knowledge_query_required');
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding =
          field.value?.length === 1 &&
          input?.name === 'query' &&
          input.schemaRef === '#/schemas/Text'
            ? input
            : {
                name: 'query',
                schemaRef: '#/schemas/Text',
                expression: EMPTY_EXPRESSION
              };
        return (
          <div
            className="agent-flow-node-fixed-contract"
            data-node-form-signature="knowledge-retrieve-query"
          >
            <ExpressionControl
              label={interfaceCopy('要检索的内容')}
              value={current.expression}
              expectedSchemaRef="#/schemas/Text"
              validationReason={queryRequired ? 'knowledge_query_required' : undefined}
              validationError={
                queryRequired ? '选择一个上游文本，或直接填写要检索的内容。' : undefined
              }
              onChange={(expression) =>
                field.onChange([
                  {
                    name: 'query',
                    schemaRef: '#/schemas/Text',
                    expression
                  }
                ])
              }
            />
          </div>
        );
      }}
    />
  );
}

type EnterpriseNodeKind =
  'WebhookCall' | 'SendEmail' | 'SendMessage' | 'DocumentOperation' | 'SpreadsheetOperation';

const ENTERPRISE_REQUEST_CONTRACTS: Record<
  EnterpriseNodeKind,
  { schemaRef: string; label: string; hint: string }
> = {
  WebhookCall: {
    schemaRef: WEBHOOK_REQUEST_SCHEMA_REF,
    get label() {
      return interfaceCopy('请求数据');
    },
    hint: '可填写固定 JSON，也可选择上游对象'
  },
  SendEmail: {
    schemaRef: EMAIL_REQUEST_SCHEMA_REF,
    get label() {
      return interfaceCopy('邮件数据');
    },
    hint: '包括收件人、主题和正文'
  },
  SendMessage: {
    schemaRef: MESSAGE_REQUEST_SCHEMA_REF,
    get label() {
      return interfaceCopy('消息数据');
    },
    hint: '包括接收人和消息内容'
  },
  DocumentOperation: {
    schemaRef: DOCUMENT_REQUEST_SCHEMA_REF,
    get label() {
      return interfaceCopy('文档数据');
    },
    hint: '按操作填写文档标识、标题或正文'
  },
  SpreadsheetOperation: {
    schemaRef: SPREADSHEET_REQUEST_SCHEMA_REF,
    get label() {
      return interfaceCopy('表格数据');
    },
    hint: '按操作填写表格标识、范围和行数据'
  }
};

export function ExtensionRequestInputField({ nodeId }: { nodeId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const current = field.value?.[0];
        if (!current) return <></>;
        const schema = resources.schemas?.find(
          ({ name }) => `#/schemas/${name}` === current.schemaRef
        )?.schema;
        return (
          <div className="agent-flow-node-fixed-contract">
            <ExpressionControl
              label={interfaceCopy('插件请求')}
              value={current.expression}
              expectedSchemaRef={current.schemaRef}
              onChange={(expression) => field.onChange([{ ...current, expression }])}
            />
            {schema && resources.onChangeExtensionInputSchema ? (
              <MoreSettings label={interfaceCopy('请求数据结构')}>
                <SchemaJsonControl
                  value={schema}
                  label={interfaceCopy('插件请求数据结构')}
                  hint="按插件真实参数声明字段与类型；这里只保存输入结构，不授予工具权限。"
                  onChange={(value) => {
                    const schemaRef = resources.onChangeExtensionInputSchema?.(nodeId, value);
                    if (schemaRef) field.onChange([{ ...current, schemaRef }]);
                  }}
                />
              </MoreSettings>
            ) : null}
          </div>
        );
      }}
    />
  );
}

export function EnterpriseRequestInputField({ kind }: { kind: EnterpriseNodeKind }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const inputRequired = validationReasons.has('enterprise_input_required');
  const contract = ENTERPRISE_REQUEST_CONTRACTS[kind];
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const current = field.value?.[0];
        return (
          <div
            className="agent-flow-node-fixed-contract"
            data-node-form-signature="enterprise-business-request"
          >
            <ExpressionControl
              label={contract.label}
              value={current?.expression ?? EMPTY_EXPRESSION}
              expectedSchemaRef={contract.schemaRef}
              validationReason={inputRequired ? 'enterprise_input_required' : undefined}
              validationError={inputRequired ? contract.hint : undefined}
              onChange={(expression) =>
                field.onChange([
                  {
                    name: 'request',
                    schemaRef: contract.schemaRef,
                    expression
                  }
                ])
              }
            />
            <FormControl label={interfaceCopy('数据结构')}>
              <div className="agent-flow-node-contract-summary">
                <strong>{schemaName(contract.schemaRef)}</strong>
              </div>
            </FormControl>
          </div>
        );
      }}
    />
  );
}

export function MemoryReadInputField() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const queryRequired = validationReasons.has('memory_query_required');
  const recallLimitInvalid = validationReasons.has('memory_recall_limit_invalid');
  const contractInvalid = validationReasons.has('memory_contract_required');
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding =
          input?.schemaRef === MEMORY_RECALL_REQUEST_SCHEMA_REF
            ? input
            : {
                name: 'request',
                schemaRef: MEMORY_RECALL_REQUEST_SCHEMA_REF,
                expression: createMemoryRecallRequestExpression()
              };
        const parts = memoryRecallRequestParts(current.expression);
        const commit = (expression: Expression) =>
          field.onChange([
            {
              name: 'request',
              schemaRef: MEMORY_RECALL_REQUEST_SCHEMA_REF,
              expression
            }
          ]);

        if (!parts) {
          return (
            <div
              className="agent-flow-node-fixed-contract"
              data-node-form-signature="memory-recall-request-advanced"
            >
              <Text type="secondary">
                {interfaceCopy('当前使用完整请求变量或高级表达式；运行时需要 query 和 top_k。')}
              </Text>
              <ExpressionControl
                label={interfaceCopy('召回请求')}
                value={current.expression}
                expectedSchemaRef={MEMORY_RECALL_REQUEST_SCHEMA_REF}
                defaultOpen
                validationReason={contractInvalid ? 'memory_contract_required' : undefined}
                validationError={
                  contractInvalid ? '当前记忆请求结构已失效，请重新设置查询内容。' : undefined
                }
                onChange={commit}
              />
            </div>
          );
        }

        return (
          <div
            className="agent-flow-node-fixed-contract"
            data-node-form-signature="memory-recall-request"
          >
            <ExpressionControl
              label={interfaceCopy('查询内容')}
              value={parts.query}
              expectedSchemaRef="#/schemas/Text"
              validationReason={queryRequired ? 'memory_query_required' : undefined}
              validationError={
                queryRequired ? '选择一个上游文本，或填写这次要查找的内容。' : undefined
              }
              onChange={(query) =>
                commit(replaceObjectExpressionField(current.expression, 'query', query))
              }
            />
            <FormControl
              label={interfaceCopy('召回数量')}
              hint="返回最相关的记忆，1–100 条"
              validationReason={recallLimitInvalid ? 'memory_recall_limit_invalid' : undefined}
              error={recallLimitInvalid ? '请输入 1–100。' : undefined}
            >
              <InputNumber
                min={1}
                max={100}
                precision={0}
                value={parts.topK}
                aria-label={interfaceCopy('召回数量')}
                aria-invalid={recallLimitInvalid}
                status={recallLimitInvalid ? 'error' : undefined}
                onChange={(topK) =>
                  commit(
                    replaceObjectExpressionField(current.expression, 'top_k', {
                      kind: 'literal',
                      literal: {
                        value: {
                          kind: 'integer',
                          integer: typeof topK === 'number' ? topK : 5
                        }
                      }
                    })
                  )
                }
              />
            </FormControl>
            <MoreSettings label={interfaceCopy('高级请求')}>
              <ExpressionControl
                label={interfaceCopy('完整召回请求')}
                value={current.expression}
                expectedSchemaRef={MEMORY_RECALL_REQUEST_SCHEMA_REF}
                defaultOpen
                onChange={commit}
              />
            </MoreSettings>
          </div>
        );
      }}
    />
  );
}

type MemoryMessageRole = 'user' | 'assistant' | 'system' | 'tool';

const MEMORY_MESSAGE_ROLE_OPTIONS: Array<{ label: string; value: MemoryMessageRole }> = [
  {
    get label() {
      return interfaceCopy('用户');
    },
    value: 'user'
  },
  {
    get label() {
      return interfaceCopy('智能体');
    },
    value: 'assistant'
  },
  {
    get label() {
      return interfaceCopy('系统');
    },
    value: 'system'
  },
  {
    get label() {
      return interfaceCopy('工具');
    },
    value: 'tool'
  }
];

export function MemoryWriteInputField() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const roleInvalid = validationReasons.has('memory_message_role_invalid');
  const contentRequired = validationReasons.has('memory_content_required');
  const contractInvalid = validationReasons.has('memory_contract_required');
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding =
          input?.schemaRef === MEMORY_APPEND_REQUEST_SCHEMA_REF
            ? input
            : {
                name: 'message',
                schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
                expression: createMemoryAppendRequestExpression()
              };
        const parts = memoryAppendRequestParts(current.expression);
        const commit = (expression: Expression) =>
          field.onChange([
            {
              name: 'message',
              schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
              expression
            }
          ]);

        if (!parts) {
          return (
            <div
              className="agent-flow-node-fixed-contract"
              data-node-form-signature="memory-append-request-advanced"
            >
              <Text type="secondary">
                {interfaceCopy('当前使用完整消息变量或高级表达式；运行时需要 role 和 content。')}
              </Text>
              <ExpressionControl
                label={interfaceCopy('写入消息')}
                value={current.expression}
                expectedSchemaRef={MEMORY_APPEND_REQUEST_SCHEMA_REF}
                defaultOpen
                validationReason={contractInvalid ? 'memory_contract_required' : undefined}
                validationError={
                  contractInvalid ? '当前记忆消息结构已失效，请重新设置消息内容。' : undefined
                }
                onChange={commit}
              />
            </div>
          );
        }

        return (
          <div
            className="agent-flow-node-fixed-contract"
            data-node-form-signature="memory-append-request"
          >
            <FormControl
              label={interfaceCopy('消息角色')}
              validationReason={roleInvalid ? 'memory_message_role_invalid' : undefined}
              error={roleInvalid ? '请选择用户、智能体、系统或工具。' : undefined}
            >
              <Select<MemoryMessageRole>
                value={parts.role}
                aria-label={interfaceCopy('消息角色')}
                aria-invalid={roleInvalid}
                status={roleInvalid ? 'error' : undefined}
                options={MEMORY_MESSAGE_ROLE_OPTIONS}
                onChange={(role) =>
                  commit(
                    replaceObjectExpressionField(current.expression, 'role', {
                      kind: 'literal',
                      literal: { value: { kind: 'string', string: role } }
                    })
                  )
                }
              />
            </FormControl>
            <ExpressionControl
              label={interfaceCopy('记忆内容')}
              value={parts.content}
              expectedSchemaRef="#/schemas/Text"
              validationReason={contentRequired ? 'memory_content_required' : undefined}
              validationError={
                contentRequired ? '选择一个上游文本，或填写要保存到会话记忆的内容。' : undefined
              }
              onChange={(content) =>
                commit(replaceObjectExpressionField(current.expression, 'content', content))
              }
            />
            <MoreSettings label={interfaceCopy('高级请求')}>
              <ExpressionControl
                label={interfaceCopy('完整写入消息')}
                value={current.expression}
                expectedSchemaRef={MEMORY_APPEND_REQUEST_SCHEMA_REF}
                defaultOpen
                onChange={commit}
              />
            </MoreSettings>
          </div>
        );
      }}
    />
  );
}

function memoryRecallRequestParts(expression: Expression) {
  const fields = exactObjectExpressionFields(expression, ['query', 'top_k']);
  if (!fields) return undefined;
  const topK = fields.top_k;
  if (
    topK.kind !== 'literal' ||
    topK.literal.value.kind !== 'integer' ||
    typeof topK.literal.value.integer !== 'number'
  ) {
    return undefined;
  }
  return {
    query: fields.query,
    topK: topK.literal.value.integer
  };
}

function memoryAppendRequestParts(expression: Expression) {
  const fields = exactObjectExpressionFields(expression, ['role', 'content']);
  if (!fields) return undefined;
  const role = fields.role;
  if (role.kind !== 'literal' || role.literal.value.kind !== 'string') {
    return undefined;
  }
  const roleValue = role.literal.value.string;
  if (!MEMORY_MESSAGE_ROLE_OPTIONS.some(({ value }) => value === roleValue)) return undefined;
  return {
    role: roleValue as MemoryMessageRole,
    content: fields.content
  };
}

function exactObjectExpressionFields<const Name extends string>(
  expression: Expression,
  names: readonly Name[]
): Record<Name, Expression> | undefined {
  if (expression.kind !== 'object' || expression.object.fields.length !== names.length) {
    return undefined;
  }
  const values = new Map(expression.object.fields.map((field) => [field.name, field.value]));
  if (values.size !== names.length || names.some((name) => !values.has(name))) return undefined;
  return Object.fromEntries(names.map((name) => [name, values.get(name)!])) as Record<
    Name,
    Expression
  >;
}

function replaceObjectExpressionField(
  expression: Expression,
  name: string,
  value: Expression
): Expression {
  if (expression.kind !== 'object') return expression;
  return {
    kind: 'object',
    object: {
      fields: expression.object.fields.map((field) =>
        field.name === name ? { ...field, value } : field
      )
    }
  };
}

export function SingleInputBindingField({ title }: { title: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const validationReason = validationReasons.has('model_input_required')
    ? 'model_input_required'
    : validationReasons.has('output_result_required')
      ? 'output_result_required'
      : undefined;
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding = input ?? {
          name: 'value',
          schemaRef: '#/schemas/Response',
          expression: EMPTY_EXPRESSION
        };
        return (
          <div className="agent-flow-node-fixed-contract">
            <ExpressionControl
              label={title}
              value={current.expression}
              expectedSchemaRef={current.schemaRef}
              validationReason={validationReason}
              validationError={
                validationReason === 'model_input_required'
                  ? '选择上游内容，或填写要处理的内容。'
                  : validationReason === 'output_result_required'
                    ? '选择要返回的上游结果，或填写固定内容。'
                    : undefined
              }
              onChange={(expression) => field.onChange([{ ...current, expression }])}
            />
            <FormControl label={interfaceCopy('数据结构')}>
              <div className="agent-flow-node-contract-summary">
                <strong>{schemaName(current.schemaRef)}</strong>
              </div>
            </FormControl>
          </div>
        );
      }}
    />
  );
}

/** End is a workflow boundary, so its data contract is always the interface output. */
export function WorkflowEndInputBindingField() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const outputSchemaRef = resources.workflowOutputSchemaRef ?? '#/schemas/Response';
  const outputSchema = resources.schemas?.find(
    ({ name }) => `#/schemas/${name}` === outputSchemaRef
  )?.schema;
  const outputSchemaForSelector = flowgramSchemaForReference(
    outputSchemaRef,
    resources.schemas ?? []
  );
  const textSchema = flowgramSchemaForReference('#/schemas/Text', resources.schemas ?? []);
  const answerSchema = outputSchema?.properties.find(({ name }) => name === 'answer')?.schema;
  const canWrapText = outputSchema?.type === 'object' && answerSchema?.type === 'string';
  const endVariableSchemas =
    canWrapText && outputSchemaForSelector && textSchema
      ? [outputSchemaForSelector, textSchema]
      : outputSchemaForSelector;
  const validationReasons = useContext(FlowgramNodeValidationContext);
  const validationReason = validationReasons.has('output_result_required')
    ? 'output_result_required'
    : undefined;
  return (
    <Field<InputBinding[]>
      name="inputs"
      render={({ field }: FieldRenderProps<InputBinding[]>) => {
        const input = field.value?.[0];
        const current: InputBinding = input ?? {
          name: 'result',
          schemaRef: outputSchemaRef,
          expression: outputSchema
            ? createDefaultExpressionForSchema(outputSchema)
            : EMPTY_EXPRESSION
        };
        const expression = current.expression;
        return (
          <div className="agent-flow-node-fixed-contract">
            <ExpressionControl
              label={interfaceCopy('返回结果')}
              value={expression}
              expectedSchemaRef={outputSchemaRef}
              variableIncludeSchema={endVariableSchemas}
              validationReason={validationReason}
              validationError={
                validationReason === 'output_result_required'
                  ? '选择要返回的上游结果，或填写固定内容。'
                  : undefined
              }
              onChange={(nextExpression) =>
                field.onChange([
                  {
                    ...current,
                    name: 'result',
                    schemaRef: outputSchemaRef,
                    expression: nextExpression
                  }
                ])
              }
              onReferenceChange={(path, referenceExpression) => {
                const variableSchema = workflowSchemaForReferencePath(path, resources);
                const expression =
                  canWrapText && variableSchema?.type === 'string'
                    ? {
                        kind: 'object' as const,
                        object: {
                          fields: [{ name: 'answer', value: referenceExpression }]
                        }
                      }
                    : referenceExpression;
                field.onChange([
                  {
                    ...current,
                    name: 'result',
                    schemaRef: outputSchemaRef,
                    expression
                  }
                ]);
              }}
            />
            <FormControl label={interfaceCopy('数据结构')}>
              <div className="agent-flow-node-contract-summary">
                <strong>{schemaName(outputSchemaRef)}</strong>
              </div>
            </FormControl>
          </div>
        );
      }}
    />
  );
}

export function FixedOutputPortField({
  title,
  editable = false
}: {
  title: string;
  editable?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  return (
    <Field<OutputPort[]>
      name="outputs"
      render={({ field }: FieldRenderProps<OutputPort[]>) => {
        const output = field.value?.[0];
        const current: OutputPort = output ?? {
          name: 'result',
          schemaRef: '#/schemas/Response'
        };
        const options = (resources.schemas ?? []).map(({ name }) => ({
          value: `#/schemas/${name}`,
          label: name
        }));
        if (!options.some(({ value }) => value === current.schemaRef)) {
          options.unshift({
            value: current.schemaRef,
            label: schemaName(current.schemaRef)
          });
        }
        return editable ? (
          <div className="agent-flow-node-fixed-contract">
            <TextControl
              label={interfaceCopy('输出名称')}
              value={current.name}
              onChange={(name) => field.onChange([{ ...current, name }])}
            />
            <FormControl label={interfaceCopy('数据结构')}>
              <Select
                value={current.schemaRef}
                aria-label={interfaceCopy('输出数据结构')}
                options={options}
                onChange={(schemaRef) => field.onChange([{ ...current, schemaRef }])}
              />
            </FormControl>
          </div>
        ) : (
          <FormControl label={title}>
            <div className="agent-flow-node-contract-summary">
              <strong>{current.name}</strong>
              <small>{schemaName(current.schemaRef)}</small>
            </div>
          </FormControl>
        );
      }}
    />
  );
}

export function OutputPortsField({ title }: { title: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Field<OutputPort[]>
      name="outputs"
      render={({ field }: FieldRenderProps<OutputPort[]>) => (
        <ListControl
          label={title}
          count={field.value?.length ?? 0}
          empty="当前节点没有结构化数据输出。"
          addLabel="添加输出"
          onAdd={() =>
            field.onChange([
              ...(field.value ?? []),
              {
                name: `result-${(field.value?.length ?? 0) + 1}`,
                schemaRef: '#/schemas/Response'
              }
            ])
          }
        >
          {(field.value ?? []).map((item, index) => (
            <div className="agent-flow-node-list-item" key={`${item.name}-${index}`}>
              <div className="agent-flow-node-list-item-heading">
                <span>
                  {interfaceCopy('输出 #')}
                  {index + 1}
                </span>
                <ConfirmActionButton
                  type="text"
                  size="small"
                  icon={<Trash2 size={13} />}
                  aria-label={interfaceCopy('删除输出{{v0}}', { v0: index + 1 })}
                  onConfirm={() =>
                    field.onChange(field.value.filter((_, candidate) => candidate !== index))
                  }
                />
              </div>
              <TextControl
                label={interfaceCopy('参数名')}
                value={item.name}
                onChange={(name) =>
                  field.onChange(replaceAt(field.value, index, { ...item, name }))
                }
              />
              <MoreSettings label={interfaceCopy('数据设置')}>
                <ConfigAdvancedGroup title={interfaceCopy('数据结构')}>
                  <SchemaReferenceControl
                    label={interfaceCopy('输出数据类型')}
                    value={item.schemaRef}
                    onChange={(schemaRef) =>
                      field.onChange(replaceAt(field.value, index, { ...item, schemaRef }))
                    }
                  />
                </ConfigAdvancedGroup>
              </MoreSettings>
            </div>
          ))}
        </ListControl>
      )}
    />
  );
}

function schemaName(schemaRef: string) {
  return schemaRef.replace(/^#\/schemas\//, '') || '未声明';
}

function SchemaReferenceControl({
  label,
  value,
  onChange
}: {
  label: string;
  value: string;
  onChange: FieldChange<string>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const resources = useContext(FlowgramNodeResourcesContext);
  const options = (resources.schemas ?? []).map(({ name, schema }) => ({
    value: `#/schemas/${name}`,
    label: `${name} · ${schemaTypeLabel(schema)}`
  }));
  if (value && !options.some((option) => option.value === value)) {
    options.unshift({
      value,
      label: interfaceCopy('已不可用 · {{v0}}', { v0: schemaName(value) })
    });
  }
  return (
    <FormControl label={label}>
      <Select
        showSearch={{ optionFilterProp: 'label' }}
        size="small"
        value={value}
        aria-label={label}
        options={options}
        status={
          value && !flowgramSchemaForReference(value, resources.schemas ?? [])
            ? 'warning'
            : undefined
        }
        notFoundContent="当前没有可用的数据结构"
        onChange={onChange}
      />
    </FormControl>
  );
}

function defaultInputSchemaReference(schemas: readonly NamedSchema[]) {
  const preferred =
    schemas.find(({ name }) => name === 'Request') ??
    schemas.find(({ name }) => name === 'Text') ??
    schemas[0];
  return preferred ? `#/schemas/${preferred.name}` : '#/schemas/Request';
}

export function createDefaultInputBinding(
  schemas: readonly NamedSchema[],
  ordinal: number
): InputBinding {
  const schemaRef = defaultInputSchemaReference(schemas);
  const schema = schemas.find(({ name }) => `#/schemas/${name}` === schemaRef)?.schema;
  return {
    name: `input-${ordinal}`,
    schemaRef,
    expression: schema
      ? createDefaultExpressionForSchema(schema)
      : { kind: 'literal', literal: { value: { kind: 'string', string: '' } } }
  };
}

function schemaTypeLabel(schema: NamedSchema['schema']) {
  switch (schema.type) {
    case 'null':
      return '空值';
    case 'boolean':
      return '是 / 否';
    case 'integer':
      return '整数';
    case 'number':
      return '数字';
    case 'string':
      return schema.format === 'date-time' ? '日期时间' : '文本';
    case 'object':
      return '对象';
    case 'array':
      return '列表';
  }
}

function JsonValueEditor<T>({
  value,
  label,
  shape,
  minHeight,
  validate,
  onCommit
}: {
  value: T | undefined;
  label: string;
  shape: JsonShape;
  minHeight: number;
  validate?: (value: unknown) => void;
  onCommit: (value: T) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const initialSource = prettyJson(value, shape);
  const [source, setSource] = useState(initialSource);
  const [error, setError] = useState<string>();
  const committedRef = useRef(canonicalJson(value, shape));

  useEffect(() => {
    const nextCanonical = canonicalJson(value, shape);
    if (nextCanonical === committedRef.current) return;
    committedRef.current = nextCanonical;
    setSource(prettyJson(value, shape));
    setError(undefined);
  }, [shape, value]);

  function changeSource(nextSource: string) {
    setSource(nextSource);
    try {
      const parsed: unknown = JSON.parse(nextSource);
      assertShape(parsed, shape);
      validate?.(parsed);
      committedRef.current = canonicalJson(parsed, shape);
      setError(undefined);
      onCommit(parsed as T);
    } catch (reason) {
      setError(workflowFailureText(reason, '请输入有效 JSON'));
    }
  }

  return (
    <div
      className="agent-flow-node-form-control agent-flow-node-json-editor"
      role="group"
      aria-label={label}
      data-flowgram-material="JsonCodeEditor"
    >
      <JsonCodeEditor
        value={source}
        onChange={changeSource}
        placeholder={shape === 'array' ? '[]' : '{}'}
        options={{ minHeight }}
      />
      {error ? (
        <Text type="danger" className="agent-flow-node-field-error">
          {error}
        </Text>
      ) : null}
    </div>
  );
}

function summarizeExpression(value: Expression | undefined) {
  if (!value) return '未配置';
  if (value.kind === 'ref') return `引用 · ${value.ref.reference || '未选择'}`;
  if (value.kind === 'literal') return '常量';
  const labels: Record<Exclude<Expression['kind'], 'ref' | 'literal'>, string> = {
    object: '对象',
    array: '数组',
    select: '路径选择',
    coalesce: '空值合并',
    compare: '比较',
    boolean: '布尔组合',
    map: '映射'
  };
  return labels[value.kind];
}

function validateExpression(value: unknown) {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw new Error('表达式必须包含 kind');
  }
  const payload = value[value.kind];
  if (!isRecord(payload)) {
    throw new Error(`表达式必须包含 ${value.kind} 配置`);
  }
}

function replaceAt<T>(items: T[], index: number, value: T) {
  return items.map((item, candidate) => (candidate === index ? value : item));
}

function prettyJson(value: unknown, shape: JsonShape) {
  return JSON.stringify(value ?? (shape === 'array' ? [] : {}), null, 2);
}

function canonicalJson(value: unknown, shape: JsonShape) {
  return JSON.stringify(value ?? (shape === 'array' ? [] : {}));
}

function assertShape(value: unknown, shape: JsonShape): asserts value is object | unknown[] {
  if (shape === 'array' ? !Array.isArray(value) : !isRecord(value)) {
    throw new Error(shape === 'array' ? '请输入 JSON 数组' : '请输入 JSON 对象');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
