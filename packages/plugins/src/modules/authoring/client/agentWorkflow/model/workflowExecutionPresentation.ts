import { localizedAssetField } from '@keeco/contracts';
import { i18n } from '@keeco/shared/i18n';
import type {
  PlatformJsonValue,
  WorkflowControlTokenStatus,
  WorkflowControlTokenView,
  WorkflowExecutionResultOutputView,
  WorkflowExecutionStatus,
  WorkflowExecutionView,
  WorkflowNodeIOPreview,
  WorkflowNodeOverlayMetrics,
  WorkflowNodeRunView
} from '@keeco/shared/api';
import { workflowNodeKindLabel } from './workflowNodeCatalog';
import { formatWorkflowNodeLatency } from './workflow-node-latency';
export { formatWorkflowNodeLatency };

export interface WorkflowNodeRuntimeIO {
  inputDigest?: string;
  outputDigest?: string;
  redacted: boolean;
  policy: string;
}

export interface WorkflowNodeRuntimeUsage {
  promptTokens?: number;
  completionTokens?: number;
  costMinorUnits?: number;
  cpuUnits?: number;
  memoryMB?: number;
}

export interface WorkflowNodeRuntimeState {
  status: string;
  attemptNumber: number;
  nodeRunId?: string;
  pathId?: string;
  iteration?: number;
  failureCode?: string;
  childExecutionId?: string;
  childFailureCode?: string;
  latencyMillis?: number;
  usage?: WorkflowNodeRuntimeUsage;
  io?: WorkflowNodeRuntimeIO;
  output?: PlatformJsonValue;
}

export interface WorkflowRuntimeSnapshot {
  executionId: string;
  executionStatus?: WorkflowExecutionStatus;
  nodes: ReadonlyMap<string, WorkflowNodeRuntimeState>;
  /** Exact scheduler-owned control paths when returned by the observation API. */
  edges?: ReadonlyMap<string, WorkflowEdgeRuntimeState>;
}

export interface WorkflowRuntimeEdgeIdentity {
  fromNodeId: string;
  fromPort: string;
  toNodeId: string;
  toPort: string;
}

export interface WorkflowEdgeRuntimeState extends WorkflowRuntimeEdgeIdentity {
  status: WorkflowControlTokenStatus;
  activeCount: number;
  consumedCount: number;
  skippedCount: number;
  traversalCount: number;
  pathIds: readonly string[];
  latestIteration: number;
}

export interface WorkflowNodeRuntimePresentation {
  label: string;
  color: string;
  tone: 'is-pending' | 'is-running' | 'is-waiting' | 'is-success' | 'is-muted' | 'is-error';
}

export interface WorkflowFailurePresentation {
  title: string;
  guidance: string;
}

export interface WorkflowExecutionStatusPresentation {
  label: string;
  color: string;
}

export function buildWorkflowNodeDisplayLabels(
  nodes: readonly {
    id: string;
    kind: string;
    displayName?: import('@keeco/contracts').AssetText;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
  }[]
): ReadonlyMap<string, string> {
  const baseLabels = nodes.map(
    (node) =>
      localizedAssetField(node, 'displayName', i18n.language).trim() ||
      workflowNodeKindLabel(node.kind)
  );
  const totals = new Map<string, number>();
  for (const label of baseLabels) {
    totals.set(label, (totals.get(label) ?? 0) + 1);
  }

  const positions = new Map<string, number>();
  return new Map(
    nodes.map((node, index) => {
      const baseLabel = baseLabels[index]!;
      const position = (positions.get(baseLabel) ?? 0) + 1;
      positions.set(baseLabel, position);
      return [
        node.id,
        totals.get(baseLabel) === 1 ? baseLabel : `${baseLabel} ${position}`
      ] as const;
    })
  );
}

