import type { CollaborationRunActivityView, CollaborationRunView } from '@keeco/shared/api';
import type {
  CollaborationRunLifecycleEvent,
  CollaborationRunPlanningProgress
} from '@keeco/shared/api/types/collaborationRuntime';
import { activityDurationText } from './activity-duration';
import { pluginLifecyclePresentation } from './pluginLifecyclePresentation';

export { activityDurationText };

export type CollaborationRunActivityItemKind = CollaborationRunActivityView['kind'];

export type CollaborationRunInvocationKind = Exclude<CollaborationRunActivityItemKind, 'analysis'>;

export interface CollaborationRunInvocationItem {
  id: string;
  kind: CollaborationRunInvocationKind;
  title: string;
  detail: string;
  status: CollaborationRunActivityView['status'];
  executionEnded?: boolean;
  stepId: string;
  agentName: string;
  turn: number;
  activity: CollaborationRunActivityView;
}

export type CollaborationRunProcessItemKind =
  CollaborationRunActivityItemKind | 'lifecycle' | 'step';

export interface CollaborationRunProcessItem {
  id: string;
  kind: CollaborationRunProcessItemKind;
  title: string;
  detail: string;
  status: CollaborationRunActivityView['status'] | 'partial';
}

const HOST_CONTROL_OPERATIONS = new Set([
  'ask_human_help',
  'delegate_tasks',
  'finish_task',
  'host_review',
  'report_blocker',
  'select_orchestration_plan'
]);

export function collectCollaborationRunProcessItems(
  run: CollaborationRunView | undefined,
  planningProgress: CollaborationRunPlanningProgress[] = [],
  lifecycleEvents: CollaborationRunLifecycleEvent[] = []
): CollaborationRunProcessItem[] {
  const planningActive = !run || run.status === 'received' || run.status === 'planning';
  const scopedProgress = planningProgress.filter(
    (progress) => !progress.runId || !run || progress.runId === run.runId
  );
  const scopedLifecycle = lifecycleEvents.filter(
    (event) => !event.runId || !run || event.runId === run.runId
  );
  const leadingItems = [
    ...scopedProgress.map((progress, index) => ({
      sequence: progress.sequence,
      item: {
        id: `planning-${progress.sequence}`,
        kind: 'lifecycle' as const,
        title: planningProgressTitle(progress.phase),
        detail:
          progress.phase === 'planned' && typeof progress.steps === 'number'
            ? `${progress.steps} 个执行步骤`
            : progress.message,
        status:
          progress.phase === 'planned' || index < scopedProgress.length - 1 || !planningActive
            ? ('succeeded' as const)
            : ('running' as const)
      }
    })),
    ...scopedLifecycle.map((event) => ({
      sequence: event.sequence,
      item: {
        id: `lifecycle-${event.cycleId}`,
        kind: 'lifecycle' as const,
        ...contextCompactionPresentation(event)
      }
    }))
  ].sort((left, right) => left.sequence - right.sequence);
  const items: CollaborationRunProcessItem[] = leadingItems.map(({ item }) => item);
  if (!run) return items;

  if (!scopedProgress.length) {
    items.unshift({
      id: `${run.runId}:received`,
      kind: 'lifecycle',
      title: run.status === 'planning' ? '正在规划' : '理解需求',
      detail: run.goal.title,
      status: run.status === 'received' || run.status === 'planning' ? 'running' : 'succeeded'
    });
  }
  if (run.steps.length && !scopedProgress.some((progress) => progress.phase === 'planned')) {
    items.push({
      id: `${run.runId}:plan`,
      kind: 'lifecycle',
      title: '执行计划',
      detail: `${run.steps.length} 个执行步骤`,
      status: 'succeeded'
    });
  }

  run.steps.forEach((step) => {
    items.push({
      id: `${run.runId}:step:${step.id}`,
      kind: 'step',
      title: step.status === 'pending' ? '等待执行' : '执行步骤',
      detail: step.agentName || '智能体',
      status: step.status === 'skipped' ? 'cancelled' : step.status
    });
    step.agentLoop?.turns.forEach((turn) => {
      turn.steps.forEach((activity, index) => {
        if (activity.kind === 'analysis') {
          items.push(
            ...nativeSearchInvocationItems(activity, step.id, step.agentName, turn.number)
          );
        }
        const presentation = presentCollaborationRunActivity(activity);
        const sequence = activity.sequence ?? index + 1;
        items.push({
          id: activity.activityId ?? `${step.id}:${turn.number}:${sequence}:${activity.kind}`,
          kind: presentation.kind,
          title: presentation.title,
          detail: presentation.detail,
          status: activity.status
        });
      });
    });
  });

  for (const activity of run.activities ?? []) {
    const presentation = presentCollaborationRunActivity(activity);
    items.push({
      id: activity.activityId!,
      kind: presentation.kind,
      title: presentation.title,
      detail: presentation.detail,
      status: activity.status
    });
  }
  if (run.presentation.lifecycle === 'terminal') {
    items.push({
      id: `${run.runId}:terminal`,
      kind: 'lifecycle',
      title: run.status === 'succeeded' ? '完成' : run.presentation.label || '执行结束',
      detail: run.failure?.message || run.presentation.detail,
      status:
        run.status === 'succeeded'
          ? 'succeeded'
          : run.status === 'partial'
            ? 'partial'
            : run.status === 'cancelled' || run.status === 'interrupted'
              ? 'cancelled'
              : 'failed'
    });
  }
  return items;
}

