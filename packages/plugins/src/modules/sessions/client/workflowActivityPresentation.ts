import type {
  WorkflowControlTokenView,
  WorkflowExecutionObservationView,
  WorkflowNodeRunView
} from '@keeco/shared/api';
import { workflowActivityLatency } from './workflow-activity-latency';

/**
 * Employee-facing presentation of a workflow execution triggered by an agent
 * task activity. This module keeps the projection pure and React-free so the
 * activity rail, tests and future surfaces share one interpretation of the
 * workflow execution observation DTO.
 *
 * Node-kind titles mirror the admin authoring catalog
 * (admin model/workflowNodeCatalog.ts). Unknown future kinds degrade to a
 * generic label instead of failing; when a new node kind ships, update both
 * vocabularies in the same change.
 */

const WORKFLOW_NODE_KIND_TITLES: Readonly<Record<string, string>> = {
  Start: '开始',
  Input: '输入',
  Output: '输出',
  End: '结束',
  Prompt: '提示词模板',
  ModelCall: '大模型调用',
  Transform: '数据转换',
  Condition: '条件分支',
  Router: '路由',
  Loop: '循环',
  Parallel: '多路分支',
  Join: '汇聚',
  PluginCall: '插件调用',
  WebhookCall: 'Webhook 请求',
  SendEmail: '发送邮件',
  SendMessage: '发送消息',
  DocumentOperation: '文档处理',
  SpreadsheetOperation: '表格操作',
  KnowledgeRetrieve: '知识检索',
  MemoryRead: '召回会话记忆',
  MemoryWrite: '写入会话记忆',
  AgentCall: '智能体调用',
  SubWorkflow: '子工作流',
  Question: '人机问答',
  HumanApproval: '人工审批',
  Wait: '等待',
  Schedule: '定时',
  EventReceive: '接收事件',
  Checkpoint: '检查点',
  Compensate: '补偿',
  ArtifactExecution: '自定义执行',
  ToolLoop: '工具循环',
  VariableAggregator: '变量聚合',
  Break: '终止循环',
  Continue: '跳过本轮',
  IntentDetector: '意图识别',
  Text: '文本处理',
  Json: 'JSON 处理',
  MessageReply: '回复消息',
  AuthorizationProbe: '授权探针',
  Batch: '批量处理'
};

export function workflowNodeKindTitle(kind: string): string {
  return WORKFLOW_NODE_KIND_TITLES[kind] ?? '工作流节点';
}

const WORKFLOW_EXECUTION_STATUS_LABELS: Readonly<Record<string, string>> = {
  queued: '排队中',
  running: '执行中',
  waiting: '等待中',
  suspended: '已暂停',
  cancelling: '取消中',
  succeeded: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  dead_letter: '已终止'
};

export function workflowExecutionStatusLabel(status: string): string {
  return WORKFLOW_EXECUTION_STATUS_LABELS[status] ?? '状态未知';
}

export function isTerminalWorkflowExecutionStatus(status: string): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'dead_letter'
  );
}

const WORKFLOW_NODE_RUN_STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: '待执行',
  ready: '就绪',
  running: '执行中',
  waiting: '等待中',
  succeeded: '已完成',
  skipped: '已跳过',
  not_run: '未运行',
  unrecorded: '无节点执行记录',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '执行已停止',
  unknown: '结果待确认',
  timed_out: '已超时',
  compensating: '补偿中',
  compensated: '已补偿'
};

export function workflowNodeRunStatusLabel(status: string): string {
  return WORKFLOW_NODE_RUN_STATUS_LABELS[status] ?? '状态未知';
}

export interface WorkflowActivityNodeRow {
  id: string;
  nodeId: string;
  nodeKind: string;
  pathId: string;
  parentPathId?: string;
  parentIteration?: number;
  iteration?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  title: string;
  kindTitle: string;
  status: string;
  statusLabel: string;
  iterationLabel?: string;
  attemptNumber: number;
  failureCode?: string;
  childExecutionId?: string;
  childFailureCode?: string;
  latencyLabel?: string;
}

export interface WorkflowActivityPresentation {
  executionId: string;
  status: string;
  statusLabel: string;
  terminal: boolean;
  nodeRows: WorkflowActivityNodeRow[];
  runningCount: number;
  succeededCount: number;
  failedCount: number;
}

function nodeLatencyLabel(node: WorkflowNodeRunView): string | undefined {
  if (!node.startedAt || !node.completedAt) return undefined;
  const startedAt = Date.parse(node.startedAt);
  const completedAt = Date.parse(node.completedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt) {
    return undefined;
  }
  return workflowActivityLatency(completedAt - startedAt);
}

function nodeIterationLabel(node: WorkflowNodeRunView): string | undefined {
  // The scheduler increments zero-based iterations on loop continuation.
  if (typeof node.iteration !== 'number' || node.iteration < 1) return undefined;
  return `第 ${node.iteration + 1} 轮`;
}

