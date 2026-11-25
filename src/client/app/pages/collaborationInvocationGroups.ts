import type { CollaborationRunOutputDeltaView } from '@keeco/shared/api';
import type { CollaborationRunInvocationItem } from './collaborationRunActivityItems';
import { declaredProcessCopy } from './collaborationRunActivityItems';

export type InvocationFamily = 'read' | 'write' | 'search' | 'skill' | 'run';

export interface InvocationActionView {
  family: InvocationFamily;
  verb: string;
  artifact?: string;
  documentId?: string;
  sourceUrl?: string;
  /** Typed reason a call did not succeed; never the tool's free-text error message. */
  outcome?: string;
  label: string;
}

export type CollaborationProcessEntry =
  | { kind: 'reasoning'; id: string; text: string }
  | { kind: 'message'; id: string; text: string }
  | { kind: 'call'; item: CollaborationRunInvocationItem }
  | { kind: 'workflow'; item: CollaborationRunInvocationItem }
  /**
   * Consecutive calls made through one plugin. Still part of the flat
   * chronological stream: the span opens as `使用 <插件名>` and every inner
   * call keeps its own icon/verb/object row beneath it.
   */
  | { kind: 'plugin'; id: string; name: string; calls: CollaborationRunInvocationItem[] };

const ACTION_VERBS: Record<string, string> = {
  code_project_create: '创建项目',
  code_project_inspect: '查看项目',
  code_project_read_file: '阅读源码',
  code_project_read_files: '阅读源码',
  code_project_revise: '修改源码',
  code_project_execute: '执行命令',
  code_project_recover: '核对执行结果',
  code_project_export: '导出项目',
  inspect: '阅读',
  render: '阅读',
  open: '打开',
  create: '创建',
  compose: '编写',
  startgeneration: '规划文档',
  generatepage: '生成页面',
  updateoutline: '调整大纲',
  propose: '提案',
  listproposals: '查看提案',
  confirm: '确认',
  transact: '写入',
  export: '导出',
  undo: '撤销',
  capabilities: '查看能力',
  office_inspect: '阅读',
  office_render: '阅读',
  office_open: '打开',
  office_create: '创建',
  office_compose: '编写',
  office_propose: '提案',
  office_listproposals: '查看提案',
  office_confirm: '确认',
  office_transact: '写入',
  office_export: '导出',
  office_undo: '撤销',
  office_redo: '重做',
  office_capabilities: '查看能力',
  read: '阅读',
  read_file: '阅读',
  read_pull_request: '阅读',
  read_minutes: '阅读',
  search: '检索',
  search_web: '检索',
  bocha_web_search: '检索',
  grep: '检索',
  glob: '查找',
  list: '列出',
  list_files: '列出',
  load: '加载'
};

const WRITE_VERBS = new Set([
  '创建项目',
  '修改源码',
  '导出项目',
  '创建',
  '编写',
  '规划文档',
  '生成页面',
  '调整大纲',
  '写入',
  '提案',
  '确认',
  '导出',
  '撤销'
]);
const SEARCH_VERBS = new Set(['检索', '查找']);
const READ_VERBS = new Set([
  '阅读',
  '打开',
  '列出',
  '查看提案',
  '查看能力',
  '查看项目',
  '阅读源码'
]);

// Subjects that describe who called rather than which plugin was used.
const CALLER_CHROME = new Set(['主持人', '模型原生搜索']);
const PRODUCT_CHROME = new Set(['KeeCo-Office', 'KeeCo Office', ...CALLER_CHROME]);
const PROGRESS_COPY = /正在|已完成|已记录|调用中|等待调用/u;
const GENERIC_OBJECT = /^(使用技能|调用插件|调用工具|读取文件|分析与整理|生成交付内容)$/u;
const WIRE_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/iu;
const ERROR_CODE = /^[a-z][a-z0-9_]*$/u;

// Typed reasons a call did not succeed. Tool receipts carry machine codes;
// their free-text `guidance`/`message` is addressed to the model, never shown.
const FAILURE_REASONS: Record<string, string> = {
  execution_pending: '执行仍在进行或需要核对结果',
  execution_unavailable: '执行暂时不可用，源码已保留',
  revision_conflict: '项目已有新版本',
  capacity_reached: '项目容量已达上限',
  invalid_request: '调用参数需要调整',
  invalid_arguments: '参数无效',
  version_conflict: '版本冲突',
  conflict: '版本冲突',
  target_missing: '目标不存在',
  review_scope_violation: '超出审阅范围',
  review_scope_denied: '超出已授权的文档范围',
  document_not_found: '文档不存在',
  document_invalid: '文档无效',
  unsupported_feature: '不支持的操作',
  idempotency_conflict: '重复请求',
  timeout: '超时',
  deadline_exceeded: '超时',
  unavailable: '服务不可用',
  service_unavailable: '服务不可用',
  host_tool_unavailable: '服务不可用',
  permission_denied: '无权限',
  forbidden: '无权限',
  unauthorized: '未授权',
  rate_limited: '触发限流',
  not_found: '未找到目标内容',
  plugin_tool_failed: '插件返回了执行错误',
  operation_outcome_unknown: '尚未确认操作结果，请先核验目标内容'
};