// Invocation summaries contain only operation records. Host planning, plugin
// bindings and agent messages have separate surfaces; they are never counted
// as tool calls. Preserve ownership and output for live and historical evidence.
export function collectCollaborationRunInvocationItems(
  run: CollaborationRunView | undefined,
  stepId?: string,
  turnNumber?: number
): CollaborationRunInvocationItem[] {
  if (!run) return [];
  const items: CollaborationRunInvocationItem[] = [];

  run.steps.forEach((step) => {
    if (stepId !== undefined && step.id !== stepId) return;
    step.agentLoop?.turns.forEach((turn) => {
      if (turnNumber !== undefined && turn.number !== turnNumber) return;
      turn.steps.forEach((activity, index) => {
        if (activity.kind === 'analysis') {
          items.push(
            ...nativeSearchInvocationItems(activity, step.id, step.agentName, turn.number)
          );
        }
        const presentation = presentCollaborationRunActivity(activity);
        if (!isTranscriptInvocation(activity, presentation.kind)) return;
        const sequence = activity.sequence ?? index + 1;
        items.push({
          id: activity.activityId ?? `${step.id}:${turn.number}:${sequence}:${activity.kind}`,
          kind: presentation.kind,
          title: presentation.title,
          detail: presentation.detail,
          status: activity.status,
          stepId: step.id,
          agentName: step.agentName,
          turn: turn.number,
          activity
        });
      });
    });
  });
  if (stepId === undefined || stepId === '') {
    for (const activity of run.activities ?? []) {
      // Host orchestration decisions belong to the execution/audit surfaces.
      // They are control metadata, not user-facing tool calls in the transcript.
      if (
        !isTranscriptInvocation(activity, activity.kind) ||
        isHostControlOperation(activity.operation)
      )
        continue;
      const presentation = presentCollaborationRunActivity(activity);
      items.push({
        id: activity.activityId!,
        kind: activity.kind,
        title: presentation.title,
        detail: presentation.detail,
        status: activity.status,
        stepId: '',
        agentName: '主持人',
        turn: 0,
        activity
      });
    }
  }
  const endedSteps = new Set(
    run.steps
      .filter((step) => ['succeeded', 'failed', 'cancelled', 'skipped'].includes(step.status))
      .map((step) => step.id)
  );
  return sortInvocationItemsChronologically(items).map((item) => ({
    ...item,
    executionEnded: run.presentation.lifecycle === 'terminal' || endedSteps.has(item.stepId)
  }));
}

function sortInvocationItemsChronologically(
  items: CollaborationRunInvocationItem[]
): CollaborationRunInvocationItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const leftAt = Date.parse(left.item.activity.startedAt ?? '');
      const rightAt = Date.parse(right.item.activity.startedAt ?? '');
      const leftOk = Number.isFinite(leftAt);
      const rightOk = Number.isFinite(rightAt);
      if (leftOk && rightOk && leftAt !== rightAt) return leftAt - rightAt;
      return left.index - right.index;
    })
    .map(({ item }) => item);
}

function isHostControlOperation(operation: string | undefined): boolean {
  return HOST_CONTROL_OPERATIONS.has(operation?.trim() ?? '');
}

