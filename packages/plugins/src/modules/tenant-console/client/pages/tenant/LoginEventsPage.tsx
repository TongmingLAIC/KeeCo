import { RecordOverlayTitle } from './RecordOverlayTitle';
import {
  Button,
  ContentState,
  DatePicker,
  Drawer,
  Pagination,
  Select,
  Skeleton,
  Tag,
  IconButton,
  NameAvatar,
  Popover,
  ListItemButton
} from '@keeco/components/basic';
import { TenantListToolbar } from './TenantListToolbar';
import { useDebouncedParam } from './agents/monitorControls';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ProPageContainer } from '@keeco/components/advanced';
import { useRemoteTableState } from '@keeco/components';
import { ChevronRight, LogIn, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import dayjs, { type Dayjs } from 'dayjs';
import { useMemo, useState } from 'react';
import type {
  LoginEventDTO,
  LoginEventQuery,
  LoginEventResult,
  LoginMethod,
  LoginSurface
} from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useLoginEventsTable } from '@keeco/shared/hooks';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import './OrgAccessList.css';
import './LoginEventsPage.css';

const filterKeys = [
  'logins_q',
  'logins_method',
  'logins_result',
  'logins_surface',
  'logins_from',
  'logins_to'
] as const;

const rangePresets: Array<{ label: string; value: () => [Dayjs, Dayjs] }> = [
  { label: '最近 24 小时', value: () => [dayjs().subtract(24, 'hour'), dayjs()] },
  { label: '最近 7 天', value: () => [dayjs().subtract(7, 'day').startOf('day'), dayjs()] },
  { label: '最近 30 天', value: () => [dayjs().subtract(30, 'day').startOf('day'), dayjs()] }
];

function optionValue<T extends string>(value: string | null, labels: Record<T, string>) {
  return value && value in labels ? (value as T) : undefined;
}

function validTime(value: string | null) {
  return value && dayjs(value).isValid() ? value : undefined;
}

