import type { ReactNode } from 'react';
import { Bot, ChevronRight, Folder } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeCard, KeeLoadFailure } from './KeeCard';
import { pendingCount, type KeeActivityPage, type WaitingSession } from './workspace';

export function KeeWaitingList({
  sessions,
  detailed
}: {
  sessions: WaitingSession[];
  detailed?: boolean;
}) {
  if (!sessions.length) return <p className="kee-card-state">{copy('暂无待处理事项')}</p>;
  return (
    <ul className="kee-card-list">
      {sessions.map((record) => (
        <li key={record.detail.session.id}>
          <Link
            className="kee-row-link"
            to={'/session/' + encodeURIComponent(record.detail.session.id)}
          >
            {detailed && <Folder size={18} aria-hidden />}
            <span>{record.detail.session.title || copy('会话')}</span>
            <small>{copy('{{v0}} 项待处理', { v0: pendingCount(record) })}</small>
            {detailed && <ChevronRight size={16} aria-hidden />}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function KeeFollowUp({
  feishu,
  runningTasks,
  goals,
  sessions,
  goalsFailed,
  waitingFailed,
  failedSessions,
  retryGoals,
  retryWaiting,
  loadMore,
  loadingMore
}: {
  feishu?: ReactNode;
  runningTasks: ReactNode;
  goals: KeeActivityPage['goals'] | undefined;
  sessions: WaitingSession[] | undefined;
  goalsFailed: boolean;
  waitingFailed: boolean;
  failedSessions: number;
  retryGoals: () => unknown;
  retryWaiting: () => unknown;
  loadMore?: () => unknown;
  loadingMore: boolean;
}) {
  const language = useInterfaceLanguage();
  const date = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' });
  return (
    <div className="kee-dashboard kee-follow-up">
      {feishu}
      <div className="kee-pair">
        <div className="kee-card kee-running-card">{runningTasks}</div>
        <KeeCard
          title={copy('等待本人')}
          action={
            sessions && (
              <KeeBadge>
                {copy('{{v0}} 项待处理', {
                  v0: sessions.reduce((total, row) => total + pendingCount(row), 0)
                })}
              </KeeBadge>
            )
          }
        >
          {waitingFailed ? (
            <KeeLoadFailure title={copy('待处理事项暂时无法加载')} retry={retryWaiting} />
          ) : sessions ? (
            <KeeWaitingList sessions={sessions} detailed />
          ) : (
            <p role="status" className="kee-card-state">
              {copy('正在读取跟进事项')}
            </p>
          )}
          {failedSessions > 0 && (
            <StatusNotice
              tone="warning"
              actions={<Button onClick={() => void retryWaiting()}>{copy('重试')}</Button>}
            >
              {copy('部分会话的待处理事项暂时无法读取')}
            </StatusNotice>
          )}
          {loadMore && (
            <div className="kee-section-footer">
              <Button loading={loadingMore} onClick={() => void loadMore()}>
                {copy('加载更多')}
              </Button>
            </div>
          )}
        </KeeCard>
      </div>
      <section aria-label={copy('跟进中的目标')}>
        <div className="kee-section-heading">
          <h2>{copy('跟进中的目标')}</h2>
          {goals?.length ? <KeeBadge>{goals.length === 50 ? '50+' : goals.length}</KeeBadge> : null}
        </div>
        {goals?.length ? (
          <ul className="kee-card-grid">
            {goals.map((goal) => (
              <li className="kee-card kee-goal-card" key={goal.id}>
                <div className="kee-card-meta">
                  <KeeBadge tone={goal.status === 'paused' ? 'warning' : 'info'}>
                    {copy(goal.status === 'paused' ? '已暂停' : '进行中')}
                  </KeeBadge>
                  <time dateTime={goal.updatedAt}>{date.format(new Date(goal.updatedAt))}</time>
                </div>
                <Link
                  className="kee-goal-link"
                  to={'/session/' + encodeURIComponent(goal.sessionId)}
                >
                  <Bot size={18} aria-hidden />
                  <span>{goal.objective}</span>
                  <ChevronRight size={16} aria-hidden />
                </Link>
                <small>{goal.title || copy('会话')}</small>
              </li>
            ))}
          </ul>
        ) : (
          <div className="kee-card kee-quiet-card">
            {goalsFailed ? (
              <KeeLoadFailure title={copy('跟进目标暂时无法加载')} retry={retryGoals} />
            ) : (
              <p role={goals ? undefined : 'status'} className="kee-card-state">
                {copy(goals ? '暂无跟进中的目标' : '正在读取跟进事项')}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