function nativeSearchInvocationItems(
  activity: CollaborationRunActivityView,
  stepId: string,
  agentName: string,
  turn: number
): CollaborationRunInvocationItem[] {
  const output = activity.output;
  if (
    !output ||
    typeof output !== 'object' ||
    Array.isArray(output) ||
    !('webSearch' in output) ||
    !Array.isArray(output.webSearch)
  )
    return [];
  return output.webSearch.flatMap((search, index) => {
    if (
      !search ||
      typeof search !== 'object' ||
      Array.isArray(search) ||
      !('tool' in search) ||
      typeof search.tool !== 'string'
    )
      return [];
    const status = 'status' in search && search.status === 'succeeded' ? 'succeeded' : 'failed';
    const id = `${activity.activityId ?? `${stepId}:${turn}:${activity.sequence}`}:web-search:${index}`;
    const nativeActivity: CollaborationRunActivityView = {
      ...activity,
      activityId: id,
      kind: 'tool',
      status,
      subject: '模型原生搜索',
      title: 'Web Search',
      operation: search.tool,
      output: search,
      usage: undefined,
      startedAt: undefined,
      completedAt: undefined
    };
    return [
      {
        id,
        kind: 'tool' as const,
        title: 'Web Search',
        detail: '模型原生搜索',
        status: nativeActivity.status,
        stepId,
        agentName,
        turn,
        activity: nativeActivity
      }
    ];
  });
}

function planningProgressTitle(phase: CollaborationRunPlanningProgress['phase']): string {
  if (phase === 'planned') return '已规划执行';
  if (phase === 'responding') return '生成回复';
  if (phase === 'preparing') return '准备智能体';
  if (phase === 'admitting') return '提交请求';
  return '理解需求';
}

function contextCompactionPresentation(
  event: CollaborationRunLifecycleEvent
): Pick<CollaborationRunProcessItem, 'title' | 'detail' | 'status'> {
  const content = [
    event.dropped.conversationTurns ? `${event.dropped.conversationTurns} 条历史对话` : '',
    event.dropped.observations ? `${event.dropped.observations} 条运行观察` : ''
  ]
    .filter(Boolean)
    .join('、');
  if (event.stage === 'started') {
    return { title: '整理会话上下文', detail: `正在压缩${content}`, status: 'running' };
  }
  if (event.memory.status === 'updated') {
    return {
      title: '会话记忆已更新',
      detail: `已压缩${content}，并归并到会话记忆`,
      status: 'succeeded'
    };
  }
  if (event.memory.status === 'unchanged') {
    return {
      title: '历史上下文已压缩',
      detail: `已整理${content}，会话记忆无需更新`,
      status: 'succeeded'
    };
  }
  if (event.memory.status === 'failed') {
    return {
      title: event.trigger === 'manual' ? '上下文压缩未完成' : '历史上下文已压缩',
      detail:
        event.trigger === 'manual'
          ? `未能归并${content}，请稍后重试`
          : `已整理${content}，会话记忆暂未更新`,
      status: event.trigger === 'manual' ? 'failed' : 'succeeded'
    };
  }
  if (event.memory.status === 'unavailable' && event.trigger === 'manual') {
    return {
      title: '上下文压缩暂不可用',
      detail: `未能归并${content}，请检查会话记忆能力`,
      status: 'failed'
    };
  }
  return { title: '历史上下文已压缩', detail: `已整理${content}`, status: 'succeeded' };
}

export function presentCollaborationRunActivity(activity: CollaborationRunActivityView): {
  kind: CollaborationRunActivityItemKind;
  title: string;
  detail: string;
} {
  const process = presentHarnessProcess(activity);
  if (process) return process;
  const subject = activity.subject?.trim();
  const lifecycle = pluginLifecyclePresentation(activity);
  if (lifecycle) return lifecycle;
  const operation = activity.operation?.trim();
  const serverTitle = activity.title?.trim();

  if (activity.kind === 'skill') {
    return {
      kind: 'skill',
      title: serverTitle || '使用技能',
      detail: withActivityMetrics(joinedDetail(subject, operation, '技能'), activity)
    };
  }
  if (activity.kind === 'plugin') {
    return {
      kind: 'plugin',
      title: serverTitle || '调用插件',
      detail: withActivityMetrics(joinedDetail(subject, operation, '插件'), activity)
    };
  }
  if (activity.kind === 'tool') {
    return {
      kind: 'tool',
      title: serverTitle || '调用工具',
      detail: withActivityMetrics(joinedDetail(subject, operation, '工具'), activity)
    };
  }
  if (activity.kind === 'workflow') {
    return {
      kind: 'workflow',
      title: serverTitle || '执行工作流',
      detail: joinedDetail(subject, operation, '已绑定工作流')
    };
  }
  if (activity.kind === 'artifact') {
    return {
      kind: 'artifact',
      title: serverTitle || '生成交付内容',
      detail: joinedDetail(subject, operation, '智能体制品')
    };
  }
  return {
    kind: 'analysis',
    title: serverTitle || '分析与整理',
    detail: operation || '组织可展示的回答'
  };
}

