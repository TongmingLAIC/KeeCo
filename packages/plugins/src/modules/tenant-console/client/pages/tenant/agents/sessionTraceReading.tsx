import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Tag } from '@keeco/components/basic';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  eventApprovalLabel,
  eventStateLabel,
  presentMonitorEvent,
  type MonitorEvent
} from './sessionMonitorEvents';

export interface SessionTraceField {
  label: string;
  value: string;
}

export interface SessionTracePair {
  key: string;
  anchor?: string;
  kind: 'user' | 'model' | 'tool' | 'agent' | 'record';
  title: string;
  status?: string;
  at?: string;
  fields: SessionTraceField[];
  authorization?: { runId: string; callId: string };
}

export interface SessionTraceRun {
  key: string;
  label: string;
  status?: string;
  at?: string;
  requestCount: number;
  pairs: SessionTracePair[];
}

export interface SessionTraceModel {
  runs: SessionTraceRun[];
  loose: SessionTracePair[];
  requests: { anchor: string; label: string }[];
  requestCount: number;
  usageKnown: boolean;
  tokenTotal: number;
}

const withheld = '无权查看内容。不会因可见会话元数据而获取载荷。';
const withheldAfter = '权限撤销后清除此前正文；复制、下载和深链遵循相同权限。';

function kindOf(event: MonitorEvent): SessionTracePair['kind'] {
  if (event.kind === 'model') return 'model';
  if (event.kind === 'tool') return 'tool';
  if (event.type === 'delegation.updated') return 'agent';
  if (event.type.startsWith('input.') || event.type === 'history.user_message') return 'user';
  return 'record';
}

function sourceBefore(events: MonitorEvent[], index: number) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const prior = events[cursor]!;
    if (
      prior.type === 'history.user_message' ||
      prior.type.startsWith('input.') ||
      prior.type === 'question.answered'
    )
      return prior.type === 'question.answered' ? '用户回答' : '用户输入';
    if (prior.type === 'delegation.updated') return '子智能体';
    if (prior.type === 'call.updated' && prior.kind === 'tool')
      return prior.name ? `工具结果 · ${prior.name}` : '工具结果';
    if (prior.type === 'call.updated' && prior.kind === 'model') return '前序模型请求';
  }
  return '来源未记录';
}

function usageValue(input: number | null, output: number | null) {
  return `输入 ${input ?? '未返回'} · 输出 ${output ?? '未返回'}`;
}

function bodyFields(
  event: MonitorEvent,
  contentAccess: boolean,
  label: string
): SessionTraceField[] {
  if (!contentAccess) {
    return [
      { label: '输入与输出', value: withheld },
      { label: '权限变化', value: withheldAfter }
    ];
  }
  return [{ label, value: event.note || '未返回正文' }];
}

