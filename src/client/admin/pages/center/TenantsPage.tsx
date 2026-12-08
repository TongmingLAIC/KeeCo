import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  TenantActionDialog,
  TenantRecordDetails,
  type TenantRecordAction
} from './TenantRecordDetails';
import {
  App,
  Button,
  Checkbox,
  ContentState,
  Dropdown,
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
  BarChart3,
  Building2,
  ChevronDown,
  Download,
  Plus,
  RefreshCw
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Key } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute } from '../../routing';
import { TenantUsageAnalysis } from './TenantUsageAnalysis';
import { TenantDraftGuard } from './TenantDraftGuard';
import { ManagementRouteButton } from '../ManagementRouteButton';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useRemoteTableState } from '@keeco/components';
import {
  ManagementList,
  ManagementListSortIcon,
  managementListColumnWidth
} from '@keeco/components/advanced/ManagementList';
import { formatActivityDateTime } from '@keeco/shared/format';

import { buildAuditActivitySummary } from '../shared/auditDisplay';
import { type TenantDTO } from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import { formatCostByCurrency, formatTokens } from '@keeco/shared/domain';
import { useCreateTenant, useSuspendTenant, useTenantsTable } from '@keeco/shared/hooks';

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
  const compactList = Grid.useBreakpoint().md === false;
  const { pathname, search } = useLocation();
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
  // Back/forward and 清除筛选 rewrite the URL keyword; the field follows it.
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
  }, [keywordDraft]);
  const filtered = Boolean(filters.keyword) || filters.status !== 'all';

  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createDirty, setCreateDirty] = useState(false);
  const [createClosing, setCreateClosing] = useState(false);
  const [freezeDirty, setFreezeDirty] = useState(false);
  const [freezeClosing, setFreezeClosing] = useState(false);
  const [selectedDetailId, setSelectedDetailId] = useState<string | null>(null);
  const detailId = selectedDetailId ?? requestedDetail;
  const [action, setAction] = useState<TenantRecordAction | null>(null);
  const [freezeTenant, setFreezeTenant] = useState<TenantDTO | null>(null);
  // Only one row's 更多 menu is open at a time, and choosing an action from it
  // always closes it (the stopPropagation below keeps rc-dropdown's own
  // close-on-click from firing, so the open state is controlled explicitly).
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
  const tenantsTableQuery = useTenantsTable(tableParams);
  const createTenant = useCreateTenant();
  const suspendTenant = useSuspendTenant();
  const tableTenants = tenantsTableQuery.data?.data ?? [];
  useEffect(() => {
    const current = tenantsTableQuery.data?.pagination?.current;
    if (!tenantsTableQuery.isPlaceholderData && current && current !== tableState.page)
      setTableState({ page: current });
  }, [tenantsTableQuery.data, tenantsTableQuery.isPlaceholderData, tableState.page]);
  const total = tenantsTableQuery.data?.pagination?.total ?? tableTenants.length;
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
      setSelectedDetailId(created.id);
      if (
        (filters.keyword &&
          !created.name.toLowerCase().includes(filters.keyword.toLowerCase()) &&
          !created.id.includes(filters.keyword)) ||
        filters.status === 'suspended'
      )
        message.info('企业已创建，但不符合当前筛选条件');
      message.success('企业已创建');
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
    setSelectedDetailId(record.id);
  };
  const closeAnalysis = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('view');
    setSearchParams(next);
  };
  const refreshList = () => {
    void tenantsTableQuery.refetch();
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
      message.success('企业已冻结');
      closeFreeze();
    } catch (err) {
      message.error((err as Error).message || '冻结失败');
    }
  };

  const exportSelectedTenants = () => {
    const rows = selectedTenants.length > 0 ? selectedTenants : tableTenants;
    exportTenantRows(rows);
  };

  const openSelectedQuota = () => {
    const tenant = selectedTenants[0];
    if (tenant) setAction({ kind: 'quota', tenant });
  };

  const openSelectedFreeze = () => {
    const tenant = selectedTenants[0];
    if (tenant && tenant.status === 'active') setFreezeTenant(tenant);
  };

  const cells = {
    instances: (record: TenantDTO) =>
      record.summary ? record.summary.runningInstances.toLocaleString() : <UnavailableStat />,
    members: (record: TenantDTO) =>
      record.summary ? record.summary.activeMembers.toLocaleString() : <UnavailableStat />,
    name: (record: TenantDTO) => (
      <Tooltip title={record.name} trigger={['hover', 'focus']}>
        <Button
          className="keeco-management-list-name"
          onClick={(event) => openDetail(record, event.currentTarget)}
        >
          {record.name}
        </Button>
      </Tooltip>
    ),
    status: (record: TenantDTO) => <TenantStatusTag status={record.status} />,
    usage: (record: TenantDTO) => {
      const summary = record.summary;
      if (!summary) return <UnavailableStat />;
      return (
        <div className="keeco-management-list-cell-stack">
          <span className={summary.monthlyTokens === null ? 'keeco-management-list-muted' : ''}>
            {summary.monthlyTokens === null
              ? 'Token 计量不完整'
              : formatTokens(summary.monthlyTokens, 'en')}
          </span>
          <small>
            {summary.monthlyCostCents === null
              ? '费用未完整计价'
              : formatCostByCurrency(undefined, summary.monthlyCostCents)}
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
        <Tooltip
          title={
            record.status === 'suspended' ? '企业已冻结，无法进入控制台' : '在新页面打开控制台'
          }
        >
          <span>
            <Button
              type="link"
              className="keeco-management-list-console"
              href={consoleLink(record.id)}
              target="_blank"
              rel="noopener noreferrer"
              disabled={record.status === 'suspended'}
            >
              控制台 <ArrowUpRight size={14} />
            </Button>
          </span>
        </Tooltip>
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
      width: managementListColumnWidth(240),
      sorter: true,
      sortIcon: ManagementListSortIcon,
      sortOrder:
        tableState.sort === 'name' ? (tableState.order === 'asc' ? 'ascend' : 'descend') : null,
      render: (_, record) => cells.name(record)
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: managementListColumnWidth(80),
      sorter: true,
      sortIcon: ManagementListSortIcon,
      sortOrder:
        tableState.sort === 'status' ? (tableState.order === 'asc' ? 'ascend' : 'descend') : null,
      render: (_, record) => cells.status(record)
    },
    {
      title: '活跃成员',
      key: 'members',
      width: managementListColumnWidth(88),
      render: (_, record) => cells.members(record)
    },
    {
      title: '运行实例',
      key: 'instances',
      width: managementListColumnWidth(88),
      render: (_, record) => cells.instances(record)
    },
    {
      title: '本月用量',
      key: 'usage',
      width: managementListColumnWidth(160),
      render: (_, record) => cells.usage(record)
    },
    ...(canViewAudit
      ? [
          {
            title: '最近活动',
            key: 'activity',
            render: (_: unknown, record: TenantDTO) => cells.activity(record)
          }
        ]
      : []),
    {
      title: '操作',
      key: 'action',
      width: 168,
      render: (_, record) => cells.action(record)
    }
  ];
  const statsMissing = tableTenants.some((tenant) => !tenant.summary);
  const analysisQuery = new URLSearchParams(search);
  analysisQuery.set('view', 'analysis');
  analysisQuery.delete('detail');
  const analysisHref = `${pathname}?${analysisQuery.toString()}`;

  return (
    <ProPageContainer surface="admin" className="tenant-workspace-page">
      {!analysisOpen ? (
        <div className="tenant-directory-page">
          <PageHeader
            title="企业"
            description="管理入驻企业的状态、配额与控制台入口。"
            actions={
              <>
                {canManage && (
                  <ManagementRouteButton
                    variant="outlined"
                    icon={<BarChart3 size={16} aria-hidden />}
                    to={analysisHref}
                  >
                    用量分析
                  </ManagementRouteButton>
                )}
                <Button
                  aria-label="刷新企业列表"
                  title="刷新"
                  loading={tenantsTableQuery.isFetching && !tenantsTableQuery.isLoading}
                  icon={<RefreshCw size={16} aria-hidden />}
                  onClick={refreshList}
                />
              </>
            }
            primaryAction={
              canManage && (
                <Button type="primary" icon={<Plus size={16} aria-hidden />} onClick={openCreate}>
                  创建企业
                </Button>
              )
            }
          />
          <PagePanel flush className="tenant-directory" aria-busy={tenantsTableQuery.isFetching}>
            <ManagementList>
              <div className="tenant-directory-filters">
                <UnifiedSearchInput
                  className="tenant-directory-search"
                  aria-label="搜索企业名称或 ID"
                  placeholder="搜索企业名称或 ID"
                  allowClear
                  value={keywordDraft}
                  onChange={setKeywordDraft}
                />
                <Select
                  className="tenant-directory-status"
                  suffixIcon={<ChevronDown size={14} />}
                  aria-label="企业状态"
                  value={filters.status}
                  options={[
                    { value: 'all', label: '全部状态' },
                    { value: 'active', label: '正常' },
                    { value: 'suspended', label: '已冻结' }
                  ]}
                  onChange={(status: TenantFilterStatus) =>
                    applyFilters({ keyword: keywordDraft, status })
                  }
                />
                {filtered && (
                  <Button type="text" onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
                <div className="keeco-management-list-toolbar-spacer" />
                <Button
                  type="text"
                  icon={<Download size={16} aria-hidden />}
                  disabled={!tableTenants.length || tenantsTableQuery.isPlaceholderData}
                  onClick={() => exportTenantRows(tableTenants)}
                >
                  导出当前页
                </Button>
                <PageActionsSlot />
              </div>
              {tenantsTableQuery.error && tableTenants.length > 0 && (
                <StatusNotice
                  as="div"
                  tone="error"
                  className="tenant-directory-notice"
                  role="alert"
                >
                  刷新失败，当前显示上次结果。
                  <Button type="link" onClick={refreshList}>
                    重试
                  </Button>
                </StatusNotice>
              )}
              {statsMissing && !tenantsTableQuery.error && (
                <p className="tenant-directory-notice">
                  部分企业的统计暂时无法读取，以「—」显示。
                  <Button type="link" size="small" onClick={refreshList}>
                    重新读取
                  </Button>
                </p>
              )}
              {selectedTenantKeys.length > 0 && (
                <div className="keeco-management-list-selection tenant-directory-selection">
                  <span>已选 {selectedTenantKeys.length} 家</span>
                  <Button type="text" onClick={() => setSelectedTenantKeys([])}>
                    取消选择
                  </Button>
                  <div className="keeco-management-list-toolbar-spacer" />
                  <Button onClick={exportSelectedTenants}>导出所选</Button>
                  {canManage && selectedTenants.length === 1 && (
                    <Button onClick={openSelectedQuota}>调整配额</Button>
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
              {tenantsTableQuery.error && !tableTenants.length ? (
                <ContentState
                  tone="error"
                  title="企业列表加载失败"
                  description={tenantsTableQuery.error.message || '暂时无法读取企业列表。'}
                  actions={<Button onClick={refreshList}>重试</Button>}
                />
              ) : !tenantsTableQuery.isLoading && !tableTenants.length ? (
                <ContentState
                  icon={<Building2 size={32} aria-hidden />}
                  title={filtered ? '没有匹配的企业' : '还没有企业'}
                  description={
                    filtered
                      ? '调整搜索词或状态后再试。'
                      : '创建第一家企业后，即可为其分配成员与模型。'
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
              ) : compactList && tableTenants.length > 0 ? (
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
                          <div className="tenant-compact-activity">
                            <dt>最近活动</dt>
                            <dd>{cells.activity(row)}</dd>
                          </div>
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
                  loading={tenantsTableQuery.isLoading}
                  pagination={false}
                  tableLayout="fixed"
                  scroll={{ x: 1152 }}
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
                          '.keeco-management-list-name'
                        ) ?? undefined
                      );
                    }
                  })}
                  rowSelection={{
                    columnWidth: 44,
                    selectedRowKeys: selectedTenantKeys,
                    onChange: setSelectedTenantKeys,
                    getCheckboxProps: (record) => ({
                      'aria-label': '选择' + record.name,
                      disabled: tenantsTableQuery.isPlaceholderData
                    })
                  }}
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
                  locale={{ emptyText: ' ' }}
                />
              )}
              {total > 0 && (
                <div className="keeco-management-list-pagination tenant-directory-footer">
                  <span>共 {total} 家企业</span>
                  <div className="keeco-management-list-toolbar-spacer" />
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
                      tableState.page * tableState.pageSize >= total || tenantsTableQuery.isFetching
                    }
                    onClick={() => setTableState({ page: tableState.page + 1 })}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </ManagementList>
          </PagePanel>
        </div>
      ) : (
        <TenantUsageAnalysis onBack={closeAnalysis} />
      )}

      {detailId && (
        <TenantRecordDetails
          key={detailId}
          id={detailId}
          onFreeze={canManage ? setFreezeTenant : undefined}
          onClose={() => {
            setSelectedDetailId(null);
            if (requestedDetail) {
              const next = new URLSearchParams(searchParams);
              next.delete('detail');
              setSearchParams(next, { replace: true });
            }
            detailTrigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {action && (
        <TenantActionDialog
          key={action.tenant.id}
          action={action}
          onClose={() => setAction(null)}
        />
      )}

      <Modal
        title="新增企业"
        open={createOpen}
        destroyOnHidden
        overlaySize="standard"
        onCancel={requestCloseCreate}
        onOk={() => createForm.submit()}
        confirmLoading={createTenant.isPending}
        closable={!createTenant.isPending}
        cancelButtonProps={{ disabled: createTenant.isPending }}
        okText={createTenant.isPending ? '创建中…' : '创建'}
        cancelText="取消"
      >
        <Form
          form={createForm}
          layout="vertical"
          clearOnDestroy
          onFinish={handleCreate}
          onValuesChange={(_, values) => setCreateDirty(Boolean(values.name?.trim()))}
        >
          {createError && (
            <Alert type="error" showIcon title="创建失败" description={createError} />
          )}
          <Form.Item
            label="企业名称"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入企业名称' }]}
          >
            <Input autoFocus placeholder="输入企业名称" maxLength={80} showCount />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`冻结企业${freezeTenant ? `：${freezeTenant.name}` : ''}`}
        open={Boolean(freezeTenant)}
        destroyOnHidden
        overlaySize="standard"
        okText={suspendTenant.isPending ? '冻结中…' : '确认冻结'}
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={suspendTenant.isPending}
        onCancel={requestCloseFreeze}
        onOk={() => freezeForm.submit()}
      >
        <Form
          key={freezeTenant?.id}
          form={freezeForm}
          layout="vertical"
          clearOnDestroy
          onFinish={submitFreeze}
          onValuesChange={(_, values) =>
            setFreezeDirty(Boolean(values.reason?.trim()) || values.acknowledged === true)
          }
        >
          <FreezeImpact tenant={freezeTenant} />
          <Form.Item
            label="冻结原因"
            name="reason"
            rules={[{ required: true, message: '危险操作必须填写原因' }]}
          >
            <Input.TextArea autoFocus rows={4} placeholder="合同暂停，已通知企业管理员。" />
          </Form.Item>
          <Form.Item
            name="acknowledged"
            valuePropName="checked"
            rules={[
              {
                validator: (_, value) =>
                  value ? Promise.resolve() : Promise.reject(new Error('请确认影响范围'))
              }
            ]}
          >
            <Checkbox>我已了解冻结无法在控制台中撤销，并已完成必要通知。</Checkbox>
          </Form.Item>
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
    <div className="tenant-freeze-impact">
      <StatusNotice as="p" tone="warning">
        冻结后，该企业的成员将无法访问平台服务，且无法在控制台中解除冻结。
      </StatusNotice>
      <FieldGrid
        items={[
          { key: 'members', label: '受影响的活跃成员', value: tenant.summary?.activeMembers },
          { key: 'running', label: '运行中的实例', value: tenant.summary?.runningInstances },
          {
            key: 'cost',
            label: '本月费用',
            value: tenant.summary
              ? tenant.summary.monthlyCostCents === null
                ? '费用未完整计价'
                : formatCostByCurrency(undefined, tenant.summary.monthlyCostCents)
              : undefined
          }
        ]}
      />
    </div>
  );
}

function exportTenantRows(rows: TenantDTO[]) {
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
      tenant.summary?.latestActivity
        ? buildAuditActivitySummary(tenant.summary.latestActivity).title
        : '',
      tenant.summary?.latestActivity?.createdAt ?? '',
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
