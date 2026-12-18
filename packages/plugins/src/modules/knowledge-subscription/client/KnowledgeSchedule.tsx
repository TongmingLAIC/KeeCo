import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarDays,
  ChevronRight,
  Clock3,
  FileText,
  Globe,
  History,
  MessageSquare
} from 'lucide-react';
import type { SubscriptionPlan } from '@keeco/contracts';
import { Button, StatusNotice } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import type { AutomationRun, AutomationTask } from '@keeco/plugins/automation/client/api';
import { useSetAutomationTaskEnabled } from '@keeco/plugins/automation/client/hooks';
import {
  formatScheduleCondition,
  fromAutomationTaskWire,
  runStatusLabels
} from '@keeco/plugins/automation/client/automationTaskModel';
import './KnowledgeSchedule.css';

function scheduleLabel(task: AutomationTask) {
  const frequency = formatScheduleCondition(fromAutomationTaskWire(task).frequency);
  const { timezone } = task.schedule;
  const due = task.enabled && task.nextDueAt ? new Date(task.nextDueAt) : undefined;
  if (!due || !Number.isFinite(due.getTime())) return { title: frequency, description: timezone };
  const format = (options: Intl.DateTimeFormatOptions) =>
    due.toLocaleString(interfaceLocale(), { timeZone: timezone, ...options });
  const date = format({ month: 'long', day: 'numeric' });
  const day = format({ weekday: 'long' });
  const time = format({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const offset = new Intl.DateTimeFormat(interfaceLocale(), {
    timeZone: timezone,
    timeZoneName: 'shortOffset'
  })
    .formatToParts(due)
    .find((part) => part.type === 'timeZoneName')
    ?.value.replace(/^GMT/, 'UTC');
  const cadence = frequency.endsWith(' ' + time)
    ? frequency.slice(0, -time.length).trim()
    : frequency;
  return {
    title: date + '  ·  ' + day + '  ' + time,
    description: [cadence, [timezone, offset].filter(Boolean).join(' ')]
      .filter(Boolean)
      .join('  /  ')
  };
}

function PauseTask({ task }: { task: AutomationTask }) {
  const pause = useSetAutomationTaskEnabled();
  return (
    <>
      <Button
        loading={pause.isPending}
        disabled={pause.isPending}
        onClick={() =>
          pause.mutate({
            id: task.id,
            enabled: false,
            expectedVersion: task.version,
            expectedDefinitionDigest: task.definitionDigest
          })
        }
      >
        {copy('暂停定时')}
      </Button>
      {pause.isError && <StatusNotice tone="error">{pause.error.message}</StatusNotice>}
    </>
  );
}

export function ScheduleNote() {
  const { user } = useAuth();
  return isLocalOwner(user) ? (
    <div className="knowledge-schedule-note">
      <Clock3 size={17} aria-hidden />
      {copy('个人方案由本机运行。灵玑统一下发的快报不占用这项定时任务。')}
    </div>
  ) : null;
}

export function ScheduleDetails({
  plan,
  task,
  runs,
  publication,
  edit,
  sources,
  children
}: {
  plan: SubscriptionPlan;
  task: AutomationTask;
  runs: AutomationRun[];
  publication?: { sessionId: string; document: { sources: readonly unknown[] } } | null;
  edit(): void;
  sources(): void;
  children: ReactNode;
}) {
  const label = scheduleLabel(task);
  const settings = '/automations/' + encodeURIComponent(task.id);
  const delivered = runs.find((run) => run.status === 'succeeded' && run.sessionId);
  const toSession = (id: string) => '/session/' + encodeURIComponent(id);
  return (
    <>
      <Link className="knowledge-schedule-next" to={settings} title={copy('查看任务设置')}>
        <span className="knowledge-line">
          <span className="knowledge-inline">
            <CalendarDays size={18} aria-hidden />
            {copy('下次生成')}
          </span>
          <span className="knowledge-schedule-state" data-enabled={task.enabled}>
            {copy(task.enabled ? '已启用' : '已暂停')}
          </span>
        </span>
        <strong>{label.title}</strong>
        {label.description && <span>{label.description}</span>}
      </Link>
      <dl className="knowledge-schedule-values">
        <dt>
          <MessageSquare size={16} aria-hidden />
          {copy('交付会话')}
        </dt>
        <dd>
          {delivered?.sessionId ? (
            <Link to={toSession(delivered.sessionId)}>
              {delivered.taskName || task.name}
              <ChevronRight size={16} aria-hidden />
            </Link>
          ) : (
            copy('暂无交付记录')
          )}
        </dd>
        <dt>
          <History size={16} aria-hidden />
          {copy('回看范围')}
        </dt>
        <dd>{copy('最近 {{v0}} 天', { v0: plan.days })}</dd>
        <dt>
          <Globe size={16} aria-hidden />
          {copy('内容来源')}
        </dt>
        <dd>
          <button type="button" onClick={sources}>
            {copy('{{v0}} 个公开来源', { v0: plan.sources.length })}
            <ChevronRight size={16} aria-hidden />
          </button>
        </dd>
        <dt>
          <FileText size={16} aria-hidden />
          {copy('输出形式')}
        </dt>
        <dd>{copy('图文简报')}</dd>
      </dl>
      <section className="knowledge-schedule-requirements">
        <div className="knowledge-line">
          <h3>{copy('生成要求')}</h3>
          <span>{copy('仅自己可见')}</span>
        </div>
        <p>{plan.focus || task.prompt}</p>
        {plan.focus &&
          task.prompt !== copy('用「{{v0}}」生成本期简报。', { v0: plan.name }) &&
          task.prompt !== plan.focus && <p>{task.prompt}</p>}
        <div className="knowledge-inline">
          <Button onClick={edit}>{copy('调整方案')}</Button>
          {task.enabled ? (
            <PauseTask key={task.id} task={task} />
          ) : (
            <Link to={settings}>{copy('查看任务设置')}</Link>
          )}
        </div>
      </section>
      <section className="knowledge-schedule-history">
        <h3>{copy('最近交付')}</h3>
        {children}
        {runs.map((run) => {
          const date = new Date(run.finishedAt ?? run.scheduledAt);
          return (
            <Link key={run.id} to={run.sessionId ? toSession(run.sessionId) : settings}>
              <span className="knowledge-schedule-icon">
                <FileText size={22} aria-hidden />
              </span>
              <span>
                <b>
                  {date.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })} ·{' '}
                  {run.taskName || task.name}
                </b>
                <time dateTime={date.toISOString()}>
                  {publication &&
                  delivered?.id === run.id &&
                  publication.sessionId === run.sessionId
                    ? copy('{{v0}} 篇原文', { v0: publication.document.sources.length }) + '　·　'
                    : null}
                  {date.toLocaleString(interfaceLocale(), {
                    dateStyle: 'short',
                    timeStyle: 'short'
                  })}
                </time>
              </span>
              <span data-enabled={run.status === 'succeeded'}>
                {copy(
                  run.status === 'succeeded' && run.sessionId
                    ? '已交付'
                    : runStatusLabels[run.status]
                )}
              </span>
              <ChevronRight size={16} aria-hidden />
            </Link>
          );
        })}
      </section>
    </>
  );
}
