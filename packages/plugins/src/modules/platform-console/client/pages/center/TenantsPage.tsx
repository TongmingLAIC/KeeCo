import { tenantModalSlots, tenantRecordForm } from './TenantFormLayout';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { canRetainQueryData, queryErrorPresentation } from '@keeco/components/basic/QueryState';
import { isOutageError, useServiceUnavailable } from '@keeco/shared/api/serviceAvailability';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ImpactConfirmation,
  TenantActionDialog,
  TenantChangeResult,
  type TenantChange,
  TenantRecordDetails,
  type TenantRecordAction
} from './TenantRecordDetails';
import {
  App,
  Button,
  Checkbox,
  ContentState,
  Dropdown,
  IconButton,
  LoadFailure,
  LoadingLogo,
  Select,
  Table,
  Tag,
  Tooltip,
  Alert,
  Form,
  Grid,
  Input,
  UnifiedSearchInput,
  Modal
} from '@keeco/components/basic';
import type { TableProps } from '@keeco/components/basic';
import {
  ArrowUpRight,
  Building2,
  ChevronDown,
  Download,
  Ellipsis,
  RefreshCw,
  TriangleAlert
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Key } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { TenantUsageAnalysis } from './TenantUsageAnalysis';
import { TenantDraftGuard } from './TenantDraftGuard';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { PlatformResourceFilters, PlatformResourceName } from './PlatformResourceControls';
import { DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useRemoteTableState } from '@keeco/components';
import { ManagementList, ManagementListSortIcon } from '@keeco/components/advanced/ManagementList';
import { formatActivityDateTime } from '@keeco/shared/format';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';

import { buildAuditActivitySummary } from '@keeco/plugins/libraries/console/client/pages/shared/auditDisplay';
import { type TenantDTO } from '@keeco/shared/api';
import { useCan, useCurrentUser } from '@keeco/shared/auth';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { formatCost, formatTokens } from '@keeco/shared/domain';
import { useCreateTenant, useSuspendTenant, useTenantsTable } from '@keeco/shared/hooks';
import './TenantsPage.css';

type TenantFilterStatus = TenantDTO['status'] | 'all';
interface TenantQueryForm {
  keyword?: string;
  status?: TenantFilterStatus;
}

const SEARCH_DEBOUNCE_MS = 300;

interface TenantCreateForm {
  name: string;
}

interface FreezeForm {
  reason: string;
  acknowledged: boolean;
}

