import { DataCopyButton, DataViewButton } from '@keeco/components/advanced/DataViewButton';
import type {
  HarnessDomain,
  HarnessObservation,
  MonitorAgentProfile,
  MonitorDecision,
  MonitorModelRequest,
  MonitorPhase,
  MonitorStep,
  MonitorTimeline
} from '@keeco/contracts';
import type { ReactNode } from 'react';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { modelFailureSummary, providerFailure } from '@keeco/shared/modelFailure';
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Bookmark,
  CircleAlert,
  CircleCheck,
  Clock,
  Cpu,
  Layers,
  ListTree,
  MessageSquare,
  RotateCcw,
  ShieldCheck,
  Wrench
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { agentName, duration, prices, sessionHref, modelLabel } from './monitorFormat';
export const domainLabels = {
  loop: '执行循环',
  context: '上下文管理',
  tools: '工具执行',
  permission: '权限审查',
  memory: '记忆管理',
  orchestration: '任务编排',
  verification: '目标验收',
  runtime: '运行时'
} satisfies Record<HarnessDomain, string>;

const guidance = {
  'reconcile-effect': '外部操作的结果未知。先核对目标系统和回执，避免重复操作。',
  'refresh-input': '按最新用户要求重新确认这一步。',
  'reread-memory': '重读当前记忆，核对版本后再合并。不要恢复已删除的内容。',
  'check-access': '核对当前授权和用户限制，必要时请用户确认。',
  'check-budget': '核对任务与子任务的已用额度和预留额度。',
  'check-history': '检查历史记录和访问权限，恢复上下文后再继续。',
  'review-progress': '检查最近一次有效进展，调整计划后继续。',
  'check-receipt': '核对已提交的回执和恢复位置，避免重复执行。',
  'supply-evidence': '补齐缺失的对象、版本或页码证据，再提交验收。',
  'revise-report': '对照原目标和证据修正结果，保留已完成的操作。',
  'check-review': '检查验收要求和复核记录，未通过前保持任务未完成。',
  'check-dependency': '检查子任务的输入版本和依赖，只重做受影响的步骤。'
} satisfies Record<NonNullable<HarnessObservation['guidance']>, string>;

function guidanceText(step: MonitorStep) {
  const key = step.harness?.guidance;
  if (key && guidance[key]) return copy(guidance[key]);
}

const phases = {
  input: '输入',
  admission: '准入检查',
  queue: '排队',
  planning: '任务规划',
  routing: '路由',
  context: '上下文',
  memory: '记忆',
  decision: 'System One 决策',
  model: '模型',
  tool: '工具',
  approval: '审批',
  question: '等待答复',
  retry: '重试',
  compaction: '上下文压缩',
  child: '子任务',
  run: '运行',
  output: '输出',
  persist: '保存',
  delivery: '交付',
  browser: '浏览器',
  session: '会话'
} satisfies Record<MonitorPhase, string>;

const statuses = new Map(
  Object.entries({
    accepted: '已接收',
    queued: '排队中',
    attached: '已关联',
    runtime_received: '运行时已接收',
    applied: '已应用',
    resolved: '已判断',
    abstained: '未给出建议',
    processed: '已处理',
    rejected: '已拒绝',
    withdrawn: '已撤回',
    blocked: '已阻止',
    asked: '已提问',
    answered: '已答复',
    pending: '排队中',
    waiting: '等待中',
    approved: '已批准',
    canceling: '取消中',
    intended: '待调用',
    dispatched: '已派发',
    unknown: '结果未知',
    'in-flight': '执行中',
    superseded: '已替代',
    completed: '已完成',
    expired: '已过期',
    prepared: '已准备',
    compacted: '已压缩',
    pruned: '已裁剪',
    skipped: '已跳过',
    started: '已开始',
    running: '运行中',
    succeeded: '已成功',
    failed: '失败',
    canceled: '已取消',
    cancelled: '已取消',
    refused: '已拒绝',
    truncated: '已截断',
    'external-unknown': '结果未知'
  })
);

