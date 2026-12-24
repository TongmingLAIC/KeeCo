import { ContentState } from '@keeco/components/basic/ContentState';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Drawer } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/format';
import { useAuth } from '@keeco/shared/auth';
import { ChevronRight } from 'lucide-react';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useHomeDisplayMode } from '../../shared/systemAppearance/homeDisplayMode';
import {
  HomeRunningAgents,
  HomeRunningAgentScope
} from '@keeco/components/advanced/HomeRunningAgents';
import { useSessionAttention } from './useSessionAttention';
import { useHomeRefresh } from '@keeco/shared/hooks/useHomeRefresh';
import { useRunningAgents } from '@keeco/shared/hooks/useRunningAgents';
import { HomeAttentionCard } from './HomeAttentionCard';
import { dateKey } from '@keeco/shared/pluginUI/homeDashboard';
import { homeTasks, useTaskPanel } from '@keeco/shared/pluginUI/workspaceTodos';
import { attentionSources, useOverviewSections } from './homeDashboardSections';

export function HomeOverview({
  composer,
  compact = false,
  active = true
}: {
  composer?: ReactNode;
  compact?: boolean;
  active?: boolean;
}) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const [mode] = useHomeDisplayMode(authSubjectId(user));
  const [params] = useSearchParams();
  const pageClass = homeTasks?.pageClass(params);
  return (
    <section
      className={`workspace-home home-display-${mode}${compact ? ' workspace-home-compact' : ''}`}
      aria-label={interfaceCopy('首页')}
    >
      <div className="workspace-home-content">
        <div className={pageClass ?? 'home-dashboard-grid'}>
          <HomeDashboard
            key={identity}
            identity={identity}
            compact={compact}
            enabled={status === 'authenticated' && active}
          />
        </div>
        {composer && (
          <div
            className="workspace-home-composer"
            hidden={Boolean(pageClass)}
            inert={Boolean(pageClass)}
            aria-hidden={Boolean(pageClass) || undefined}
          >
            {composer}
          </div>
        )}
      </div>
    </section>
  );
}
function HomeDashboard({
  identity,
  enabled,
  compact
}: {
  identity: string;
  enabled: boolean;
  compact: boolean;
}) {
  useInterfaceLanguage();
  const client = useQueryClient();
  const [recordsOpen, setRecordsOpen] = useState(false);

  const recordsTrigger = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(() => new Date());
  const today = dateKey(now);
  const prefix = ['home-dashboard', identity];
  useHomeRefresh(identity, enabled);
  const sections = useOverviewSections({ identity, enabled, today });
  const pending = useSessionAttention(identity, enabled);
  const running = useRunningAgents(identity, enabled);
  const tasks = useTaskPanel({ identity, enabled });
  useEffect(() => {
    if (enabled) return pollWhileVisible(() => setNow(new Date()), 60_000, true);
  }, [enabled]);
  const accessDenied =
    !enabled ||
    (pending.error instanceof ApiError && [401, 403, 404].includes(pending.error.status));
  const pendingRows = accessDenied ? [] : (pending.data?.pages.flatMap((page) => page.todos) ?? []);
  const activeAgents = running.data?.agents ?? [];
  const incomplete = pending.data?.pages.some((page) => page.failed);
  const pendingEmpty =
    pending.isSuccess && !pending.hasNextPage && !incomplete && !pendingRows.length;
  const refreshAttention = async () => {
    await Promise.all(
      attentionSources.map((source) => client.invalidateQueries({ queryKey: [...prefix, source] }))
    );
  };
  const taskCount = activeAgents.reduce((total, agent) => total + agent.taskCount, 0);
  const error = (
    query: { isError: boolean; isFetching: boolean; refetch: () => unknown },
    text: string
  ) =>
    query.isError && (
      <LoadFailure
        title={interfaceCopy(text)}
        onRetry={query.refetch}
        isFetching={query.isFetching}
      />
    );
  const attention = (
    <section className="home-attention" aria-labelledby="home-attention-heading">
      <header className="home-section-header home-attention-header">
        <h2 id="home-attention-heading">{interfaceCopy('等你处理')}</h2>
        {tasks?.action}
      </header>
      {tasks?.create}
      <div className="home-attention-scroll">
        {tasks?.preview}
        {pending.isPending && enabled && (
          <ContentState
            busy
            title={interfaceCopy('正在读取待处理事项…')}
            className="home-section-status"
          />
        )}
        {error(pending, '待处理事项加载失败')}
        {!accessDenied && incomplete && !pending.isError && (
          <LoadFailure
            title={interfaceCopy('部分待处理事项未能加载')}
            onRetry={pending.refetch}
            isFetching={pending.isFetching}
          />
        )}
        {!!pendingRows.length && (
          <ul className="home-list home-pending-list">
            {pendingRows.map((todo, index) => (
              <li
                className={index === 0 ? 'home-attention-featured' : undefined}
                key={todo.sessionId + ':' + todo.itemId}
              >
                <HomeAttentionCard todo={todo} onChanged={refreshAttention} preview />
              </li>
            ))}
          </ul>
        )}
        {pending.hasNextPage && (
          <Button disabled={pending.isFetching} onClick={() => void pending.fetchNextPage()}>
            {interfaceCopy('加载更多')}
          </Button>
        )}
        {(!tasks || tasks.empty) && pendingEmpty && (
          <div className="home-empty home-attention-empty">
            <p>{interfaceCopy('暂时没有需要你处理的事项')}</p>
          </div>
        )}
      </div>
      {(!!activeAgents.length || running.isError) && (
        <section className="home-running-preview" aria-label={interfaceCopy('运行任务')}>
          <h2>{interfaceCopy('正在运行')}</h2>
          <div className="home-execution-status">
            {error(running, '执行状态读取失败')}
            {!running.isError && (
              <span>{interfaceCopy('{{count}} 项任务正在运行', { count: taskCount })}</span>
            )}
            {running.data && (
              <time dateTime={running.data.observedAt}>
                {interfaceCopy('更新于 {{time}}', {
                  time: formatFullDateTime(running.data.observedAt)
                })}
              </time>
            )}
            <Button
              ref={recordsTrigger}
              color="primary"
              onClick={() => setRecordsOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={recordsOpen}
            >
              {interfaceCopy('查看任务')}
              <ChevronRight size={15} aria-hidden />
            </Button>
          </div>
          {!!activeAgents.length && (
            <HomeRunningAgents agents={activeAgents} inline maxSessions={3} />
          )}
        </section>
      )}
    </section>
  );
  if (tasks?.open)
    return tasks.page(
      <>
        {error(pending, '待处理事项加载失败')}
        {!!pendingRows.length && (
          <ul className="home-list home-pending-list">
            {pendingRows.map((todo) => (
              <li key={todo.sessionId + ':' + todo.itemId}>
                <HomeAttentionCard todo={todo} onChanged={refreshAttention} />
              </li>
            ))}
          </ul>
        )}
        {!accessDenied && incomplete && !pending.isError && (
          <LoadFailure
            title={interfaceCopy('部分待处理事项未能加载')}
            onRetry={pending.refetch}
            isFetching={pending.isFetching}
          />
        )}

        {pending.hasNextPage && (
          <Button disabled={pending.isFetching} onClick={() => void pending.fetchNextPage()}>
            {interfaceCopy('加载更多')}
          </Button>
        )}
      </>,
      pendingEmpty
    );
  return (
    <>
      <header className="home-focus-bar">
        <h1>{interfaceCopy('首页')}</h1>
        <time dateTime={today}>
          {now.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })}
          {' · '}
          {now.toLocaleDateString(interfaceLocale(), { weekday: 'short' })}
        </time>
      </header>
      <div className="home-dashboard-columns">
        {compact ? (
          <>
            {attention}
            {sections}
          </>
        ) : (
          <>
            {sections}
            {attention}
          </>
        )}
      </div>
      <Drawer
        title={interfaceCopy('运行中')}
        open={recordsOpen}
        overlaySize="standard"
        onClose={() => setRecordsOpen(false)}
        afterOpenChange={(open) => {
          if (!open) recordsTrigger.current?.focus();
        }}
      >
        <HomeRunningAgentScope originalApps={running.data?.originalApps ?? []} />
        {running.data && (
          <time className="home-running-observed" dateTime={running.data.observedAt}>
            {interfaceCopy('更新于 {{time}}', {
              time: formatFullDateTime(running.data.observedAt)
            })}
          </time>
        )}
        {error(running, '执行状态读取失败')}
        {!running.isError && <HomeRunningAgents agents={activeAgents} inline />}
      </Drawer>
    </>
  );
}