export default function LoginEventsPage() {
  const narrow = useMobileForm();
  const [routeParams, setRouteParams] = useSearchParams();
  const memberId = routeParams.get('logins_member') || undefined;
  const memberLabel = routeParams.get('logins_member_label') || memberId;
  const method = optionValue<LoginMethod>(routeParams.get('logins_method'), loginMethodLabel);
  const result = optionValue<LoginEventResult>(routeParams.get('logins_result'), resultLabel);
  const surface = optionValue<LoginSurface>(routeParams.get('logins_surface'), filterSurfaceLabel);
  const from = validTime(routeParams.get('logins_from'));
  const to = validTime(routeParams.get('logins_to'));
  const [selectedEvent, setSelectedEvent] = useState<LoginEventDTO>();
  const [tableState] = useRemoteTableState({ prefix: 'logins', defaultPageSize: 20 });
  const search = tableState.search ?? '';
  const params = useMemo<LoginEventQuery>(
    () => ({ ...tableState, userId: memberId, method, result, surface, from, to }),
    [from, memberId, method, result, surface, tableState, to]
  );
  const query = useLoginEventsTable(params);
  const events = query.error ? [] : (query.data?.data ?? []);
  const total = query.data?.pagination?.total ?? events.length;
  const filtered = Boolean(search || method || result || surface || from || to);

  const update = (values: Record<string, string | undefined>, resetPage = true) =>
    setRouteParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        if (resetPage) next.delete('logins_page');
        return next;
      },
      { replace: true }
    );
  const [searchDraft, setSearchDraft] = useDebouncedParam(search, (next) => {
    if (next.trim() !== search) update({ logins_q: next.trim() });
  });
  const clearFilters = () => {
    setSearchDraft('');
    update(Object.fromEntries(filterKeys.map((key) => [key, undefined])));
  };
  const showAllMembers = () => update({ logins_member: undefined, logins_member_label: undefined });

  const filterCount = [method, surface, from || to].filter(Boolean).length;
  const secondaryFilters = (
    <div className="login-events-filters">
      <Select
        aria-label="登录方式"
        value={method ?? 'all'}
        options={loginMethodOptions}
        popupMatchSelectWidth={false}
        onChange={(value: string) => update({ logins_method: value === 'all' ? undefined : value })}
      />
      <Select
        aria-label="登录入口"
        value={surface ?? 'all'}
        options={loginSurfaceOptions}
        popupMatchSelectWidth={false}
        onChange={(value: string) =>
          update({ logins_surface: value === 'all' ? undefined : value })
        }
      />
      <DatePicker.RangePicker
        aria-label="登录时间"
        showTime={{ format: 'HH:mm' }}
        format="YYYY-MM-DD HH:mm"
        placeholder={['开始时间', '结束时间']}
        presets={rangePresets}
        value={from && to ? [dayjs(from), dayjs(to)] : null}
        onChange={(range) =>
          update({
            logins_from: range?.[0]?.toISOString(),
            logins_to: range?.[1]?.toISOString()
          })
        }
      />
    </div>
  );

  return (
    <ProPageContainer surface="admin">
      <div className="org-page">
        <PageHeader
          title="登录记录"
          description="查看本企业成员的登录时间、方式、结果与来源。"
          actions={
            <IconButton
              label="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              loading={query.isFetching}
              onClick={() => void query.refetch()}
            />
          }
        />
        <PagePanel
          title={memberId ? `${memberLabel} 的登录记录` : undefined}
          aria-label="登录记录"
          extra={
            memberId && (
              <Button variant="outlined" onClick={showAllMembers}>
                查看全部登录记录
              </Button>
            )
          }
          flush
          aria-busy={query.isLoading}
        >
          <TenantListToolbar
            label="登录结果"
            value={result ?? 'all'}
            options={loginResultOptions}
            onChange={(value) => update({ logins_result: value === 'all' ? undefined : value })}
            search={{
              placeholder: '搜索登录账号',
              value: searchDraft,
              onChange: setSearchDraft
            }}
            onReset={filtered || searchDraft ? clearFilters : undefined}
          >
            {narrow ? (
              secondaryFilters
            ) : (
              <Popover trigger="click" placement="bottomLeft" content={secondaryFilters}>
                <Button type="text" icon={<SlidersHorizontal size={16} aria-hidden />}>
                  更多筛选{filterCount ? `（${filterCount}）` : ''}
                </Button>
              </Popover>
            )}
          </TenantListToolbar>
          {query.isLoading ? (
            <div role="status" aria-label="正在加载登录记录" className="org-list-loading">
              <Skeleton active title={false} paragraph={{ rows: 4 }} />
            </div>
          ) : query.error ? (
            <ContentState
              tone="error"
              title="登录记录加载失败"
              description={query.error.message || undefined}
              actions={<Button onClick={() => void query.refetch()}>重试</Button>}
            />
          ) : events.length === 0 ? (
            <ContentState
              icon={<LogIn size={32} aria-hidden />}
              title={filtered ? '没有匹配的登录记录' : '暂无登录记录'}
              description={
                filtered ? '调整搜索词、筛选条件或时间范围后再试。' : '成员登录后会在这里留下记录。'
              }
              actions={
                filtered ? (
                  <Button onClick={clearFilters}>清除筛选</Button>
                ) : (
                  memberId && <Button onClick={showAllMembers}>查看全部登录记录</Button>
                )
              }
            />
          ) : (
            <>
              <div className="org-list login-events-list">
                <div className="org-list-row org-list-head" aria-hidden>
                  <span>账号</span>
                  <span>登录时间</span>
                  <span>登录方式</span>
                  <span>登录入口</span>
                  <span>结果</span>
                </div>
                {events.map((event) => (
                  <ListItemButton
                    key={event.id}
                    variant="row"
                    className="org-list-row"
                    aria-haspopup="dialog"
                    aria-current={selectedEvent?.id === event.id || undefined}
                    onClick={() => setSelectedEvent(event)}
                  >
                    <span className="login-account">
                      <NameAvatar
                        fullText={Array.from(event.account.trim())[0]}
                        title={event.account}
                        aria-hidden
                      />
                      <span className="org-list-name">
                        <strong title={event.account}>{event.account}</strong>
                        <small>{deviceLabel[event.deviceType]}</small>
                      </span>
                    </span>
                    <span className="org-list-stack" data-wide>
                      <span>
                        <span className="org-list-label">登录时间：</span>
                        {formatFullDateTime(event.occurredAt)}
                      </span>
                      <small>
                        <span className="org-list-label">登录 IP：</span>
                        {fallbackText(event.ipAddress)}
                      </small>
                    </span>
                    <span data-wide>
                      <span className="org-list-label">登录方式：</span>
                      {loginMethodLabel[event.method]}
                    </span>
                    <span className="org-list-stack" data-wide>
                      <span>
                        <span className="org-list-label">登录入口：</span>
                        {surfaceLabel[event.surface]}
                      </span>
                      <small>
                        {[event.browser, event.operatingSystem]
                          .map((value) => value?.trim())
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </small>
                    </span>
                    <span className="login-result">
                      <LoginResultTag result={event.result} />
                    </span>
                  </ListItemButton>
                ))}
              </div>
              <div className="org-list-footer">
                <span>共 {total} 条</span>
                <Pagination
                  hideOnSinglePage={tableState.pageSize === 20 && tableState.page === 1}
                  size="small"
                  simple={narrow}
                  current={query.data?.pagination?.current ?? tableState.page}
                  pageSize={query.data?.pagination?.pageSize ?? tableState.pageSize}
                  total={total}
                  showSizeChanger={!narrow}
                  onChange={(page, pageSize) =>
                    update(
                      {
                        logins_page:
                          page === 1 || pageSize !== tableState.pageSize ? undefined : String(page),
                        logins_pageSize: pageSize === 20 ? undefined : String(pageSize)
                      },
                      false
                    )
                  }
                />
              </div>
            </>
          )}
        </PagePanel>
        <LoginEventDrawer event={selectedEvent} onClose={() => setSelectedEvent(undefined)} />
      </div>
    </ProPageContainer>
  );
}

