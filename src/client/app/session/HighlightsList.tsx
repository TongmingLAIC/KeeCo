import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { SaveButton } from '@keeco/components/basic/Controls';
import type { HighlightView } from '@keeco/contracts';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Dropdown, Input, Modal, Select, Tag, Tabs } from '@keeco/components/basic';
import { MoreHorizontal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';
import { useNavigate } from 'react-router-dom';
import {
  configureHighlightsDiscovery,
  dismissHighlight,
  editHighlight,
  getHighlightsDiscoveryStatus,
  listPersonalHighlights,
  listProjectHighlights,
  listSessionHighlights,
  restoreHighlight,
  retryHighlightsDiscovery,
  setHighlightFeatured,
  setHighlightHidden,
  setHighlightPinned,
  type HighlightListOptions
} from '../../shared/api/highlights';
import {
  HIGHLIGHTS_CHANGED_EVENT,
  highlightTypeLabels,
  notifyHighlightsChanged
} from './highlightsShared';
import { sessionProjects } from '../plugins/sessionProjects';
import './SessionHighlightsCard.css';

type Scope = { kind: 'personal' } | { kind: 'session' | 'project'; id: string };
export function highlightSourcePath(view: HighlightView): string | null {
  if (!view.source.available) return null;
  if (view.source.kind === 'memory_record')
    return view.source.memoryScope?.kind === 'project'
      ? `/session?project=${view.source.memoryScope.id}&tab=memory`
      : '/memory';
  if (!view.source.sessionId) return null;
  const params = new URLSearchParams();
  if (view.source.kind === 'session_item')
    params.set('highlightItem', view.source.locator?.itemId ?? view.source.id);
  if (view.source.kind === 'artifact_version') {
    params.set('highlightResource', String(view.source.locator?.resourceId ?? ''));
    params.set('highlightVersion', String(view.source.locator?.versionRef ?? ''));
  }
  return `/session/${view.source.sessionId}?${params}`;
}

export function HighlightsList({
  scope,
  origin: fixedOrigin,
  onOpenSource
}: {
  scope: Scope;
  origin?: 'all' | 'mine' | 'system';
  onOpenSource?: (view: HighlightView) => void;
}) {
  const phone = useFileReadOnlyPresentation();
  const readOnly = phone && scope.kind === 'personal';
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const navigate = useNavigate(),
    client = useQueryClient();
  const [origin, setOrigin] = useState<'all' | 'mine' | 'system'>('all');
  const [search, setSearch] = useState(''),
    [query, setQuery] = useState('');
  const [projectFilter, setProjectFilter] = useState<string>();
  const projects = useQuery({
    queryKey: ['projects'],
    queryFn: sessionProjects?.listProjects,
    enabled: !!sessionProjects && scope.kind === 'personal'
  });
  const [visibility, setVisibility] = useState<'visible' | 'hidden' | 'cancelled'>('visible');
  const [selected, setSelected] = useState<HighlightView | null>(null),
    [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(''),
    [note, setNote] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const options: HighlightListOptions = {
    origin: fixedOrigin ?? origin,
    q: query,
    ...(scope.kind === 'personal' && projectFilter ? { projectId: projectFilter } : {}),
    hidden: visibility === 'cancelled' ? 'all' : visibility === 'hidden' ? 'hidden' : 'visible',
    status: visibility === 'cancelled' ? 'dismissed' : 'active',
    limit: 30
  };
  const list = useInfiniteQuery({
    queryKey: ['highlights', scope, options],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const opts = { ...options, ...(pageParam ? { cursor: pageParam } : {}) };
      return scope.kind === 'personal'
        ? listPersonalHighlights(opts)
        : scope.kind === 'session'
          ? listSessionHighlights(scope.id, opts)
          : listProjectHighlights(scope.id, opts);
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: 20_000
  });
  const sessionId = scope.kind === 'session' ? scope.id : undefined;
  const discovery = useQuery({
    queryKey: ['highlights-discovery', sessionId],
    queryFn: () => getHighlightsDiscoveryStatus(sessionId),
    enabled: !!sessionId,
    refetchInterval: 20_000
  });
  useEffect(() => {
    const changed = () => {
      void client.invalidateQueries({ queryKey: ['highlights'] });
      void client.invalidateQueries({ queryKey: ['highlights-discovery'] });
    };
    window.addEventListener(HIGHLIGHTS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(HIGHLIGHTS_CHANGED_EVENT, changed);
  }, [client]);
  const rows = Array.from(
    new Map((list.data?.pages.flatMap((p) => p.highlights) ?? []).map((v) => [v.id, v])).values()
  ).filter((v) => visibility !== 'cancelled' || v.status === 'dismissed');
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      notifyHighlightsChanged();
      setSelected(null);
      setEditing(false);
    } catch {
      setError('操作未完成，可能权限或内容已变化，请刷新后重试。');
    } finally {
      setBusy(false);
    }
  };
  const source = (view: HighlightView) => {
    setSelected(null);
    if (onOpenSource) onOpenSource(view);
    else {
      const path = highlightSourcePath(view);
      if (path) navigate(path);
    }
  };
  const stream = discovery.data?.discovery;
  const projectFiltered =
    origin !== 'all' || !!search.trim() || !!query || visibility !== 'visible';
  const projectEmpty = scope.kind === 'project' && !list.isPending && !list.isError && !rows.length;
  function clearFilters() {
    setOrigin('all');
    setSearch('');
    setQuery('');
    setVisibility('visible');
  }
  return (
    <div className="highlights-list">
      <div className="sess-hl-filters">
        {scope.kind === 'personal' && (
          <Select
            variant="filled"
            classNames={{ popup: { root: 'sess-hl-select-popup' } }}
            aria-label={interfaceCopy('按项目筛选')}
            placeholder={interfaceCopy('全部项目')}
            allowClear
            value={projectFilter}
            onChange={setProjectFilter}
            options={projects.data?.projects.map((p) => ({ value: p.id, label: p.name })) ?? []}
          />
        )}
        {!fixedOrigin && (
          <div className="tm-option-tags" role="group" aria-label={interfaceCopy('收藏夹来源筛选')}>
            {(
              [
                ['all', '全部'],
                ['mine', '我标记的'],
                ['system', '系统发现']
              ] as const
            ).map(([key, label]) => (
              <ControlButton
                htmlType="button"
                aria-pressed={origin === key}
                className="sess-hl-tab"
                data-active={origin === key || undefined}
                onClick={() => setOrigin(key)}
                key={key}
              >
                {label}
              </ControlButton>
            ))}
          </div>
        )}
        <UnifiedSearchInput
          allowClear
          aria-label={interfaceCopy('搜索收藏夹')}
          placeholder={interfaceCopy('搜索收藏内容或原文')}
          value={search}
          onChange={(value) => setSearch(value)}
        />
        <div className="sess-hl-status-bar">
          <Tabs
            aria-label={interfaceCopy('收藏状态')}
            activeKey={visibility}
            onChange={(key) => setVisibility(key as typeof visibility)}
            items={[
              { key: 'visible', label: interfaceCopy('收藏') },
              { key: 'hidden', label: interfaceCopy('已隐藏') },
              { key: 'cancelled', label: interfaceCopy('已取消') }
            ]}
          />
          {list.isSuccess && (
            <span className="sess-hl-source">
              {list.data.pages[0]?.total ?? 0}
              {interfaceCopy(' 条')}
            </span>
          )}
        </div>
      </div>
      {sessionId && (
        <div className="sess-hl-discovery" aria-live="polite">
          <StatusNotice
            as="span"
            tone={
              !stream?.semantic
                ? 'warning'
                : stream.semantic?.status === 'failed'
                  ? 'error'
                  : stream.semantic?.status === 'disabled'
                    ? 'info'
                    : stream.semantic?.status === 'pending'
                      ? 'loading'
                      : 'success'
            }
          >
            {!stream?.semantic
              ? interfaceCopy('自动发现状态暂不可用')
              : stream.semantic?.status === 'failed'
                ? interfaceCopy('观点整理失败，记忆与授权仍独立记录')
                : stream.semantic?.status === 'disabled'
                  ? interfaceCopy('观点自动发现已暂停')
                  : stream.semantic?.status === 'pending'
                    ? interfaceCopy('正在等待整理新内容')
                    : interfaceCopy('已整理本会话的新内容')}
          </StatusNotice>
          {discovery.data?.canManage && stream?.semantic?.status === 'failed' && (
            <ControlButton
              className="sess-hl-link"
              disabled={busy}
              onClick={() => void run(() => retryHighlightsDiscovery(sessionId))}
            >
              {interfaceCopy('重试整理')}
            </ControlButton>
          )}
          {discovery.data?.canManage && (
            <ControlButton
              className="sess-hl-link"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  configureHighlightsDiscovery(sessionId, stream?.semantic?.status === 'disabled')
                )
              }
            >
              {stream?.semantic?.status === 'disabled'
                ? interfaceCopy('开启自动发现')
                : interfaceCopy('暂停自动发现')}
            </ControlButton>
          )}
        </div>
      )}
      {list.isPending && (
        <ContentState busy title={interfaceCopy('正在读取收藏夹…')} className="sess-hl-empty" />
      )}
      {list.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('收藏夹加载失败。')}
          <ControlButton className="sess-hl-link" onClick={() => void list.refetch()}>
            {interfaceCopy('重试')}
          </ControlButton>
        </StatusNotice>
      )}
      {projectEmpty ? (
        <ContentState
          layout="fill"
          title={
            projectFiltered ? interfaceCopy('暂无匹配的收藏') : interfaceCopy('还没有项目收藏')
          }
          actions={
            <ControlButton
              onClick={() =>
                projectFiltered
                  ? clearFilters()
                  : navigate(
                      `/session?project=${encodeURIComponent(scope.kind === 'project' ? scope.id : '')}&tab=sessions`
                    )
              }
            >
              {projectFiltered ? interfaceCopy('清除筛选') : interfaceCopy('前往项目会话')}
            </ControlButton>
          }
        />
      ) : (
        !list.isPending &&
        !list.isError &&
        !rows.length && (
          <StatusNotice
            as="p"
            tone={visibility === 'visible' ? 'neutral' : 'info'}
            className="sess-hl-empty"
          >
            {visibility === 'visible'
              ? interfaceCopy('暂无匹配的收藏')
              : visibility === 'hidden'
                ? interfaceCopy('没有被你隐藏的收藏。')
                : interfaceCopy('没有已取消的收藏。')}
          </StatusNotice>
        )
      )}
      {rows.map((view) => (
        <article className="sess-hl-row" data-type={view.type} key={view.id}>
          <ControlButton
            className="sess-hl-open"
            onClick={() => {
              setSelected(view);
              setEditing(false);
            }}
          >
            <span className="sess-hl-heading">
              <span className="sess-hl-title" title={view.title}>
                {view.title}
              </span>
              <time dateTime={view.createdAt}>
                {new Date(view.createdAt).toLocaleDateString(interfaceLocale(), {
                  month: 'numeric',
                  day: 'numeric'
                })}
              </time>
            </span>
            <span className="sess-hl-excerpt">
              {!view.source.available
                ? interfaceCopy('来源不可用，已清理衍生内容')
                : view.excerpt ||
                  view.reason ||
                  view.note ||
                  view.source.label ||
                  interfaceCopy('查看详情')}
            </span>
          </ControlButton>
          <footer>
            <div className="sess-hl-tags">
              <Tag variant="filled" color="purple">
                {highlightTypeLabels[view.type]}
              </Tag>
              <Tag variant="filled" title={view.actor.name ?? undefined}>
                {view.actor.kind === 'system'
                  ? interfaceCopy('系统发现')
                  : view.actor.isMe
                    ? interfaceCopy('我标记的')
                    : interfaceCopy('{{v0}}标记', { v0: view.actor.name ?? interfaceCopy('成员') })}
              </Tag>
              {view.status === 'dismissed' ? (
                <>
                  <Tag variant="filled">{interfaceCopy('已取消')}</Tag>
                  {view.dismissedAt && (
                    <time dateTime={view.dismissedAt}>
                      {interfaceCopy('取消于 {{time}}', {
                        time: new Date(view.dismissedAt).toLocaleString(interfaceLocale())
                      })}
                    </time>
                  )}
                </>
              ) : !view.source.available ? (
                <Tag variant="filled">{interfaceCopy('已失效')}</Tag>
              ) : view.occurrence?.confirmation === 'proposed' ? (
                <Tag variant="filled" color="orange">
                  {interfaceCopy('待确认')}
                </Tag>
              ) : view.currentStatus ? (
                <Tag variant="filled">{view.currentStatus}</Tag>
              ) : null}
              {/* The stored excerpt can outlive the source text it was taken
                  from; say so rather than presenting it as current wording. */}
              {view.source.available && view.excerptDrifted && (
                <Tag variant="filled" color="orange">
                  {interfaceCopy('原文已变化')}
                </Tag>
              )}
              {view.pinnedForMe && (
                <span title={interfaceCopy('已为我置顶')} aria-label={interfaceCopy('已为我置顶')}>
                  ↑
                </span>
              )}
              {view.featured && (
                <span title={interfaceCopy('项目精选')} aria-label={interfaceCopy('项目精选')}>
                  ★
                </span>
              )}
            </div>
            {!readOnly && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    {
                      key: 'pin',
                      label: view.pinnedForMe
                        ? interfaceCopy('取消置顶')
                        : interfaceCopy('为我置顶'),
                      onClick: () => void run(() => setHighlightPinned(view.id, !view.pinnedForMe))
                    },
                    {
                      key: 'hide',
                      label: view.hiddenForMe
                        ? interfaceCopy('恢复显示')
                        : interfaceCopy('仅对我隐藏'),
                      onClick: () => void run(() => setHighlightHidden(view.id, !view.hiddenForMe))
                    },
                    ...(view.canFeature
                      ? [
                          {
                            key: 'feature',
                            label: view.featured
                              ? interfaceCopy('取消项目精选')
                              : interfaceCopy('设为项目精选'),
                            onClick: () =>
                              void run(() => setHighlightFeatured(view.id, !view.featured))
                          }
                        ]
                      : []),
                    ...(view.canEdit
                      ? [
                          {
                            key: 'edit',
                            label: interfaceCopy('编辑标题与备注'),
                            onClick: () => {
                              setSelected(view);
                              setTitle(view.title);
                              setNote(view.note ?? '');
                              setEditing(true);
                            }
                          }
                        ]
                      : []),
                    ...(view.canDismiss
                      ? [
                          {
                            key: 'dismiss',
                            label:
                              view.status === 'dismissed'
                                ? interfaceCopy('恢复收藏')
                                : interfaceCopy('取消收藏'),
                            onClick: () =>
                              void run(() =>
                                view.status === 'dismissed'
                                  ? restoreHighlight(view.id)
                                  : dismissHighlight(view.id)
                              )
                          }
                        ]
                      : [])
                  ]
                }}
              >
                <ControlButton
                  className="sess-hl-more"
                  disabled={busy}
                  aria-label={interfaceCopy('收藏操作：{{v0}}', { v0: view.title })}
                >
                  <MoreHorizontal size={17} />
                </ControlButton>
              </Dropdown>
            )}
          </footer>
        </article>
      ))}
      {list.hasNextPage && (
        <ControlButton
          className="sess-hl-more-link"
          disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? interfaceCopy('正在加载…') : interfaceCopy('加载更多')}
        </ControlButton>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert" className="sess-hl-error">
          {error}
        </StatusNotice>
      )}
      <Modal
        open={!!selected}
        title={editing ? interfaceCopy('编辑收藏') : interfaceCopy('收藏详情')}
        onCancel={() => setSelected(null)}
        footer={null}
      >
        {selected &&
          (editing && !readOnly ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(() =>
                  editHighlight(selected.id, { expectedRevision: selected.revision, title, note })
                );
              }}
            >
              <label>
                {interfaceCopy('标题')}
                <Input
                  aria-label={interfaceCopy('收藏标题')}
                  value={title}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label>
                {interfaceCopy('备注')}
                <Input.TextArea
                  aria-label={interfaceCopy('收藏备注')}
                  value={note}
                  maxLength={2000}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <SaveButton variant="solid" disabled={busy || !title.trim()} htmlType="submit">
                {interfaceCopy('保存')}
              </SaveButton>
            </form>
          ) : (
            <div className="highlight-detail">
              <h3>{selected.title}</h3>
              {selected.excerpt && <blockquote>{selected.excerpt}</blockquote>}
              {selected.source.available && selected.excerptDrifted && (
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy('原文已变化，以上引用是收藏时的原文。')}
                </StatusNotice>
              )}
              {selected.reason && (
                <p>
                  {interfaceCopy('发现依据：')}
                  {selected.reason}
                </p>
              )}
              {selected.note && (
                <p>
                  {interfaceCopy('备注：')}
                  {selected.note}
                </p>
              )}
              {Boolean(selected.occurrence?.confirmation) && (
                <p>
                  {selected.occurrence?.confirmation === 'human_confirmed'
                    ? interfaceCopy('确认依据来自人类消息')
                    : interfaceCopy('系统提议，尚未由人类确认')}
                </p>
              )}
              {selected.type === 'authorization' && (
                <dl>
                  <dt>{interfaceCopy('当时的事件')}</dt>
                  <dd>
                    {(
                      {
                        approved: '已批准',
                        rejected: '已拒绝',
                        cancelled: '已撤销',
                        expired: '已到期'
                      } as Record<string, string>
                    )[String(selected.occurrence?.status ?? 'approved')] ??
                      interfaceCopy('状态变化')}
                  </dd>
                  <dt>{interfaceCopy('工具')}</dt>
                  <dd>{String(selected.occurrence?.tool ?? '—')}</dd>
                  <dt>{interfaceCopy('发生时间')}</dt>
                  <dd>{String(selected.occurrence?.at ?? selected.createdAt)}</dd>
                  <dt>{interfaceCopy('有效期至')}</dt>
                  <dd>{String(selected.occurrence?.expiresAt ?? '—')}</dd>
                  <dt>{interfaceCopy('当前状态')}</dt>
                  <dd>{selected.currentStatus}</dd>
                </dl>
              )}
              {selected.type === 'memory_change' && (
                <p>
                  {interfaceCopy('记忆版本：')}
                  {String(selected.occurrence?.revision ?? '—')}
                </p>
              )}
              {selected.evidence && selected.evidence.length > 1 && (
                <Disclosure>
                  <Disclosure.Summary>
                    {interfaceCopy('查看观点形成依据（')}
                    {selected.evidence.length}
                    {interfaceCopy(' 条）')}
                  </Disclosure.Summary>
                  {selected.evidence.map((e) => (
                    <div key={e.itemId}>
                      <p>
                        {e.role === 'user_message' ? interfaceCopy('用户') : interfaceCopy('助手')}
                        ：{e.text}
                      </p>
                      <ControlButton
                        className="sess-hl-link"
                        onClick={() =>
                          source({
                            ...selected,
                            source: {
                              ...selected.source,
                              kind: 'session_item',
                              id: e.itemId,
                              locator: { itemId: e.itemId }
                            }
                          })
                        }
                      >
                        {interfaceCopy('定位这条依据')}
                      </ControlButton>
                    </div>
                  ))}
                </Disclosure>
              )}
              <p>
                {interfaceCopy('来源：')}
                {selected.source.label} ·{' '}
                {new Date(selected.createdAt).toLocaleString(interfaceLocale())}
                {selected.updatedAt !== selected.createdAt && (
                  <>
                    {' · '}
                    <time dateTime={selected.updatedAt}>
                      {interfaceCopy('更新于 {{time}}', {
                        time: new Date(selected.updatedAt).toLocaleString(interfaceLocale())
                      })}
                    </time>
                  </>
                )}
              </p>
              {selected.source.available && (
                <ControlButton className="sess-hl-link" onClick={() => source(selected)}>
                  {selected.type === 'authorization'
                    ? interfaceCopy('查看所在会话')
                    : interfaceCopy('打开来源')}
                </ControlButton>
              )}
              {!selected.source.available && (
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy('来源已不可用。')}
                </StatusNotice>
              )}
            </div>
          ))}
      </Modal>
    </div>
  );
}
