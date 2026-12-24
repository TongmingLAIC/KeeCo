import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronRight,
  History,
  RefreshCw,
  ScrollText,
  TriangleAlert
} from 'lucide-react';
import {
  ListItemButton,
  Button,
  ContentState,
  Input,
  Modal,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { DataTable, type DataTableProps } from '@keeco/components';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ApiError, auditApi, type AuditEntry } from '@keeco/shared/api';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { formatFullDateTime } from '@keeco/shared/domain';
import { PlatformReportSummary } from './PlatformReportSummary';
import { AuditDetailDrawer } from './AuditDetailDrawer';
import { platformAuditTitle } from './platformAuditDisplay';
import './IdentityAuditPage.css';

const PAGE_SIZE = 50;
const MAX_OFFSET = 100000;
const FILTER_DEBOUNCE_MS = 400;
const filterKeys = {
  action: 'auditAction',
  tenantId: 'auditTenantId',
  id: 'auditId',
  resourceType: 'auditResourceType',
  resourceId: 'auditResourceId'
} as const;
type Filters = Partial<Record<keyof typeof filterKeys, string>>;
type Failure = 'unauthorized' | 'forbidden' | 'invalid' | 'unavailable';
type HeldPage = { filtersKey: string; offset: number; rows: AuditEntry[]; hasMore: boolean };

function sameFilters(left: Filters, right: Filters) {
  return (Object.keys(filterKeys) as (keyof Filters)[]).every(
    (key) => (left[key]?.trim() ?? '') === (right[key]?.trim() ?? '')
  );
}

function auditQuery(source: URLSearchParams) {
  const query = new URLSearchParams();
  for (const key of [...Object.values(filterKeys), 'auditOffset']) {
    const value = source.get(key);
    if (value !== null) query.set(key, value);
  }
  return query;
}

function auditId(value: string | undefined, fallback = '未记录') {
  const exact = value?.trim();
  if (!exact) return fallback;
  const short = exact.length > 18 ? `${exact.slice(0, 8)}…${exact.slice(-4)}` : exact;
  return <span title={exact}>{short}</span>;
}

