import {
  catalogDiscoveryTools,
  sessionPluginLifecycleSchema,
  sessionProcessSchema,
  type SessionPluginLifecycleState,
  type SessionItemView,
  type SessionProcess
} from '@keeco/contracts';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const date = (value: unknown) => {
  const valueText = text(value);
  return valueText && Number.isFinite(Date.parse(valueText))
    ? new Date(valueText).toISOString()
    : undefined;
};
const statuses: Record<string, SessionProcess['status']> = {
  intended: 'pending',
  queued: 'pending',
  pending: 'pending',
  accepted: 'pending',
  running: 'running',
  dispatched: 'running',
  'in-flight': 'running',
  waiting: 'waiting',
  waiting_question: 'waiting',
  succeeded: 'succeeded',
  completed: 'succeeded',
  settled: 'succeeded',
  applied: 'succeeded',
  answered: 'succeeded',
  resolved: 'succeeded',
  failed: 'failed',
  rejected: 'failed',
  canceled: 'cancelled',
  cancelled: 'cancelled'
};

/** A plugin's lifecycle read through the existing status vocabulary. An assembled plugin is
 * a finished mount and so is a released one; only a reader of the checkpoint tells them apart. */
const PLUGIN_LIFECYCLE_STATUS = {
  pending: 'waiting',
  mounting: 'running',
  mounted: 'succeeded',
  releasing: 'running',
  released: 'succeeded',
  failed: 'failed'
} as const satisfies Record<SessionPluginLifecycleState, SessionProcess['status']>;

// `catalog.search` is retired; recorded turns still carry it.
const discoveryTools = new Set(['tools.load', 'catalog.search', ...catalogDiscoveryTools]);
const bookkeepingLookups = new Set([
  'agent.result',
  'office.listthemes',
  'office.listtemplates',
  'agent.capabilities',
  'catalog.result'
]);
const routineLookupStatus = (status: SessionProcess['status']) =>
  !['failed', 'cancelled', 'waiting'].includes(status);
const isBookkeepingLookup = (item: SessionItemView, status: SessionProcess['status']): boolean =>
  item.kind === 'call' &&
  routineLookupStatus(status) &&
  bookkeepingLookups.has(text(object(item.payload)['tool']) ?? '');

/** The server owns interpretation of domain facts. Both storage adapters and
 * all clients receive this projection after the existing authorized hydration.
 * No text matching, tool-name regex or client-side business lineage inference. */
export function projectSessionProcess(item: SessionItemView): SessionProcess {
  const p = object(item.payload);
  const committed = sessionProcessSchema.safeParse(p['conversation']);
  if (committed.success && p['lastEventType'] !== 'process.updated') {
    // Committed snapshots read the same as live rows, so earlier history follows the rule too.
    if (isBookkeepingLookup(item, committed.data.status))
      return committed.data.visibility === 'trajectory'
        ? committed.data
        : { ...committed.data, visibility: 'trajectory' };
    // Older snapshots hid discovery alongside result readbacks. Recheck the other
    // visibility rules against the authorized row, preserving the original checkpoint.
    if (
      item.kind === 'call' &&
      discoveryTools.has(text(p['tool']) ?? '') &&
      committed.data.kind === 'tool' &&
      committed.data.role === 'progress' &&
      committed.data.visibility === 'trajectory' &&
      routineLookupStatus(committed.data.status) &&
      !committed.data.background
    ) {
      const current = projectProcessFacts(item, p);
      if (
        current.kind === 'tool' &&
        current.role === 'progress' &&
        current.visibility !== 'trajectory'
      ) {
        const { visibility: _visibility, ...visible } = committed.data;
        return visible;
      }
    }
    // The row's latest lifecycle checkpoint decides how its plugin stands, whatever event
    // the snapshot was computed for.
    const lifecycle = sessionPluginLifecycleSchema.safeParse(p['pluginLifecycle']);
    if (!lifecycle.success) return committed.data;
    const status = PLUGIN_LIFECYCLE_STATUS[lifecycle.data.state];
    return status === committed.data.status
      ? committed.data
      : { ...committed.data, kind: 'plugin', status };
  }
  return projectProcessFacts(item, p);
}