/**
 * Best known human name for each document touched in this stream. A recorded
 * file name outranks a title, and a whole-document title outranks one lifted
 * from a single inspected slide, so every row for the same document agrees.
 */
export function collectKnownArtifacts(
  items: CollaborationRunInvocationItem[]
): Map<string, string> {
  const ranked = new Map<string, { name: string; rank: number }>();
  for (const item of items) {
    const output = item.activity.output;
    const id = invocationDocumentId(output);
    const name = recordedArtifactName(output);
    if (!id || !name) continue;
    const rank = artifactNameRank(output);
    const current = ranked.get(id);
    if (!current || rank > current.rank) ranked.set(id, { name, rank });
  }
  return new Map([...ranked].map(([id, entry]) => [id, entry.name]));
}

/** Display name of the plugin a call went through, or undefined for host-native calls. */
export function invocationPluginName(item: CollaborationRunInvocationItem): string | undefined {
  if (item.kind !== 'tool' && item.kind !== 'plugin') return undefined;
  const subject = item.activity.subject?.trim();
  if (!subject || CALLER_CHROME.has(subject) || PROGRESS_COPY.test(subject)) return undefined;
  if (WIRE_ID.test(subject)) return undefined;
  return subject === 'KeeCo Office' ? 'KeeCo-Office' : subject;
}

export function invocationAction(
  item: CollaborationRunInvocationItem,
  knownArtifacts = collectKnownArtifacts([item])
): InvocationActionView {
  const operation = (item.activity.operation?.trim() ?? '').replace(
    /^tool_[a-f0-9]{16}_(.+)$/u,
    '$1'
  );
  const process = item.activity.process;
  const processCopy =
    process &&
    process.copyKey.method === process.method &&
    process.copyKey.status === process.status
      ? declaredProcessCopy(process.copy, '')
      : '';
  const verb =
    processCopy ||
    item.activity.title?.trim() ||
    ACTION_VERBS[operation] ||
    (item.kind === 'skill'
      ? '使用'
      : item.kind === 'workflow'
        ? item.activity.subject?.trim() || '运行'
        : '运行');
  // Display text is plugin-owned; changing it must not change the call's icon family.
  const family = invocationFamily(item.kind, ACTION_VERBS[operation] || '运行');
  const documentId = invocationDocumentId(item.activity.output);
  const source = firstSearchSource(item.activity.output);
  // Only names the run actually recorded may become the object. A document
  // nobody named yet stays verb-only rather than getting a placeholder file name.
  const artifact =
    (documentId ? knownArtifacts.get(documentId) : undefined) ||
    recordedArtifactName(item.activity.output) ||
    source?.title ||
    namedCallObject(item);
  const outcome = invocationOutcome(item);
  return {
    family,
    verb,
    artifact,
    documentId,
    sourceUrl: source?.url,
    outcome,
    label: artifact ? `${verb} ${artifact}` : verb
  };
}

function invocationOutcome(item: CollaborationRunInvocationItem): string | undefined {
  if (item.status === 'cancelled') return '已取消';
  if (item.status !== 'failed') return undefined;
  const record = asRecord(item.activity.output);
  const code = firstString(record?.failureCode, record?.error, record?.code, record?.errorCode);
  if (code && ERROR_CODE.test(code) && FAILURE_REASONS[code]) return FAILURE_REASONS[code];
  return '未成功';
}

export function invocationActionLabel(
  item: CollaborationRunInvocationItem,
  knownArtifacts?: Map<string, string>
): string {
  return invocationAction(item, knownArtifacts).label;
}