function presentHarnessProcess(activity: CollaborationRunActivityView):
  | {
      kind: CollaborationRunActivityItemKind;
      title: string;
      detail: string;
    }
  | undefined {
  const process = activity.process;
  if (!process) return undefined;
  const method = process.method.trim();
  const owner = process.attribution.name.trim() || '平台';
  const keyMatches =
    process.copyKey.method === process.method && process.copyKey.status === process.status;
  const declared = keyMatches ? declaredProcessCopy(process.copy, method) : method;
  const identity = [process.attribution.vendor.trim(), process.attribution.version.trim()]
    .filter(Boolean)
    .join(' · ');
  const failure = process.failure
    ? `${process.failure.code}${process.failure.retryable ? '（可重试）' : ''}`
    : '';
  return {
    // Process rows are no longer presented by the legacy activity Kind. This
    // value only preserves the existing icon/layout union until that type is
    // removed from the wire payload.
    kind: 'plugin',
    title: owner,
    detail: [declared || process.copyKey.method || 'process', identity, failure]
      .filter(Boolean)
      .join(' · ')
  };
}

export function declaredProcessCopy(
  copy: Record<string, string> | undefined,
  fallback: string
): string {
  if (!copy) return fallback;
  const locale = processLocale();
  const language = locale.split('-')[0];
  const exact = copy[locale]?.trim();
  if (exact) return exact;
  const regional = Object.entries(copy)
    .sort(([left], [right]) => left.localeCompare(right))
    .find(([candidate, text]) => candidate.split('-')[0] === language && text.trim());
  if (regional) return regional[1].trim();
  const english = copy['en-US']?.trim();
  if (english) return english;
  return fallback;
}

function processLocale(): string {
  if (typeof document !== 'undefined') {
    const declared = document.documentElement.lang.trim();
    if (declared) return declared;
  }
  if (typeof navigator !== 'undefined' && navigator.language.trim()) return navigator.language;
  return 'zh-CN';
}

function isInvocationKind(
  kind: CollaborationRunActivityItemKind
): kind is CollaborationRunInvocationKind {
  return kind !== 'analysis';
}

/**
 * Invocation rows are the semantic calls recorded by a Run. Harness process
 * rows and plugin lifecycle rows are typed operational/audit projections. They
 * deliberately reuse the activity envelope, but are not calls and must never
 * enter the conversational invocation stream as generic operations.
 */
function isTranscriptInvocation(
  activity: CollaborationRunActivityView,
  presentedKind: CollaborationRunActivityItemKind
): presentedKind is CollaborationRunInvocationKind {
  return !activity.lifecycle && !activity.process && isInvocationKind(presentedKind);
}

function joinedDetail(
  subject: string | undefined,
  operation: string | undefined,
  fallback: string
) {
  return [subject, operation].filter(Boolean).join(' · ') || fallback;
}

// Compact one-line enrichment for invocation cards: the observed failure and
// the human duration. Request arguments are intentionally never surfaced.
export function withActivityMetrics(
  detail: string,
  activity: CollaborationRunActivityView
): string {
  const metrics = [
    activityFailureDetail(activity),
    activityDurationText(activity.startedAt, activity.completedAt)
  ].filter(Boolean);
  return metrics.length ? `${detail} · ${metrics.join(' · ')}` : detail;
}

function activityFailureDetail(activity: CollaborationRunActivityView): string | undefined {
  if (activity.status !== 'failed' && activity.status !== 'cancelled') return undefined;
  const output = activity.output;
  if (!output || typeof output !== 'object' || Array.isArray(output)) return undefined;
  const record = output as Record<string, unknown>;
  const failures: Record<string, string> = {
    invalid_request: '调用参数需要调整',
    version_conflict: '文档版本已变化，请重新读取后再处理',
    idempotency_conflict: '调用身份与此前内容不一致',
    not_found: '未找到目标内容',
    unauthorized: '调用权限未通过',
    review_scope_denied: '操作超出了已授权的文档范围',
    unsupported_feature: '当前能力不支持这项操作',
    unavailable: '插件暂时不可用',
    plugin_tool_failed: '插件返回了执行错误',
    operation_outcome_unknown: '尚未确认操作结果，请先核验目标内容'
  };
  if (typeof record.failureCode === 'string' && failures[record.failureCode])
    return failures[record.failureCode];
  return activity.status === 'cancelled' ? '调用已取消' : '调用失败';
}