function statusText(status?: string) {
  if (!status) return;
  const label = statuses.get(status);
  return label ? copy(label) : copy('其他状态');
}

export function failureSummary(code: string) {
  switch (code) {
    case 'memory_conflict':
      return copy('记忆版本冲突');
    case 'TOOL_INPUT_CHANGED':
      return copy('用户要求已更新');
    case 'EXTERNAL_UNKNOWN':
      return copy('结果未知');
    case 'deadline_exceeded':
    case 'request_timeout':
      return copy('已超时');
    case 'unavailable':
      return copy('服务不可用');
    case 'provider_output_limit_exceeded':
      return copy('请求的输出上限过高');
    default:
      return modelFailureSummary(code) ?? copy('请求异常');
  }
}

function failureDescription(code: string) {
  return providerFailure({ failure: { code } })?.text ?? failureSummary(code);
}

function failureTerms(code?: string) {
  return code ? [code, failureSummary(code), failureDescription(code)] : [];
}

function anomalous(record: { errorCode?: string; status?: string }) {
  return (
    !!record.errorCode ||
    [
      'failed',
      'refused',
      'rejected',
      'truncated',
      'external-unknown',
      'expired',
      'blocked'
    ].includes(record.status ?? '')
  );
}

export function isMonitorReply(step: MonitorStep, runId: string) {
  const process = step.event?.process;
  return (
    step.runId === runId &&
    !!process &&
    (!process.runId || process.runId === runId) &&
    process.visibility !== 'trajectory' &&
    (step.reply ?? process.kind === 'assistant')
  );
}

export function sequence(
  pages: MonitorTimeline[] | undefined,
  runId: string,
  rootAgent: MonitorAgentProfile | undefined = pages?.[0]?.run?.agentProfile
) {
  const steps = new Map<string, MonitorStep>();
  const children = new Map<string, number>();
  const replies = new Set<string>();
  for (const page of pages ?? []) {
    for (const step of page.steps) {
      steps.set(JSON.stringify([step.runId, step.id]), step);
      if (step.parentRunId && !children.has(step.runId))
        children.set(step.runId, children.size + 1);
    }
  }
  return Array.from(steps, ([key, step], index) => {
    const item = step.event?.itemId;
    const reply =
      item && !replies.has(item) && isMonitorReply(step, runId)
        ? replies.add(item).size
        : undefined;
    const child = children.get(step.runId);
    const failed =
      step.harness?.outcome === 'blocked' ||
      step.harness?.outcome === 'uncertain' ||
      anomalous(step) ||
      !!step.requests?.some(anomalous) ||
      step.event?.process.status === 'failed';
    const status = step.status ?? step.event?.process.status;
    const model = step.phase === 'model' || !!step.requests?.length;
    const wait = ['approval', 'question', 'queue'].includes(step.phase) || status === 'waiting';
    const retry = step.phase === 'retry' || !!step.requests?.some((request) => request.recovery);
    function kind(): keyof typeof icons {
      if (failed) return 'failed';
      if (reply) return 'reply';
      if (step.phase === 'tool') return 'tool';
      if (model) return 'model';
      if (wait) return 'wait';
      if (step.evidence?.length) return 'source';
      if (step.recoveryPoint) return 'save';
      if (retry) return 'retry';
      return status === 'succeeded' ? 'success' : 'other';
    }
    return {
      key,
      position: index + 1,
      agent: step.runId === runId ? rootAgent : step.agentProfile,
      step,
      errorCode: step.errorCode || step.requests?.findLast((r) => r.errorCode)?.errorCode,
      child,
      reply,
      failed,
      status,
      model,
      wait,
      retry,
      type: kind(),
      time: formatDateTime(step.startedAt)
    };
  });
}
export type Entry = ReturnType<typeof sequence>[number];

