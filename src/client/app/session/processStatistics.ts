/** Count visible calls by meaning and outcome. DSH owns group boundaries and live progress. */
import { projectFileActivity } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { callClause, isDiscoveryTool, presentCall, record } from './callPresentation';
import type { ConversationProcessGroup } from './conversationProcessGroups';

const activityLabels: Record<string, string> = {
  thinking: '思考',
  read: '读取文件',
  readImage: '查看图片',
  search: '搜索资料',
  edit: '编辑文件',
  write: '写入文件',
  commands: '执行命令',
  code: '运行代码',
  webSearch: '搜索网页',
  webFetch: '读取网页',
  subagents: '委派任务',
  plan: '更新计划',
  questions: '提问',
  tools: '使用工具',
  context: '读取上下文'
};

/** Specialize a DSH activity label only when it accounts for every call of that kind. */
export function activityLabelsFor(group: ConversationProcessGroup): Record<string, string> {
  const labels = { ...activityLabels };
  let fileSearches = 0;
  let discoveries = 0;
  for (const entry of group.entries) {
    if (entry.kind !== 'item' || entry.item.kind !== 'call') continue;
    const tool = (entry.item.payload as { tool?: string } | null)?.tool;
    if (tool && projectFileActivity(tool) === 'fileFind') fileSearches++;
    if (isDiscoveryTool(tool)) discoveries++;
  }
  for (const { kind, count } of group.summary.counts) {
    if (kind === 'search' && count === fileSearches) labels.search = '查找文件';
    if (kind === 'tools' && count === discoveries) labels.tools = '查看可用能力';
  }
  return labels;
}

export interface ChangedFile {
  /** Lexically normalized, so the same file reached by two spellings counts once. */
  path: string;
  name: string;
  targetId?: string;
}

export interface GroupStatistics {
  /** Reads, searches and fetches: one per call. */
  explore: number;
  /** Commands and code runs: one per call. */
  run: number;
  failed: number;
  unsent: number;
  stopped: number;
  pending: number;
  unknown: number;
  /** Changed files in first-seen order. */
  files: ChangedFile[];
  /** Changes whose call named no path. Never folded into `files`. */
  unresolved: number;
  /** Other completed operations, most frequent first. */
  others: { kind: string; label: string; count: number }[];
}

/** Lexical normalization only: separators unified, `.` and `..` folded. */
export function normalizeChangedPath(path: string): string {
  const unified = path.replace(/\\/g, '/');
  const absolute = unified.startsWith('/');
  const parts: string[] = [];
  for (const part of unified.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !absolute) parts.push(part);
  }
  return (absolute ? '/' : '') + parts.join('/');
}

function changedPath(call: ReturnType<typeof presentCall>): string | undefined {
  if (call.activity?.targetId) return call.activity.target;
  const fields = record(call.input);
  const path = fields?.path ?? fields?.filePath ?? fields?.file_path ?? call.activity?.target;
  return typeof path === 'string' && path ? path : undefined;
}

function otherActivity(call: ReturnType<typeof presentCall>): string {
  if (
    call.identity === 'agent.plan' ||
    ['todo_write', 'create_goal', 'update_goal', 'get_goal'].includes(call.identity)
  )
    return 'plan';
  if (call.category === 'discovery') return 'discovery';
  if (call.category === 'team') return 'subagents';
  if (call.category === 'question') return 'questions';
  return 'tools';
}

