import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { BellRing } from 'lucide-react';
import { ownerItemDue, type OwnerItem } from '@keeco/contracts';
import { formatAttentionSourceText } from '@keeco/shared/attentionSourceText';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeCard, KeeFullTextButton, KeeLoadFailure } from './KeeCard';
import { KeeMarkdown } from './KeeMarkdown';
import { KeeWaitingList } from './KeeFollowUp';
import { OwnerItemActions, useOwnerItemClock, type useOwnerItemChange } from './KeeItems';
import { ReminderFeedback } from './KeeReminder';
import {
  keePath,
  reminders,
  type Count,
  type KeeActivityPage,
  type KeeBinding,
  type Reminder,
  type WaitingSession
} from './workspace';

function ReminderCard({
  reminder,
  time,
  refresh
}: {
  reminder: Reminder;
  time: Intl.DateTimeFormat;
  refresh: () => unknown;
}) {
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  const long = reminder.text.length > 160 || reminder.text.split('\n').length > 3;
  return (
    <li className="kee-reminder">
      <KeeMarkdown
        attentionSources
        id={textId}
        className="kee-reminder-text"
        data-preview={(long && !expanded) || undefined}
        onFocus={long ? () => setExpanded(true) : undefined}
      >
        {reminder.text}
      </KeeMarkdown>
      <div className="kee-reminder-actions">
        <time dateTime={reminder.updatedAt}>{time.format(new Date(reminder.updatedAt))}</time>
        {long && (
          <KeeFullTextButton
            bodyId={textId}
            expanded={expanded}
            onToggle={() => setExpanded(!expanded)}
          />
        )}
        <ReminderFeedback item={reminder} onSave={refresh} />
      </div>
    </li>
  );
}