/**
 * Project a workflow execution observation into the compact node-flow rows
 * rendered inside the agent activity rail. Rows keep the observation's node
 * order; not-yet-started rows sort after started ones so the live flow reads
 * top-to-bottom while the run progresses.
 */
export function presentWorkflowActivity(
  observation: WorkflowExecutionObservationView
): WorkflowActivityPresentation {
  const nodes = [...(observation.nodeRuns ?? [])];
  const started = (node: WorkflowNodeRunView): number => {
    if (!node.startedAt) return Number.MAX_SAFE_INTEGER;
    const value = Date.parse(node.startedAt);
    return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
  };
  nodes.sort((left, right) => {
    const byStart = started(left) - started(right);
    if (byStart !== 0) return byStart;
    return left.id.localeCompare(right.id);
  });
  let runningCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  const nodeRows = nodes.map((node) => {
    if (node.status === 'running' || node.status === 'waiting') runningCount += 1;
    if (node.status === 'succeeded' || node.status === 'skipped') succeededCount += 1;
    if (node.status === 'failed' || node.status === 'cancelled' || node.status === 'compensating') {
      failedCount += 1;
    }
    return {
      id: node.id,
      nodeId: node.nodeId,
      nodeKind: node.nodeKind,
      pathId: node.pathId,
      parentPathId: node.parentPathId,
      parentIteration: node.parentIteration,
      iteration: node.iteration,
      startedAt: node.startedAt,
      completedAt: node.completedAt,
      title: node.displayName?.trim() || workflowNodeKindTitle(node.nodeKind),
      kindTitle: workflowNodeKindTitle(node.nodeKind),
      status: node.status,
      statusLabel: workflowNodeRunStatusLabel(node.status),
      iterationLabel: nodeIterationLabel(node),
      attemptNumber: node.attemptNumber,
      failureCode: node.failureCode?.trim() || undefined,
      childExecutionId: node.childExecutionId?.trim() || undefined,
      childFailureCode: node.childFailureCode?.trim() || undefined,
      latencyLabel: nodeLatencyLabel(node)
    };
  });
  const status = observation.execution?.status ?? 'unknown';
  return {
    executionId: observation.execution?.id ?? '',
    status,
    statusLabel: workflowExecutionStatusLabel(status),
    terminal: isTerminalWorkflowExecutionStatus(status),
    nodeRows,
    runningCount,
    succeededCount,
    failedCount
  };
}

export interface WorkflowActivityTraceItem {
  row: WorkflowActivityNodeRow;
  branches: { pathId: string; items: WorkflowActivityTraceItem[] }[];
}

/** Group only paths proven to originate at this exact Parallel node occurrence.
 * Missing tokens, loops and overlapping timestamps never imply parallelism.
 * Every observed node is retained, including orphaned paths and repeated runs.
 */
export function buildWorkflowActivityTrace(
  rows: WorkflowActivityNodeRow[],
  tokens: WorkflowControlTokenView[] = []
): WorkflowActivityTraceItem[] {
  const branchesByNode = new Map<string, { pathId: string; rows: WorkflowActivityNodeRow[] }[]>();
  const assigned = new Set<string>();
  for (const row of rows) {
    if (row.nodeKind !== 'Parallel') continue;
    const paths = [
      ...new Set(
        tokens
          .filter(
            (token) =>
              token.fromNodeId === row.nodeId &&
              token.sourcePathId === row.pathId &&
              token.sourceIteration === (row.iteration ?? 0) &&
              token.parentPathId === row.pathId &&
              token.parentIteration === (row.iteration ?? 0) &&
              token.status !== 'skipped' &&
              token.pathId !== row.pathId
          )
          .map((token) => token.pathId)
      )
    ];
    if (!paths.length) continue;
    const branches = paths.map((pathId) => ({
      pathId,
      rows: rows.filter(
        (child) =>
          child.pathId === pathId &&
          child.parentPathId === row.pathId &&
          child.parentIteration === (row.iteration ?? 0) &&
          !assigned.has(child.id)
      )
    }));
    branches.forEach((branch) => branch.rows.forEach((child) => assigned.add(child.id)));
    branchesByNode.set(row.id, branches);
  }
  const visited = new Set<string>();
  function visit(items: WorkflowActivityNodeRow[]): WorkflowActivityTraceItem[] {
    return items.flatMap((row) => {
      if (visited.has(row.id)) return [];
      visited.add(row.id);
      return [
        {
          row,
          branches: (branchesByNode.get(row.id) ?? []).map((branch) => ({
            pathId: branch.pathId,
            items: visit(branch.rows)
          }))
        }
      ];
    });
  }
  const result = visit(rows.filter((row) => !assigned.has(row.id)));
  // Defensive fallback for incomplete/cyclic projections: never lose evidence.
  return [...result, ...visit(rows.filter((row) => !visited.has(row.id)))];
}
