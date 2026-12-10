import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { History } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeBadge, KeeDisclosure, KeeLoadFailure } from './KeeCard';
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

function ReminderFeedback({
  item,
  onSave
}: {
  item: KeeActivityPage['items'][number];
  onSave: () => unknown;
}) {
  const feedback = useMutation({
    mutationFn: (rating: 'up' | 'down') =>
      apiCommand(
        `/api/v1/sessions/${encodeURIComponent(item.sessionId)}/items/${encodeURIComponent(item.id)}/feedback`,
        { rating, reasons: ['其他'], details: rating === 'up' ? '采纳提醒' : '忽略提醒' }
      ),
    onSuccess: () => void onSave()
  });
  return (
    <div className="kee-feedback" role="group" aria-label={copy('提醒反馈')}>
      <Button
        size="small"
        aria-pressed={item.rating === 'up'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('up')}
      >
        {copy('采纳')}
      </Button>
      <Button
        size="small"
        aria-pressed={item.rating === 'down'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('down')}
      >
        {copy('忽略')}
      </Button>
      {feedback.isError && (
        <StatusNotice as="span" tone="error">
          {copy('反馈保存失败，请重试。')}
        </StatusNotice>
      )}
    </div>
  );
}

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
                      {run.title || copy('会话')}
                    </Link>
                    {replies.length > 0 && (
                      <>
                        <p className="kee-receipt-preview">{replies[0]!.text}</p>
                        <KeeDisclosure className="kee-receipt" expandLabel={copy('查看回执')}>
                          {replies.map((item) => (
                            <div className="kee-receipt-content" key={item.id}>
                              <p>{item.text}</p>
                              {run.source === 'automation' && item.sessionId === homeSessionId && (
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