export function summarizeGroup(group: ConversationProcessGroup): GroupStatistics {
  let explore = 0;
  let run = 0;
  let failed = 0;
  let unsent = 0;
  let stopped = 0;
  let pending = 0;
  let unknown = 0;
  let unresolved = 0;
  const others = new Map<string, GroupStatistics['others'][number]>();
  const files = new Map<string, ChangedFile>();
  for (const entry of group.entries) {
    if (entry.kind !== 'item' || entry.item.kind !== 'call') continue;
    const call = presentCall(entry.item.payload);
    if (call.status !== 'succeeded' || call.resultTone === 'error') {
      if (call.duplicateWithheld) unsent++;
      else if (
        call.status === 'failed' ||
        call.status === 'completed' ||
        call.resultTone === 'error'
      )
        failed++;
      else if (call.status === 'cancelled' || call.status === 'superseded') stopped++;
      else if (call.status === 'unknown') unknown++;
      else pending++;
      continue;
    }
    const clause = call.resultUnconfirmed ? undefined : callClause(call)?.clause;
    if (clause === 'explore') explore++;
    else if (clause === 'run') run++;
    else if (clause === 'change') {
      const path = changedPath(call);
      if (path) {
        const targetId = call.activity?.targetId;
        const normalized = targetId ? path : normalizeChangedPath(path);
        const key = targetId ? `resource:${targetId}` : normalized;
        if (!files.has(key)) {
          files.set(key, {
            path: normalized,
            name: targetId ? path : (normalized.split('/').filter(Boolean).pop() ?? normalized),
            ...(targetId ? { targetId } : {})
          });
        }
      } else unresolved++;
    } else {
      const kind = call.resultUnconfirmed ? 'tools' : otherActivity(call);
      const label =
        kind === 'discovery' ? '查看可用能力' : (activityLabels[kind] ?? activityLabels.tools!);
      const previous = others.get(kind);
      others.set(kind, {
        kind,
        label,
        count: (previous?.count ?? 0) + 1
      });
    }
  }
  const context = group.summary.counts.find(({ kind }) => kind === 'context');
  if (context) others.set('context', { ...context, label: activityLabels.context! });
  return {
    explore,
    run,
    failed,
    unsent,
    stopped,
    pending,
    unknown,
    files: [...files.values()],
    unresolved,
    others: [...others.values()].sort((a, b) => b.count - a.count)
  };
}

/** Only Change (reasoning uncounted) may name its files in a collapsed header. */
export function changeOnly(statistics: GroupStatistics): boolean {
  return (
    statistics.files.length > 0 &&
    statistics.explore === 0 &&
    statistics.run === 0 &&
    statistics.failed === 0 &&
    statistics.unsent === 0 &&
    statistics.stopped === 0 &&
    statistics.pending === 0 &&
    statistics.unknown === 0 &&
    statistics.others.length === 0
  );
}

/** The category whose icon leads a closed header: Change, Run, Explore, then the rest. */
export function statisticsActivity(statistics: GroupStatistics): string {
  if (statistics.files.length || statistics.unresolved) return 'edit';
  if (statistics.run) return 'commands';
  if (statistics.explore) return 'read';
  const other = statistics.others[0]?.kind;
  if (
    other === 'discovery' ||
    statistics.failed ||
    statistics.unsent ||
    statistics.stopped ||
    statistics.pending ||
    statistics.unknown
  )
    return 'tools';
  return other ?? 'thinking';
}

const counted = (count: number, one: string, other: string) =>
  interfaceCopy(count === 1 ? one : other, { v0: count });

/** Closed groups read as counted statistics; a group without calls reads as thought. */
export function closedGroupTitle(statistics: GroupStatistics): string {
  const parts = [
    statistics.explore > 0
      ? counted(statistics.explore, '已查阅 1 项', '已查阅 {{v0}} 项')
      : undefined,
    statistics.run > 0 ? counted(statistics.run, '已执行 1 命令', '已执行 {{v0}} 命令') : undefined,
    statistics.files.length > 0
      ? counted(statistics.files.length, '已修改 1 文件', '已修改 {{v0}} 文件')
      : undefined,
    statistics.unresolved > 0
      ? interfaceCopy('修改 {{v0}} 次（路径未知）', { v0: statistics.unresolved })
      : undefined,
    statistics.failed > 0 ? interfaceCopy('{{v0}} 项失败', { v0: statistics.failed }) : undefined,
    statistics.unsent > 0 ? interfaceCopy('{{v0}} 项未发送', { v0: statistics.unsent }) : undefined,
    statistics.stopped > 0
      ? interfaceCopy('{{v0}} 项已停止', { v0: statistics.stopped })
      : undefined,
    statistics.pending > 0
      ? interfaceCopy('{{v0}} 项进行中', { v0: statistics.pending })
      : undefined,
    statistics.unknown > 0
      ? interfaceCopy('{{v0}} 项结果待核对', { v0: statistics.unknown })
      : undefined,
    ...statistics.others.map(({ kind, label, count }) =>
      kind === 'tools'
        ? counted(count, '调用 1 次工具', '调用 {{v0}} 次工具')
        : interfaceCopy(`${label} {{v0}} 次`, { v0: count })
    )
  ].filter((part): part is string => part !== undefined);
  return parts.join(interfaceCopy('，')) || interfaceCopy('思考');
}

/** The running tail names its activity in progress; each activity is its own fixed phrase. */
export const liveActivityLabel = (labels: Record<string, string>, activity: string) =>
  interfaceCopy(`正在${labels[activity] ?? '处理'}`);