export function buildWorkflowNodeRunDisplayLabels(
  nodeRuns: readonly Pick<
    WorkflowNodeRunView,
    'id' | 'nodeId' | 'nodeKind' | 'displayName' | 'i18n'
  >[]
): {
  byNodeId: ReadonlyMap<string, string>;
  byRunId: ReadonlyMap<string, string>;
} {
  const uniqueNodes: Array<{
    id: string;
    kind: string;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    displayName?: import('@keeco/contracts').AssetText;
  }> = [];
  const seenNodeIds = new Set<string>();
  for (const run of nodeRuns) {
    if (seenNodeIds.has(run.nodeId)) continue;
    seenNodeIds.add(run.nodeId);
    uniqueNodes.push({
      id: run.nodeId,
      kind: run.nodeKind,
      displayName: run.displayName,
      i18n: run.i18n
    });
  }
  const byNodeId = buildWorkflowNodeDisplayLabels(uniqueNodes);
  return {
    byNodeId,
    byRunId: new Map(
      nodeRuns.map((run) => [
        run.id,
        byNodeId.get(run.nodeId) ?? workflowNodeKindLabel(run.nodeKind)
      ])
    )
  };
}

const EXECUTION_STATUS_PRESENTATION: Record<string, WorkflowExecutionStatusPresentation> = {
  queued: { label: '排队中', color: 'default' },
  pending: { label: '等待中', color: 'default' },
  ready: { label: '准备执行', color: 'processing' },
  starting: { label: '启动中', color: 'processing' },
  processing: { label: '处理中', color: 'processing' },
  running: { label: '运行中', color: 'processing' },
  waiting: { label: '等待处理', color: 'warning' },
  suspended: { label: '已暂停', color: 'warning' },
  cancelling: { label: '正在停止', color: 'warning' },
  succeeded: { label: '已完成', color: 'success' },
  failed: { label: '运行失败', color: 'error' },
  cancelled: { label: '已取消', color: 'default' },
  interrupted: { label: '执行已停止', color: 'default' },
  unknown: { label: '结果待确认', color: 'warning' },
  dead_letter: { label: '需要人工处理', color: 'error' },
  blocked: { label: '已阻塞', color: 'warning' },
  degraded: { label: '部分可用', color: 'warning' },
  compensating: { label: '补偿中', color: 'warning' },
  compensated: { label: '已补偿', color: 'success' },
  skipped: { label: '已跳过', color: 'default' },
  approved: { label: '已通过', color: 'success' },
  rejected: { label: '已拒绝', color: 'error' },
  timed_out: { label: '已超时', color: 'error' },
  signalled: { label: '已收到事件', color: 'success' },
  sealed: { label: '已保存', color: 'success' },
  available: { label: '已关联', color: 'processing' },
  active: { label: '传递中', color: 'processing' },
  consumed: { label: '已处理', color: 'success' }
};

const OBSERVATION_LINKAGE_LABELS: Readonly<Record<string, string>> = {
  runtime_revision: '运行版本',
  workflow_execution_plan: '执行计划',
  workflow: '工作流',
  workflow_revision: '工作流版本',
  workflow_authoring_snapshot: '工作流调试快照',
  agent_revision: '智能体版本',
  child_agent_execution: '子智能体执行',
  child_workflow_execution: '子工作流执行',
  parent_agent_execution: '发起智能体执行',
  release: '发布记录',
  provider_call: '外部调用',
  sandbox_operation: '运行环境',
  trace: '调用链路',
  evaluation: '评测记录',
  alert: '告警记录',
  checkpoint: '恢复点'
};

const NODE_RUN_PRESENTATION: Record<string, WorkflowNodeRuntimePresentation> = {
  pending: { label: '等待中', color: 'default', tone: 'is-pending' },
  ready: { label: '就绪', color: 'processing', tone: 'is-running' },
  running: { label: '运行中', color: 'processing', tone: 'is-running' },
  waiting: { label: '等待输入', color: 'warning', tone: 'is-waiting' },
  succeeded: { label: '已完成', color: 'success', tone: 'is-success' },
  skipped: { label: '未经过', color: 'default', tone: 'is-muted' },
  not_run: { label: '未运行', color: 'default', tone: 'is-muted' },
  unrecorded: { label: '无节点执行记录', color: 'default', tone: 'is-muted' },
  failed: { label: '失败', color: 'error', tone: 'is-error' },
  cancelled: { label: '已取消', color: 'default', tone: 'is-muted' },
  interrupted: { label: '执行已停止', color: 'default', tone: 'is-muted' },
  unknown: { label: '结果待确认', color: 'warning', tone: 'is-waiting' },
  timed_out: { label: '已超时', color: 'warning', tone: 'is-muted' },
  compensating: { label: '补偿中', color: 'warning', tone: 'is-waiting' },
  compensated: { label: '已补偿', color: 'success', tone: 'is-success' }
};