const icons = {
  failed: CircleAlert,
  reply: MessageSquare,
  tool: Wrench,
  model: Cpu,
  wait: Clock,
  source: BookOpen,
  save: Bookmark,
  retry: RotateCcw,
  success: CircleCheck,
  other: Layers
};
export function StepIcon({ entry }: { entry: Entry }) {
  const Icon = entry.step.phase === 'approval' && !entry.failed ? ShieldCheck : icons[entry.type];
  return <Icon size={16} aria-hidden />;
}

const events = new Map(
  Object.entries({
    'run.created': '创建任务',
    'run.started': '开始任务',
    'run.succeeded': '任务成功',
    'run.failed': '任务失败',
    'run.canceled': '任务已取消',
    'run.cancel_requested': '请求取消任务',
    'run.refused': '任务被拒绝',
    'run.rewound': '任务回退',
    'run.budget_extended': '延长预算',
    'run.approval_mode_changed': '审批模式变更',
    'run.settled': '任务结算',
    'attempt.dispatched': '派发调用',
    'attempt.late_receipt_archived': '补收调用回执',
    'attempt.receipt-archived': '归档调用回执',
    'context.snapshot': '上下文快照',
    'knowledge.retrieved': '检索知识库',
    'call.approval_requested': '请求授权',
    'call.approval_decided': '授权决定',
    'call.failed': '调用失败',
    'call.settled': '调用结算',
    'call.updated': '更新调用',
    'call.side-effect-unknown': '调用结果不确定',
    'input.accepted': '接收输入',
    'input.received': '收到输入',
    'input.processed': '处理输入',
    'input.delivered': '输入已送达',
    'input.queued': '输入已排队',
    'input.rejected': '输入被拒绝',
    'agent.message.committed': '记录模型输出',
    'agent.message.interrupted': '回复中断',
    'artifact.available': '生成交付物',
    'context.compaction': '整理上下文',
    'context.compaction.started': '整理上下文',
    'context.compaction.progress': '正在整理上下文',
    'context.compaction.finished': '已整理上下文',
    'context.compacted': '上下文已整理',
    'model.routing.applied': '选择模型',
    'plan.updated': '更新任务计划',
    'graph.sealed': '执行计划已确定',
    'delegation.updated': '委派进度',
    'goal.updated': '目标更新',
    'plugin.delivery': '插件交付',
    'application.delivery': '应用交付',
    'delivery.drafted': '准备交付',
    'delivery.approved': '交付已授权',
    'delivery.receipt': '收到交付回执',
    'skill.applied': '载入技能',
    'plugin.applied': '载入插件',
    'memory.used': '读取记忆',
    'question.asked': '等待回答',
    'question.answered': '收到回答',
    'question.none': '等待回答',
    'question.dependencies': '等待依赖',
    'question.run': '等待回答',
    'checkpoint.saved': '保存检查点',
    'process.updated': '更新执行进度',
    'call.re-dispatched': '重新派发调用'
  })
);

const tools = new Map(
  Object.entries({
    'browser.open': '打开网页',
    'browser.act': '操作网页',
    'browser.read': '读取网页',
    'browser.close': '关闭网页',
    'browser.pages': '列出标签页',
    'files.read': '读取文件',
    'workspace.files.read': '读取文件',
    'workspace.files.search': '搜索项目文件',
    'workspace.files.write': '写入文件',
    'files.write': '写入文件',
    'web.search': '搜索网页',
    'knowledge.retrieve': '检索知识库'
  })
);

const decisionPoints = {
  'session.read-sources': '资料来源预选',
  'session.capabilities': '工具与技能筛选',
  'session.context': '上下文与记忆筛选',
  'session.delegation': '多 Agent 分工',
  'workflow.intent': '工作流意图分支',
  'tool.execution.admit': '工具准入审查',
  'goal.completion.review': '目标独立复核',
  other: '插件决策'
} satisfies Record<MonitorDecision['point'], string>;