export function buildCollaborationProcessStream(
  deltas: CollaborationRunOutputDeltaView[] | undefined,
  items: CollaborationRunInvocationItem[]
): CollaborationProcessEntry[] {
  const events = [
    ...(deltas ?? []).flatMap((delta, index) => {
      if (delta.kind !== 'reasoning' && delta.kind !== 'message') return [];
      const text =
        delta.kind === 'reasoning' ? delta.text.replace(/<\/?think>/giu, '') : delta.text;
      if (!text) return [];
      return [
        {
          kind: delta.kind,
          id: `${delta.kind}-${delta.turn}-${delta.sequence}`,
          text,
          at: Date.parse(delta.createdAt),
          seq: delta.sequence,
          index
        }
      ];
    }),
    ...items.map((item, index) => ({
      kind: (item.kind === 'workflow' || item.activity.workflowExecutionId
        ? 'workflow'
        : 'call') as 'workflow' | 'call',
      item,
      at: Date.parse(item.activity.startedAt ?? ''),
      seq: item.activity.sequence ?? index + 1,
      index
    }))
  ].sort((left, right) => {
    const leftOk = Number.isFinite(left.at);
    const rightOk = Number.isFinite(right.at);
    if (leftOk && rightOk && left.at !== right.at) return left.at - right.at;
    const leftText = left.kind === 'reasoning' || left.kind === 'message';
    const rightText = right.kind === 'reasoning' || right.kind === 'message';
    if (leftText && !rightText && !rightOk) return -1;
    if (!leftText && rightText && !leftOk) return 1;
    return left.seq - right.seq || left.index - right.index;
  });

  const entries: CollaborationProcessEntry[] = [];
  for (const event of events) {
    const previous = entries.at(-1);
    if ('text' in event) {
      if (
        (previous?.kind === 'reasoning' || previous?.kind === 'message') &&
        previous.kind === event.kind
      ) {
        previous.text += event.text;
        continue;
      }
      entries.push({ kind: event.kind, id: event.id, text: event.text });
      continue;
    }
    const plugin = event.kind === 'call' ? invocationPluginName(event.item) : undefined;
    if (!plugin) {
      entries.push({ kind: event.kind, item: event.item });
      continue;
    }
    if (previous?.kind === 'plugin' && previous.name === plugin) {
      previous.calls.push(event.item);
      continue;
    }
    entries.push({
      kind: 'plugin',
      id: `plugin-${event.item.id}`,
      name: plugin,
      calls: [event.item]
    });
  }
  return entries;
}

function invocationFamily(
  kind: CollaborationRunInvocationItem['kind'],
  verb: string
): InvocationFamily {
  if (kind === 'skill') return 'skill';
  if (READ_VERBS.has(verb)) return 'read';
  if (WRITE_VERBS.has(verb)) return 'write';
  if (SEARCH_VERBS.has(verb)) return 'search';
  return 'run';
}

// Plan-authored titles ("查看文档", "编写内容") are verb phrases, not objects, and a
// plugin's own name already heads its span; only a skill is named by its subject.
function namedCallObject(item: CollaborationRunInvocationItem): string | undefined {
  if (item.kind !== 'skill') return undefined;
  return publicObjectName(item.activity.subject);
}

function publicObjectName(value: string | undefined): string | undefined {
  const name = value?.trim();
  if (!name || PRODUCT_CHROME.has(name) || PROGRESS_COPY.test(name) || GENERIC_OBJECT.test(name)) {
    return undefined;
  }
  if (WIRE_ID.test(name) || name.startsWith('office_')) return undefined;
  return name;
}

function invocationDocumentId(output: unknown): string | undefined {
  const record = receiptRecord(output);
  return firstString(record?.documentId, asRecord(record?.result)?.documentId);
}

// Exactly what the receipt recorded: a file name, or the document's own title.
// Titles are never dressed up with an invented extension.
function recordedArtifactName(output: unknown): string | undefined {
  const record = receiptRecord(output);
  if (!record) return undefined;
  const result = asRecord(record.result);
  return firstString(
    record.fileName,
    record.name,
    result?.fileName,
    result?.name,
    result?.title,
    record.title
  );
}

function artifactNameRank(output: unknown): number {
  const record = receiptRecord(output);
  if (!record) return 0;
  const result = asRecord(record.result);
  if (firstString(record.fileName, record.name, result?.fileName, result?.name)) return 1_000_000;
  const summary = asRecord(record.resultSummary);
  const slides = typeof summary?.slidesCount === 'number' ? summary.slidesCount : 0;
  return 1 + slides;
}

function firstSearchSource(output: unknown): { title?: string; url?: string } | undefined {
  const record = receiptRecord(output);
  if (!record) return undefined;
  const values = Array.isArray(record.sources)
    ? record.sources
    : Array.isArray(record.results)
      ? record.results
      : [];
  for (const value of values) {
    const source = asRecord(value);
    const url = firstString(source?.url);
    const title = firstString(source?.title);
    if (url && /^https?:\/\//iu.test(url)) return { title, url };
    if (title) return { title };
  }
  return undefined;
}

function receiptRecord(output: unknown): Record<string, unknown> | undefined {
  const record = asRecord(output);
  return record?.truncated === true ? (asRecord(record.receipt) ?? record) : record;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && /^[[{]/u.test(value.trim())) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}
