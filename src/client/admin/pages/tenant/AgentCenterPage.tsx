import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import {
  Button,
  ContentState,
  Drawer,
  Modal,
  Select,
  Tag,
  Typography
} from '@keeco/components/basic';
import { type ProColumns } from '@keeco/components/advanced/ProControls';
import { DetailSection, DetailSummary } from '@keeco/components/advanced/DetailLayout';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { Bot, Code2, GitBranch, Plus, Rocket, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import type { Agent } from '@keeco/shared/api/types/agentLifecycle';
import { useAgents } from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { useTenantAgentGrants } from '@keeco/plugins/agents/client/hooks/catalog';
import { DataProTable, ProPageContainer } from '@keeco/components/advanced';
import { TableActionGroup, type TableActionItem } from '@keeco/components';
import { agentImportStudioPath, agentStudioPath } from './agents/agentRoutes';
import { SandboxManifestGrantsTab } from './agents/components/SandboxManifestGrantsTab';
import { AgentGrantCreatePanel } from './agents/components/AgentGrantCreatePanel';
import {
  agentMatchesCatalog,
  findAgentGrant,
  presentAgentAuthorization,
  presentAgentEnvironmentStatus,
  presentAgentInspectionStatus,
  presentAgentReleaseStatus,
  presentCatalogRelease,
  presentCatalogSourceLine
} from '@keeco/plugins/authoring/client/agentWorkflow/model/agentCatalogPresentation';
import { formatActivityDateTime } from '@keeco/shared/format';
import {
  importStudioForAgent,
  isPlatformNativeAgent
} from '@keeco/plugins/authoring/client/agentWorkflow/model/agentStudioAccess';
import './AgentGovernancePages.css';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '../../routing';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';

const { Text } = Typography;

interface AgentQueryForm {
  keyword?: string;
}

const SOURCE_OPTIONS = [
  { value: 'all', label: '全部来源' },
  { value: 'native', label: '平台原生' },
  { value: 'git', label: 'Git 仓库' },
  { value: 'source', label: '源代码' },
  { value: 'oci', label: 'OCI 镜像（已停用）' },
  { value: 'template', label: '模板' }
];
const RELEASE_OPTIONS = [
  { value: 'all', label: '全部发布状态' },
  { value: 'not_released', label: '未发布' },
  { value: 'stable', label: '正式版已发布' },
  { value: 'beta', label: '测试版已发布' },
  { value: 'canary', label: '灰度版已发布' },
  { value: 'revoked', label: '已撤销' }
];
const PUBLISHED = new Set(['stable', 'beta', 'canary']);

function optionValue(options: { value: string }[], value: string | null) {
  return options.some((option) => option.value === value) ? value! : 'all';
}

function needsAttention(agent: Agent) {
  return (
    agent.inspectionStatus === 'failed' ||
    agent.inspectionStatus === 'blocked' ||
    agent.environmentStatus === 'needs_resolution' ||
    agent.environmentStatus === 'blocked'
  );
}

export function SemanticTag({ label, color }: { label: string; color?: string }) {
  return (
    <Tag color={color ?? 'default'} bordered={false}>
      {label}
    </Tag>
  );
}

export function canEditAgentFromLibrary(agent: Agent) {
  return isPlatformNativeAgent(agent.sourceKind) || Boolean(importStudioForAgent(agent.sourceKind));
}

type AgentAccessKind = 'native' | 'git';

const AGENT_ACCESS_METHODS = [
  {
    kind: 'native',
    title: '从空白开始',
    description: '配置目标、模型和可用工具',
    icon: Code2
  },
  {
    kind: 'git',
    title: 'Git 仓库',
    description: '从 GitHub、GitLab 或自建仓库导入',
    icon: GitBranch
  }
] as const;

export function agentEditPath(tenantId: string, agentId: string, sourceKind: Agent['sourceKind']) {
  const importStudio = importStudioForAgent(sourceKind);
  if (importStudio) {
    return agentImportStudioPath(tenantId, importStudio, { agentId });
  }
  return agentStudioPath(tenantId, agentId);
}

export function AgentIdentityCell({ agent, href }: { agent: Agent; href?: string }) {
  const name = assetDisplayView(agent).name.trim() || agent.id;

  return (
    <div className="agent-catalog-identity">
      {href ? (
        <Link to={href} className="agent-catalog-name">
          {name}
        </Link>
      ) : (
        <span className="agent-catalog-name">{name}</span>
      )}
      <span className="agent-catalog-meta">{presentCatalogSourceLine(agent)}</span>
    </div>
  );
}

function AgentGrantSummary({
  agent,
  grants,
  grantsLoading,
  editHref,
  requestsHref
}: {
  agent: Agent;
  grants: AvailableAgentGrant[] | undefined;
  grantsLoading: boolean;
  editHref?: string;
  requestsHref: string;
}) {
  const view = assetDisplayView(agent);
  const release =
    !agent.releaseStatus || agent.releaseStatus === 'not_released'
      ? { label: '未发布' }
      : {
          label: presentCatalogRelease(agent.releaseStatus),
          color: presentAgentReleaseStatus(agent.releaseStatus).color
        };
  const auth = grantsLoading ? undefined : presentAgentAuthorization(agent.id, grants);
  return (
    <DetailSummary
      icon={<Bot size={20} />}
      title={view.name.trim() || agent.id}
      meta={
        <>
          <SemanticTag {...release} />
          {auth && <SemanticTag label={auth.label} color={auth.color} />}
        </>
      }
      subtitle={presentCatalogSourceLine(agent)}
      actions={
        <>
          {editHref && (
            <Link className="agent-grant-summary-link" to={editHref}>
              编辑智能体
            </Link>
          )}
          <Link className="agent-grant-summary-link" to={requestsHref}>
            查看模型请求
          </Link>
        </>
      }
    />
  );
}

export default function AgentCenterPage() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tid: tenantId } = useAdminRouteQuery();

  const agentsQuery = useAgents();
  const grantsQuery = useTenantAgentGrants();
  const [createOpen, setCreateOpen] = useState(false);
  const [grantAgentId, setGrantAgentId] = useState<string>();
  const keyword = searchParams.get('q') ?? '';
  const source = optionValue(SOURCE_OPTIONS, searchParams.get('source'));
  const release = optionValue(RELEASE_OPTIONS, searchParams.get('release'));
  const grantFromQuery = searchParams.get('grant')?.trim() || undefined;

  useEffect(() => {
    if (grantFromQuery) setGrantAgentId(grantFromQuery);
  }, [grantFromQuery]);

  function setFilter(values: Partial<Record<'q' | 'source' | 'release', string>>) {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value && value !== 'all') next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true }
    );
  }
  const clearFilters = () => setFilter({ q: '', source: 'all', release: 'all' });

  const agentList = Array.isArray(agentsQuery.data) ? agentsQuery.data : undefined;
  const agents = useMemo(() => agentList ?? [], [agentList]);
  const filteredAgents = useMemo(
    () => agents.filter((agent) => agentMatchesCatalog(agent, { keyword, source, release })),
    [agents, keyword, release, source]
  );
  const filtersActive = Boolean(keyword.trim() || source !== 'all' || release !== 'all');
  const grantAgent = agents.find((agent) => agent.id === grantAgentId);
  const selectedGrant = grantAgentId ? findAgentGrant(grantAgentId, grantsQuery.data) : undefined;
  const publishedCount = agents.filter((agent) => PUBLISHED.has(agent.releaseStatus ?? '')).length;
  const grantedCount = agents.filter(
    (agent) => findAgentGrant(agent.id, grantsQuery.data)?.grant.status === 'enabled'
  ).length;
  const attentionCount = agents.filter(needsAttention).length;
  const refreshing = agentsQuery.isFetching || grantsQuery.isFetching;
  const refresh = () => void Promise.all([agentsQuery.refetch(), grantsQuery.refetch()]);

  function closeGrant() {
    setGrantAgentId(undefined);
    if (searchParams.has('grant')) {
      const next = new URLSearchParams(searchParams);
      next.delete('grant');
      setSearchParams(next, { replace: true });
    }
  }

  function chooseAccessMethod(kind: AgentAccessKind) {
    setCreateOpen(false);
    if (kind === 'native') {
      navigate(rebaseAdminHref(agentStudioPath(tenantId), pathname));
      return;
    }
    navigate(rebaseAdminHref(agentImportStudioPath(tenantId, kind), pathname));
  }

  const columns: ProColumns<Agent>[] = useMemo(
    () => [
      {
        title: '智能体',
        dataIndex: 'name',
        key: 'name',
        search: false,
        render: (_dom, agent) => (
          <AgentIdentityCell
            agent={agent}
            href={
              canEditAgentFromLibrary(agent)
                ? rebaseAdminHref(agentEditPath(tenantId, agent.id, agent.sourceKind), pathname)
                : undefined
            }
          />
        )
      },
      {
        title: '运行准备',
        key: 'readiness',
        search: false,
        width: 144,
        render: (_dom, agent) => {
          const inspection = presentAgentInspectionStatus(agent.inspectionStatus);
          const environment = presentAgentEnvironmentStatus(agent.environmentStatus);
          const environmentLabel =
            agent.environmentStatus === 'needs_resolution' ? '环境待完善' : environment.label;
          return (
            <div className="agent-catalog-stack">
              <SemanticTag {...inspection} />
              <span className="agent-catalog-meta">{environmentLabel}</span>
            </div>
          );
        }
      },
      {
        title: '发布',
        dataIndex: 'releaseStatus',
        key: 'releaseStatus',
        search: false,
        width: 160,
        render: (_dom, agent) => {
          if (!agent.releaseStatus || agent.releaseStatus === 'not_released') {
            return <SemanticTag label="未发布" />;
          }
          return (
            <div className="agent-catalog-stack">
              <SemanticTag
                label={presentCatalogRelease(agent.releaseStatus)}
                color={presentAgentReleaseStatus(agent.releaseStatus).color}
              />
              {agent.releaseStatus !== 'revoked' && agent.publishedAt && (
                <span className="agent-catalog-meta">
                  {formatActivityDateTime(agent.publishedAt)}
                </span>
              )}
            </div>
          );
        }
      },
      {
        title: '使用授权',
        key: 'authorization',
        search: false,
        width: 144,
        render: (_dom, agent) => {
          if (grantsQuery.error || grantsQuery.isLoading)
            return <Text type="secondary">{grantsQuery.error ? '读取失败' : '加载中…'}</Text>;
          const auth = presentAgentAuthorization(agent.id, grantsQuery.data);
          return (
            <div className="agent-catalog-stack">
              <SemanticTag label={auth.label} color={auth.color} />
              {auth.detail ? <span className="agent-catalog-meta">{auth.detail}</span> : null}
            </div>
          );
        }
      },
      {
        title: '操作',
        key: 'actions',
        valueType: 'option',
        width: 176,
        fixed: 'right',
        disable: true,
        render: (_dom, agent) => {
          const name = assetDisplayView(agent).name.trim() || agent.id;
          const actions: TableActionItem[] = [
            {
              key: 'grant',
              label: '管理授权',
              ariaLabel: `管理授权 · ${name}`,
              onClick: () => setGrantAgentId(agent.id)
            },
            {
              key: 'requests',
              label: '查看模型请求',
              onClick: () =>
                navigate(
                  rebaseAdminHref(tenantRoute(tenantId, 'traces', { agentId: agent.id }), pathname)
                )
            }
          ];
          return (
            <TableActionGroup
              className="agent-directory-actions"
              actions={actions}
              maxVisible={1}
              moreLabel={`更多操作 · ${name}`}
              size="middle"
            />
          );
        }
      }
    ],
    [grantsQuery.data, grantsQuery.error, grantsQuery.isLoading, navigate, pathname, tenantId]
  );

  const createAgent = (
    <Button
      type="primary"
      icon={<Plus size={16} aria-hidden />}
      onClick={() => setCreateOpen(true)}
    >
      新建智能体
    </Button>
  );
  const agentsReady = agentList !== undefined;

  return (
    <ProPageContainer surface="admin">
      <div className="governance-page">
        <PageHeader
          title="智能体管理"
          description="创建和发布企业智能体，并设置成员的使用范围。"
          actions={
            <>
              <EnterpriseCreatorReviewEntry kind="agent" tenantId={tenantId} />
              <Button loading={refreshing} onClick={refresh}>
                刷新
              </Button>
            </>
          }
          primaryAction={createAgent}
        />
        <MetricGrid label="智能体概况">
          <MetricCard
            label="智能体"
            icon={Bot}
            loading={agentsQuery.isLoading}
            unavailable={!agentsReady}
            value={agents.length.toLocaleString()}
            unit="个"
            meta={
              agentsReady
                ? `平台原生 ${agents.filter((agent) => isPlatformNativeAgent(agent.sourceKind)).length} 个`
                : '列表暂不可用'
            }
          />
          <MetricCard
            label="已发布"
            icon={Rocket}
            loading={agentsQuery.isLoading}
            unavailable={!agentsReady}
            value={publishedCount.toLocaleString()}
            unit="个"
            meta={agentsReady ? `未发布 ${agents.length - publishedCount} 个` : '列表暂不可用'}
          />
          <MetricCard
            label="成员可用"
            icon={ShieldCheck}
            tone="success"
            loading={agentsQuery.isLoading || grantsQuery.isLoading}
            unavailable={!agentsReady || !grantsQuery.data}
            value={grantedCount.toLocaleString()}
            unit="个"
            meta={grantsQuery.data ? '已授权并启用' : '授权记录暂不可用'}
          />
          <MetricCard
            label="需要处理"
            icon={TriangleAlert}
            tone={attentionCount ? 'warning' : 'neutral'}
            loading={agentsQuery.isLoading}
            unavailable={!agentsReady}
            value={attentionCount.toLocaleString()}
            unit="个"
            meta="检查未通过或运行环境待完善"
          />
        </MetricGrid>
        <PagePanel flush aria-label="智能体列表" aria-busy={agentsQuery.isLoading}>
          <div className="governance-filter-bar">
            <UnifiedSearchInput
              className="governance-filter-search"
              aria-label="搜索智能体"
              placeholder="搜索名称、简介或来源"
              value={keyword}
              onChange={(q) => setFilter({ q })}
            />
            <Select
              aria-label="来源"
              value={source}
              className="governance-filter-select"
              options={SOURCE_OPTIONS}
              onChange={(value: string) => setFilter({ source: value })}
            />
            <Select
              aria-label="发布状态"
              value={release}
              className="governance-filter-select"
              options={RELEASE_OPTIONS}
              onChange={(value: string) => setFilter({ release: value })}
            />
            {filtersActive && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
            <PageActionsSlot />
          </div>
          {grantsQuery.error && (
            <StatusNotice as="div" tone="warning" className="governance-panel-notice" role="alert">
              使用授权读取失败，授权列暂不可用。
              <Button
                type="link"
                loading={grantsQuery.isFetching}
                onClick={() => void grantsQuery.refetch()}
              >
                重试
              </Button>
            </StatusNotice>
          )}
          {agentsQuery.error && agentsReady && (
            <StatusNotice as="div" tone="error" className="governance-panel-notice" role="alert">
              刷新失败，当前显示上次结果。
              <Button
                type="link"
                loading={agentsQuery.isFetching}
                onClick={() => void agentsQuery.refetch()}
              >
                重试
              </Button>
            </StatusNotice>
          )}
          {!agentsQuery.isLoading && !agentsReady ? (
            <ContentState
              tone="error"
              title="智能体列表加载失败"
              description={agentsQuery.error?.message || undefined}
              actions={
                <Button loading={agentsQuery.isFetching} onClick={() => void agentsQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : agentsReady && filteredAgents.length === 0 ? (
            <ContentState
              icon={<Bot size={32} aria-hidden />}
              title={filtersActive ? '没有匹配的智能体' : '还没有智能体'}
              description={
                filtersActive
                  ? '调整搜索词、来源或发布状态后再试。'
                  : '从空白开始配置，或从 Git 仓库导入智能体。'
              }
              actions={
                filtersActive ? (
                  <Button onClick={clearFilters}>清除筛选</Button>
                ) : (
                  <Button type="primary" onClick={() => setCreateOpen(true)}>
                    新建智能体
                  </Button>
                )
              }
            />
          ) : (
            <DataProTable<Agent, AgentQueryForm>
              rowKey="id"
              className="governance-table"
              search={false}
              cardBordered={false}
              columns={columns}
              dataSource={filteredAgents}
              loading={agentsQuery.isLoading}
              columnsStateKey="tenant-agent-center-v2"
              scroll={{ x: 'max-content' }}
              pagination={{
                defaultPageSize: 20,
                showSizeChanger: false,
                hideOnSinglePage: true,
                showTotal: (total) => `共 ${total} 个`
              }}
              options={false}
              toolBarRender={false}
              rowClassName="admin-row-clickable"
              onRow={(agent) => ({
                onClick: (event) => {
                  const target = event.target;
                  if (target instanceof Element && target.closest('a, button, [role="menuitem"]'))
                    return;
                  setGrantAgentId(agent.id);
                }
              })}
            />
          )}
        </PagePanel>
      </div>

      <Drawer
        open={Boolean(grantAgentId)}
        title="使用授权"
        overlaySize="standard"
        destroyOnHidden
        onClose={closeGrant}
      >
        {grantAgent ? (
          <div className="agent-grant-drawer">
            <AgentGrantSummary
              agent={grantAgent}
              grants={grantsQuery.data}
              grantsLoading={grantsQuery.isLoading}
              editHref={
                canEditAgentFromLibrary(grantAgent)
                  ? rebaseAdminHref(
                      agentEditPath(tenantId, grantAgent.id, grantAgent.sourceKind),
                      pathname
                    )
                  : undefined
              }
              requestsHref={rebaseAdminHref(
                tenantRoute(tenantId, 'traces', { agentId: grantAgent.id }),
                pathname
              )}
            />
            {selectedGrant ? (
              <SandboxManifestGrantsTab
                grantEntry={selectedGrant}
                packageKey={selectedGrant.release.key}
                disabled={grantsQuery.isLoading}
              />
            ) : grantsQuery.error ? (
              <ContentState
                tone="error"
                title="授权记录读取失败"
                description={grantsQuery.error.message || undefined}
                actions={
                  <Button
                    loading={grantsQuery.isFetching}
                    onClick={() => void grantsQuery.refetch()}
                  >
                    重试
                  </Button>
                }
              />
            ) : grantsQuery.isLoading ? (
              <ContentState busy title="正在读取授权记录" />
            ) : (
              <DetailSection
                title="创建授权"
                description="选择一个已发布版本和可见范围，范围内的成员即可使用。"
              >
                <AgentGrantCreatePanel
                  key={grantAgent.id}
                  agent={grantAgent}
                  publishHref={
                    isPlatformNativeAgent(grantAgent.sourceKind)
                      ? rebaseAdminHref(
                          agentStudioPath(tenantId, grantAgent.id, { publish: true }),
                          pathname
                        )
                      : undefined
                  }
                />
              </DetailSection>
            )}
          </div>
        ) : agentsReady ? (
          <ContentState
            title="找不到这个智能体"
            description="它可能已被删除，或当前账号无权查看。"
            actions={<Button onClick={closeGrant}>返回智能体列表</Button>}
          />
        ) : agentsQuery.error ? (
          <ContentState
            tone="error"
            title="智能体读取失败"
            description={agentsQuery.error.message || undefined}
            actions={
              <Button loading={agentsQuery.isFetching} onClick={() => void agentsQuery.refetch()}>
                重试
              </Button>
            }
          />
        ) : (
          <ContentState busy title="正在读取智能体" />
        )}
      </Drawer>

      <Modal
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        footer={null}
        title="新建智能体"
        overlaySize="compact"
        centered
        destroyOnHidden
      >
        <div className="agent-access-grid">
          {AGENT_ACCESS_METHODS.map(({ kind, title, description, icon: Icon }) => (
            <ControlButton
              key={kind}
              htmlType="button"
              className="agent-access-card"
              onClick={() => chooseAccessMethod(kind)}
            >
              <span className="agent-access-card-icon" aria-hidden>
                <Icon size={22} />
              </span>
              <span className="agent-access-card-main">
                <strong>{title}</strong>
                <Text type="secondary">{description}</Text>
              </span>
            </ControlButton>
          ))}
        </div>
      </Modal>
    </ProPageContainer>
  );
}