function providerName(decision: MonitorDecision) {
  return copy(
    {
      jev: 'Jev',
      llm: '语言模型',
      specialized: '专用模型',
      learned: '学习模型',
      rule: '规则',
      human: '人工判断',
      other: '未记录'
    }[decision.provider]
  );
}

function decisionResult(decision: MonitorDecision) {
  if (decision.review && decision.disposition === 'adopted')
    return copy({ allow: '允许', ask: '待确认', deny: '已拒绝' }[decision.review]);
  if (decision.verdict && decision.disposition === 'adopted')
    return copy(
      { accept: '复核通过', revise: '需要修正', insufficient: '证据不足' }[decision.verdict]
    );
  return copy(
    {
      adopted: '已采纳',
      unchanged: '沿用原方案',
      shadow: '仅观察',
      unapplied: '未采纳',
      fallback: '已回退',
      cooldown: 'Monitor 暂停调用',
      cancelled: '已取消'
    }[decision.disposition]
  );
}

function decisionReason(reason: MonitorDecision['reason']) {
  return (
    reason &&
    copy(
      {
        cooldown: '连续失败，暂停调用并沿用原方案',
        uncertain: '分支判断把握不足，已交回原模型',
        timeout: '判断超时',
        invalid: '结果未通过校验',
        unavailable: '决策服务不可用'
      }[reason]
    )
  );
}

function actionName({ step, model }: Entry) {
  if (step.decision) return copy(decisionPoints[step.decision.point]);
  if (step.phase === 'tool') return copy(tools.get(step.name ?? '') ?? '工具调用');
  if (step.phase === 'model') return copy('模型调用');
  const event = events.get(step.event?.type ?? step.name ?? '');
  if (event) return copy(event);
  if (step.recoveryPoint) return copy('保存检查点');
  if (model) return copy('模型调用');
  if (step.phase === 'approval') return copy('工具授权');
  if (step.phase === 'session') return copy('更新会话记录');
  return copy(phases[step.phase]);
}

export function stepTitle(entry: Entry) {
  const { reply, child } = entry;
  if (reply) return copy('第 {{number}} 条助手回复', { number: reply });
  const label = actionName(entry);
  return child ? copy('子任务 {{number}}', { number: child }) + ' · ' + label : label;
}
export function stepMeta(entry: Entry) {
  const meta = stepDescription(entry);
  return entry.child && entry.agent
    ? [agentName(entry.agent), meta].filter(Boolean).join(' · ')
    : meta;
}

function stepDescription({ step, status, failed, reply, errorCode }: Entry) {
  if (step.harness?.outcome === 'uncertain') return copy('结果未知');
  if (step.decision) return decisionResult(step.decision);
  if (errorCode) return failureSummary(errorCode);
  return (
    (failed && step.requests?.some(anomalous) ? copy('请求异常') : undefined) ||
    (step.repeatedRead ? copy('重复读取') : undefined) ||
    (step.evidence?.length
      ? copy('{{count}} 条引用', { count: step.evidence.length })
      : undefined) ||
    (reply || step.phase === 'approval' ? statusText(status) : undefined) ||
    (step.name && step.phase === 'model' ? modelLabel(step.name) : undefined) ||
    (step.name && !events.has(step.name) ? step.name : undefined) ||
    statusText(status) ||
    step.event?.type
  );
}

export function matchesSearch(entry: Entry, term: string) {
  const { step, position, status } = entry;
  return (
    !term ||
    [
      String(position),
      stepTitle(entry),
      stepMeta(entry),
      entry.agent && agentName(entry.agent),
      entry.agent?.kind !== 'default' ? entry.agent?.agentId : undefined,
      entry.agent?.kind !== 'default' ? entry.agent?.revisionId : undefined,
      step.harness?.domain,
      step.harness && copy(domainLabels[step.harness.domain]),
      guidanceText(step),
      copy(phases[step.phase]),
      step.phase,
      step.decision?.point,
      step.decision && providerName(step.decision),
      decisionReason(step.decision?.reason),
      statusText(status),
      status,
      step.name,
      ...failureTerms(step.errorCode),
      step.callId,
      step.runId,
      step.event?.itemId,
      step.event?.eventId,
      step.event?.seq && '#' + step.event.seq,
      step.event?.type,
      step.recoveryPoint,
      ...(step.evidence ?? []),
      ...(step.requests ?? []).flatMap((r) => [r.model, r.requestId, ...failureTerms(r.errorCode)])
    ].some((s) => s?.toLowerCase().includes(term))
  );
}

