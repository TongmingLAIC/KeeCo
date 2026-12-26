import { currentTimezone, timezoneLabel } from './automationTimezones';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import dayjs from 'dayjs';
import {
  Bell,
  CalendarDays,
  CalendarRange,
  ChevronRight,
  Clock3,
  FileText,
  History,
  MessageSquare
} from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { PrimaryActionButton } from '@keeco/components/basic/Controls';
import {
  changeSourceLabel,
  formatScheduleCondition,
  runStatusLabels,
  type AutomationRunRecord,
  type AutomationTask
} from './automationTaskModel';

export function occurrenceTime(at: string) {
  const date = new Date(at);
  return new Intl.DateTimeFormat(interfaceLocale(), {
    year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

export function nextOccurrenceText(task: AutomationTask) {
  if (!task.enabled) return '—';
  if (task.frequency.kind === 'change') {
    if (task.observation?.status === 'unavailable') return interfaceCopy('来源不可用');
    return task.observation?.status === 'waiting'
      ? interfaceCopy('等待{{source}}更新', { source: changeSourceLabel(task.frequency.source) })
      : interfaceCopy('检查来源中');
  }
  if (task.nextDueAt) return occurrenceTime(task.nextDueAt);
  if (
    task.frequency.kind === 'once' &&
    task.frequency.runAt &&
    dayjs(task.frequency.runAt).isBefore(dayjs())
  )
    return interfaceCopy('已过期');
  return interfaceCopy('待计算');
}

export function TaskStatus({ enabled }: { enabled: boolean }) {
  return (
    <span className="automation-status" data-enabled={enabled}>
      {interfaceCopy(enabled ? '已开启' : '已暂停')}
    </span>
  );
}

export function RunStatus({ run }: { run: AutomationRunRecord }) {
  return (
    <span className="automation-run-status" data-status={run.status}>
      {interfaceCopy(run.pendingInteraction ? '待你处理' : runStatusLabels[run.status])}
    </span>
  );
}

export function executionTime(run: Pick<AutomationRunRecord, 'startedAt' | 'finishedAt'>) {
  if (!run.startedAt && !run.finishedAt) return '—';
  const crossesDay =
    run.startedAt && run.finishedAt && !dayjs(run.startedAt).isSame(run.finishedAt, 'day');
  return [run.startedAt, run.finishedAt]
    .filter(Boolean)
    .map((at) => dayjs(at).format(crossesDay ? 'YYYY-MM-DD HH:mm:ss' : 'HH:mm:ss'))
    .join(' – ');
}

export function TaskTable({
  tasks,
  detailPath
}: {
  tasks: AutomationTask[];
  detailPath(id: string): string;
}) {
  const location = useLocation();
  const sessionReturnTo = location.pathname + location.search;
  return (
    <section aria-label={interfaceCopy('已安排任务列表')}>
      <table className="automation-table automation-task-table">
        <thead>
          <tr>
            <th scope="col">{interfaceCopy('任务名称')}</th>
            <th scope="col">{interfaceCopy('触发条件')}</th>
            <th scope="col">{interfaceCopy('下次执行')}</th>
            <th scope="col">{interfaceCopy('上次执行')}</th>
            <th scope="col">{interfaceCopy('创建时间')}</th>
            <th scope="col">{interfaceCopy('状态')}</th>
            <th aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => {
            const TaskIcon =
              task.source === 'conversation'
                ? MessageSquare
                : task.frequency.kind === 'change'
                  ? Bell
                  : task.frequency.kind === 'daily'
                    ? CalendarDays
                    : task.frequency.kind === 'weekly'
                      ? FileText
                      : CalendarRange;
            const next = nextOccurrenceText(task);
            const condition = formatScheduleCondition(task.frequency, true, true);
            const source = interfaceCopy(
              { manual: '手动创建', conversation: '对话内创建', agent_authored: '智能体创建' }[
                task.source
              ]
            );
            const agent = task.resourceNames?.join('、') || task.agentName;
            const session = task.creationSession;
            const created = Number.isFinite(Date.parse(task.createdAt)) ? (
              <time dateTime={task.createdAt}>{occurrenceTime(task.createdAt)}</time>
            ) : (
              '—'
            );
            const last = task.lastRunAt ? (
              <time dateTime={task.lastRunAt}>{occurrenceTime(task.lastRunAt)}</time>
            ) : (
              '—'
            );
            return (
              <tr key={task.id}>
                <th scope="row">
                  <TaskIcon className="automation-task-icon" size={20} aria-hidden />
                  <Link className="automation-row-link" to={detailPath(task.id)}>
                    {task.name}
                  </Link>
                  <small>
                    {agent && `${agent} · `}
                    {source}
                    {task.source === 'conversation' && (
                      <>
                        {' · '}
                        {session ? (
                          <Link
                            className="automation-source-link"
                            to={'/session/' + encodeURIComponent(session.id)}
                            state={{ sessionReturnTo }}
                          >
                            {session.title.trim() || interfaceCopy('未命名会话')}
                          </Link>
                        ) : (
                          interfaceCopy('来源会话不可用')
                        )}
                      </>
                    )}
                  </small>
                  <small className="automation-narrow">
                    {[condition, task.enabled ? next : undefined].filter(Boolean).join(' · ')}
                  </small>
                  <small className="automation-narrow">
                    {interfaceCopy('创建于')} {created}
                  </small>
                  {task.lastRunAt && (
                    <small className="automation-narrow">
                      {interfaceCopy('上次执行')} {last}
                    </small>
                  )}
                </th>
                <td className="automation-wide">{condition}</td>
                <td className="automation-wide">{next}</td>
                <td className="automation-wide">{last}</td>
                <td className="automation-wide">{created}</td>
                <td>
                  <TaskStatus enabled={task.enabled} />
                </td>
                <td className="automation-chevron automation-wide" aria-hidden="true">
                  <ChevronRight size={16} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="automation-zone">
        <Clock3 size={14} aria-hidden />
        {interfaceCopy('系统时区 {{v0}}', { v0: timezoneLabel(currentTimezone()) })}
      </p>
    </section>
  );
}

export function RunList({
  runs,
  runPath,
  onCreate
}: {
  runs: AutomationRunRecord[];
  runPath(id: string): string;
  onCreate?(): void;
}) {
  if (!runs.length)
    return (
      <div className="automation-empty-state">
        <History size={28} aria-hidden />
        <h2>{interfaceCopy('还没有运行记录')}</h2>
        {onCreate && (
          <PrimaryActionButton onClick={onCreate}>{interfaceCopy('创建任务')}</PrimaryActionButton>
        )}
      </div>
    );
  return (
    <table className="automation-table automation-run-table" aria-label={interfaceCopy('运行记录')}>
      <thead>
        <tr>
          <th scope="col">{interfaceCopy('任务名称')}</th>
          <th scope="col">{interfaceCopy('计划时间')}</th>
          <th scope="col">{interfaceCopy('运行状态')}</th>
          <th scope="col">{interfaceCopy('执行时间')}</th>
          <th aria-hidden="true" />
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <th scope="row">
              <Link
                className="automation-row-link"
                to={runPath(run.id)}
                aria-label={interfaceCopy('查看运行：{{v0}}，{{v1}}', {
                  v0: run.automationName,
                  v1: occurrenceTime(run.scheduledAt)
                })}
              >
                {run.automationName}
              </Link>
              <small className="automation-narrow">{occurrenceTime(run.scheduledAt)}</small>
            </th>
            <td className="automation-wide">{occurrenceTime(run.scheduledAt)}</td>
            <td>
              <RunStatus run={run} />
              {(run.status === 'failed' || run.status === 'skipped') && run.reason && (
                // The mobile runs list, the compact panel and the run detail
                // all show run.reason for a failed/skipped run; the desktop
                // table must not leave the row unexplained.
                <small>{run.reason}</small>
              )}
            </td>
            <td className="automation-wide">{executionTime(run)}</td>
            <td className="automation-chevron" aria-hidden="true">
              <ChevronRight size={16} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