export function workflowExecutionStatusPresentation(
  status: string,
  attention?: WorkflowExecutionView['attention']
): WorkflowExecutionStatusPresentation {
  if (status === 'running' && attention) {
    if (attention.actionable > 0) return { label: '等待我处理', color: 'warning' };
    if (attention.approvals + attention.questions > 0)
      return { label: '等待他人', color: 'processing' };
  }
  return (
    EXECUTION_STATUS_PRESENTATION[status] ?? {
      label: '状态更新中',
      color: 'default'
    }
  );
}

export function workflowNodeRuntimePresentation(status: string): WorkflowNodeRuntimePresentation {
  return (
    NODE_RUN_PRESENTATION[status] ?? {
      label: '状态更新中',
      color: 'default',
      tone: 'is-pending'
    }
  );
}

export function workflowObservationLinkageLabel(kind: string): string {
  return OBSERVATION_LINKAGE_LABELS[kind] ?? '扩展证据';
}

const LEDGER_EVENT_TYPE_LABELS: Readonly<Record<string, string>> = {
  'run.created': '创建执行',
  'run.started': '开始执行',
  'graph.transition': '推进执行',
  'run.succeeded': '执行成功',
  'run.failed': '执行失败',
  'run.canceled': '执行取消',
  'run.refused': '执行被拒绝',
  'run.rewound': '回退执行',
  'input.steered': '追加输入',
  'input.tool_boundary': '工具边界输入',
  'call.settled': '调用结束',
  'call.failed': '调用失败',
  'call.re-dispatched': '重新派发',
  'call.side-effect-unknown': '调用结果不确定'
};

/**
 * The server stamps every observation timeline row `kind:'execution'` and puts
 * the real ledger event type beside it. Naming the row from `kind` alone would
 * collapse run.started, graph.transition and run.succeeded/run.failed into the
 * same constant label, so prefer the concrete type when it is present.
 */
export function workflowObservationTimelineKindLabel(kind: string, type?: string): string {
  const typed = type ? LEDGER_EVENT_TYPE_LABELS[type] : undefined;
  if (typed) return typed;
  const labels: Readonly<Record<string, string>> = {
    execution: '执行事件',
    node_run: '节点运行',
    wait: '等待',
    human_task: '人工审批',
    effect: '外部操作'
  };
  return labels[kind] ?? OBSERVATION_LINKAGE_LABELS[kind] ?? '运行事件';
}

export function workflowObservationTimelineDetail(
  kind: string,
  detail?: string,
  type?: string
): string {
  if (type) {
    if (type === 'run.created') return '已记录本次执行';
    if (type === 'run.started') return '已创建本次执行';
    if (type === 'graph.transition') return '已推进到下一个节点';
    if (type === 'run.succeeded') return '本次执行已完成';
    if (type === 'run.failed') return '本次执行失败';
    if (type === 'run.canceled') return '本次执行已取消';
    if (type === 'run.refused') return '本次执行未开始';
    if (type === 'run.rewound') return '已回退到保存点';
    if (type === 'input.steered') return '已追加输入';
    if (type === 'input.tool_boundary') return '已在工具调用边界送达输入';
    if (type === 'call.settled') return '本次调用已结束';
    if (type === 'call.failed') return '本次调用失败';
    if (type === 'call.re-dispatched') return '已重新派发本次调用';
    if (type === 'call.side-effect-unknown') return '本次调用可能已产生外部影响';
  }
  if (kind === 'execution') return '已创建本次执行';
  if (kind === 'node_run') return workflowNodeKindLabel(detail ?? '');
  if (kind === 'checkpoint') return '已保存可恢复状态';
  if (kind === 'wait') {
    if (detail === 'timer') return '等待设定时间到达';
    if (detail === 'event') return '等待外部事件';
    return '等待条件满足';
  }
  if (kind === 'human_task') {
    return detail ? `使用审批规则 ${detail}` : '等待人工审批';
  }
  if (kind === 'effect') {
    const effectLabels: Readonly<Record<string, string>> = {
      pure: '无外部影响',
      idempotent: '可安全重试的外部操作',
      fenced: '受保护的外部操作',
      non_retriable: '不可自动重试的外部操作'
    };
    return effectLabels[detail ?? ''] ?? '已记录外部操作';
  }
  if (OBSERVATION_LINKAGE_LABELS[kind]) return '已关联运行证据';
  return '运行状态已更新';
}