function Reference({
  label,
  value,
  seq,
  compact = true
}: {
  label: string;
  value: string;
  seq?: string;
  compact?: boolean;
}) {
  const full = seq ? '#' + seq + ' · ' + value : value;
  const short = seq
    ? '#' + seq
    : compact && value.length > 18
      ? value.slice(0, 7) + '…' + value.slice(-5)
      : undefined;
  return (
    <span className="mon-step-ref">
      <span title={full} data-short={short}>
        <span>{full}</span>
      </span>
      <DataCopyButton label={copy('复制{{label}}', { label })} title={full} value={value} />
    </span>
  );
}

function reference(label: string, value?: string, seq?: string) {
  return [
    label,
    value === undefined ? undefined : <Reference label={label} value={value} seq={seq} />
  ] as const;
}

function errorReference(code?: string) {
  const label = copy('错误码');
  return [
    label,
    code ? <Reference label={label} value={code} compact={false} /> : undefined
  ] as const;
}

function Details({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl>
      {rows.map(
        ([label, value]) =>
          value !== undefined && (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          )
      )}
    </dl>
  );
}
function cost(value: MonitorStep['costs'], usageVisible: boolean) {
  return !usageVisible ? copy('暂无查看权限') : value?.length ? prices(value) : copy('未计价');
}

