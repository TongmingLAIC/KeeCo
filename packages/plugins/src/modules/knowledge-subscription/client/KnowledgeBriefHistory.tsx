import { PluginDetailSectionHeading } from '@keeco/components/advanced/market/PluginDetailLayout';
import { BrandLoading, Button, IconButton, TextInput } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { briefHistoryPageSchema } from '@keeco/contracts';
import { apiGet, apiURL } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, Columns2, Download } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

const historyPath = '/api/v1/knowledge-subscription/history';
const dayMs = 86_400_000;
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'short'
});

function shiftDay(day: string, offset: number) {
  return new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
}

function BriefWeek({ day, title, planId }: { day: string; title: string; planId?: string }) {
  const { user } = useAuth();
  const query = useInfiniteQuery({
    queryKey: [historyPath, authSubjectId(user), user?.tenantId, day, planId],
    initialPageParam: '',
    queryFn: async ({ pageParam, signal }) =>
      briefHistoryPageSchema.parse(
        await apiGet<unknown>(historyPath, {
          query: { day, before: pageParam || undefined, ...(planId ? { planId } : {}) },
          signal
        })
      ),
    getNextPageParam: (page) => page.next ?? undefined,
    retry: false
  });
  const issues = query.data?.pages.flatMap((page) => page.issues) ?? [];
  return (
    <section aria-label={title} className="knowledge-history-week">
      <header className="knowledge-history-range">
        <h3>{title}</h3>
        <p>
          <time dateTime={shiftDay(day, -6)}>{shiftDay(day, -6)}</time>
          {' – '}
          <time dateTime={day}>{day}</time>
        </p>
      </header>
      {query.isPending && <BrandLoading variant="inline" showLogo={false} tip={copy('加载中')} />}
      {query.isError && (
        <StatusNotice tone="error" role="alert">
          {copy('简报历史读取失败。')}{' '}
          <Button size="small" onClick={() => void query.refetch()}>
            {copy('重试')}
          </Button>
        </StatusNotice>
      )}
      {query.isSuccess && !issues.length && (
        <StatusNotice tone="neutral">{copy('这个日期范围内没有简报。')}</StatusNotice>
      )}
      {issues.map((issue) => (
        <article key={issue.id} className="knowledge-history-issue">
          <time dateTime={issue.publishedAt}>{timeFormat.format(new Date(issue.publishedAt))}</time>
          <h4>{issue.title}</h4>
          {!!issue.headlines.length && (
            <ol>
              {issue.headlines.map((headline, index) => (
                <li key={index}>{headline}</li>
              ))}
            </ol>
          )}
          <div className="knowledge-history-links">
            <Link
              to={
                '/session/' + issue.sessionId + '?highlightItem=' + encodeURIComponent(issue.itemId)
              }
            >
              {copy('打开原简报')}
              <ArrowUpRight size={15} aria-hidden />
            </Link>
            <a
              href={apiURL('/api/v1/agent-attachments/download', {
                attachmentId: issue.artifactId
              })}
              download
            >
              <Download size={14} aria-hidden />
              {copy('下载 Markdown')}
            </a>
          </div>
        </article>
      ))}
      {query.hasNextPage && (
        <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {copy('加载更多')}
        </Button>
      )}
    </section>
  );
}

export function KnowledgeBriefHistory({ planId }: { planId?: string }) {
  const inputId = useId();
  const today = dateFormat.format(new Date());
  const [day, setDay] = useState(today);
  const [compare, setCompare] = useState(false);
  const end = day || today;
  const next = shiftDay(end, 7);
  return (
    <section className="knowledge-plans knowledge-history" aria-label={copy('简报历史')}>
      <PluginDetailSectionHeading
        title={copy('简报历史')}
        actions={
          <Button
            size="small"
            icon={<Columns2 size={15} aria-hidden />}
            type={compare ? 'primary' : 'default'}
            aria-pressed={compare}
            onClick={() => setCompare(!compare)}
          >
            {compare ? copy('收起对照') : copy('对比上一周')}
          </Button>
        }
      />
      <div className="knowledge-history-controls">
        <label htmlFor={inputId}>{copy('截至日期（北京时间）')}</label>
        <div className="knowledge-history-navigation">
          <IconButton
            label={copy('上一个七天')}
            icon={<ChevronLeft size={16} />}
            onClick={() => setDay(shiftDay(end, -7))}
          />
          <TextInput
            id={inputId}
            type="date"
            size="small"
            className="knowledge-history-date"
            max={today}
            value={day}
            onChange={(event) =>
              setDay(event.currentTarget.validity.valid ? event.currentTarget.value : '')
            }
          />
          <IconButton
            label={copy('下一个七天')}
            icon={<ChevronRight size={16} />}
            disabled={end >= today}
            onClick={() => setDay(next > today ? today : next)}
          />
        </div>
      </div>
      <div className="knowledge-history-weeks">
        <BriefWeek day={end} title={copy('所选七天')} planId={planId} />
        {compare && <BriefWeek day={shiftDay(end, -7)} title={copy('此前七天')} planId={planId} />}
      </div>
    </section>
  );
}