function utcOffsetLabel(date = new Date()) {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const absolute = Math.abs(minutes);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `UTC${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

function auditRow(id: string) {
  return `[data-audit-row="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

function failureOf(error: unknown): Failure | undefined {
  if (!error) return;
  if (error instanceof ApiError) {
    if (error.status === 401) return 'unauthorized';
    if (error.status === 403) return 'forbidden';
    if (error.status === 400) return 'invalid';
  }
  return 'unavailable';
}

const fields = [
  ['action', '动作代码', '输入完整动作代码', 160],
  ['tenantId', '企业 ID', '输入完整企业 ID', 128],
  ['id', '记录 ID', '输入完整记录 ID', 128],
  ['resourceType', '对象类型', '如 user 或 tenant', 160],
  ['resourceId', '对象 ID', '输入完整对象 ID', 256]
] as const;

function relatedAudit(filters: Filters, rows: AuditEntry[], complete: boolean, timezone: string) {
  const { resourceType, resourceId, tenantId, action } = filters;
  const id = resourceId || tenantId;
  const isTenant = resourceId ? resourceType === 'tenant' : Boolean(tenantId);
  const name = isTenant && rows.find((row) => row.tenantId === id && row.tenantName)?.tenantName;
  const facts: [string, ReactNode][] = [];
  if (id) facts.push(['筛选范围', resourceId ? '关联对象' : '所属企业']);
  for (const [key, label] of fields) {
    const value = filters[key];
    if (!value) continue;
    if (name && resourceId && key === 'resourceType') continue;
    if (name && key === (resourceId ? 'resourceId' : 'tenantId'))
      facts.push(['关联对象', <span title={value}>{name}</span>]);
    else facts.push([label, value]);
  }
  if (action && complete) facts.push(['匹配记录', rows.length + ' 条']);
  facts.push(['时区', timezone]);
  return {
    title: name || id || platformAuditTitle(action ?? ''),
    subtitle: resourceId
      ? '按对象类型和对象标识查询'
      : tenantId
        ? '按所属企业查询'
        : '筛选动作 · ' + action,
    facts
  };
}

function AuditFilters({
  filters,
  invalid,
  related,
  onApply,
  onFilter
}: {
  filters: Filters;
  invalid: boolean;
  related: boolean;
  onApply: (filters: Filters) => void;
  onFilter: (filters: Filters) => void;
}) {
  const [action, setAction] = useState(filters.action ?? '');
  const [draft, setDraft] = useState<Filters>();
  const applied = useRef(filters);
  useEffect(() => {
    if (sameFilters(filters, applied.current)) return;
    applied.current = filters;
    setAction(filters.action ?? '');
    setDraft(undefined);
  }, [filters]);
  const submit = (next: Filters) => {
    applied.current = next;
    setAction(next.action ?? '');
    setDraft(undefined);
    if (draft && (next.action?.trim() || next.tenantId?.trim() || next.resourceId?.trim()))
      onFilter(next);
    else onApply(next);
  };
  useEffect(() => {
    if (draft || action.trim() === (applied.current.action?.trim() ?? '')) return;
    const timer = window.setTimeout(() => submit({ ...filters, action }), FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [action, draft, filters]);
  const open = () => setDraft({ ...filters, action });
  const summary = fields
    .slice(1)
    .flatMap(([key, label]) => (filters[key] ? [label + '：' + filters[key]] : []))
    .join(' · ');
  return (
    <>
      {related ? (
        <Button type="text" onClick={open}>
          更多筛选
          <ChevronRight size={16} aria-hidden />
        </Button>
      ) : (
        <div className="identity-audit-filters">
          <div className="identity-audit-toolbar">
            {Object.values(filters).some(Boolean) && (
              <Button type="link" onClick={() => submit({})}>
                清除筛选
              </Button>
            )}
            <Button color="primary" variant="filled" onClick={open}>
              更多筛选
            </Button>
            <UnifiedSearchInput
              className="identity-audit-action-query"
              presentation="navigation"
              aria-label="按动作代码筛选"
              placeholder="按动作代码筛选"
              allowClear
              maxLength={160}
              showSearchButton={false}
              value={action}
              onChange={setAction}
              onPressEnter={() => submit({ ...filters, action })}
            />
          </div>
          {summary && <span className="identity-audit-summary">{summary}</span>}
        </div>
      )}
      {invalid && (
        <StatusNotice as="p" tone="error" role="alert">
          查询条件无效，请检查后修改。
        </StatusNotice>
      )}
      {draft && (
        <Modal
          open
          centered
          overlaySize="prompt"
          destroyOnHidden
          title={
            <div className="platform-detail-heading">
              <ScrollText size={20} aria-hidden />
              <strong>筛选审计记录</strong>
            </div>
          }
          onCancel={() => setDraft(undefined)}
          cancelText="取消"
          cancelButtonProps={{ color: 'primary', variant: 'filled' }}
          okText="筛选"
          onOk={() => submit(draft)}
        >
          <div className="identity-audit-extra">
            <p>输入完整标识，留空的条件不参与筛选。</p>
            {fields.map(([key, label, placeholder, maxLength]) => (
              <label key={key}>
                {label}
                <Input
                  allowClear
                  maxLength={maxLength}
                  placeholder={placeholder}
                  value={draft[key] ?? ''}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                  onPressEnter={(event) => {
                    if (!event.nativeEvent.isComposing) submit(draft);
                  }}
                />
              </label>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
export default function IdentityAuditPage() {
  const [search, setSearch] = useSearchParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const challenge = useAuthChallenge();
  const [selected, setSelected] = useState<string>();
  const [held, setHeld] = useState<HeldPage>();
  const askedLogin = useRef(false);
  const pendingFocus = useRef('');
  const offsetText = search.get('auditOffset');
  const parsedOffset = Number(offsetText ?? 0);
  const offsetInvalid =
    offsetText !== null &&
    (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > MAX_OFFSET);
  const offset = offsetInvalid ? 0 : parsedOffset;
  const filters: Filters = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(filterKeys)
          .map(([key, param]) => [key, search.get(param)?.trim()])
          .filter(([, value]) => Boolean(value))
      ),
    [search]
  );
  const filtersKey = JSON.stringify(filters);
  const params = { limit: PAGE_SIZE, offset, ...filters };
  const query = useQuery({
    queryKey: ['audit', 'center', search.get('tid'), params],
    enabled: !offsetInvalid,
    queryFn: () => auditApi.center(params)
  });
  const failure = offsetInvalid ? 'invalid' : failureOf(query.error);
  const committed = held?.filtersKey === filtersKey ? held : undefined;
  const blocking = failure === 'unauthorized' || failure === 'forbidden' || failure === 'invalid';
  const showCommitted = Boolean(
    committed && !blocking && !query.isSuccess && (committed.offset !== offset || failure)
  );
  const rows = query.isSuccess ? (query.data?.data ?? []) : showCommitted ? committed!.rows : [];
  const shownOffset = query.isSuccess ? offset : showCommitted ? committed!.offset : offset;
  const shownHasMore = query.isSuccess
    ? Boolean(query.data?.hasMore)
    : showCommitted
      ? committed!.hasMore
      : false;
  const pageFailed = Boolean(
    showCommitted && failure === 'unavailable' && committed!.offset !== offset
  );
  const refreshFailed = Boolean(
    showCommitted && failure === 'unavailable' && committed!.offset === offset
  );
  const entry = rows.find((row) => row.id === selected);
  const missing = Boolean(selected && query.isSuccess && !query.isFetching && !entry);
  const filtered = Object.keys(filters).length > 0;
  const timezone = utcOffsetLabel();
  const refetch = query.refetch;

  useEffect(() => {
    if (!query.isSuccess || !query.data) return;
    setHeld({
      filtersKey,
      offset,
      rows: query.data.data,
      hasMore: Boolean(query.data.hasMore)
    });
  }, [filtersKey, offset, query.data, query.isSuccess]);

  // A link to one record (auditId) opens it once the filtered page has loaded.
  const openedFromLink = useRef('');
  useEffect(() => {
    const id = filters.id;
    if (!id || openedFromLink.current === id || !query.isSuccess || query.isFetching) return;
    openedFromLink.current = id;
    if (query.data?.data.some((row) => row.id === id)) setSelected(id);
  }, [filters.id, query.data, query.isFetching, query.isSuccess]);

  useEffect(() => {
    if (challenge.loginOpen) askedLogin.current = true;
    if (!challenge.loginOpen && askedLogin.current && failure === 'unauthorized') {
      askedLogin.current = false;
      void refetch();
    }
  }, [challenge.loginOpen, failure, refetch]);

  useEffect(() => {
    const id = pendingFocus.current;
    if (!id || !query.isSuccess || query.isFetching) return;
    pendingFocus.current = '';
    const node = document.querySelector<HTMLElement>(auditRow(id));
    if (node) node.focus();
  }, [query.isFetching, query.isSuccess, rows]);

  const changePage = (next: number) => {
    const copy = new URLSearchParams(search);
    if (next) copy.set('auditOffset', String(next));
    else copy.delete('auditOffset');
    setSelected(undefined);
    setSearch(copy);
  };
  const apply = (next: Filters, extra?: { origin?: string; focus?: string }) => {
    const copy = new URLSearchParams(search);
    for (const [key, param] of Object.entries(filterKeys)) {
      const value = next[key as keyof Filters]?.trim();
      if (value) copy.set(param, value);
      else copy.delete(param);
    }
    copy.delete('auditOffset');
    copy.delete('login');
    if (extra?.origin !== undefined) copy.set('auditOrigin', extra.origin);
    else copy.delete('auditOrigin');
    if (extra?.focus) copy.set('auditReturnFocus', extra.focus);
    else copy.delete('auditReturnFocus');
    setSelected(undefined);
    setSearch(copy);
  };
  const openRow = (id: string) => setSelected(id);
  const closeDetail = () => {
    const id = selected;
    setSelected(undefined);
    if (!id) return;
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(auditRow(id))?.focus();
    });
  };
  const restoreOrigin = () => {
    pendingFocus.current = search.get('auditReturnFocus') ?? '';
    const origin = auditQuery(new URLSearchParams(search.get('auditOrigin') ?? ''));
    for (const [key, value] of search) if (!key.startsWith('audit')) origin.set(key, value);
    setSelected(undefined);
    setSearch(origin);
  };
  const nextOffset = shownOffset + PAGE_SIZE;
  const nextExceeds = nextOffset > MAX_OFFSET;
  const busy = query.isFetching;
  const showTable = !blocking && (query.isSuccess || showCommitted || query.isLoading || busy);
  const showEmpty = query.isSuccess && !busy && rows.length === 0;
  const requestedPage = Math.floor(offset / PAGE_SIZE) + 1;
  const shownPage = Math.floor(shownOffset / PAGE_SIZE) + 1;

  const paged = shownOffset > 0 || shownHasMore;
  const related =
    search.has('auditOrigin') &&
    !blocking &&
    (filters.resourceId || filters.tenantId || filters.action)
      ? relatedAudit(filters, rows, !paged && (query.isSuccess || showCommitted), timezone)
      : undefined;
  const drillDown = (next: Filters) => {
    const origin = auditQuery(new URLSearchParams(search.get('auditOrigin') ?? search));
    apply(next, { origin: origin.toString(), focus: search.get('auditReturnFocus') ?? entry?.id });
  };
  const filterControls = (
    <AuditFilters
      filters={filters}
      invalid={failure === 'invalid'}
      related={Boolean(related)}
      onApply={apply}
      onFilter={drillDown}
    />
  );
  type Column = NonNullable<DataTableProps<AuditEntry>['columns']>[number];
  const actionColumn: Column = {
    title: '动作',
    width: related ? '25%' : '27.3%',
    render: (_, row) => (
      <ListItemButton
        variant="cell"
        className="identity-audit-action"
        data-audit-row={row.id}
        title={row.action}
        aria-label={platformAuditTitle(row.action) + ' · ' + row.action}
        onClick={() => openRow(row.id)}
      >
        {!related && <History size={18} aria-hidden />}
        {platformAuditTitle(row.action)}
      </ListItemButton>
    )
  };
  const dateColumn: Column = {
    title: '时间',
    width: related ? '25%' : '18.75%',
    render: (_, row) => (
      <time title={formatFullDateTime(row.createdAt) + ' · ' + timezone} dateTime={row.createdAt}>
        {new Date(row.createdAt).toLocaleDateString(undefined, {
          month: 'long',
          day: 'numeric'
        })}
      </time>
    )
  };
  const unauthorized = failure === 'unauthorized';
  return (
    <ProPageContainer surface="admin">
      <div
        className={
          related ? 'identity-audit-page platform-related platform-report' : 'identity-audit-page'
        }
      >
        <PagePanel
          flush
          title={
            unauthorized ? undefined : related ? (
              <span className="platform-detail-heading">
                <ScrollText size={23} aria-hidden />
                <span>
                  <strong>{related.title}</strong>
                  <small>{related.subtitle}</small>
                </span>
              </span>
            ) : (
              '身份与授权记录'
            )
          }
          extra={
            !related &&
            !unauthorized && (
              <>
                <Button
                  type="text"
                  aria-label="刷新审计记录"
                  title="刷新"
                  icon={<RefreshCw size={16} aria-hidden />}
                  loading={busy && offset === 0}
                  onClick={() => (offset ? changePage(0) : void query.refetch())}
                />
                {filterControls}
              </>
            )
          }
          className={unauthorized ? 'identity-audit platform-report-result' : 'identity-audit'}
          aria-busy={busy || undefined}
        >
          {pageFailed && (
            <StatusNotice as="div" tone="error" className="identity-audit-page-error" role="alert">
              <p>
                第 {requestedPage} 页加载失败，仍显示第 {shownPage} 页记录。
              </p>
              <Button variant="outlined" loading={busy} onClick={() => void query.refetch()}>
                重试下一页
              </Button>
            </StatusNotice>
          )}
          {refreshFailed && (
            <StatusNotice as="div" tone="error" className="identity-audit-page-error" role="alert">
              <p>审计记录加载失败</p>
              <p>暂时无法获取记录，请稍后重试。</p>
              <Button variant="outlined" loading={busy} onClick={() => void query.refetch()}>
                重试
              </Button>
            </StatusNotice>
          )}
          {failure === 'forbidden' ? (
            <ContentState
              tone="error"
              title="无权查看"
              description="你没有查看平台审计的权限。企业审计权限不能替代平台权限。"
              actions={
                <Button
                  variant="outlined"
                  onClick={() => navigate(pathname.replace(/\/audit\/?$/, '') || '/')}
                >
                  返回首页
                </Button>
              }
            />
          ) : failure === 'unauthorized' ? (
            <ContentState
              layout="fill"
              tone="warning"
              icon={<TriangleAlert size={32} aria-hidden />}
              title="登录状态已过期"
              description="重新登录并验证权限后，将恢复原来的审计查询。"
              actions={
                <>
                  <Button
                    color="primary"
                    variant="filled"
                    onClick={() => navigate(pathname.replace(/\/audit\/?$/, '') || '/')}
                  >
                    返回首页
                  </Button>
                  <Button
                    type="primary"
                    onClick={() => {
                      askedLogin.current = true;
                      challenge.requestLogin('manual');
                    }}
                  >
                    重新登录
                  </Button>
                </>
              }
            />
          ) : failure === 'unavailable' && !showCommitted ? (
            <ContentState
              tone="error"
              title="审计记录加载失败"
              description="暂时无法获取记录，请稍后重试。"
              actions={
                <Button variant="outlined" loading={busy} onClick={() => void query.refetch()}>
                  重试
                </Button>
              }
            />
          ) : showEmpty ? (
            <ContentState
              title={filtered ? '没有匹配当前条件的记录。' : '暂无身份与授权记录。'}
              actions={
                filtered ? (
                  <Button variant="outlined" onClick={() => apply({})}>
                    清除筛选
                  </Button>
                ) : undefined
              }
            />
          ) : (
            showTable && (
              <DataTable<AuditEntry>
                key={related ? 'related' : 'list'}
                rowKey="id"
                dataSource={rows}
                loading={busy}
                pagination={false}
                zebra={false}
                scroll={{ x: related ? 600 : 760 }}
                locale={{ emptyText: ' ' }}
                rowClassName={() => 'identity-audit-row'}
                onRow={(row) => ({ onClick: () => openRow(row.id) })}
                columns={[
                  ...(related ? [dateColumn, actionColumn] : [actionColumn, dateColumn]),
                  {
                    title: '企业',
                    width: related ? undefined : '18.25%',
                    render: (_, row) =>
                      row.tenantName ? (
                        <span title={row.tenantId}>{row.tenantName}</span>
                      ) : (
                        auditId(row.tenantId, '未关联企业')
                      )
                  },
                  {
                    title: '操作主体',
                    render: (_, row) =>
                      row.actorEmail ? (
                        <span title={row.actorId}>{row.actorEmail}</span>
                      ) : (
                        auditId(row.actorId)
                      )
                  },
                  ...(related
                    ? []
                    : [
                        {
                          title: <span>操作</span>,
                          width: '19%',
                          render: (_: unknown, row: AuditEntry) => (
                            <Button type="link" onClick={() => openRow(row.id)}>
                              查看详情
                            </Button>
                          )
                        }
                      ])
                ]}
              />
            )
          )}
          {!blocking && (!related || paged) && (query.isSuccess || showCommitted) && (
            <div className="platform-table-footer">
              <span>
                {shownOffset || shownHasMore ? '第 ' + shownPage + ' 页 · ' : ''}当前显示{' '}
                {rows.length} 条记录
              </span>
              {paged && (
                <div className="identity-audit-paging-actions">
                  {shownHasMore && nextExceeds && <span>已到查询范围上限，请缩小查询条件。</span>}
                  <Button
                    type="link"
                    disabled={shownOffset === 0 || busy}
                    onClick={() => changePage(Math.max(0, shownOffset - PAGE_SIZE))}
                  >
                    上一页
                  </Button>
                  <Button
                    type="link"
                    disabled={!shownHasMore || nextExceeds || busy || pageFailed}
                    onClick={() => changePage(nextOffset)}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </div>
          )}
          {related && (
            <div className="identity-audit-return">
              <Button
                presentation="inline-inherit"
                type="text"
                icon={<ArrowLeft size={16} aria-hidden />}
                onClick={restoreOrigin}
              >
                返回
              </Button>
              <Button type="primary" onClick={restoreOrigin}>
                返回原查询
              </Button>
            </div>
          )}
        </PagePanel>
        {related && <PlatformReportSummary facts={related.facts} actions={filterControls} />}
      </div>
      <AuditDetailDrawer
        entry={entry}
        missing={missing}
        timezone={timezone}
        onClose={closeDetail}
        onAction={(action) => drillDown({ action })}
        onTenant={(tenantId) => drillDown({ tenantId })}
        onObject={(resourceType, resourceId) => drillDown({ resourceType, resourceId })}
      />
    </ProPageContainer>
  );
}