export function buildSessionTrace(
  events: MonitorEvent[],
  options: {
    contentAccess: boolean;
    runOrder?: string[];
    runStatus?: ReadonlyMap<string, string>;
  }
): SessionTraceModel {
  const order = [...(options.runOrder ?? [])];
  const grouped = new Map<string, MonitorEvent[]>();
  const looseEvents: MonitorEvent[] = [];
  for (const event of events) {
    if (!event.runId) {
      looseEvents.push(event);
      continue;
    }
    const rows = grouped.get(event.runId) ?? [];
    rows.push(event);
    grouped.set(event.runId, rows);
  }
  for (const id of grouped.keys()) if (!order.includes(id)) order.push(id);
  const requests: SessionTraceModel['requests'] = [];
  let requestCount = 0;
  const facts = events.flatMap((event) => event.requestFacts ?? []);
  const usageKnown =
    facts.length > 0 && facts.every((fact) => fact.input !== null && fact.output !== null);
  const tokenTotal = usageKnown
    ? facts.reduce((sum, fact) => sum + (fact.input ?? 0) + (fact.output ?? 0), 0)
    : 0;

  const pairFor = (event: MonitorEvent, index: number): SessionTracePair[] => {
    const view = presentMonitorEvent(event);
    const at = event.at ? formatFullDateTime(event.at) : undefined;
    if (event.type === 'question.asked') {
      return [
        {
          key: event.seq,
          kind: 'record',
          title: '等待回答',
          status: '需要回答',
          at,
          fields: [
            ...bodyFields(event, options.contentAccess, '问题'),
            { label: '影响', value: '收到回答后才继续相应运行；管理台不代答。' }
          ]
        }
      ];
    }
    if (event.kind === 'model') {
      const rows = event.requestFacts?.length ? event.requestFacts : [undefined];
      return rows.map((fact, offset) => {
        requestCount += 1;
        const anchor = `session-model-request-${requestCount}`;
        const recovery = Boolean(fact?.id.includes(':recovery:'));
        requests.push({ anchor, label: `模型请求 ${requestCount}` });
        const fields: SessionTraceField[] = [
          {
            label: '来源',
            value: recovery ? '同一次模型调用的恢复记录' : sourceBefore(events, index)
          },
          { label: '模型', value: fact?.model || event.name || '未记录' }
        ];
        fields.push(
          ...(options.contentAccess
            ? offset === 0
              ? [{ label: '记录', value: event.note || '未返回正文' }]
              : []
            : bodyFields(event, false, '记录'))
        );
        fields.push({
          label: '请求用量',
          value: fact ? usageValue(fact.input, fact.output) : '输入未返回 · 输出未返回'
        });
        if (fact?.id) fields.push({ label: '请求', value: fact.id });
        if (!fact) fields.push({ label: '关联', value: '尚无关联请求记录' });
        return {
          key: `${event.seq}:${fact?.id ?? offset}`,
          anchor,
          kind: 'model' as const,
          title: recovery ? '恢复读取' : view.title,
          status: fact ? eventStateLabel(fact.status) : view.state,
          at,
          fields
        };
      });
    }
    const fields: SessionTraceField[] = [];
    if (event.kind === 'tool' && event.approval) {
      fields.push({
        label: '授权',
        value: view.badge || eventApprovalLabel(event.approval) || '授权状态未知'
      });
      if (event.approval === 'pending') {
        fields.push(
          {
            label: '授权范围',
            value: options.contentAccess
              ? event.note || '管理台观察权限不代替操作授权。'
              : '管理台观察权限不代替操作授权。'
          },
          { label: '等待状态', value: '未开始执行；等待时长不作为工具执行耗时。' }
        );
      }
    }
    const textual =
      event.type.startsWith('input.') ||
      event.type.startsWith('history.') ||
      event.type.startsWith('agent.message') ||
      event.kind === 'tool' ||
      event.type === 'delegation.updated';
    if (!options.contentAccess && textual) fields.push(...bodyFields(event, false, '记录'));
    else if (
      options.contentAccess &&
      event.note &&
      !(event.kind === 'tool' && event.approval === 'pending')
    ) {
      fields.push({
        label: event.kind === 'tool' ? '结果' : event.type.startsWith('input.') ? '消息' : '记录',
        value: event.note
      });
    }
    return [
      {
        key: event.seq,
        kind: kindOf(event),
        title: event.name || view.title,
        status: view.state || view.badge,
        at,
        fields,
        authorization:
          event.kind === 'tool' && event.approval && event.runId && event.callId
            ? { runId: event.runId, callId: event.callId }
            : undefined
      }
    ];
  };

  const runs = order
    .filter((id) => grouped.has(id))
    .map((id, index) => {
      const rows = grouped.get(id) ?? [];
      const pairs = rows.flatMap((event) => pairFor(event, events.indexOf(event)));
      return {
        key: id,
        label: `第 ${index + 1} 轮`,
        status: options.runStatus?.get(id),
        at: rows.find((row) => row.at)?.at
          ? formatFullDateTime(rows.find((row) => row.at)!.at!)
          : undefined,
        requestCount: pairs.filter((pair) => pair.kind === 'model').length,
        pairs
      };
    });
  const loose = looseEvents.flatMap((event) => pairFor(event, events.indexOf(event)));
  return { runs, loose, requests, requestCount, usageKnown, tokenTotal };
}

const kindLabels: Record<SessionTracePair['kind'], string> = {
  model: '模型',
  tool: '工具',
  user: '用户',
  agent: '子智能体',
  record: '记录'
};

function statusColor(label: string) {
  if (/失败|拒绝|中断|撤销|过期/.test(label)) return 'error';
  if (/等待|需要|尚未确认|取消中|未知|不确定/.test(label)) return 'warning';
  if (/执行中|排队/.test(label)) return 'processing';
  if (/成功|完成|已授权|已记录/.test(label)) return 'success';
  return 'default';
}