function projectProcessFacts(item: SessionItemView, p: Record<string, unknown>): SessionProcess {
  if (p['lastEventType'] === 'process.updated') {
    const checkpoint = sessionProcessSchema.safeParse(p['process']);
    return checkpoint.success
      ? checkpoint.data
      : {
          version: 1,
          kind: 'unavailable',
          role: 'progress',
          status: 'unknown',
          title: '过程记录暂不可用',
          nextStep: '刷新后重试；记录仍保留在执行历史中。'
        };
  }
  const runId = text(p['parentRunId']) ?? text(p['askedByRun']) ?? text(p['runId']);
  const inputSeq =
    p['answeringInputSeq'] ??
    (item.kind === 'question' ? undefined : p['sourceInputSeq']) ??
    p['inputSeq'];
  const startedAt = date(p['timelineAt']);
  const decision = object(p['decision']);
  const approval = object(p['approval']);
  const external = object(p['externalActivity']);
  let status = statuses[String(p['status'])] ?? 'unknown';
  if (!['succeeded', 'failed', 'cancelled'].includes(status) && approval['status'] === 'pending')
    status = 'waiting';
  let kind: string = item.kind;
  let role: SessionProcess['role'] = 'progress';
  let title = text(p['title']) ?? text(p['label']) ?? '处理过程';
  if (item.kind === 'user_message') {
    role = 'input';
    title = '用户输入';
    // The persisted message confirms submission, not execution completion.
    if (!p['status'] || ['accepted', 'attached'].includes(String(p['status'])))
      status = 'succeeded';
  }
  // Tolerates history written by the retired companion layer.
  if (['question-answer', 'companion-greeting'].includes(String(p['origin']))) role = 'control';
  if (item.kind === 'agent_message') {
    kind = 'assistant';
    title = '回复';
    role =
      p['phase'] === 'final_answer' ||
      (!runId && p['phase'] !== 'commentary' && !external['turnId']) ||
      (p['lastEventType'] === 'run.settled' && !p['modelMessageProjection'])
        ? 'answer'
        : 'progress';
  }
  if (item.kind === 'call') {
    kind =
      p['kind'] === 'model' ||
      p['tool'] === 'model.generate' ||
      object(p['activity'])['action'] === 'generate'
        ? 'model'
        : 'tool';
    title = kind === 'model' ? '分析与生成' : (text(p['tool']) ?? '执行操作');
    if (p['lastEventType'] === 'plugin.applied') {
      kind = 'plugin';
      title = text(p['title']) ?? '装配应用能力';
      status = 'succeeded';
    }
    if (p['lastEventType'] === 'skill.applied') {
      kind = 'skill';
      title = text(p['title']) ?? '加载技能';
      status = 'succeeded';
    }
    if (p['lastEventType'] === 'context.compaction') {
      kind = 'context';
      title = text(p['title']) ?? '整理上下文';
    }
    // The row keeps its latest lifecycle checkpoint whatever event arrived last.
    const lifecycle = sessionPluginLifecycleSchema.safeParse(p['pluginLifecycle']);
    if (lifecycle.success) {
      kind = 'plugin';
      title = text(p['title']) ?? '装配应用能力';
      status = PLUGIN_LIFECYCLE_STATUS[lifecycle.data.state];
    }
  }
  if (item.kind === 'question') {
    kind = 'question';
    title = '等待回答';
    status =
      p['answered'] === true || ['answered', 'resolved', 'cancelled'].includes(String(p['status']))
        ? p['status'] === 'cancelled'
          ? 'cancelled'
          : 'succeeded'
        : 'waiting';
  }
  if (decision['providerKind']) {
    kind = 'decision';
    title = '执行决策';
    status = statuses[String(decision['status'])] ?? 'unknown';
  }
  if (item.kind === 'artifact_version') {
    role = 'result';
    title = text(p['name']) ?? '生成文件';
    // The resource authority publishes this only after pinning a real version.
    // Availability proves delivery, not a successful validation verdict.
    if (p['lastEventType'] === 'artifact.available') status = 'succeeded';
  }
  if (item.kind === 'surface' || item.kind === 'delivery') {
    role = 'result';
    title = item.kind === 'surface' ? '交互结果' : '交付结果';
  }
  if (item.kind === 'delivery') {
    status =
      p['status'] === 'draft' || p['status'] === 'pending_approval'
        ? 'waiting'
        : p['status'] === 'approved'
          ? 'pending'
          : p['status'] === 'executing'
            ? 'running'
            : status;
  }
  if (item.kind === 'plan') {
    title = '执行计划';
    if (Array.isArray(p['steps']) && p['steps'].length && status === 'unknown')
      status = p['steps'].every((step) => object(step)['status'] === 'completed')
        ? 'succeeded'
        : 'running';
  }
  if (p['memory']) {
    kind = 'memory';
    role = 'result';
    title = '使用的记忆';
  }
  if (
    p['lastEventType'] === 'run.settled' &&
    (item.kind === 'notice' ||
      p['modelMessageProjection'] ||
      p['resultItemId'] ||
      ['failed', 'cancelled'].includes(status))
  ) {
    kind = 'run';
    role = 'control';
    title = '执行结束';
  }
  if (p['externalTurn'] === true) {
    kind = 'run';
    role = 'control';
    title = '外部执行';
  }
  const receipt = object(p['receipt']);
  const internal =
    (kind === 'decision' &&
      (decision['point'] !== 'tool.execution.admit' || decision['status'] === 'applied')) ||
    (kind === 'model' && status !== 'failed' && status !== 'unknown') ||
    p['lastEventType'] === 'graph.sealed' ||
    p['tool'] === 'agent.plan' ||
    p['tool'] === 'session.title' ||
    // A voided finish is followed by the reply that replaces it.
    (p['tool'] === 'agent.finish' && ['succeeded', 'cancelled'].includes(status)) ||
    (kind !== 'plugin' && receipt['adoption'] === 'execution_binding') ||
    isBookkeepingLookup(item, status);
  const background =
    item.kind !== 'user_message' && p['origin'] === 'meeting-organizer' && !p['rejected'];
  const emptyPublicMessage =
    item.kind === 'agent_message' &&
    !text(p['text']) &&
    !text(p['summary']) &&
    !text(p['reasoning']) &&
    !(typeof p['reasoningSummaryLength'] === 'number' && p['reasoningSummaryLength'] > 0) &&
    !(typeof p['outputLength'] === 'number' && p['outputLength'] > 0) &&
    status === 'succeeded';
  return {
    version: 1,
    kind,
    role,
    status,
    title: title.slice(0, 240),
    ...(internal ||
    emptyPublicMessage ||
    background ||
    ['question-answer', 'companion-greeting'].includes(String(p['origin']))
      ? { visibility: 'trajectory' as const }
      : {}),
    ...(background ? { groupId: `meeting:${item.sessionId}`, background: true } : {}),
    ...(runId ? { runId } : {}),
    ...(typeof inputSeq === 'number' && Number.isSafeInteger(inputSeq) && inputSeq > 0
      ? { inputSeq }
      : {}),
    ...(p['responseMode'] === 'continue' && text(p['continuationRunId'])
      ? { continuationRunId: String(p['continuationRunId']) }
      : {}),
    ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(p['lastEventType'] === 'run.settled' && startedAt ? { endedAt: startedAt } : {}),
    ...(text(p['resultItemId']) ? { resultItemId: String(p['resultItemId']) } : {}),
    ...(!runId && external['threadId'] && external['turnId']
      ? {
          groupId: JSON.stringify([
            'external',
            external['provider'],
            external['threadId'],
            external['turnId']
          ])
        }
      : {}),
    ...(p['externalTurn'] === true || (p['historical'] === true && external['provider'])
      ? {
          observation:
            p['observation'] === 'current'
              ? ('current' as const)
              : p['observation'] === 'partial'
                ? ('partial' as const)
                : ('unavailable' as const)
        }
      : {}),
    ...(item.kind === 'delivery' && p['status'] === 'partial'
      ? { observation: 'partial' as const }
      : {})
  };
}

/** Whole checkpoints are projected atomically; unknown extension kinds remain readable. */
export function withSessionProcess(item: SessionItemView): SessionItemView {
  const payload = object(item.payload);
  if (item.kind === 'notice' && payload['lastEventType'] === 'question.follow_up_refused') {
    const { message: _message, conversation: _conversation, ...question } = payload;
    item = { ...item, kind: 'question', payload: question };
  }
  return { ...item, process: projectSessionProcess(item) };
}
