import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { BellRing } from 'lucide-react';
import { ownerItemDue, type OwnerItem } from '@keeco/contracts';
import { formatAttentionSourceText } from '@keeco/shared/attentionSourceText';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ListItemButton } from '@keeco/components/basic';
import { KeeBadge, KeeFullTextButton, KeeLoadFailure } from './KeeCard';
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
  type KeePanelView,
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

/**
 * Overview digest card: the count badge leads, the list only shows expanded.
 * With content the card starts collapsed; without, the quiet state shows.
 */
function DigestCard({
  title,
  count,
  action,
  view,
  onOpenView,
  children
}: {
  title: string;
  count: number | undefined;
  action: string;
  view: KeePanelView;
  onOpenView?: ((view: KeePanelView) => void) | undefined;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(!count);
  const headingId = useId();
  const bodyId = useId();
  return (
    <section className="kee-card kee-digest" aria-labelledby={headingId}>
      <div className="kee-card-header">
        <h2 id={headingId}>{copy(title)}</h2>
        {!!count && <KeeBadge>{count > 99 ? '99+' : count}</KeeBadge>}
        {onOpenView ? (
          <ListItemButton
            variant="row"
            className="kee-digest-open"
            onClick={() => onOpenView(view)}
          >
            {copy(action)}
          </ListItemButton>
        ) : (
          <Link to={keePath(view)}>{copy(action)}</Link>
        )}
        <KeeFullTextButton
          bodyId={bodyId}
          expanded={expanded}
          label={copy(expanded ? '收起' : '展开')}
          onToggle={() => setExpanded(!expanded)}
        />
      </div>
      <div id={bodyId} hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}

function DueList({
  items,
  changeItem,
  time,
  now
}: {
  items: OwnerItem[];
  changeItem: ReturnType<typeof useOwnerItemChange>;
  time: Intl.DateTimeFormat;
  now: number;
}) {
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
  if (!due.length) return <p className="kee-card-state">{copy('暂无到期的事')}</p>;
  return (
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
  );
}

/**
 * 总览 — the merged first screen of the KeeBot main tab: items due today, the
 * sessions waiting for the owner's decision, background reminders awaiting
 * judgement, and the follow-up digest, each a collapsible count-badged card.
 */
export function KeeToday({
  feishu,
  resident,
  running,
  waiting,
  waitingSessions,
  activity,
  activityFailed,
  refreshActivity,
  items,
  changeItem,
  onOpenView,
  onOpenConversation
}: {
  feishu?: ReactNode;
  resident: KeeBinding;
  running: Count;
  waiting: Count;
  waitingSessions: WaitingSession[];
  activity: KeeActivityPage | undefined;
  activityFailed: boolean;
  refreshActivity: () => unknown;
  items: OwnerItem[];
  changeItem: ReturnType<typeof useOwnerItemChange>;
  onOpenView?: (view: KeePanelView) => void;
  /** Opens the resident conversation in the host's session surface. */
  onOpenConversation?: () => void;
}) {
  const language = useInterfaceLanguage();
  const now = useOwnerItemClock();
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
        {onOpenConversation && (
          <ListItemButton variant="row" className="kee-today-open" onClick={onOpenConversation}>
            {copy('打开对话')}
          </ListItemButton>
        )}
      </header>
      <DigestCard
        title="该看的事"
        count={items.filter((item) => item.state === 'candidate' || ownerItemDue(item, now)).length}
        action="查看事项"
        view="items"
        onOpenView={onOpenView}
      >
        <DueList items={items} changeItem={changeItem} time={time} now={now} />
      </DigestCard>
      <DigestCard
        title="等你决定"
        count={waiting.value}
        action="查看跟进"
        view="follow-up"
        onOpenView={onOpenView}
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
      </DigestCard>
      <DigestCard
        title="提醒"
        count={unanswered.length}
        action="查看近况"
        view="activity"
        onOpenView={onOpenView}
      >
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
      </DigestCard>
      <DigestCard
        title="跟进中"
        count={goals.length}
        action="查看跟进"
        view="follow-up"
        onOpenView={onOpenView}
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
      </DigestCard>
    </div>
  );
}