function TracePairView({
  pair,
  onAuthorization
}: {
  pair: SessionTracePair;
  onAuthorization?: (runId: string, callId: string) => void;
}) {
  return (
    <article className="session-trace-pair" id={pair.anchor} data-kind={pair.kind}>
      <div className="session-trace-process">
        <span className="session-trace-kind">{kindLabels[pair.kind]}</span>
        <strong>{pair.title}</strong>
        {pair.status && (
          <Tag bordered={false} color={statusColor(pair.status)}>
            {pair.status}
          </Tag>
        )}
        {pair.at && <time>{pair.at}</time>}
      </div>
      <div className="session-trace-content">
        {pair.fields.map((field) => (
          <p key={field.label}>
            <span>{field.label}</span>
            <span className="session-trace-value">{field.value}</span>
          </p>
        ))}
        {pair.authorization && onAuthorization && (
          <Button
            type="text"
            onClick={() => onAuthorization(pair.authorization!.runId, pair.authorization!.callId)}
          >
            查看工具授权
          </Button>
        )}
      </div>
    </article>
  );
}

export function SessionTraceReading({
  events,
  contentAccess,
  runOrder,
  runStatus,
  canceling = false,
  refreshError,
  lastRead,
  onRetry,
  onAuthorization
}: {
  events: MonitorEvent[];
  contentAccess: boolean;
  runOrder?: string[];
  runStatus?: ReadonlyMap<string, string>;
  canceling?: boolean;
  refreshError?: string;
  lastRead?: string;
  onRetry?: () => void;
  onAuthorization?: (runId: string, callId: string) => void;
}) {
  const trace = buildSessionTrace(events, { contentAccess, runOrder, runStatus });
  const retained = Boolean(refreshError && lastRead && (trace.runs.length || trace.loose.length));
  return (
    <div className="session-trace-reading">
      {refreshError && (
        <StatusNotice as="div" tone="error" className="session-trace-refresh" role="alert">
          <p>
            <span>最近成功更新</span>
            <span className="session-trace-value">
              {retained
                ? `${formatFullDateTime(lastRead!)}，以下仍为上次成功读取的记录。`
                : '没有可保留的记录。'}
            </span>
          </p>
          <p>
            <span>恢复</span>
            <span className="session-trace-value">
              {refreshError}。重试读取；刷新只读取记录，不重新执行模型或工具。
            </span>
          </p>
          {onRetry && <Button onClick={onRetry}>重试读取</Button>}
        </StatusNotice>
      )}
      {trace.requests.length > 0 && (
        <nav className="session-trace-toolbar" aria-label="跳转到模型请求">
          <span>跳转到</span>
          {trace.requests.map((request) => (
            <Button
              key={request.anchor}
              type="text"
              size="small"
              onClick={() =>
                document.getElementById(request.anchor)?.scrollIntoView({ block: 'start' })
              }
            >
              {request.label}
            </Button>
          ))}
        </nav>
      )}
      <div className="session-trace-scroll">
        {canceling && (
          <TracePairView
            pair={{
              key: 'canceling',
              kind: 'record',
              title: '取消',
              status: '尚未确认',
              fields: [
                { label: '已观察状态', value: '取消请求已发送，尚未收到执行停止确认。' },
                { label: '操作影响', value: '对端操作可能仍在执行，不能显示为已取消。' }
              ]
            }}
          />
        )}
        {trace.runs.map((run) => (
          <section key={run.key} aria-label={run.label}>
            <header className="session-trace-run">
              <strong>{run.label}</strong>
              {run.status && (
                <Tag bordered={false} color={statusColor(eventStateLabel(run.status) ?? '')}>
                  {eventStateLabel(run.status)}
                </Tag>
              )}
              <span>{[run.at, `${run.requestCount} 个模型请求`].filter(Boolean).join(' · ')}</span>
            </header>
            {run.pairs.map((pair) => (
              <TracePairView key={pair.key} pair={pair} onAuthorization={onAuthorization} />
            ))}
          </section>
        ))}
        {trace.loose.map((pair) => (
          <TracePairView key={pair.key} pair={pair} onAuthorization={onAuthorization} />
        ))}
        <footer className="session-trace-end">
          <span>
            已显示 {trace.runs.length} 轮运行 · {trace.requestCount} 个模型请求
          </span>
          <span>
            {trace.requestCount === 0
              ? ''
              : trace.usageKnown
                ? `已显示请求共 ${trace.tokenTotal} Token`
                : '计量未齐，不计算会话合计'}
          </span>
        </footer>
      </div>
    </div>
  );
}
