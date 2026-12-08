import { Link } from 'react-router-dom';
import { Activity, Bell, BookMarked, CircleHelp, Target } from 'lucide-react';
import type { PersonalMemoryEntry } from '@keeco/contracts';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeCard, KeeLoadFailure } from './KeeCard';
import { KeeWaitingList } from './KeeFollowUp';
import { memoryKindLabels } from './KeeMemories';
import {
  keePath,
  type Count,
  type KeeActivityPage,
  type KeeBinding,
  type WaitingSession
} from './workspace';

const outcomes = [
  { key: 'succeeded', label: '已完成' },
  { key: 'active', label: '处理中' },
  { key: 'other', label: '失败或终止' }
] as const;

function outcomeOf(status: string) {
  if (status === 'succeeded') return 'succeeded';
  return ['pending', 'running', 'canceling'].includes(status) ? 'active' : 'other';
}

function countText({ value, failed, partial }: Count) {
  return value === undefined
    ? copy(failed ? '暂不可用' : '读取中')
    : String(value) + (partial ? '+' : '');
}

function ExecutionChart({ runs }: { runs: KeeActivityPage['runs'] }) {
  const language = useInterfaceLanguage();
  const dayFormat = new Intl.DateTimeFormat(language, { month: 'numeric', day: 'numeric' });
  const today = new Date();
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(today);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() - 6 + index);
    return { day, counts: { succeeded: 0, active: 0, other: 0 }, total: 0 };
  });
  const totals = { succeeded: 0, active: 0, other: 0 };
  for (const run of runs) {
    const outcome = outcomeOf(run.status);
    const date = new Date(run.updatedAt);
    date.setHours(0, 0, 0, 0);
    const day = days.find((entry) => entry.day.valueOf() === date.valueOf());
    if (day) {
      totals[outcome]++;
      day.counts[outcome]++;
      day.total++;
    }
  }
  const maximum = Math.max(1, ...days.map(({ total }) => total));
  const ticks = maximum > 1 ? [maximum, Math.floor(maximum / 2), 0] : [maximum, 0];
  return (
    <figure className="kee-execution-figure">
      <figcaption className="kee-chart-caption">
        {copy('近 7 天 · 基于最近 {{count}} 条执行记录', { count: runs.length })}
      </figcaption>
      <div className="kee-chart-plot">
        <div className="kee-chart-guides" aria-hidden="true">
          {ticks.map((value) => (
            <div
              key={value}
              className="kee-chart-guide"
              style={{ insetBlockEnd: (100 * value) / maximum + '%' }}
            >
              <span>{value}</span>
            </div>
          ))}
        </div>
        <ol className="kee-execution-chart" aria-label={copy('近 7 天执行记录分布')}>
          {days.map(({ day, total, counts }) => {
            const label = dayFormat.format(day);
            return (
              <li
                key={day.getTime()}
                title={label + ' · ' + copy('{{count}} 条执行记录', { count: total })}
              >
                <span className="kee-chart-column" aria-hidden="true">
                  <span
                    className="kee-chart-stack"
                    style={{ blockSize: (100 * total) / maximum + '%' }}
                  >
                    {total > 0 && <strong className="kee-chart-value">{total}</strong>}
                    {outcomes.map(
                      ({ key }) =>
                        counts[key] > 0 && (
                          <span
                            key={key}
                            className="kee-chart-segment"
                            data-outcome={key}
                            style={{ flexGrow: counts[key] }}
                          />
                        )
                    )}
                  </span>
                </span>
                <span className="kee-chart-date">{label}</span>
                <span className="kee-visually-hidden">
                  {copy('{{count}} 条执行记录', { count: total })}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
      <ul className="kee-chart-legend">
        {outcomes.map(({ key, label }) => (
          <li key={key}>
            <span className="kee-chart-dot" data-outcome={key} aria-hidden="true" />
            {copy(label)} <strong>{totals[key]}</strong>
          </li>
        ))}
      </ul>
    </figure>
  );
}

export function KeeOverview({
  resident,
  running,
  waiting,
  goals,
  memory,
  waitingSessions,
  activity,
  memoryEntries,
  activityFailed,
  retryActivity
}: {
  resident: KeeBinding;
  running: Count;
  waiting: Count;
  goals: Count;
  memory: Count;
  waitingSessions: WaitingSession[];
  activity: KeeActivityPage | undefined;
  memoryEntries: PersonalMemoryEntry[] | undefined;
  activityFailed: boolean;
  retryActivity: () => unknown;
}) {
  const language = useInterfaceLanguage();
  const date = new Intl.DateTimeFormat(language, {
    month: 'long',
    day: 'numeric',
    weekday: 'long'
  });
  const enabled = resident.attention.filter(({ enabled }) => enabled);
  const memoryGroups = Object.entries(memoryKindLabels).flatMap(([kind, label]) => {
    const count = memoryEntries?.filter((entry) => entry.kind === kind).length ?? 0;
    return count ? [{ kind, label, count }] : [];
  });
  const metrics = [
    { label: '运行任务', count: running, icon: Activity, path: 'follow-up' },
    { label: '待你处理', count: waiting, icon: CircleHelp, path: 'follow-up' },
    { label: '跟进目标', count: goals, icon: Target, path: 'follow-up' },
    { label: '个人记忆', count: memory, icon: BookMarked, path: 'memory' }
  ] as const;
  return (
    <div className="kee-dashboard kee-overview">
      <header className="kee-overview-heading">
        <h2>{copy('工作总览')}</h2>
        <p>{date.format(new Date())}</p>
      </header>
      <ul className="kee-metric-grid" aria-label={copy('工作统计')}>
        {metrics.map(({ label, count, icon: Icon, path }) => (
          <li key={label}>
            <Link
              to={keePath(path)}
              className="kee-card kee-metric"
              data-attention={(label === '待你处理' && !!count.value) || undefined}
            >
              <span className="kee-metric-label">
                <span className="kee-metric-icon" aria-hidden="true">
                  <Icon size={15} />
                </span>
                {copy(label)}
              </span>
              <strong className="kee-metric-value" data-count={count.value !== undefined}>
                {countText(count)}
              </strong>
            </Link>
          </li>
        ))}
      </ul>
      <div className="kee-overview-main">
        <KeeCard
          title={copy('近期执行')}
          action={<Link to={keePath('activity')}>{copy('查看近况')}</Link>}
        >
          {activityFailed ? (
            <KeeLoadFailure title={copy('近况暂时无法加载')} retry={retryActivity} />
          ) : activity ? (
            activity.runs.length ? (
              <ExecutionChart runs={activity.runs} />
            ) : (
              <p className="kee-card-state">{copy('开始一次会话后，执行记录会显示在这里。')}</p>
            )
          ) : (
            <p role="status" className="kee-card-state">
              {copy('正在读取近况')}
            </p>
          )}
        </KeeCard>
        <KeeCard
          title={copy('优先处理')}
          action={<Link to={keePath('follow-up')}>{copy('查看跟进')}</Link>}
        >
          {waiting.value !== undefined ? (
            waitingSessions.length || !waiting.partial ? (
              <KeeWaitingList sessions={waitingSessions.slice(0, 3)} />
            ) : (
              <p className="kee-card-state">{copy('部分会话的待处理事项暂时无法读取')}</p>
            )
          ) : (
            <p className="kee-card-state" role={waiting.failed ? undefined : 'status'}>
              {copy(waiting.failed ? '待处理事项暂时无法加载' : '正在读取跟进事项')}
            </p>
          )}
        </KeeCard>
      </div>
      <div className="kee-pair">
        <KeeCard
          title={copy('主动留意')}
          action={<Link to={keePath('settings')}>{copy('管理留意项')}</Link>}
        >
          {resident.attention.length ? (
            <>
              <div className="kee-meter-label">
                <span>
                  <Bell size={15} aria-hidden="true" /> {copy('已启用')}
                </span>
                <strong>
                  {enabled.length} / {resident.attention.length}
                </strong>
              </div>
              <meter
                className="kee-meter"
                min={0}
                max={resident.attention.length}
                value={enabled.length}
                aria-label={copy('已启用的留意项')}
              />
              {resident.status === 'paused' ? (
                <p className="kee-card-state">{copy('后台运行已暂停')}</p>
              ) : enabled.length ? (
                <ul className="kee-attention-summary">
                  {enabled.slice(0, 4).map((task) => (
                    <li key={task.id}>{task.name}</li>
                  ))}
                </ul>
              ) : (
                <p className="kee-card-state">{copy('暂无启用的留意项')}</p>
              )}
            </>
          ) : (
            <p className="kee-card-state">{copy('自动化暂时不可用')}</p>
          )}
        </KeeCard>
        <KeeCard
          title={copy('记忆分类')}
          action={<Link to={keePath('memory')}>{copy('查看记忆')}</Link>}
        >
          {memoryGroups.length ? (
            <ul className="kee-memory-breakdown">
              {memoryGroups.map(({ kind, label, count }) => (
                <li key={kind}>
                  <span>{copy(label)}</span>
                  <meter
                    className="kee-meter"
                    min={0}
                    max={memoryEntries!.length}
                    value={count}
                    aria-label={copy(label)}
                  />
                  <strong>{count}</strong>
                </li>
              ))}
            </ul>
          ) : (
            <p className="kee-card-state">
              {copy(
                memory.failed
                  ? '记忆条目暂时无法加载'
                  : memoryEntries
                    ? '暂无记忆条目'
                    : '正在读取记忆条目'
              )}
            </p>
          )}
        </KeeCard>
      </div>
    </div>
  );
}