export default function TenantsPage() {
  const { message } = App.useApp();
  const compactList = Grid.useBreakpoint().lg === false;
  const { pathname, search } = useLocation();
  const grants = useManagementScopes(useCurrentUser(), true);
  const canEnterConsole = (id: string) =>
    !!id && grants.scopes.some((scope) => scope.tenantId === id);
  const consoleLink = (id: string) =>
    rebaseAdminHref(tenantRoute(id), pathname.startsWith('/platform') ? '/console' : '/tenant');
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedDetail = searchParams.get('detail');
  const canViewAudit = useCan('platform.audit.view');
  const detailTrigger = useRef<HTMLElement | null>(null);
  const [tableState, setTableState] = useRemoteTableState({ defaultPageSize: 10 });
  const filters: TenantQueryForm = {
    keyword: tableState.search ?? '',
    status:
      searchParams.get('status') === 'suspended'
        ? 'suspended'
        : searchParams.get('status') === 'active'
          ? 'active'
          : 'all'
  };
  const analysisOpen = searchParams.get('view') === 'analysis';
  const canManage = useCan('tenant.manage');
  const filterSignature = JSON.stringify([tableState, filters.status]);
  useEffect(() => {
    setSelectedTenantKeys([]);
  }, [filterSignature]);
  const [keywordDraft, setKeywordDraft] = useState(filters.keyword ?? '');
  useEffect(() => {
    setKeywordDraft(filters.keyword ?? '');
  }, [filters.keyword]);
  useEffect(() => {
    if (keywordDraft.trim() === (filters.keyword ?? '')) return;
    const timer = window.setTimeout(
      () => applyFilters({ keyword: keywordDraft, status: filters.status }),
      SEARCH_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [keywordDraft, filters.keyword, filters.status, setSearchParams]);
  const filtered = Boolean(filters.keyword) || filters.status !== 'all';

  const [createOpen, setCreateOpen] = useState(false);
  useEffect(() => {
    if (!canManage || searchParams.get('create') !== '1') return;
    const next = new URLSearchParams(searchParams);
    next.delete('create');
    next.delete('detail');
    next.delete('view');
    setSearchParams(next, { replace: true });
    setCreateError('');
    setCreateOpen(true);
  }, [canManage, searchParams, setSearchParams]);
  const [createError, setCreateError] = useState('');
  const [createDirty, setCreateDirty] = useState(false);
  const [createClosing, setCreateClosing] = useState(false);
  const [freezeDirty, setFreezeDirty] = useState(false);
  const [freezeClosing, setFreezeClosing] = useState(false);
  const [detail, setDetail] = useState<{ id: string; state?: 'created' | 'frozen' } | null>(null);
  const detailId = detail?.id ?? requestedDetail;
  const [savedChange, setSavedChange] = useState<TenantChange | null>(null);
  const view = searchParams.get('view');
  const change =
    (view === 'renamed' && savedChange?.kind === 'edit') ||
    (view === 'quota-saved' && savedChange?.kind === 'quota')
      ? savedChange
      : null;
  useEffect(() => {
    if (change || (view !== 'renamed' && view !== 'quota-saved')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('view');
    setSearchParams(next, { replace: true });
  }, [change, view, searchParams, setSearchParams]);
  const [selecting, setSelecting] = useState(false);
  const [action, setAction] = useState<TenantRecordAction | null>(null);
  const [freezeTenant, setFreezeTenant] = useState<TenantDTO | null>(null);
  const [moreMenuFor, setMoreMenuFor] = useState<string | null>(null);
  const [createForm] = Form.useForm<TenantCreateForm>();
  const [freezeForm] = Form.useForm<FreezeForm>();
  const [selectedTenantKeys, setSelectedTenantKeys] = useState<Key[]>([]);
  const tableParams = useMemo(
    () => ({
      ...tableState,
      search: filters.keyword?.trim() || undefined,
      status: filters.status === 'all' ? undefined : filters.status
    }),
    [filters.keyword, filters.status, tableState]
  );
  const tenantsTableQuery = useTenantsTable(tableParams, {
    placeholderData: (previous, query) =>
      canRetainQueryData(query?.state.error) ? previous : undefined
  });
  const [refreshing, setRefreshing] = useState(false);
  const list = canRetainQueryData(tenantsTableQuery.error) ? tenantsTableQuery.data : undefined;
  const waitingForService = useServiceUnavailable() && isOutageError(tenantsTableQuery.error);
  const waitingForList =
    tenantsTableQuery.isPending || tenantsTableQuery.isPlaceholderData || waitingForService;
  const createTenant = useCreateTenant();
  const suspendTenant = useSuspendTenant();
  const tableTenants = list?.data ?? [];
  useEffect(() => {
    const current = list?.pagination?.current;
    if (!tenantsTableQuery.isPlaceholderData && current && current !== tableState.page)
      setTableState({ page: current });
  }, [list, tenantsTableQuery.isPlaceholderData, tableState.page]);
  const total = list?.pagination?.total ?? tableTenants.length;
  const selectedTenants = useMemo(
    () => tableTenants.filter((tenant) => selectedTenantKeys.includes(tenant.id)),
    [selectedTenantKeys, tableTenants]
  );
  const openCreate = () => {
    setCreateError('');
    setCreateOpen(true);
  };

  const closeCreate = () => {
    setCreateOpen(false);
    setCreateDirty(false);
    setCreateClosing(false);
  };

  const requestCloseCreate = () => {
    if (createTenant.isPending) return;
    if (createDirty) setCreateClosing(true);
    else closeCreate();
  };

  const handleCreate = async (values: TenantCreateForm) => {
    if (createTenant.isPending) return;
    try {
      const created = await createTenant.mutateAsync({ name: values.name.trim() });
      grants.reload();
      setDetail({ id: created.id, state: 'created' });
      if (
        (filters.keyword &&
          !created.name.toLowerCase().includes(filters.keyword.toLowerCase()) &&
          !created.id.includes(filters.keyword)) ||
        filters.status === 'suspended'
      )
        message.info('企业已创建，但不符合当前筛选条件');
      closeCreate();
    } catch (err) {
      setCreateError((err as Error).message || '创建失败，请重试');
    }
  };

  function applyFilters(values: TenantQueryForm) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('page');
        if (values.keyword?.trim()) next.set('q', values.keyword.trim());
        else next.delete('q');
        if (values.status && values.status !== 'all') next.set('status', values.status);
        else next.delete('status');
        return next;
      },
      { replace: true }
    );
    setSelectedTenantKeys([]);
  }

  const clearFilters = () => {
    setKeywordDraft('');
    applyFilters({ keyword: '', status: 'all' });
  };

  const openDetail = (record: TenantDTO, trigger?: HTMLElement) => {
    detailTrigger.current = trigger ?? (document.activeElement as HTMLElement);
    setDetail({ id: record.id });
  };
  const closeLocalView = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('view');
    setSearchParams(next, { replace: Boolean(change) });
  };
  const refreshList = async () => {
    grants.reload();
    await tenantsTableQuery.refetch();
  };
  const refreshFromMenu = async () => {
    setRefreshing(true);
    try {
      await refreshList();
    } finally {
      setRefreshing(false);
    }
  };
  const closeFreeze = () => {
    setFreezeTenant(null);
    setFreezeDirty(false);
    setFreezeClosing(false);
  };

  const requestCloseFreeze = () => {
    if (suspendTenant.isPending) return;
    if (freezeDirty) setFreezeClosing(true);
    else closeFreeze();
  };

  const submitFreeze = async (values: FreezeForm) => {
    if (!freezeTenant || suspendTenant.isPending) return;
    try {
      await suspendTenant.mutateAsync({
        id: freezeTenant.id,
        body: {
          reason: values.reason.trim(),
          acknowledged: values.acknowledged
        }
      });
      grants.reload();
      setDetail({ id: freezeTenant.id, state: 'frozen' });
      closeFreeze();
    } catch (err) {
      message.error((err as Error).message || '冻结失败');
    }
  };

  const exportSelectedTenants = () => {
    const rows = selectedTenants.length > 0 ? selectedTenants : tableTenants;
    exportTenantRows(rows, canViewAudit);
  };

  const openSelectedAction = (kind: TenantRecordAction['kind']) => {
    const tenant = selectedTenants[0];
    if (tenant) setAction({ kind, tenant });
  };

  const openSelectedFreeze = () => {
    const tenant = selectedTenants[0];
    if (tenant && tenant.status === 'active') setFreezeTenant(tenant);
  };

  const cells = {
    instances: (record: TenantDTO) =>
      record.summary ? (
        record.summary.runningInstances.toLocaleString() + ' 个'
      ) : (
        <UnavailableStat />
      ),
    members: (record: TenantDTO) =>
      record.summary ? record.summary.activeMembers.toLocaleString() + ' 人' : <UnavailableStat />,
    name: (record: TenantDTO) => (
      <PlatformResourceName
        icon={Building2}
        name={record.name}
        onOpen={(trigger) => openDetail(record, trigger)}
      />
    ),
    status: (record: TenantDTO) => <TenantStatusTag status={record.status} />,
    cost: (record: TenantDTO) =>
      !record.summary ? (
        <UnavailableStat />
      ) : record.summary.monthlyCostCents === null ? (
        '费用未完整计价'
      ) : (
        directoryCost(record.summary.monthlyCostCents)
      ),
    usage: (record: TenantDTO) => {
      const summary = record.summary;
      if (!summary) return <UnavailableStat />;
      return (
        <div className="keeco-management-list-cell-stack">
          <span className={summary.monthlyTokens === null ? 'keeco-management-list-muted' : ''}>
            {summary.monthlyTokens === null
              ? 'Token 计量不完整'
              : formatTokens(summary.monthlyTokens)}
          </span>
          <small>
            {summary.monthlyCostCents === null
              ? '费用未完整计价'
              : formatCost(summary.monthlyCostCents)}
          </small>
        </div>
      );
    },

    activity: (record: TenantDTO) => {
      const latest = record.summary?.latestActivity;
      if (!record.summary) return <UnavailableStat />;
      if (!latest) return <span className="keeco-management-list-muted">暂无记录</span>;
      const activity = buildAuditActivitySummary(latest);
      return (
        <div className="keeco-management-list-cell-stack">
          <span>{activity.title}</span>
          <small className="keeco-management-list-time" title={activity.time}>
            {formatActivityDateTime(activity.timeValue)}
          </small>
        </div>
      );
    },
    action: (record: TenantDTO) => (
      <div className="keeco-management-list-actions">
        {record.status === 'active' && canEnterConsole(record.id) && (
          <Tooltip title="在新页面打开控制台">
            <Button
              type="link"
              className="keeco-management-list-console"
              href={consoleLink(record.id)}
              target="_blank"
              rel="noopener noreferrer"
            >
              控制台 <ArrowUpRight size={14} />
            </Button>
          </Tooltip>
        )}
        {canManage && (
          <Dropdown
            trigger={['click']}
            open={moreMenuFor === record.id}
            onOpenChange={(next) => setMoreMenuFor(next ? record.id : null)}
            menu={{
              onClick: ({ domEvent }) => domEvent.stopPropagation(),
              items: [
                {
                  key: 'edit',
                  label: '修改名称',
                  onClick: () => {
                    setMoreMenuFor(null);
                    setAction({ kind: 'edit', tenant: record });
                  }
                },
                {
                  key: 'quota',
                  label: '调整配额',
                  onClick: () => {
                    setMoreMenuFor(null);
                    setAction({ kind: 'quota', tenant: record });
                  }
                },
                ...(record.status === 'active'
                  ? [
                      { type: 'divider' as const },
                      {
                        key: 'freeze',
                        label: '冻结企业',
                        danger: true,
                        onClick: () => {
                          setMoreMenuFor(null);
                          setFreezeTenant(record);
                        }
                      }
                    ]
                  : [])
              ]
            }}
          >
            <Button
              type="link"
              className="keeco-management-list-more"
              aria-label={record.name + '的更多操作'}
            >
              更多
            </Button>
          </Dropdown>
        )}
      </div>
    )
  };
  const columns: NonNullable<TableProps<TenantDTO>['columns']> = [
    {
      title: '企业名称',
      dataIndex: 'name',
      key: 'name',
      width: '27.25%',
      sorter: true,
      sortIcon: ManagementListSortIcon,
      sortOrder:
        tableState.sort === 'name' ? (tableState.order === 'asc' ? 'ascend' : 'descend') : null,
      render: (_, record) => cells.name(record)
    },
    {
      title: '活跃成员',
      key: 'members',
      width: '18.75%',
      render: (_, record) => cells.members(record)
    },
    {
      title: '运行实例',
      key: 'instances',
      width: '18.25%',
      render: (_, record) => cells.instances(record)
    },
    {
      title: '本月费用',
      key: 'cost',
      width: '16.85%',
      render: (_, record) => cells.cost(record)
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      sorter: true,
      sortIcon: ManagementListSortIcon,
      sortOrder:
        tableState.sort === 'status' ? (tableState.order === 'asc' ? 'ascend' : 'descend') : null,
      render: (_, record) => cells.status(record)
    }
  ];
  const statsMissing = tableTenants.some((tenant) => !tenant.summary);
  const analysisQuery = new URLSearchParams(search);
  analysisQuery.set('view', 'analysis');
  analysisQuery.delete('detail');
  const analysisHref = `${pathname}?${analysisQuery.toString()}`;

  const firstUse = !filtered && !waitingForList && !tenantsTableQuery.error && !tableTenants.length;
  const listState = (
    <ContentLoadingIsolation>
      {waitingForList ? (
        <ContentState busy title="正在读取企业列表" />
      ) : tenantsTableQuery.error ? (
        <ContentState
          tone="error"
          title="企业列表加载失败"
          description={queryErrorPresentation(tenantsTableQuery.error).description}
          actions={
            <Button loading={tenantsTableQuery.isFetching} onClick={refreshList}>
              重试
            </Button>
          }
        />
      ) : (
        <ContentState
          className={firstUse ? 'platform-resource-state' : undefined}
          icon={<Building2 size={40} aria-hidden />}
          title={filtered ? '没有匹配的企业' : '创建第一个企业'}
          description={
            filtered ? '调整搜索词或状态后再试。' : '创建后，在企业管理台邀请成员并配置可用的模型。'
          }
          actions={
            filtered ? (
              <Button onClick={clearFilters}>清除筛选</Button>
            ) : canManage ? (
              <Button type="primary" onClick={openCreate}>
                创建企业
              </Button>
            ) : undefined
          }
        />
      )}
    </ContentLoadingIsolation>
  );
  const closeDetail = () => {
    setDetail(null);
    if (requestedDetail) {
      const next = new URLSearchParams(searchParams);
      next.delete('detail');
      setSearchParams(next, { replace: true });
    }
    detailTrigger.current?.focus({ preventScroll: true });
  };
  const showPagination = total > 10 || tableState.page > 1 || tableState.pageSize !== 10;
  return (
    <ProPageContainer surface="admin" className="tenant-workspace-page">
      {change ? (
        <TenantChangeResult change={change} onBack={closeLocalView} />
      ) : !analysisOpen ? (
        <div className="tenant-directory-page">
          <PageHeader title="企业" />
          <PagePanel flush className="tenant-directory" aria-busy={refreshing || waitingForList}>
            <ManagementList>
              {!firstUse && (
                <ListToolbar
                  className="platform-resource-toolbar"
                  actions={
                    <>
                      {canManage && (
                        <ManagementRouteButton color="primary" variant="filled" to={analysisHref}>
                          用量分析
                        </ManagementRouteButton>
                      )}
                      <UnifiedSearchInput
                        className="platform-resource-search"
                        presentation="resource-filter"
                        aria-label="搜索企业名称或 ID"
                        placeholder="搜索企业"
                        allowClear
                        value={keywordDraft}
                        onChange={setKeywordDraft}
                      />
                    </>
                  }
                  primaryAction={
                    canManage && (
                      <Button type="primary" onClick={openCreate}>
                        创建企业
                      </Button>
                    )
                  }
                >
                  <PlatformResourceFilters<TenantFilterStatus>
                    label="企业状态"
                    value={filters.status ?? 'all'}
                    options={[
                      { value: 'all', label: '全部状态' },
                      { value: 'active', label: '正常' },
                      { value: 'suspended', label: '已冻结' }
                    ]}
                    onChange={(status) => applyFilters({ keyword: keywordDraft, status })}
                  />
                  {filtered && (
                    <Button type="text" onClick={clearFilters}>
                      清除筛选
                    </Button>
                  )}
                </ListToolbar>
              )}
              {tenantsTableQuery.error && tableTenants.length > 0 && (
                <LoadFailure
                  title="刷新失败，当前显示上次结果。"
                  onRetry={refreshList}
                  isFetching={tenantsTableQuery.isFetching}
                />
              )}
              {statsMissing && !tenantsTableQuery.error && (
                <p className="tenant-directory-notice">
                  部分企业的统计暂时无法读取，以「—」显示。
                  <Button type="link" size="small" onClick={refreshList}>
                    重新读取
                  </Button>
                </p>
              )}
              {selectedTenants.length > 0 && (
                <div className="keeco-management-list-selection tenant-directory-selection">
                  <span>已选 {selectedTenants.length} 家</span>
                  <Button type="text" onClick={() => setSelectedTenantKeys([])}>
                    取消选择
                  </Button>
                  <div className="keeco-management-list-toolbar-spacer" />
                  <Button onClick={exportSelectedTenants}>导出所选</Button>
                  {canManage && selectedTenants.length === 1 && (
                    <>
                      <Button onClick={() => openSelectedAction('edit')}>修改名称</Button>
                      <Button onClick={() => openSelectedAction('quota')}>调整配额</Button>
                    </>
                  )}
                  {canManage &&
                    selectedTenants.length === 1 &&
                    selectedTenants[0]?.status === 'active' && (
                      <Button danger onClick={openSelectedFreeze}>
                        冻结企业
                      </Button>
                    )}
                </div>
              )}
              {firstUse || (compactList && !tableTenants.length) ? (
                listState
              ) : compactList ? (
                <div className="tenant-compact-list">
                  <div className="tenant-compact-controls">
                    <Checkbox
                      aria-label="选择本页全部企业"
                      checked={selectedTenantKeys.length === tableTenants.length}
                      indeterminate={
                        selectedTenantKeys.length > 0 &&
                        selectedTenantKeys.length < tableTenants.length
                      }
                      disabled={tenantsTableQuery.isPlaceholderData}
                      onChange={(event) =>
                        setSelectedTenantKeys(
                          event.target.checked ? tableTenants.map((row) => row.id) : []
                        )
                      }
                    >
                      全选
                    </Checkbox>
                    {(['name', 'status'] as const).map((sort) => (
                      <Button
                        key={sort}
                        type="text"
                        onClick={() =>
                          setTableState({
                            page: 1,
                            sort,
                            order:
                              tableState.sort === sort && tableState.order === 'asc'
                                ? 'desc'
                                : 'asc'
                          })
                        }
                      >
                        {sort === 'name' ? '企业名称' : '状态'}{' '}
                        {tableState.sort === sort ? (tableState.order === 'asc' ? '↑' : '↓') : '↕'}
                      </Button>
                    ))}
                  </div>
                  <ul>
                    {tableTenants.map((row) => (
                      <li key={row.id}>
                        <div className="tenant-compact-identity">
                          <Checkbox
                            aria-label={'选择' + row.name}
                            checked={selectedTenantKeys.includes(row.id)}
                            disabled={tenantsTableQuery.isPlaceholderData}
                            onChange={(event) =>
                              setSelectedTenantKeys(
                                event.target.checked
                                  ? [...selectedTenantKeys, row.id]
                                  : selectedTenantKeys.filter((id) => id !== row.id)
                              )
                            }
                          />
                          {cells.name(row)}
                          {cells.status(row)}
                        </div>
                        <dl>
                          <div>
                            <dt>活跃成员</dt>
                            <dd>{cells.members(row)}</dd>
                          </div>
                          <div>
                            <dt>运行实例</dt>
                            <dd>{cells.instances(row)}</dd>
                          </div>
                          <div className="tenant-compact-usage">
                            <dt>本月用量</dt>
                            <dd>{cells.usage(row)}</dd>
                          </div>
                          {canViewAudit && (
                            <div className="tenant-compact-activity">
                              <dt>最近活动</dt>
                              <dd>{cells.activity(row)}</dd>
                            </div>
                          )}
                        </dl>
                        {cells.action(row)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <Table<TenantDTO>
                  rowKey="id"
                  className="keeco-management-list-table"
                  columns={columns}
                  dataSource={tableTenants}
                  pagination={false}
                  tableLayout="fixed"
                  scroll={{ x: selecting ? 800 : 710 }}
                  rowClassName="keeco-management-list-row"
                  onRow={(record) => ({
                    onClick: (event) => {
                      if (
                        (event.target as HTMLElement).closest(
                          'a,button,input,label,[role="checkbox"]'
                        )
                      )
                        return;
                      openDetail(
                        record,
                        (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>(
                          '.platform-resource-name'
                        ) ?? undefined
                      );
                    }
                  })}
                  rowSelection={
                    selecting
                      ? {
                          columnWidth: 44,
                          selectedRowKeys: selectedTenantKeys,
                          onChange: setSelectedTenantKeys,
                          getCheckboxProps: (record) => ({
                            'aria-label': '选择' + record.name,
                            disabled: tenantsTableQuery.isPlaceholderData
                          })
                        }
                      : undefined
                  }
                  onChange={(_, __, sorter) => {
                    const selected = Array.isArray(sorter) ? sorter[0] : sorter;
                    setSelectedTenantKeys([]);
                    setTableState({
                      page: 1,
                      sort: selected.order ? String(selected.columnKey) : undefined,
                      order:
                        selected.order === 'ascend'
                          ? 'asc'
                          : selected.order === 'descend'
                            ? 'desc'
                            : undefined
                    });
                  }}
                  locale={{ emptyText: listState }}
                />
              )}
              {total > 0 && (
                <div className="keeco-management-list-pagination platform-table-footer">
                  <span>
                    {showPagination
                      ? `共 ${total} 家企业`
                      : `当前显示 ${tableTenants.length} 条记录`}
                  </span>
                  {(refreshing || tenantsTableQuery.isPlaceholderData) && (
                    <LoadingLogo size={18} aria-label="正在读取企业列表" />
                  )}
                  <div className="keeco-management-list-toolbar-spacer" />
                  {showPagination && (
                    <>
                      <Select
                        aria-label="每页企业数量"
                        className="keeco-management-list-page-size"
                        suffixIcon={<ChevronDown size={14} />}
                        value={tableState.pageSize}
                        options={[10, 20, 50, 100].map((value) => ({
                          value,
                          label: value + ' 条 / 页'
                        }))}
                        onChange={(pageSize) => {
                          setSelectedTenantKeys([]);
                          setTableState({ page: 1, pageSize });
                        }}
                      />
                      <Button
                        className="keeco-management-list-button"
                        disabled={tableState.page <= 1 || tenantsTableQuery.isFetching}
                        onClick={() => setTableState({ page: tableState.page - 1 })}
                      >
                        上一页
                      </Button>
                      <span className="keeco-management-list-page-current" aria-current="page">
                        {tableState.page}
                      </span>
                      <Button
                        className="keeco-management-list-button"
                        disabled={
                          tableState.page * tableState.pageSize >= total ||
                          tenantsTableQuery.isFetching
                        }
                        onClick={() => setTableState({ page: tableState.page + 1 })}
                      >
                        下一页
                      </Button>
                    </>
                  )}
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: 'refresh',
                          label: '刷新企业列表',
                          icon: <RefreshCw size={16} aria-hidden />,
                          onClick: refreshFromMenu,
                          disabled: tenantsTableQuery.isFetching
                        },
                        {
                          key: 'export',
                          label: '导出当前页',
                          icon: <Download size={16} aria-hidden />,
                          disabled: !tableTenants.length || tenantsTableQuery.isPlaceholderData,
                          onClick: () => exportTenantRows(tableTenants, canViewAudit)
                        },
                        ...(!compactList
                          ? [
                              {
                                key: 'select',
                                label: selecting ? '退出多选' : '批量选择',
                                onClick: () => {
                                  setSelecting(!selecting);
                                  setSelectedTenantKeys([]);
                                }
                              }
                            ]
                          : [])
                      ]
                    }}
                  >
                    <IconButton label="企业列表操作" icon={<Ellipsis size={16} aria-hidden />} />
                  </Dropdown>
                </div>
              )}
            </ManagementList>
          </PagePanel>
        </div>
      ) : (
        <TenantUsageAnalysis onBack={closeLocalView} />
      )}

      {detailId && !action && !freezeTenant && !change && !createOpen && (
        <TenantRecordDetails
          key={detailId}
          id={detailId}
          consoleHref={canEnterConsole(detailId) ? consoleLink(detailId) : undefined}
          state={detail?.state}
          onAction={canManage ? setAction : undefined}
          onFreeze={canManage ? setFreezeTenant : undefined}
          onClose={closeDetail}
        />
      )}
      {action && (
        <TenantActionDialog
          key={action.tenant.id}
          action={action}
          onSaved={(saved) => {
            setAction(null);
            setSavedChange(saved);
            const next = new URLSearchParams(searchParams);
            next.delete('detail');
            next.set('view', saved.kind === 'edit' ? 'renamed' : 'quota-saved');
            setSearchParams(next);
            setDetail(null);
            setSelectedTenantKeys([]);
          }}
          onClose={() => setAction(null)}
        />
      )}

      <Modal
        classNames={tenantModalSlots}
        className="platform-record-overlay tenant-create-modal"
        title={
          <DetailSummary
            icon={<Building2 size={22} aria-hidden />}
            title="创建企业"
            subtitle="平台管理台 · 企业"
          />
        }
        open={createOpen}
        destroyOnHidden
        overlaySize="standard"
        onCancel={requestCloseCreate}
        okButtonProps={{ className: 'tenant-create-confirm' }}
        onOk={() => createForm.submit()}
        confirmLoading={createTenant.isPending}
        closable={!createTenant.isPending}
        cancelButtonProps={{
          color: 'primary',
          variant: 'filled',
          disabled: createTenant.isPending
        }}
        okText={createTenant.isPending ? '创建中…' : '创建企业'}
        cancelText="取消"
      >
        <Form
          form={createForm}
          classNames={{ extra: 'tenant-form-extra' }}
          requiredMark={false}
          layout="vertical"
          clearOnDestroy
          onFinish={handleCreate}
          onValuesChange={(_, values) => setCreateDirty(Boolean(values.name?.trim()))}
        >
          {createError && (
            <Alert type="error" showIcon title="创建失败" description={createError} />
          )}
          <Form.Item
            className="tenant-form-field"
            label="企业名称"
            extra="创建后可进入企业管理台，邀请成员并配置模型。"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入企业名称' }]}
          >
            <Input
              className="tenant-form-name"
              autoFocus
              placeholder="输入企业名称"
              maxLength={80}
              showCount
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        classNames={tenantModalSlots}
        className="platform-record-overlay"
        title={
          <DetailSummary
            icon={<Building2 size={22} aria-hidden />}
            title={'冻结' + (freezeTenant?.name ?? '')}
          />
        }
        open={Boolean(freezeTenant)}
        destroyOnHidden
        overlaySize="standard"
        okText={suspendTenant.isPending ? '冻结中…' : '确认冻结'}
        okButtonProps={{ danger: true, variant: 'filled' }}
        cancelButtonProps={{
          color: 'primary',
          variant: 'filled',
          disabled: suspendTenant.isPending
        }}
        cancelText="取消"
        confirmLoading={suspendTenant.isPending}
        onCancel={requestCloseFreeze}
        onOk={() => freezeForm.submit()}
      >
        <Form
          key={freezeTenant?.id}
          form={freezeForm}
          {...tenantRecordForm}
          onFinish={submitFreeze}
          onValuesChange={(_, values) =>
            setFreezeDirty(Boolean(values.reason?.trim()) || values.acknowledged === true)
          }
        >
          <FreezeImpact tenant={freezeTenant} />
          <Form.Item
            className="tenant-form-field"
            label="冻结原因"
            name="reason"
            rules={[{ required: true, whitespace: true, message: '危险操作必须填写原因' }]}
          >
            <Input.TextArea
              autoFocus
              autoSize={{ minRows: 1, maxRows: 4 }}
              placeholder="合同暂停，已通知企业管理员。"
            />
          </Form.Item>
          <ImpactConfirmation />
          <StatusNotice as="p" tone="error" icon={<TriangleAlert size={17} aria-hidden />}>
            成员将无法访问平台服务。冻结后无法在控制台解除，请确认已通知相关成员。
          </StatusNotice>
        </Form>
      </Modal>
      {createDirty && (
        <TenantDraftGuard
          closing={createClosing}
          saving={createTenant.isPending}
          onStay={() => setCreateClosing(false)}
          onDiscard={closeCreate}
        />
      )}
      {freezeDirty && (
        <TenantDraftGuard
          closing={freezeClosing}
          saving={suspendTenant.isPending}
          onStay={() => setFreezeClosing(false)}
          onDiscard={closeFreeze}
        />
      )}
    </ProPageContainer>
  );
}

