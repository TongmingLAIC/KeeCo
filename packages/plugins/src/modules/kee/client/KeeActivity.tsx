import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bot, ChevronRight, History } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeDisclosure, KeeLoadFailure } from './KeeCard';
import { KeeMarkdown } from './KeeMarkdown';
import { ReminderFeedback } from './KeeReminder';
import type { KeeActivityPage } from './workspace';

const filters = [
  { key: 'all', label: '全部' },
  { key: 'conversation', label: '会话执行' },
  { key: 'automation', label: '主动留意' }
] as const;

const runStatus = {
  pending: ['排队中', 'neutral'],
  running: ['运行中', 'info'],
  canceling: ['正在停止', 'warning'],
  succeeded: ['已完成', 'success'],
  failed: ['失败', 'error'],
  canceled: ['已取消', 'neutral']
} as const;

export function KeeActivity({
  runs,
  items,
  homeSessionId,
  failed,
  loading,
  refresh,
  next,
  loadingMore
}: {
  runs: KeeActivityPage['runs'];
  items: KeeActivityPage['items'];
  homeSessionId: string;
  failed: boolean;
  loading: boolean;
  refresh: () => unknown;
  next?: () => unknown;
  loadingMore: boolean;
}) {
  const [filter, setFilter] = useState<(typeof filters)[number]['key']>('all');
  const language = useInterfaceLanguage();
  const day = new Intl.DateTimeFormat(language, { dateStyle: 'long' });
  const clock = new Intl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' });
  const groups = new Map<string, KeeActivityPage['runs']>();
  const selected = runs.filter(
    ({ source }) => filter === 'all' || (source === 'automation') === (filter === 'automation')
  );
  for (const run of selected.toSorted(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  )) {
    const label = day.format(new Date(run.updatedAt));
    const group = groups.get(label) ?? [];
    group.push(run);
    groups.set(label, group);
  }
  const receipts = new Map<string, KeeActivityPage['items']>();
  for (const item of items) {
    const replies = receipts.get(item.runId) ?? [];
    replies.push(item);
    receipts.set(item.runId, replies);
  }

  return (
    <div className="kee-dashboard kee-activity">
      <div className="kee-section-heading">
        <h2>{copy('执行与回执')}</h2>
        {!loading && !failed && (
          <KeeBadge>{copy('{{count}} 条执行记录', { count: selected.length })}</KeeBadge>
        )}
        <div
          className="tm-option-pills kee-section-action"
          role="group"
          aria-label={copy('执行来源')}
        >
          {filters.map(({ key, label }) => (
            <Button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {copy(label)}
            </Button>
          ))}
        </div>
      </div>
      {failed ? (
        <div className="kee-card">
          <KeeLoadFailure title={copy('近况暂时无法加载')} retry={refresh} />
        </div>
      ) : loading ? (
        <div className="kee-card">
          <p className="kee-card-state" role="status">
            {copy('正在读取近况')}
          </p>
        </div>
      ) : groups.size ? (
        Array.from(groups).map(([label, group]) => (
          <section className="kee-activity-day" key={label} aria-label={label}>
            <h3>{label}</h3>
            <ul className="kee-card-grid">
              {group.map((run) => {
                const [status, tone] = runStatus[run.status as keyof typeof runStatus] ?? [
                  '状态未知',
                  'neutral'
                ];
                const replies = receipts.get(run.id) ?? [];
                const reminder = (item: KeeActivityPage['items'][number]) =>
                  run.source === 'automation' && item.sessionId === homeSessionId;
                return (
                  <li className="kee-card kee-activity-card" key={run.id}>
                    <div className="kee-card-meta">
                      <KeeBadge tone={tone}>{copy(status)}</KeeBadge>
                      <span>{copy(run.source === 'automation' ? '主动留意' : '会话执行')}</span>
                      <time dateTime={run.updatedAt}>{clock.format(new Date(run.updatedAt))}</time>
                    </div>
                    <Link
                      className="kee-goal-link"
                      to={'/session/' + encodeURIComponent(run.sessionId)}
                    >
                      <Bot size={18} aria-hidden />
                      <span>{run.title || copy('会话')}</span>
                      <ChevronRight size={16} aria-hidden />
                    </Link>
                    {replies.length > 0 && (
                      <>
                        <KeeMarkdown
                          className="kee-receipt-preview"
                          attentionSources={reminder(replies[0]!)}
                        >
                          {replies[0]!.text}
                        </KeeMarkdown>
                        <KeeDisclosure
                          className="kee-receipt"
                          expandLabel={copy('查看回执')}
                          actions={
                            reminder(replies[0]!) && (
                              <ReminderFeedback item={replies[0]!} onSave={refresh} />
                            )
                          }
                        >
                          {replies.map((item, index) => (
                            <div className="kee-receipt-content" key={item.id}>
                              <KeeMarkdown attentionSources={reminder(item)}>
                                {item.text}
                              </KeeMarkdown>
                              {index > 0 && reminder(item) && (
                                <ReminderFeedback item={item} onSave={refresh} />
                              )}
                            </div>
                          ))}
                        </KeeDisclosure>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      ) : (
        <div className="kee-card kee-memory-empty">
          <History size={26} aria-hidden="true" />
          <h3>{copy(filter === 'all' ? '暂无活动' : '暂无此类执行记录')}</h3>
          {filter !== 'all' && (
            <div className="kee-section-footer">
              <Button onClick={() => setFilter('all')}>{copy('查看全部')}</Button>
            </div>
          )}
        </div>
      )}
      {!failed && next && (
        <div className="kee-section-footer">
          <Button loading={loadingMore} onClick={() => void next()}>
            {copy('加载更多')}
          </Button>
        </div>
      )}
    </div>
  );
}