function ModelRequest({
  request,
  index,
  usageVisible
}: {
  request: MonitorModelRequest;
  index: number;
  usageVisible: boolean;
}) {
  return (
    <section>
      <h4>
        {copy('模型请求 {{index}}', { index })}
        {request.recovery && ' · ' + copy('恢复请求')}
      </h4>
      <p className={anomalous(request) ? 'mon-step-error' : undefined}>
        {[
          request.model && modelLabel(request.model),
          statusText(request.status),
          duration(request.elapsedMs)
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {request.errorCode && <p>{failureDescription(request.errorCode)}</p>}
      <Details
        rows={[
          errorReference(request.errorCode),
          reference(copy('请求 ID'), request.requestId),
          [copy('发生时间'), formatDateTime(request.startedAt)],
          [copy('首个数据块'), duration(request.firstChunkMs)],
          [copy('首次推理输出'), duration(request.firstReasoningMs)],
          [copy('首次文本输出'), duration(request.firstTextMs)],
          [copy('首次工具调用'), duration(request.firstToolMs)],
          [copy('输入 Token'), usageVisible ? (request.inputTokens ?? copy('未记录')) : undefined],
          [copy('输出 Token'), usageVisible ? (request.outputTokens ?? copy('未记录')) : undefined],
          [
            copy('缓存读取 Token'),
            usageVisible ? (request.cachedTokens ?? copy('未记录')) : undefined
          ],
          [copy('已计价费用'), cost(request.costs, usageVisible)]
        ]}
      />
    </section>
  );
}

export function StepDetail({
  entry,
  entries,
  anchor,
  sessionId,
  usageVisible,
  go,
  onBack,
  onDetail,
  onDiagnostic
}: {
  entry: Entry;
  entries: Entry[];
  anchor: Entry | undefined;
  sessionId: string;
  usageVisible: boolean;
  go: (entry: Entry) => void;
  onBack: () => void;
  onDetail?: (() => void) | undefined;
  onDiagnostic?: (() => void) | undefined;
}) {
  const { step, position, failed, reply, status, model, agent } = entry;
  const { event } = step;
  const decision = step.decision;
  const related = step.callId
    ? entries.filter(
        (other) =>
          other.key !== entry.key &&
          other.step.runId === step.runId &&
          other.step.callId === step.callId
      )
    : [];
  const generation =
    related.find((other) => other.step.phase === 'model') ?? related.find((other) => other.model);
  const tool = related.find((other) => other.step.phase === 'tool');
  const approval = related.find((other) => other.step.phase === 'approval');
  const linkedReply = related.find((other) => other.reply);
  const back = anchor && related.includes(anchor) ? anchor : (linkedReply ?? anchor);
  const checkpoint =
    step.recoveryPoint &&
    entries.find(
      (other) =>
        other.key !== entry.key &&
        other.step.runId === step.runId &&
        other.step.recoveryPoint === step.recoveryPoint
    );
  const phase = copy(phases[step.phase]);
  const pending = step.phase === 'approval' && (status === 'pending' || status === 'waiting');
  const label = reply
    ? copy('回复详情')
    : failed
      ? copy('异常详情')
      : model
        ? copy('模型详情')
        : copy('{{phase}}详情', { phase });
  const action = reply
    ? copy('回复与模型调用')
    : failed
      ? decision?.verdict
        ? copy('复核结论')
        : copy('失败原因')
      : step.phase === 'approval'
        ? copy('授权记录')
        : step.recoveryPoint
          ? copy('恢复位置')
          : step.evidence?.length
            ? copy('参考资料')
            : phase;
  const eventType =
    event?.type ??
    (model || step.phase === 'tool' || step.phase === 'approval' ? undefined : step.name);
  const statusLabel = decision ? decisionResult(decision) : statusText(status);
  const reason = step.errorCode
    ? failureDescription(step.errorCode)
    : entry.errorCode
      ? failureSummary(entry.errorCode)
      : statusLabel;
  const modelName = reply
    ? generation?.step.name
    : model
      ? (step.requests?.find((request) => request.model)?.model ?? step.name)
      : undefined;
  return (
    <>
      <div className="mon-step-head">
        <StepIcon entry={entry} />
        <h3>{label}</h3>
        <span>{copy('第 {{number}} 步', { number: position })}</span>
      </div>
      <div className="mon-step-title">
        <h2>{stepTitle(entry)}</h2>
        {(!failed || (entry.errorCode && status !== 'failed')) && statusLabel && (
          <span>{statusLabel}</span>
        )}
      </div>
      {eventType && <p className="mon-step-id">{eventType}</p>}
      <section>
        <Details
          rows={[
            [copy('执行模块'), step.harness && copy(domainLabels[step.harness.domain])],
            [copy('执行智能体'), agentName(agent)],
            reference(copy('智能体 ID'), agent?.kind !== 'default' ? agent?.agentId : undefined),
            reference(
              copy('智能体版本 ID'),
              agent?.kind !== 'default' ? agent?.revisionId : undefined
            ),
            reference(copy('会话事件'), event?.eventId, event?.seq),
            [copy('发生时间'), formatDateTime(event?.occurredAt ?? step.startedAt)],
            reference(copy('任务 ID'), step.runId),
            reference(copy('父任务 ID'), step.parentRunId)
          ]}
        />
      </section>
      <section>
        <h4>{action}</h4>
        {failed && reason && <p className="mon-step-error">{reason}</p>}
        <Details
          rows={[
            [copy('处理建议'), guidanceText(step)],
            errorReference(step.errorCode),
            [copy('回复顺序'), reply && copy('第 {{number}} 条', { number: reply })],
            [copy('模型'), modelName ? modelLabel(modelName) : undefined],
            [copy('决策提供方'), decision && providerName(decision)],
            [copy('决策状态'), decision && statusText(decision.status)],
            [copy('原因'), decisionReason(decision?.reason)],
            [copy('建议数量'), decision?.suggested],
            [copy('采纳数量'), decision?.selected],
            [
              copy('审查建议'),
              decision?.review &&
                copy({ allow: '允许', ask: '请求确认', deny: '拒绝' }[decision.review])
            ],
            [
              copy('工具'),
              step.phase === 'approval'
                ? (tool?.step.name ?? step.name)
                : step.phase === 'tool'
                  ? step.name
                  : undefined
            ],
            [copy('授权决定'), approval && statusText(approval.status)],
            [
              copy('读取'),
              step.repeatedRead ? copy('重复读取') : step.read ? copy('是') : undefined
            ],
            reference(copy('调用 ID'), step.callId),
            [
              step.phase === 'approval' ? copy('等待时间') : copy('耗时'),
              step.elapsedMs !== undefined ? duration(step.elapsedMs) : undefined
            ],
            [
              copy('模型耗时'),
              reply && generation ? duration(generation.step.elapsedMs) : undefined
            ],
            [
              copy('本次模型费用'),
              reply && generation ? cost(generation.step.costs, usageVisible) : undefined
            ],
            step.recoveryPoint
              ? reference(copy('恢复位置'), step.recoveryPoint)
              : [copy('恢复位置'), failed ? copy('未记录') : undefined],
            [copy('Token 用量'), usageVisible ? step.tokens : undefined],
            [copy('已计价费用'), model || step.costs ? cost(step.costs, usageVisible) : undefined],
            [copy('输入字节'), step.inputBytes],
            [copy('输出字节'), step.outputBytes]
          ]}
        />
        {step.evidence?.map((ref) => (
          <p className="mon-step-source" key={ref}>
            <Reference label={copy('参考资料')} value={ref} />
          </p>
        ))}
      </section>
      {step.requests?.map((request, i) => (
        <ModelRequest
          request={request}
          index={i + 1}
          key={request.requestId}
          usageVisible={usageVisible}
        />
      ))}
      <div className="mon-step-actions">
        {reply && event && (
          <Link to={sessionHref(sessionId, event.itemId)}>
            <ArrowUpRight size={15} aria-hidden />
            {copy('定位原文')}
          </Link>
        )}
        {pending && (
          <Link
            to={sessionHref(
              sessionId,
              event?.process.visibility !== 'trajectory' ? event?.itemId : undefined
            )}
          >
            <ArrowUpRight size={15} aria-hidden />
            {copy('回到会话处理')}
          </Link>
        )}
        {failed && onDiagnostic && (
          <DataViewButton kind="primary" onClick={onDiagnostic}>
            {copy('效率诊断')}
          </DataViewButton>
        )}
        {!reply && back && (
          <DataViewButton
            kind="command"
            icon={<MessageSquare size={15} />}
            onClick={() => go(back)}
          >
            {copy('返回回复')}
          </DataViewButton>
        )}
        {generation && !model && (
          <DataViewButton kind="command" icon={<Cpu size={15} />} onClick={() => go(generation)}>
            {copy('查看模型调用')}
          </DataViewButton>
        )}
        {tool && (
          <DataViewButton kind="command" icon={<Wrench size={15} />} onClick={() => go(tool)}>
            {copy('查看工具调用')}
          </DataViewButton>
        )}
        {approval && (
          <DataViewButton
            kind="command"
            icon={<ShieldCheck size={15} />}
            onClick={() => go(approval)}
          >
            {copy('查看授权记录')}
          </DataViewButton>
        )}
        {checkpoint && (
          <DataViewButton
            kind="command"
            icon={<Bookmark size={15} />}
            onClick={() => go(checkpoint)}
          >
            {copy('恢复位置')}
          </DataViewButton>
        )}
        {!reply && !tool && !approval && onDetail && (
          <DataViewButton kind="command" icon={<ListTree size={15} />} onClick={onDetail}>
            {copy('任务详情')}
          </DataViewButton>
        )}
        <DataViewButton
          kind="command"
          className="mon-trace-mobile"
          icon={<ArrowLeft size={15} />}
          onClick={onBack}
        >
          {copy('返回执行轨迹')}
        </DataViewButton>
      </div>
    </>
  );
}