function directoryCost(cents: number) {
  if (cents % 100 !== 0 || interfaceLocale() !== 'zh-CN') return formatCost(cents);
  return '¥' + (cents / 100).toLocaleString('zh-CN').replaceAll(',', '\u00a0');
}

function UnavailableStat() {
  return (
    <Tooltip title="统计暂时无法读取">
      <span className="keeco-management-list-muted" aria-label="统计暂时无法读取">
        —
      </span>
    </Tooltip>
  );
}

function TenantStatusTag({ status }: { status: TenantDTO['status'] }) {
  return (
    <Tag variant="filled" color={status === 'active' ? 'success' : 'default'}>
      {status === 'active' ? '正常' : '已冻结'}
    </Tag>
  );
}

function FreezeImpact({ tenant }: { tenant: TenantDTO | null }) {
  if (!tenant) return null;
  return (
    <FieldGrid
      columns={1}
      items={[
        {
          key: 'members',
          label: '受影响成员',
          value: tenant.summary && tenant.summary.activeMembers.toLocaleString() + ' 人'
        },
        {
          key: 'running',
          label: '运行实例',
          value: tenant.summary && tenant.summary.runningInstances.toLocaleString() + ' 个'
        },
        {
          key: 'cost',
          label: '本月费用',
          value: tenant.summary
            ? tenant.summary.monthlyCostCents === null
              ? '费用未完整计价'
              : formatCost(tenant.summary.monthlyCostCents)
            : undefined
        }
      ]}
    />
  );
}

function exportTenantRows(rows: TenantDTO[], canViewAudit: boolean) {
  const header = [
    'tenantId',
    'name',
    'status',
    'activeMembers',
    'runningInstances',
    'monthlyTokens',
    'monthlyCostCents',
    'latestActivity',
    'latestActivityAt',
    'updatedAt'
  ];
  const body = rows.map((tenant) => {
    return [
      tenant.id,
      tenant.name,
      tenant.status,
      String(tenant.summary?.activeMembers ?? ''),
      String(tenant.summary?.runningInstances ?? ''),
      String(tenant.summary?.monthlyTokens ?? ''),
      String(tenant.summary?.monthlyCostCents ?? ''),
      canViewAudit && tenant.summary?.latestActivity
        ? buildAuditActivitySummary(tenant.summary.latestActivity).title
        : '',
      canViewAudit ? (tenant.summary?.latestActivity?.createdAt ?? '') : '',
      tenant.updatedAt
    ].map(csvCell);
  });
  const csv = [header, ...body].map((row) => row.join(',')).join('\n');
  const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `tenant-workspaces-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function csvCell(value: string) {
  const safe = /^[=+@\-\t\r]/.test(value) ? "'" + value : value;
  return `"${safe.replace(/"/g, '""')}"`;
}