export function workflowFieldPolicyLabel(policy?: string): string {
  if (policy === 'default_deny') return '默认隐藏敏感字段';
  if (policy === 'digest_only') return '仅显示校验码';
  return '已隐藏原始内容';
}

const EFFECT_STATUS_LABELS: Readonly<Record<string, string>> = {
  succeeded: '已执行',
  failed: '执行失败',
  canceled: '已取消',
  cancelled: '已取消',
  intended: '待执行',
  dispatched: '执行中',
  unknown: '结果不确定',
  confirmed_applied: '已核验发生',
  confirmed_not_applied: '已核验未发生'
};

/** Effect status is a ledger enum; never print the raw code to the operator. */
export function workflowEffectStatusLabel(status: string): string {
  return EFFECT_STATUS_LABELS[status] ?? '状态更新中';
}

export function workflowFailurePresentation(failureCode: string): WorkflowFailurePresentation {
  const code = failureCode.trim().toLowerCase();

  if (/^model_.*(?:timeout|timed_out)$/.test(code)) {
    return {
      title: '模型调用超时',
      guidance: '查看耗时最长的节点，优化该步骤的配置。'
    };
  }
  if (code === 'deadline_exceeded' || code === 'processor_timeout' || code.endsWith('_timeout')) {
    return {
      title: '运行超时',
      guidance: '查看耗时最长的节点，优化该步骤的配置。'
    };
  }
  if (code === 'model_binding_invalid' || code === 'model_dependency_unavailable') {
    return {
      title: '模型不可用',
      guidance: '在模型生成或智能体执行节点重新选择一个已授权、可用的模型。'
    };
  }
  if (code === 'model_input_unavailable' || code === 'model_input_invalid') {
    return {
      title: '模型输入无效',
      guidance: '检查这个节点的输入映射和上游输出。'
    };
  }
  if (code === 'model_parameters_invalid' || code === 'model_instructions_invalid') {
    return {
      title: '模型配置无效',
      guidance: '检查模型生成节点的任务说明和生成偏好后再试。'
    };
  }
  if (code === 'model_forward_rejected' || code === 'provider_rejected') {
    return {
      title: '模型请求被拒绝',
      guidance: '检查模型授权、可用额度和请求内容后再试。'
    };
  }
  if (
    code === 'model_output_invalid' ||
    code === 'provider_output_contract_invalid' ||
    code === 'provider_output_ownership_invalid'
  ) {
    return {
      title: '返回数据不符合节点定义',
      guidance: '检查节点输出结构，或改用返回格式兼容的模型或插件。'
    };
  }
  if (code === 'agent_evidence_unavailable') {
    return {
      title: '本次操作无法安全记录',
      guidance: '模型和插件尚未开始调用；请稍后重新试运行。'
    };
  }
  if (code === 'agent_step_binding_invalid' || code === 'agent_step_tools_invalid') {
    return {
      title: '智能体必要设置不完整',
      guidance: '重新选择模型和可用插件，并确认任务说明已经填写。'
    };
  }
  if (code === 'agent_tool_not_allowed') {
    return {
      title: '智能体尝试使用未授权插件',
      guidance: '本次调用已被阻止；检查任务说明是否诱导使用未授权插件。'
    };
  }
  if (
    code === 'agent_tool_arguments_invalid' ||
    code === 'agent_tool_calls_invalid' ||
    code === 'agent_tool_output_invalid' ||
    code === 'agent_tool_failed'
  ) {
    return {
      title: '智能体没有正确使用所选插件',
      guidance: '检查插件是否适合当前任务；必要时更换插件或把调用要求写得更明确。'
    };
  }
  if (code === 'model_forward_unavailable' || code === 'provider_reference_invalid') {
    return {
      title: '模型调用结果暂不确定',
      guidance: '系统已停止后续操作；先打开执行详情确认状态，再决定是否重试。'
    };
  }
  if (code === 'agent_tool_outcome_unknown' || code === 'agent_tool_output_unavailable') {
    return {
      title: '插件调用结果暂不确定',
      guidance: '为避免重复产生外部影响，系统已停止；请先在执行详情确认结果。'
    };
  }
  if (code === 'agent_step_cancelled') {
    return {
      title: '智能体执行已取消',
      guidance: '本次操作已停止；需要继续时重新试运行。'
    };
  }
  if (code === 'plugin_input_unavailable' || code === 'plugin_input_invalid') {
    return {
      title: '插件输入无效',
      guidance: '检查这个节点的输入映射和上游输出。'
    };
  }
  if (code === 'workflow_node_configuration_invalid') {
    return {
      title: '节点配置无效',
      guidance: '检查失败节点的必填配置、资源绑定和输入输出定义。'
    };
  }
  if (
    code === 'plugin_operation_denied' ||
    code === 'plugin_permission_denied' ||
    code === 'plugin_tenant_mismatch'
  ) {
    return {
      title: '插件调用未获授权',
      guidance: '检查当前租户的插件、技能或 MCP 授权。'
    };
  }
  if (code === 'plugin_protocol_rejected') {
    return {
      title: '插件返回格式不兼容',
      guidance: '检查所选操作及其输入、输出定义。'
    };
  }
  if (
    code === 'plugin_binding_invalid' ||
    code === 'plugin_dependency_unavailable' ||
    code === 'plugin_contract_unsupported' ||
    code === 'plugin_mcp_missing' ||
    code === 'native_plugin_unavailable'
  ) {
    return {
      title: '插件不可用',
      guidance: '重新选择当前租户已启用的插件、技能或 MCP 服务。'
    };
  }
  if (code.startsWith('memory_')) {
    if (code === 'memory_session_required') {
      return {
        title: '当前会话还没有可召回的记忆',
        guidance: '先在同一会话中写入一条记忆，再运行召回节点。'
      };
    }
    if (code === 'memory_permission_denied') {
      return {
        title: '会话记忆未获授权',
        guidance: '检查当前运行身份是否有权访问这个会话。'
      };
    }
    return {
      title: '会话记忆配置无效',
      guidance: '检查查询内容、召回数量或写入消息是否完整。'
    };
  }
  if (code.startsWith('child_workflow_')) {
    if (code === 'child_workflow_failed') {
      return {
        title: '子工作流执行失败',
        guidance: '打开执行详情查看子流程中最早失败的节点和失败码。'
      };
    }
    if (code === 'child_workflow_runtime_unavailable') {
      return {
        title: '子工作流不可用',
        guidance: '检查子工作流版本是否已发布到当前运行环境。'
      };
    }
    if (code === 'child_workflow_input_unavailable') {
      return {
        title: '子工作流输入缺失',
        guidance: '检查子工作流节点的输入映射和上游输出。'
      };
    }
    return {
      title: '子工作流调用失败',
      guidance: '打开执行详情查看子工作流的准入或运行失败原因。'
    };
  }
  if (code.startsWith('child_')) {
    if (code === 'child_input_unavailable') {
      return {
        title: '被调用智能体的输入缺失',
        guidance: '检查智能体调用节点的输入映射。'
      };
    }
    return {
      title: '被调用的智能体不可用',
      guidance: '重新选择已发布、当前可运行的智能体版本。'
    };
  }
  if (code === 'expression_invalid') {
    return {
      title: '表达式无效',
      guidance: '检查表达式语法和引用的变量路径。'
    };
  }
  if (code === 'expression_unresolved') {
    return {
      title: '表达式缺少运行数据',
      guidance: '检查分支条件使用的变量是否由上游节点提供。'
    };
  }
  if (code === 'no_ready_nodes') {
    return {
      title: '流程无法继续',
      guidance: '检查分支条件、必连出口和汇聚节点是否形成完整路径。'
    };
  }
  if (code === 'branch_failed') {
    return {
      title: '分支执行失败',
      guidance: '展开本次执行中标红的分支节点，先修复最早失败的步骤。'
    };
  }
  if (code === 'provider_identity_missing') {
    return {
      title: '运行身份不可用',
      guidance: '重新连接运行智能体后再试；仍失败时检查租户授权。'
    };
  }
  if (
    code === 'provider_outcome_unknown' ||
    code === 'effect_outcome_unknown' ||
    code === 'workflow_effect_outcome_unknown' ||
    code === 'reserved_outcome_unknown'
  ) {
    return {
      title: '外部调用结果暂不确定',
      guidance: '先打开执行详情确认结果，不要直接重复可能产生外部影响的操作。'
    };
  }
  if (
    code === 'provider_call_failed' ||
    code === 'provider_failed' ||
    code === 'processor_failed'
  ) {
    return {
      title: '运行服务调用失败',
      guidance: '确认所选资源可用后重试；持续失败时打开执行详情。'
    };
  }
  if (
    code === 'processor_rejected' ||
    code === 'workflow_processor_result_rejected' ||
    code === 'provider_outcome_contract_invalid'
  ) {
    return {
      title: '运行结果未通过校验',
      guidance: '检查节点输入、输出定义；配置无误时打开执行详情并联系管理员。'
    };
  }
  if (code === 'processor_cancelled') {
    return {
      title: '节点执行已取消',
      guidance: '本次执行已停止；需要继续时重新试运行。'
    };
  }
  if (code.startsWith('artifact_')) {
    return {
      title: '自定义执行服务不可用',
      guidance: '检查导入工作流绑定的执行服务和固定版本。'
    };
  }
  if (code.startsWith('child_')) {
    return {
      title: '子流程调用失败',
      guidance: '检查子工作流版本是否已发布且仍可执行，以及本节点的输入是否有效。'
    };
  }
  if (code.startsWith('compensation_')) {
    return {
      title: '补偿操作未完成',
      guidance: '打开执行详情确认原操作状态，再决定是否人工处理。'
    };
  }

  return {
    title: '节点运行失败',
    guidance: '根据失败码检查节点配置；需要更多信息时打开执行详情。'
  };
}

