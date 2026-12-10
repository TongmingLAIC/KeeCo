import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { ownerItemDue, type OwnerItem } from '@keeco/contracts';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeCard, KeeLoadFailure } from './KeeCard';
import { KeeWaitingList } from './KeeFollowUp';
import { OwnerItemActions, type useOwnerItemChange } from './KeeItems';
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

function ReminderRow({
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
      <p id={textId} className="kee-reminder-text" data-preview={(long && !expanded) || undefined}>
        {reminder.text}
      </p>
      <div className="kee-reminder-actions">
        <time dateTime={reminder.updatedAt}>{time.format(new Date(reminder.updatedAt))}</time>
        {long && (
          <Button
            type="text"
            size="small"
            aria-controls={textId}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {copy(expanded ? '收起全文' : '展开全文')}
          </Button>
        )}
        <ReminderFeedback item={reminder} onSave={refresh} />
      </div>
    </li>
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
    ? reminders(activity, resident.homeSessionId).filter(({ rating }) => !rating)
    : [];
  const due = items.filter((item) => item.state === 'candidate' || ownerItemDue(item, Date.now()));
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
      <KeeCard
        title={copy('提醒')}
        action={<Link to={keePath('activity')}>{copy('查看近况')}</Link>}
      >
        {activityState ??
          (unanswered.length ? (
            <ul className="kee-card-list">
              {unanswered.slice(0, 5).map((reminder) => (
                <ReminderRow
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
      </KeeCard>
      {due.length > 0 && (
        <KeeCard
          title={copy('该看的事')}
          action={<Link to={keePath('items')}>{copy('查看事项')}</Link>}
        >
          <ul className="kee-card-list">
            {due.slice(0, 5).map((item) => (
              <li key={item.id} className="kee-item">
                <div className="kee-item-main">
                  <Link
                    className="kee-item-title"
                    to={keePath('items') + '&item=' + encodeURIComponent(item.id)}
                  >
                    {item.title}
                  </Link>
                  {item.remindReason && <p className="kee-item-reason">{item.remindReason}</p>}
                  <div className="kee-card-meta">
                    {item.state === 'candidate' ? (
                      <KeeBadge tone="info">{copy('要不要记下')}</KeeBadge>
                    ) : (
                      item.dueAt && (
                        <time dateTime={item.dueAt}>
                          {copy('截止 {{time}}', { time: time.format(new Date(item.dueAt)) })}
                        </time>
                      )
                    )}
                  </div>
                </div>
                <OwnerItemActions item={item} change={changeItem} reminder />
              </li>
            ))}
          </ul>
        </KeeCard>
      )}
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
                    <KeeBadge tone={goal.status === 'paused' ? 'warning' : 'info'}>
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