function DueItems({
  items,
  changeItem,
  time
}: {
  items: OwnerItem[];
  changeItem: ReturnType<typeof useOwnerItemChange>;
  time: Intl.DateTimeFormat;
}) {
  const now = useOwnerItemClock();
  const due = items
    .filter((item) => item.state === 'candidate' || ownerItemDue(item, now))
    .map((item) => {
      const candidate = item.state === 'candidate';
      const overdue = !candidate && !!item.dueAt && Date.parse(item.dueAt) <= now;
      const at = overdue ? item.dueAt : (item.reviewAt ?? item.dueAt);
      return { item, candidate, overdue, at };
    })
    .sort(
      (a, b) =>
        Number(a.candidate) - Number(b.candidate) ||
        Number(b.overdue) - Number(a.overdue) ||
        (a.at ? Date.parse(a.at) : Infinity) - (b.at ? Date.parse(b.at) : Infinity)
    );
  if (!due.length) return null;
  return (
    <section aria-label={copy('该看的事')}>
      <div className="kee-card-header">
        <Link to={keePath('items')}>{copy('查看事项')}</Link>
      </div>
      <ul className="kee-attention-list">
        {due.slice(0, 5).map(({ item, candidate, overdue, at }) => (
          <li
            key={item.id}
            className="kee-item kee-attention-item"
            data-tone={candidate ? undefined : overdue ? 'error' : 'warning'}
          >
            <div className="kee-item-main">
              {candidate ? (
                <KeeBadge tone="info">{copy('要不要记下')}</KeeBadge>
              ) : (
                at && (
                  <div className="kee-attention-time">
                    <BellRing size={18} aria-hidden />
                    <time dateTime={at}>
                      {copy(
                        overdue
                          ? '已逾期 · {{time}}'
                          : item.reviewAt
                            ? '跟进时间已到 · {{time}}'
                            : '截止 {{time}}',
                        {
                          time: time.format(new Date(at))
                        }
                      )}
                    </time>
                  </div>
                )
              )}
              <Link
                className="kee-item-title"
                to={keePath('items') + '&item=' + encodeURIComponent(item.id)}
              >
                {item.title}
              </Link>
              {!candidate && item.remindedAt && (
                <KeeBadge tone="warning">{copy('待回应提醒')}</KeeBadge>
              )}
              {item.remindReason && (
                <p className="kee-item-reason">{formatAttentionSourceText(item.remindReason)}</p>
              )}
              {/* What actually happened is durable: a run proposes it and the
                  owner can edit it. Show it rather than dropping it. */}
              {item.outcome && <p className="kee-item-outcome">{item.outcome}</p>}
              {!candidate && item.dueAt && item.dueAt !== at && (
                <time className="kee-item-reason" dateTime={item.dueAt}>
                  {copy('截止 {{time}}', { time: time.format(new Date(item.dueAt)) })}
                </time>
              )}
              {candidate && (
                // A candidate has no due or review time; the items list dates it
                // by createdAt so the row is not undated.
                <time className="kee-item-reason" dateTime={item.createdAt}>
                  {copy('记下于 {{time}}', { time: time.format(new Date(item.createdAt)) })}
                </time>
              )}
            </div>
            <OwnerItemActions item={item} change={changeItem} reminder />
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Status-card digest of the sessions waiting for the owner's decision; the
 * 「跟进中」 tool-panel tab opens with it above the detailed follow-up lists.
 */
export function KeeWaitingDigest({
  waiting,
  waitingSessions,
  action
}: {
  waiting: Count;
  waitingSessions: WaitingSession[];
  action?: ReactNode;
}) {
  return (
    <KeeCard title={copy('等你决定')} action={action}>
      {waiting.value !== undefined ? (
        waitingSessions.length || !waiting.partial ? (
          <KeeWaitingList sessions={waitingSessions.slice(0, 5)} />
        ) : (
          <p className="kee-card-state">{copy('部分会话的待处理事项暂时无法读取')}</p>
        )
      ) : (
        <p className="kee-card-state" role={waiting.failed ? undefined : 'status'}>
          {copy(waiting.failed ? '待处理事项暂时无法加载' : '正在读取跟进事项')}
        </p>
      )}
    </KeeCard>
  );
}

/**
 * Status-card digest of the background replies that still await the owner's
 * judgement; the 「近况」 tool-panel tab opens with it above the run feed.
 */
export function KeeReminderDigest({
  resident,
  activity,
  activityFailed,
  refresh,
  action
}: {
  resident: KeeBinding;
  activity: KeeActivityPage | undefined;
  activityFailed: boolean;
  refresh: () => unknown;
  action?: ReactNode;
}) {
  const language = useInterfaceLanguage();
  const reminderHeadingId = useId();
  const time = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
  const unanswered = activity
    ? reminders(activity, resident.homeSessionId)
        .filter(({ rating }) => !rating)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    : [];
  const activityState = activityFailed ? (
    <KeeLoadFailure title={copy('近况暂时无法加载')} retry={refresh} />
  ) : activity ? null : (
    <p role="status" className="kee-card-state">
      {copy('正在读取近况')}
    </p>
  );
  return (
    <section className="kee-card" aria-labelledby={reminderHeadingId}>
      <div className="kee-card-header">
        <h2 id={reminderHeadingId}>{copy('提醒')}</h2>
        {action}
      </div>
      {activityState ??
        (unanswered.length ? (
          <ul className="kee-card-grid kee-reminder-grid">
            {unanswered.slice(0, 5).map((reminder) => (
              <ReminderCard
                key={reminder.id}
                reminder={reminder}
                time={time}
                refresh={refresh}
              />
            ))}
          </ul>
        ) : (
          <p className="kee-card-state">
            {copy(resident.status === 'paused' ? '后台运行已暂停' : '暂无新的提醒')}
          </p>
        ))}
    </section>
  );
}

export function KeeToday({
  resident,
  running,
  waiting,
  waitingSessions,
  activity,
  activityFailed,
  refreshActivity,
  items,
  changeItem
}: {
  resident: KeeBinding;
  running: Count;
  waiting: Count;
  waitingSessions: WaitingSession[];
  activity: KeeActivityPage | undefined;
  activityFailed: boolean;
  refreshActivity: () => unknown;
  items: OwnerItem[];
  changeItem: ReturnType<typeof useOwnerItemChange>;
}) {
  const language = useInterfaceLanguage();
  const reminderHeadingId = useId();
  const date = new Intl.DateTimeFormat(language, {
    month: 'long',
    day: 'numeric',
    weekday: 'long'
  });
  const time = new Intl.DateTimeFormat(language, {
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
  const unanswered = activity
    ? reminders(activity, resident.homeSessionId)
        .filter(({ rating }) => !rating)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    : [];
  const goals = activity?.goals ?? [];
  const activityState = activityFailed ? (
    <KeeLoadFailure title={copy('近况暂时无法加载')} retry={refreshActivity} />
  ) : activity ? null : (
    <p role="status" className="kee-card-state">
      {copy('正在读取近况')}
    </p>
  );
  return (
    <div className="kee-dashboard kee-today">
      <header className="kee-today-heading">
        <h2>{copy('今天')}</h2>
        <p>{date.format(new Date())}</p>
      </header>
      <DueItems items={items} changeItem={changeItem} time={time} />
      <KeeCard
        title={copy('等你决定')}
        action={<Link to={keePath('follow-up')}>{copy('查看跟进')}</Link>}
      >
        {waiting.value !== undefined ? (
          waitingSessions.length || !waiting.partial ? (
            <KeeWaitingList sessions={waitingSessions.slice(0, 5)} />
          ) : (
            <p className="kee-card-state">{copy('部分会话的待处理事项暂时无法读取')}</p>
          )
        ) : (
          <p className="kee-card-state" role={waiting.failed ? undefined : 'status'}>
            {copy(waiting.failed ? '待处理事项暂时无法加载' : '正在读取跟进事项')}
          </p>
        )}
      </KeeCard>
      <section className="kee-card" aria-labelledby={reminderHeadingId}>
        <div className="kee-card-header">
          <h2 id={reminderHeadingId}>{copy('提醒')}</h2>
          <Link to={keePath('activity')}>{copy('查看近况')}</Link>
        </div>
        {activityState ??
          (unanswered.length ? (
            <ul className="kee-card-grid kee-reminder-grid">
              {unanswered.slice(0, 5).map((reminder) => (
                <ReminderCard
                  key={reminder.id}
                  reminder={reminder}
                  time={time}
                  refresh={refreshActivity}
                />
              ))}
            </ul>
          ) : (
            <p className="kee-card-state">
              {copy(resident.status === 'paused' ? '后台运行已暂停' : '暂无新的提醒')}
            </p>
          ))}
      </section>
      <KeeCard
        title={copy('跟进中')}
        action={<Link to={keePath('follow-up')}>{copy('查看跟进')}</Link>}
      >
        {!!running.value && (
          <p className="kee-card-state">
            {copy('{{count}} 个任务运行中', { count: running.value })}
          </p>
        )}
        {activityState ??
          (goals.length ? (
            <ul className="kee-card-list">
              {goals.slice(0, 3).map((goal) => (
                <li key={goal.id}>
                  <Link
                    className="kee-row-link"
                    to={'/session/' + encodeURIComponent(goal.sessionId)}
                  >
                    <span>{goal.objective}</span>
                    {goal.title && <small>{goal.title}</small>}
                    <time dateTime={goal.updatedAt}>{time.format(new Date(goal.updatedAt))}</time>
                    <KeeBadge tone={goal.status === 'paused' ? 'warning' : 'success'}>
                      {copy(goal.status === 'paused' ? '已暂停' : '进行中')}
                    </KeeBadge>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="kee-card-state">{copy('暂无跟进中的目标')}</p>
          ))}
      </KeeCard>
    </div>
  );
}