export function buildWorkflowRuntimeSnapshot({
  executionId,
  executionStatus,
  nodeIds,
  nodeRuns,
  tokens = [],
  overlay,
  nodeIO = [],
  outputs = []
}: {
  executionId: string;
  executionStatus?: WorkflowExecutionStatus;
  nodeIds: readonly string[];
  nodeRuns: readonly WorkflowNodeRunView[];
  tokens?: readonly WorkflowControlTokenView[];
  overlay: readonly WorkflowNodeOverlayMetrics[];
  nodeIO?: readonly WorkflowNodeIOPreview[];
  outputs?: readonly WorkflowExecutionResultOutputView[];
}): WorkflowRuntimeSnapshot {
  const latestRuns = latestWorkflowNodeRuns(nodeRuns);
  const metricsByRun = new Map(overlay.map((metrics) => [metrics.nodeRunId, metrics] as const));
  const ioByRun = new Map(nodeIO.map((preview) => [preview.nodeRunId, preview] as const));
  const outputByNode = new Map<string, PlatformJsonValue>();
  for (const output of outputs) outputByNode.set(output.nodeId, output.payload);
  const nodes = new Map<string, WorkflowNodeRuntimeState>();
  const edges = buildWorkflowRuntimeEdges(tokens);
  const terminalExecution = Boolean(
    executionStatus && ['succeeded', 'failed', 'cancelled', 'dead_letter'].includes(executionStatus)
  );
  const skippedNodeIds = new Set(
    tokens.filter(({ status }) => status === 'skipped').map(({ toNodeId }) => toNodeId)
  );

  for (const nodeId of nodeIds) {
    const run = latestRuns.get(nodeId);
    if (!run) {
      nodes.set(nodeId, {
        status: terminalExecution
          ? skippedNodeIds.has(nodeId)
            ? 'skipped'
            : 'unrecorded'
          : 'pending',
        attemptNumber: 0
      });
      continue;
    }
    const metrics = metricsByRun.get(run.id);
    const io = ioByRun.get(run.id);
    const usage = workflowNodeRuntimeUsage(metrics);
    nodes.set(nodeId, {
      status: run.status,
      attemptNumber: run.attemptNumber,
      nodeRunId: run.id,
      pathId: run.pathId,
      ...(typeof run.iteration === 'number' ? { iteration: run.iteration } : {}),
      ...(run.failureCode ? { failureCode: run.failureCode } : {}),
      ...(run.childExecutionId ? { childExecutionId: run.childExecutionId } : {}),
      ...(run.childFailureCode ? { childFailureCode: run.childFailureCode } : {}),
      ...(typeof metrics?.latencyMillis === 'number'
        ? { latencyMillis: metrics.latencyMillis }
        : {}),
      ...(usage ? { usage } : {}),
      ...(io
        ? {
            io: {
              ...(io.inputDigest ? { inputDigest: io.inputDigest } : {}),
              ...(io.outputDigest ? { outputDigest: io.outputDigest } : {}),
              redacted: io.redacted,
              policy: io.policy
            }
          }
        : {}),
      ...(outputByNode.has(nodeId) ? { output: outputByNode.get(nodeId)! } : {})
    });
  }

  return {
    executionId,
    executionStatus,
    nodes,
    edges
  };
}

