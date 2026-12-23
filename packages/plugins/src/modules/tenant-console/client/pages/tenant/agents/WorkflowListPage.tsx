import {
  workflowLibrary,
  type WorkflowAttentionFilter,
  type WorkflowReleaseFilter
} from '@keeco/shared/pluginUI/workflowLibrary';
import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { TableActionGroup } from '@keeco/components';
import { DataProTable, ProPageContainer } from '@keeco/components/advanced';
import type { ProColumns } from '@keeco/components/advanced/ProControls';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import {
  Button,
  ContentState,
  IconButton,
  Modal,
  Select,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { RecordOverlayTitle } from '../RecordOverlayTitle';
import { TenantListToolbar } from '../TenantListToolbar';
import type { Workflow } from '@keeco/shared/api/types/workflow';
import { useCan, useCurrentUser } from '@keeco/shared/auth';
import { formatActivityDateTime } from '@keeco/shared/format';
import { useUsers } from '@keeco/shared/hooks';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { RefreshCw, Workflow as WorkflowIcon } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { rebaseAdminHref, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { workflowEditorPath, withWorkflowListContext } from './agentRoutes';

const { Text } = Typography;

function isInteractiveTableTarget(event: { target: EventTarget | null }) {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('button, a, .ant-btn, input, textarea, .ant-switch'));
}

export function WorkflowIdentityCell({ workflow, href }: { workflow: Workflow; href?: string }) {
  if (!workflowLibrary) return <UnavailableSurface />;
  const { presentWorkflowDescription } = workflowLibrary;

  const name = workflow.name.trim() || workflow.id;
  const description = presentWorkflowDescription(workflow.description);

  return (
    <div className="agent-table-name-cell">
      <WorkflowIcon size={18} aria-hidden />
      <div className="agent-table-name-main">
        <strong title={name}>{href ? <Link to={href}>{name}</Link> : name}</strong>
        <Text type="secondary" ellipsis={{ tooltip: description }}>
          {description}
        </Text>
      </div>
    </div>
  );
}

export function WorkflowDraftCell({ workflow }: { workflow: Workflow }) {
  if (!workflowLibrary) return <UnavailableSurface />;
  const { presentWorkflowDraft } = workflowLibrary;

  const draft = presentWorkflowDraft(workflow);
  return (
    <Space size={2} orientation="vertical">
      {draft.lines.map((line) => (
        <Text key={line}>{line}</Text>
      ))}
    </Space>
  );
}

function WorkflowGraphCell({ workflow }: { workflow: Workflow }) {
  if (!workflowLibrary) return <UnavailableSurface />;
  const { presentWorkflowGraphLines } = workflowLibrary;

  const graph = presentWorkflowGraphLines(workflow.graph);
  return (
    <Space size={2} orientation="vertical">
      {graph.count ? <Text>{graph.count}</Text> : null}
      <Text type="secondary">{graph.detail}</Text>
    </Space>
  );
}

export function WorkflowUsageCell({ workflow }: { workflow: Workflow }) {
  if (!workflowLibrary) return <UnavailableSurface />;
  const usage = workflowLibrary.presentWorkflowUsage(workflow.usage);
  return (
    <Space size={2} orientation="vertical">
      <Text type={usage.color === 'error' ? 'danger' : undefined}>{usage.label}</Text>
      {usage.detail ? <Text type="secondary">{usage.detail}</Text> : null}
    </Space>
  );
}

const RELEASE_OPTIONS: { value: WorkflowReleaseFilter; label: string }[] = [
  { value: 'all', label: '全部发布状态' },
  { value: 'not_released', label: '未发布' },
  { value: 'stable', label: '正式版已发布' },
  { value: 'beta', label: '测试版已发布' },
  { value: 'canary', label: '灰度版已发布' },
  { value: 'revoked', label: '已撤销' }
];
const ATTENTION_OPTIONS: { value: WorkflowAttentionFilter; label: string }[] = [
  { value: 'all', label: '全部草稿状态' },
  { value: 'unchecked', label: '尚未检查' },
  { value: 'issues', label: '待处理' },
  { value: 'ready', label: '检查通过' },
  { value: 'blocked', label: '草稿异常' },
  { value: 'empty', label: '尚未编排' }
];

function optionValue<T extends string>(options: { value: T }[], value: string | null): T {
  return options.find((option) => option.value === value)?.value ?? options[0]!.value;
}

export default function WorkflowListPage() {
  if (!agentAuthoring || !workflowLibrary) return <UnavailableSurface />;
  const { useWorkflows } = agentAuthoring;
  const {
    workflowUsersById,
    workflowMatchesDirectory,
    presentWorkflowReleaseStatus,
    presentWorkflowActor,
    presentWorkflowUpdatedLine,
    WorkflowCreateModal,
    ExternalWorkflowImportForm
  } = workflowLibrary;

  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tid: tenantId } = useAdminRouteQuery();
  const workflowsQuery = useWorkflows();
  const compact = useMobileForm();
  const canReadMembers = useCan('user.create');
  const membersQuery = useUsers({
    enabled: canReadMembers && Boolean(workflowsQuery.data?.length),
    staleTime: 60_000
  });
  const currentUser = useCurrentUser();
  const denied = workflowsQuery.error && [401, 403, 404].includes(workflowsQuery.error.status);
  const workflowList =
    !denied && Array.isArray(workflowsQuery.data) ? workflowsQuery.data : undefined;
  const workflows = useMemo(() => workflowList ?? [], [workflowList]);
  const usersById = useMemo(
    () => workflowUsersById(canReadMembers ? membersQuery.data : undefined, currentUser),
    [canReadMembers, currentUser, membersQuery.data]
  );
  const [importOpen, setImportOpen] = useState(false);
  const keyword = searchParams.get('q') ?? '';
  const releaseFilter = optionValue(RELEASE_OPTIONS, searchParams.get('release'));
  const attentionFilter = optionValue(ATTENTION_OPTIONS, searchParams.get('attention'));
  const filtersActive = Boolean(
    keyword.trim() || releaseFilter !== 'all' || attentionFilter !== 'all'
  );
  const href = useCallback(
    (path: string) => rebaseAdminHref(withWorkflowListContext(path, searchParams), pathname),
    [pathname, searchParams]
  );

  function setFilter(values: Partial<Record<'q' | 'release' | 'attention', string>>) {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value && (key === 'q' || value !== 'all')) next.set(key, value);
          else next.delete(key);
        }
        next.delete('page');
        return next;
      },
      { replace: true }
    );
  }
  const clearFilters = () => setFilter({ q: '', release: 'all', attention: 'all' });
  const openCreate = () => {
    const next = new URLSearchParams(searchParams);
    next.set('create', 'workflow');
    setSearchParams(next);
  };

  const filteredWorkflows = useMemo(
    () =>
      workflows.filter((workflow) =>
        workflowMatchesDirectory(
          workflow,
          { keyword, release: releaseFilter, attention: attentionFilter },
          usersById
        )
      ),
    [attentionFilter, keyword, releaseFilter, usersById, workflows]
  );

  const columns = useMemo(() => {
    const actions = (workflow: Workflow) => (
      <TableActionGroup
        className="agent-directory-actions"
        size="middle"
        actions={[
          {
            key: 'debug',
            type: 'link',
            label: '调试',
            ariaLabel: `调试 · ${workflow.name}`,
            onClick: () =>
              navigate(href(workflowEditorPath(tenantId, workflow.id, { view: 'debug' })))
          },
          {
            key: 'release',
            type: 'link',
            label: '版本',
            ariaLabel: `版本 · ${workflow.name}`,
            onClick: () =>
              navigate(href(workflowEditorPath(tenantId, workflow.id, { view: 'release' })))
          }
        ]}
      />
    );
    const release = (workflow: Workflow) => {
      const status = presentWorkflowReleaseStatus(workflow.releaseStatus);
      const tone = workflow.releaseStatus === 'beta' ? 'success' : (status.color ?? 'default');
      return (
        <Tag className="tenant-list-badge" data-tone={tone} color={tone} variant="filled">
          {status.label}
        </Tag>
      );
    };
    const updated = (workflow: Workflow) => {
      const actor = presentWorkflowActor(workflow.updatedBy, usersById);
      const time = formatActivityDateTime(workflow.updatedAt);
      return presentWorkflowUpdatedLine(actor.label, time);
    };
    const columns: ProColumns<Workflow>[] = [
      {
        title: '工作流',
        dataIndex: 'name',
        key: 'name',
        search: false,
        width: compact ? '100%' : undefined,
        render: (_dom, workflow) => (
          <>
            <WorkflowIdentityCell
              workflow={workflow}
              href={href(workflowEditorPath(tenantId, workflow.id))}
            />
            {compact && (
              <div className="agent-catalog-mobile">
                <div>{release(workflow)}</div>
                <WorkflowDraftCell workflow={workflow} />
                <WorkflowGraphCell workflow={workflow} />
                <WorkflowUsageCell workflow={workflow} />
                {updated(workflow)}
                {actions(workflow)}
              </div>
            )}
          </>
        )
      },
      {
        title: '发布',
        dataIndex: 'releaseStatus',
        key: 'releaseStatus',
        search: false,
        width: '18.75%',
        render: (_dom, workflow) => release(workflow)
      },
      {
        title: '草稿',
        dataIndex: 'attention',
        key: 'attention',
        search: false,
        width: '18.25%',
        render: (_dom, workflow) => (
          <div className="agent-catalog-stack">
            <WorkflowDraftCell workflow={workflow} />
            {workflow.updatedAt && <span className="agent-catalog-meta">{updated(workflow)}</span>}
          </div>
        )
      },
      {
        title: '节点',
        key: 'graph',
        search: false,
        width: '17%',
        render: (_dom, workflow) => <WorkflowGraphCell workflow={workflow} />
      },
      {
        title: '运行',
        key: 'usage',
        search: false,
        width: '14%',
        render: (_dom, workflow) => <WorkflowUsageCell workflow={workflow} />
      },
      {
        title: '操作',
        key: 'actions',
        valueType: 'option',
        width: '17.75%',
        disable: true,
        render: (_dom, workflow) => actions(workflow)
      }
    ];
    return compact ? columns.filter((column) => column.key === 'name') : columns;
  }, [compact, href, navigate, tenantId, usersById]);

  const ready = workflowList !== undefined;
  const importAction = (
    <Button
      color="primary"
      variant="filled"
      className="governance-import"
      onClick={() => setImportOpen(true)}
    >
      导入工作流
    </Button>
  );

  return (
    <ProPageContainer surface="admin">
      <div className="governance-page">
        <WorkflowCreateModal
          presentation="modal"
          open={searchParams.get('create') === 'workflow'}
          onCancel={() => {
            const next = new URLSearchParams(searchParams);
            next.delete('create');
            setSearchParams(next, { replace: true });
          }}
          onCreated={(workflow) =>
            navigate(href(workflowEditorPath(tenantId, workflow.id)), { replace: true })
          }
        />
        <Modal
          open={importOpen}
          className="enterprise-workflow-import"
          title={<RecordOverlayTitle icon={WorkflowIcon}>导入工作流</RecordOverlayTitle>}
          footer={null}
          onCancel={() => setImportOpen(false)}
          destroyOnHidden
          overlaySize="standard"
        >
          <ExternalWorkflowImportForm
            onCancel={() => setImportOpen(false)}
            onImported={(id) => {
              setImportOpen(false);
              navigate(href(workflowEditorPath(tenantId, id)));
            }}
          />
        </Modal>
        <PageHeader
          title="工作流管理"
          description="编排、调试和发布企业工作流。"
          actions={
            <>
              {compact && importAction}
              <IconButton
                label="刷新"
                icon={<RefreshCw size={16} aria-hidden />}
                loading={workflowsQuery.isFetching}
                onClick={() => void workflowsQuery.refetch()}
              />
            </>
          }
          primaryAction={
            <Button type="primary" onClick={openCreate}>
              新建工作流
            </Button>
          }
        />
        <PagePanel flush aria-label="工作流列表" aria-busy={workflowsQuery.isLoading}>
          <TenantListToolbar
            label="草稿状态"
            beforeSearch={!compact && importAction}
            moreFilterCount={releaseFilter === 'all' ? 0 : 1}
            value={attentionFilter}
            options={ATTENTION_OPTIONS.filter(
              ({ value }) =>
                value !== 'empty' ||
                attentionFilter === value ||
                workflows.some((item) => item.attention === value)
            )}
            onChange={(attention) => setFilter({ attention })}
            onReset={filtersActive ? clearFilters : undefined}
            search={{
              'aria-label': '搜索工作流',
              placeholder: '搜索工作流',
              value: keyword,
              onChange: (q) => setFilter({ q })
            }}
          >
            <Select<WorkflowReleaseFilter>
              aria-label="发布状态"
              className="governance-filter-select"
              value={releaseFilter}
              onChange={(release) => setFilter({ release })}
              options={RELEASE_OPTIONS}
            />
          </TenantListToolbar>
          {workflowsQuery.error && ready && (
            <StatusNotice as="div" tone="error" className="governance-panel-notice" role="alert">
              刷新失败，当前显示上次结果。
              <Button
                type="link"
                loading={workflowsQuery.isFetching}
                onClick={() => void workflowsQuery.refetch()}
              >
                重试
              </Button>
            </StatusNotice>
          )}
          {!workflowsQuery.isLoading && !ready ? (
            <ContentState
              tone="error"
              title="工作流列表加载失败"
              description={workflowsQuery.error?.message || undefined}
              actions={
                <Button
                  loading={workflowsQuery.isFetching}
                  onClick={() => void workflowsQuery.refetch()}
                >
                  重试
                </Button>
              }
            />
          ) : ready && filteredWorkflows.length === 0 ? (
            <ContentState
              icon={<WorkflowIcon size={32} aria-hidden />}
              title={filtersActive ? '没有匹配的工作流' : '还没有工作流'}
              description={
                filtersActive
                  ? '调整搜索词或状态后再试。'
                  : '新建或导入工作流后，即可在画布中编排节点。'
              }
              actions={
                filtersActive ? (
                  <Button onClick={clearFilters}>清除筛选</Button>
                ) : (
                  <Button type="primary" onClick={openCreate}>
                    新建工作流
                  </Button>
                )
              }
            />
          ) : (
            <DataProTable<Workflow>
              rowKey="id"
              className="governance-directory-table workflow-directory-table"
              search={false}
              cardBordered={false}
              columns={columns}
              dataSource={filteredWorkflows}
              loading={workflowsQuery.isLoading}
              columnsStateKey="tenant-workflow-list-v4"
              scroll={{ x: compact ? '100%' : 700 }}
              tableLayout="fixed"
              pagination={{
                current: Math.min(
                  Math.max(1, Math.ceil(filteredWorkflows.length / 20)),
                  Math.max(1, Math.trunc(Number(searchParams.get('page'))) || 1)
                ),
                pageSize: 20,
                onChange: (page) => {
                  const next = new URLSearchParams(searchParams);
                  if (page === 1) next.delete('page');
                  else next.set('page', String(page));
                  setSearchParams(next);
                },
                showSizeChanger: false,
                hideOnSinglePage: true,
                showTotal: (total) => `共 ${total} 个`
              }}
              options={false}
              toolBarRender={false}
              rowClassName="admin-row-clickable"
              onRow={(workflow) => ({
                onClick: (event) => {
                  if (isInteractiveTableTarget(event)) return;
                  navigate(href(workflowEditorPath(tenantId, workflow.id)));
                }
              })}
            />
          )}
          {ready && filteredWorkflows.length > 0 && filteredWorkflows.length <= 20 && (
            <div className="agent-catalog-count">当前显示 {filteredWorkflows.length} 条记录</div>
          )}
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}