function LoginEventDrawer({ event, onClose }: { event?: LoginEventDTO; onClose: () => void }) {
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const failed = event && event.result !== 'success';
  return (
    <Drawer
      title={
        <RecordOverlayTitle icon={LogIn}>{failed ? '登录失败详情' : '登录详情'}</RecordOverlayTitle>
      }
      rootClassName="org-drawer"
      footer={
        <div className="org-drawer-footer">
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </div>
      }
      overlaySize="standard"
      open={Boolean(event)}
      onClose={onClose}
    >
      {event ? (
        <div className="org-detail login-event-details">
          <DetailSummary
            icon={<LogIn size={18} aria-hidden />}
            title={event.account}
            meta={<LoginResultTag result={event.result} />}
            subtitle={surfaceLabel[event.surface]}
            actions={
              event.userId && (
                <Link
                  className="org-text-link"
                  to={rebaseAdminHref(
                    tenantRoute(tid, 'users', {
                      users_member: event.userId,
                      users_q: event.account
                    }),
                    pathname
                  )}
                >
                  查看成员
                  <ChevronRight size={14} aria-hidden />
                </Link>
              )
            }
          />
          {failed && (
            <DetailSection title="失败信息">
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'reason',
                    label: '失败原因',
                    value: loginReasonLabel(event.reason),
                    wide: true
                  },
                  { key: 'failures', label: '累计失败次数', value: event.failureCount },
                  { key: 'remaining', label: '剩余尝试次数', value: event.remainingAttempts }
                ]}
              />
            </DetailSection>
          )}
          <DetailSection title="登录信息">
            <FieldGrid
              columns={1}
              items={[
                { key: 'time', label: '登录时间', value: formatFullDateTime(event.occurredAt) },
                { key: 'method', label: '登录方式', value: loginMethodLabel[event.method] },
                { key: 'ip', label: '登录 IP', value: event.ipAddress?.trim(), copy: true },
                { key: 'browser', label: '浏览器', value: event.browser?.trim() },
                { key: 'os', label: '操作系统', value: event.operatingSystem?.trim() },
                { key: 'device', label: '设备', value: deviceLabel[event.deviceType] },
                {
                  key: 'ua',
                  label: 'User-Agent',
                  value: event.userAgent?.trim(),
                  copy: true,
                  wide: true
                },
                { key: 'request', label: '请求 ID', value: event.requestId?.trim(), copy: true }
              ]}
            />
          </DetailSection>
        </div>
      ) : null}
    </Drawer>
  );
}

function LoginResultTag({ result }: { result: LoginEventResult }) {
  const mapping = {
    success: 'success',
    failure: 'error',
    limited: 'warning'
  } as const;
  return (
    <Tag
      className="tenant-list-badge"
      data-tone={mapping[result]}
      variant="filled"
      color={mapping[result]}
    >
      {resultLabel[result]}
    </Tag>
  );
}

const loginMethodLabel: Record<LoginMethod, string> = {
  unknown: '未记录（历史会话）',
  password: '账号密码',
  email_otp: '邮箱验证码',
  feishu: '飞书',
  wecom: '企业微信',
  dingtalk: '钉钉'
};

const loginMethodOptions = [
  { value: 'all', label: '全部方式' },
  ...Object.entries(loginMethodLabel).map(([value, label]) => ({ value, label }))
];

const resultLabel: Record<LoginEventResult, string> = {
  success: '成功',
  failure: '失败',
  limited: '受限'
};

const loginResultOptions = [
  { value: 'all', label: '全部结果' },
  ...Object.entries(resultLabel).map(([value, label]) => ({ value, label }))
];

const filterSurfaceLabel: Record<LoginSurface, string> = {
  app: '应用',
  admin: '控制台',
  platform: '平台管理'
};

const loginSurfaceOptions = [
  { value: 'all', label: '全部入口' },
  ...Object.entries(filterSurfaceLabel).map(([value, label]) => ({ value, label }))
];

const surfaceLabel: Record<LoginEventDTO['surface'], string> = {
  unknown: '未记录',
  ...filterSurfaceLabel
};

const deviceLabel: Record<LoginEventDTO['deviceType'], string> = {
  desktop: '桌面端',
  mobile: '手机',
  tablet: '平板',
  other: '其他'
};

const reasonLabels: Record<string, string> = {
  account_not_found: '账号不存在',
  invalid_credentials: '密码错误',
  authentication_failed: '账号或凭据无效',
  account_inactive: '账号已停用',
  tenant_inactive: '工作区已停用',
  login_access_unavailable: '账号没有可用的登录权限',
  email_domain_not_allowed: '邮箱域名不允许登录',
  login_locked: '错误次数过多，账号已临时锁定'
};

function loginReasonLabel(reason: string) {
  if (!reason) return '—';
  return reasonLabels[reason] ?? '登录未完成';
}

function fallbackText(value?: string) {
  return value?.trim() || '—';
}