function workflowNodeRuntimeUsage(
  metrics: WorkflowNodeOverlayMetrics | undefined
): WorkflowNodeRuntimeUsage | undefined {
  if (!metrics) return undefined;
  const usage: WorkflowNodeRuntimeUsage = {
    ...optionalUsageMetric('promptTokens', metrics.promptTokens),
    ...optionalUsageMetric('completionTokens', metrics.completionTokens),
    ...optionalUsageMetric('costMinorUnits', metrics.costMinorUnits),
    ...optionalUsageMetric('cpuUnits', metrics.cpuUnits),
    ...optionalUsageMetric('memoryMB', metrics.memoryMB)
  };
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function optionalUsageMetric<Key extends keyof WorkflowNodeRuntimeUsage>(
  key: Key,
  value: number | undefined
): Pick<WorkflowNodeRuntimeUsage, Key> | Record<never, never> {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? ({ [key]: value } as Pick<WorkflowNodeRuntimeUsage, Key>)
    : {};
}

export function workflowRuntimeEdgeKey(edge: WorkflowRuntimeEdgeIdentity): string {
  return JSON.stringify([edge.fromNodeId, edge.fromPort, edge.toNodeId, edge.toPort]);
}

function buildWorkflowRuntimeEdges(
  tokens: readonly WorkflowControlTokenView[]
): ReadonlyMap<string, WorkflowEdgeRuntimeState> {
  const buckets = new Map<
    string,
    WorkflowRuntimeEdgeIdentity & {
      activeCount: number;
      consumedCount: number;
      skippedCount: number;
      pathIds: Set<string>;
      latestIteration: number;
    }
  >();

  for (const token of tokens) {
    if (!isWorkflowControlTokenStatus(token.status)) continue;
    const identity: WorkflowRuntimeEdgeIdentity = {
      fromNodeId: token.fromNodeId,
      fromPort: token.fromPort,
      toNodeId: token.toNodeId,
      toPort: token.toPort
    };
    const key = workflowRuntimeEdgeKey(identity);
    const bucket = buckets.get(key) ?? {
      ...identity,
      activeCount: 0,
      consumedCount: 0,
      skippedCount: 0,
      pathIds: new Set<string>(),
      latestIteration: 0
    };
    if (token.status === 'active') bucket.activeCount += 1;
    if (token.status === 'consumed') bucket.consumedCount += 1;
    if (token.status === 'skipped') bucket.skippedCount += 1;
    if (token.pathId) bucket.pathIds.add(token.pathId);
    bucket.latestIteration = Math.max(bucket.latestIteration, token.iteration);
    buckets.set(key, bucket);
  }

  return new Map(
    [...buckets.entries()].map(([key, bucket]) => {
      const status: WorkflowControlTokenStatus =
        bucket.activeCount > 0 ? 'active' : bucket.consumedCount > 0 ? 'consumed' : 'skipped';
      return [
        key,
        {
          fromNodeId: bucket.fromNodeId,
          fromPort: bucket.fromPort,
          toNodeId: bucket.toNodeId,
          toPort: bucket.toPort,
          status,
          activeCount: bucket.activeCount,
          consumedCount: bucket.consumedCount,
          skippedCount: bucket.skippedCount,
          traversalCount: bucket.activeCount + bucket.consumedCount,
          pathIds: [...bucket.pathIds],
          latestIteration: bucket.latestIteration
        }
      ] as const;
    })
  );
}

function isWorkflowControlTokenStatus(value: string): value is WorkflowControlTokenStatus {
  return value === 'active' || value === 'consumed' || value === 'skipped';
}

export function terminalWorkflowNodeCount(
  nodes: ReadonlyMap<string, WorkflowNodeRuntimeState>
): number {
  return [...nodes.values()].filter(({ status }) =>
    ['succeeded', 'skipped', 'not_run', 'failed', 'cancelled', 'compensated'].includes(status)
  ).length;
}

export interface WorkflowDebugNodeTrailItem {
  nodeId: string;
  runId?: string;
  label: string;
  statusLabel: string;
  /** Attempt count of the latest run; >1 means the node was retried. */
  attemptNumber?: number;
  failed: boolean;
  ran: boolean;
}

export function presentWorkflowDebugNodes(input: {
  nodes: readonly { id: string; label: string }[];
  runs: readonly WorkflowNodeRunView[];
  latencyMillisByNodeId?: ReadonlyMap<string, number>;
}): WorkflowDebugNodeTrailItem[] {
  const latest = latestWorkflowNodeRuns(input.runs);
  return input.nodes.map((node) => {
    const run = latest.get(node.id);
    if (!run) {
      return {
        nodeId: node.id,
        label: node.label,
        statusLabel: '未运行',
        failed: false,
        ran: false
      };
    }
    const timeout = run.status === 'timed_out' || /timeout|timed_out/i.test(run.failureCode ?? '');
    const latency = input.latencyMillisByNodeId?.get(node.id);
    const statusLabel =
      run.status === 'succeeded' && latency != null
        ? formatWorkflowNodeLatency(latency)
        : timeout
          ? '超时'
          : workflowNodeRuntimePresentation(run.status).label;
    return {
      nodeId: node.id,
      runId: run.id,
      label: node.label,
      statusLabel,
      attemptNumber: run.attemptNumber,
      failed: run.status === 'failed' || timeout,
      ran: true
    };
  });
}

export function presentWorkflowDebugSummary(input: {
  draftVersion?: number;
  nodes: readonly WorkflowDebugNodeTrailItem[];
  failureTitle?: string;
}): string {
  const failedIndex = input.nodes.findIndex((node) => node.failed);
  const laterUnrun =
    failedIndex >= 0 && input.nodes.slice(failedIndex + 1).some((node) => !node.ran);
  return [
    input.draftVersion != null ? `本轮基于草稿修订 ${input.draftVersion}` : undefined,
    input.failureTitle,
    laterUnrun ? '后续节点未运行' : undefined
  ]
    .filter((part) => part)
    .join(' · ');
}

function latestWorkflowNodeRuns(
  runs: readonly WorkflowNodeRunView[]
): ReadonlyMap<string, WorkflowNodeRunView> {
  const latest = new Map<string, WorkflowNodeRunView>();
  for (const run of runs) {
    const current = latest.get(run.nodeId);
    const runIteration = run.iteration ?? 0;
    const currentIteration = current?.iteration ?? 0;
    if (
      !current ||
      runIteration > currentIteration ||
      (runIteration === currentIteration && run.attemptNumber > current.attemptNumber) ||
      (runIteration === currentIteration &&
        run.attemptNumber === current.attemptNumber &&
        run.version > current.version)
    ) {
      latest.set(run.nodeId, run);
    }
  }
  return latest;
}
