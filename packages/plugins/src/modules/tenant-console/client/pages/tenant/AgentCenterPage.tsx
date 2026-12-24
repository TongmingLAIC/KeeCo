import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { agentGrants } from '@keeco/shared/pluginUI/agentGrants';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { GitImportOverlay, SourceImportOptions } from './agents/AgentImportStudioPage';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  Button,
  ContentState,
  Drawer,
  IconButton,
  Input,
  ListItemButton,
  Modal,
  Select,
  Tag,
  Typography
} from '@keeco/components/basic';
import { type ProColumns } from '@keeco/components/advanced/ProControls';
import { DetailSection, DetailSummary } from '@keeco/components/advanced/DetailLayout';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import {
  Bot,
  ChevronRight,
  FileCode2,
  FolderOpen,
  RefreshCw,
  Send,
  UserCheck,
  UserRoundKey
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useCan } from '@keeco/shared/auth';
import {
  ManagementToolbarContext,
  ManagementScopeContext
} from '@keeco/shared/auth/ManagementScopeContext';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import type { Agent, AgentDeletionCounts } from '@keeco/shared/api/types/agentLifecycle';

import { DataProTable, ProPageContainer } from '@keeco/components/advanced';
import { TableActionGroup, type TableActionItem } from '@keeco/components';
import { agentImportStudioPath, agentStudioPath } from './agents/agentRoutes';
import { AgentGrantDrawer } from './agents/components/AgentGrantDrawer';
import { RecordOverlayTitle } from './RecordOverlayTitle';
import { AgentGrantCreatePanel } from './agents/components/AgentGrantCreatePanel';
import { formatActivityDateTime } from '@keeco/shared/format';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';
import { TenantListToolbar } from './TenantListToolbar';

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
  { value: 'stable', label: '正式版已发布' },
  { value: 'beta', label: '测试版已发布' },
  { value: 'canary', label: '灰度版已发布' },
  { value: 'not_released', label: '未发布' },
  { value: 'revoked', label: '已撤销' }
];
const PAGE_SIZE = 20;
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
    <Tag color={color ?? 'default'} variant="filled">
      {label}
    </Tag>
  );
}

export function canEditAgentFromLibrary(agent: Agent) {
  return (
    !!agentAuthoring &&
    (agentAuthoring.isPlatformNativeAgent(agent.sourceKind) ||
      Boolean(agentAuthoring.importStudioForAgent(agent.sourceKind)))
  );
}

type AgentAccessKind = 'native' | 'git' | 'source';

const accessModalSlots = {
  container: 'agent-modal-container',
  header: 'agent-modal-header',
  close: 'agent-modal-close',
  footer: 'agent-modal-footer'
};

const AGENT_ACCESS_METHODS = [
  {
    kind: 'native',
    title: '从空白开始',
    description: '配置说明、模型与可用能力。',
    icon: Bot
  },
  {
    kind: 'git',
    title: '从 Git 仓库导入',
    description: '指定仓库和提交，导入已有代码。',
    icon: FileCode2
  },
  {
    kind: 'source',
    title: '从源代码导入',
    description: '查看当前支持的源代码导入方式。',
    icon: FolderOpen
  }
] as const;

export function agentEditPath(tenantId: string, agentId: string, sourceKind: Agent['sourceKind']) {
  const importStudio = agentAuthoring?.importStudioForAgent(sourceKind);
  if (importStudio) {
    return agentImportStudioPath(tenantId, importStudio, { agentId });
  }
  return agentStudioPath(tenantId, agentId);
}

export function AgentIdentityCell({ agent, href }: { agent: Agent; href?: string }) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { presentCatalogSourceLine, useResolvedAvatarUrl } = agentAuthoring;

  const view = assetDisplayView(agent);
  const name = view.name.trim() || agent.id;
  const source = presentCatalogSourceLine(agent);
  const description = PUBLISHED.has(agent.releaseStatus ?? '') && view.description?.trim();
  const avatarUrl = useResolvedAvatarUrl(agent.avatarRef ?? null);

  return (
    <div className="agent-catalog-identity">
      <span className="agent-catalog-avatar" data-avatar-state={avatarUrl ? 'image' : 'initial'}>
        {avatarUrl ? (
          <img src={avatarUrl} alt="" loading="lazy" />
        ) : (
          <SpectrumIcon name="agent" size={20} />
        )}
      </span>
      <div className="agent-catalog-stack">
        {href ? (
          <Link to={href} className="agent-catalog-name">
            {name}
          </Link>
        ) : (
          <span className="agent-catalog-name">{name}</span>
        )}
        <span
          className="agent-catalog-meta"
          title={description ? `${source} · ${description}` : source}
        >
          {description || source}
        </span>
      </div>
    </div>
  );
}

/** Hard delete: preview lists exactly what the server will remove, typed-name confirmation. */
export function AgentDeleteDialog({
  agent,
  onClose,
  onDeleted
}: {
  agent: Agent;
  onClose: () => void;
  onDeleted: () => void;
}) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { agentLifecycleApi } = agentAuthoring;

  const agentName = assetDisplayView(agent).name.trim() || agent.id;
  const [preview, setPreview] = useState<AgentDeletionCounts>();
  const [previewError, setPreviewError] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  useEffect(() => {
    let active = true;
    setPreviewError('');
    void agentLifecycleApi
      .getDeletionPreview(agent.id)
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch((cause) => {
        if (active) setPreviewError(cause instanceof Error ? cause.message : '读取删除预览失败');
      });
    return () => {
      active = false;
    };
  }, [agent.id]);
  async function confirm() {
    if (working.current || confirmText.trim() !== agentName) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await agentLifecycleApi.deleteAgent(agent.id);
      onDeleted();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败，请重试。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const matched = confirmText.trim() === agentName && agentName.length > 0;
  return (
    <Modal
      open
      title="删除智能体"
      onCancel={() => {
        if (!busy) onClose();
      }}
      onOk={() => void confirm()}
      okText="删除"
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ danger: true, disabled: !matched }}
      mask={{ closable: false }}
      keyboard={!busy}
      closable={!busy}
    >
      <p className="agent-catalog-meta">{agentName}</p>
      <StatusNotice as="p" tone="error" role="alert">
        删除将永久移除智能体及其发布、安装与准入历史记录，无法恢复。此操作不可撤销。
      </StatusNotice>
      <ul className="agent-delete-preview-list">
        <li>{preview ? `将删除 ${preview.releases} 个发布版本` : '发布版本读取中…'}</li>
        {preview && preview.installations > 0 ? (
          <li>将卸载 {preview.installations} 个安装</li>
        ) : null}
        {preview && preview.candidates > 0 ? <li>将删除 {preview.candidates} 个候选</li> : null}
        {preview && preview.constructionRuns > 0 ? (
          <li>将删除 {preview.constructionRuns} 条构建记录</li>
        ) : null}
        {preview && preview.revisions > 0 ? <li>将删除 {preview.revisions} 个修订</li> : null}
      </ul>
      <label className="agent-delete-confirm-input">
        输入智能体名称确认删除
        <Input
          autoFocus
          aria-label="输入智能体名称确认删除"
          placeholder={agentName}
          maxLength={120}
          value={confirmText}
          disabled={busy}
          onChange={(event) => setConfirmText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void confirm();
            }
          }}
        />
      </label>
      {previewError ? (
        <StatusNotice as="p" tone="warning" role="status">
          {previewError}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </Modal>
  );
}

function AgentReadiness({ agent }: { agent: Agent }) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { presentAgentInspectionStatus, presentAgentEnvironmentStatus } = agentAuthoring;

  const inspection = presentAgentInspectionStatus(agent.inspectionStatus);
  const environment = presentAgentEnvironmentStatus(agent.environmentStatus);
  return (
    <div className="agent-catalog-stack">
      {inspection.color && inspection.color !== 'success' ? (
        <SemanticTag {...inspection} />
      ) : (
        inspection.label
      )}
      {agent.environmentStatus && !['platform', 'ready'].includes(agent.environmentStatus) && (
        <span className="agent-catalog-meta">
          {agent.environmentStatus === 'needs_resolution' ? '环境待完善' : environment.label}
        </span>
      )}
    </div>
  );
}

function AgentRelease({ agent }: { agent: Agent }) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { presentAgentReleaseStatus, presentCatalogRelease } = agentAuthoring;

  const tone =
    agent.releaseStatus === 'beta'
      ? 'success'
      : (presentAgentReleaseStatus(agent.releaseStatus).color ?? 'default');
  return (
    <div className="agent-catalog-stack">
      <Tag className="tenant-list-badge" variant="filled" data-tone={tone} color={tone}>
        {presentCatalogRelease(agent.releaseStatus)}
      </Tag>
      {PUBLISHED.has(agent.releaseStatus ?? '') && agent.publishedAt && (
        <span className="agent-catalog-meta">{formatActivityDateTime(agent.publishedAt)}</span>
      )}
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
  if (!agentAuthoring) return <UnavailableSurface />;
  const {
    presentCatalogRelease,
    presentAgentReleaseStatus,
    presentAgentAuthorization,
    presentCatalogSourceLine
  } = agentAuthoring;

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
          {PUBLISHED.has(agent.releaseStatus ?? '') && agent.publishedAt && (
            <span className="agent-catalog-meta">{formatActivityDateTime(agent.publishedAt)}</span>
          )}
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
  if (!agentAuthoring || !agentGrants) return <UnavailableSurface />;
  const {
    useAgents,
    agentMatchesCatalog,
    findAgentGrant,
    presentAgentAuthorization,
    isPlatformNativeAgent
  } = agentAuthoring;
  const { useTenantAgentGrants } = agentGrants;

  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tid: tenantId } = useAdminRouteQuery();
  const tenantName = useContext(ManagementToolbarContext)?.name;
  const compact = useMobileForm();

  const agentsQuery = useAgents();
  const canManage = useCan('agent.manage');
  const canGrant = useCan('capability.policy.manage');
  const shared = useContext(ManagementScopeContext)?.kind !== 'personal';
  const grantsQuery = useTenantAgentGrants(undefined, { enabled: canManage });
  const [createOpen, setCreateOpen] = useState(false);
  const [importKind, setImportKind] = useState<'git' | 'source'>();
  const [deleteTarget, setDeleteTarget] = useState<Agent>();
  const keyword = searchParams.get('q') ?? '';
  const source = optionValue(SOURCE_OPTIONS, searchParams.get('source'));
  const release = optionValue(RELEASE_OPTIONS, searchParams.get('release'));
  const attentionOnly = searchParams.get('attention') === '1';
  const grantAgentId = searchParams.get('grant')?.trim();
  const setGrantAgentId = useCallback(
    (id?: string) => {
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (id) next.set('grant', id);
          else next.delete('grant');
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  function setFilter(values: Partial<Record<'q' | 'source' | 'release' | 'attention', string>>) {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [key, value] of Object.entries(values)) {
          if (value && (key === 'q' || value !== 'all')) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true }
    );
  }
  const clearFilters = () => setFilter({ q: '', source: 'all', release: 'all', attention: '' });

  const agentList = canRetainQueryData(agentsQuery.error) ? agentsQuery.data : undefined;
  const agents = useMemo(() => agentList ?? [], [agentList]);
  const filteredAgents = useMemo(
    () =>
      agents.filter(
        (agent) =>
          (!attentionOnly || needsAttention(agent)) &&
          agentMatchesCatalog(agent, { keyword, source, release })
      ),
    [agents, attentionOnly, keyword, release, source]
  );
  const filtersActive = Boolean(
    keyword.trim() || source !== 'all' || release !== 'all' || attentionOnly
  );
  const releaseOptions = RELEASE_OPTIONS.filter(
    ({ value }) =>
      value === release ||
      (value !== 'canary' && value !== 'revoked') ||
      agents.some((agent) => agent.releaseStatus === value)
  );
  const grantAgent = agents.find((agent) => agent.id === grantAgentId);
  const grants = canManage && agentList && !grantsQuery.error ? grantsQuery.data : undefined;
  const selectedGrant = grantAgentId ? findAgentGrant(grantAgentId, grants) : undefined;
  const publishedCount = agents.filter((agent) => PUBLISHED.has(agent.releaseStatus ?? '')).length;
  const memberGrants = agents.flatMap((agent) => {
    const entry = findAgentGrant(agent.id, grants);
    if (!entry || entry.grant.status !== 'enabled' || entry.release.status !== 'published')
      return [];
    const { visibility } = entry.grant;
    return visibility.scope === 'tenant' ||
      (visibility.scope === 'users' && visibility.userIds.length)
      ? [entry.grant]
      : [];
  });
  const installedCount = memberGrants.filter((grant) => grant.installationId).length;
  const attentionCount = agents.filter(needsAttention).length;
  const refreshing = agentsQuery.isFetching || (canManage && grantsQuery.isFetching);
  const refresh = () => {
    void agentsQuery.refetch();
    if (canManage) void grantsQuery.refetch();
  };

  function closeGrant() {
    setGrantAgentId();
  }

  function chooseAccessMethod(kind: AgentAccessKind) {
    setCreateOpen(false);
    if (kind === 'native') {
      navigate(rebaseAdminHref(agentStudioPath(tenantId), pathname));
      return;
    }
    setImportKind(kind);
  }

  const columns = useMemo<ProColumns<Agent>[]>(() => {
    const authorization = (agent: Agent) => {
      if (grantsQuery.error || grantsQuery.isLoading)
        return <Text type="secondary">{grantsQuery.error ? '读取失败' : '加载中…'}</Text>;
      const auth = presentAgentAuthorization(agent.id, grantsQuery.data);
      if (!auth.detail) return <Text type="secondary">{auth.label}</Text>;
      const entry = findAgentGrant(agent.id, grantsQuery.data);
      if (entry?.grant.status === 'enabled' && entry.release.status === 'published') {
        return (
          <div className="agent-catalog-stack">
            <span>{entry.grant.visibility.scope === 'tenant' ? '企业全员' : auth.detail}</span>
            {!entry.grant.installationId && (
              <span className="agent-catalog-meta">待安装授权版本</span>
            )}
          </div>
        );
      }
      return (
        <div className="agent-catalog-stack">
          <SemanticTag label={auth.label} color={auth.color} />
          <span className="agent-catalog-meta">{auth.detail}</span>
        </div>
      );
    };
    const columns: ProColumns<Agent>[] = [
      {
        title: '智能体',
        dataIndex: 'name',
        key: 'name',
        search: false,
        render: (_dom, agent) => (
          <>
            <AgentIdentityCell
              agent={agent}
              href={
                canEditAgentFromLibrary(agent)
                  ? rebaseAdminHref(agentEditPath(tenantId, agent.id, agent.sourceKind), pathname)
                  : undefined
              }
            />
            {compact && (
              <div className="agent-catalog-mobile">
                <AgentRelease agent={agent} />
                <AgentReadiness agent={agent} />
                {canManage && <div>授权范围 · {authorization(agent)}</div>}
              </div>
            )}
          </>
        )
      },
      {
        title: '运行准备',
        key: 'readiness',
        search: false,
        width: '18.75%',
        render: (_dom, agent) => <AgentReadiness agent={agent} />
      },
      {
        title: '发布',
        dataIndex: 'releaseStatus',
        key: 'releaseStatus',
        search: false,
        width: '18.25%',
        render: (_dom, agent) => <AgentRelease agent={agent} />
      },
      {
        title: '使用授权',
        key: 'authorization',
        search: false,
        width: '17%',
        render: (_dom, agent) => authorization(agent)
      },
      {
        title: '操作',
        key: 'actions',
        valueType: 'option',
        width: compact ? 120 : '17.75%',
        fixed: 'right',
        disable: true,
        render: (_dom, agent) => {
          const name = assetDisplayView(agent).name.trim() || agent.id;
          const actions: TableActionItem[] = [];
          if (agent.releaseStatus === 'not_released' && canEditAgentFromLibrary(agent)) {
            actions.push({
              key: 'edit',
              label: '编辑',
              type: 'link',
              ariaLabel: `编辑 · ${name}`,
              onClick: () =>
                navigate(
                  rebaseAdminHref(agentEditPath(tenantId, agent.id, agent.sourceKind), pathname)
                )
            });
          }
          if (canManage) {
            actions.push({
              key: 'grant',
              label: '管理授权',
              type: 'link',
              ariaLabel: `管理授权 · ${name}`,
              onClick: () => setGrantAgentId(agent.id)
            });
          }
          actions.push({
            key: 'requests',
            label: '查看模型请求',
            onClick: () =>
              navigate(
                rebaseAdminHref(tenantRoute(tenantId, 'traces', { agentId: agent.id }), pathname)
              )
          });
          actions.push({
            key: 'delete',
            label: '删除',
            ariaLabel: `删除 · ${name}`,
            danger: true,
            onClick: () => setDeleteTarget(agent)
          });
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
    ];
    return columns.filter((column) =>
      compact
        ? column.key === 'name' || column.key === 'actions'
        : canManage || column.key !== 'authorization'
    );
  }, [
    compact,
    canManage,
    setGrantAgentId,
    grantsQuery.data,
    grantsQuery.error,
    grantsQuery.isLoading,
    navigate,
    pathname,
    tenantId
  ]);

  const createAgent = (
    <Button type="primary" onClick={() => setCreateOpen(true)}>
      新建智能体
    </Button>
  );
  const agentsReady = agentList !== undefined;
  const grantsReady = agentsReady && Boolean(grants);
  const grantSummary = grantAgent && (
    <AgentGrantSummary
      agent={grantAgent}
      grants={grants}
      grantsLoading={!grants}
      editHref={
        canEditAgentFromLibrary(grantAgent)
          ? rebaseAdminHref(agentEditPath(tenantId, grantAgent.id, grantAgent.sourceKind), pathname)
          : undefined
      }
      requestsHref={rebaseAdminHref(
        tenantRoute(tenantId, 'traces', { agentId: grantAgent.id }),
        pathname
      )}
    />
  );

  return (
    <ProPageContainer surface="admin">
      <div className="governance-page agent-catalog">
        <PageHeader
          title="智能体管理"
          description="创建和发布企业智能体，并设置成员的使用范围。"
          actions={
            <>
              <EnterpriseCreatorReviewEntry kind="agent" tenantId={tenantId} />
              <IconButton
                label="刷新"
                icon={<RefreshCw size={16} />}
                loading={refreshing}
                onClick={refresh}
              />
            </>
          }
          primaryAction={createAgent}
        />
        <MetricGrid label="智能体概况">
          <MetricCard
            label="智能体"
            icon={Bot}
            tone="primary"
            loading={agentsQuery.isLoading}
            unavailable={!agentsReady}
            value={agents.length.toLocaleString()}
            unit="个"
            meta={tenantName}
          />
          <MetricCard
            label="已发布"
            icon={Send}
            tone="primary"
            loading={agentsQuery.isLoading}
            unavailable={!agentsReady}
            value={publishedCount.toLocaleString()}
            unit="个"
            meta={agentsReady ? `另有 ${agents.length - publishedCount} 个未发布` : undefined}
          />
          {canManage && (
            <MetricCard
              label="已向成员授权"
              icon={UserCheck}
              tone="primary"
              loading={agentsQuery.isLoading || grantsQuery.isLoading}
              unavailable={!grantsReady}
              value={memberGrants.length.toLocaleString()}
              unit="个"
              meta={
                grantsReady
                  ? `${installedCount} 个已安装 · ${memberGrants.length - installedCount} 个待安装`
                  : undefined
              }
            />
          )}
        </MetricGrid>
        <PagePanel flush aria-label="智能体列表" aria-busy={agentsQuery.isLoading}>
          <TenantListToolbar
            label="发布状态"
            moreFilterCount={source === 'all' ? 0 : 1}
            options={releaseOptions}
            value={release}
            onChange={(value) => setFilter({ release: value })}
            search={{
              'aria-label': '搜索智能体',
              placeholder: '搜索智能体',
              value: keyword,
              onChange: (q) => setFilter({ q })
            }}
            onReset={filtersActive ? clearFilters : undefined}
          >
            <Select
              aria-label="来源"
              value={source}
              className="agent-catalog-source"
              options={SOURCE_OPTIONS}
              onChange={(value: string) => setFilter({ source: value })}
            />
          </TenantListToolbar>
          {agentsReady && (attentionCount > 0 || attentionOnly) && (
            <StatusNotice
              tone="warning"
              className="governance-panel-notice"
              actions={
                <Button
                  type="link"
                  onClick={() => setFilter({ attention: attentionOnly ? '' : '1' })}
                >
                  {attentionOnly ? '取消仅看待处理' : '仅看待处理'}
                </Button>
              }
            >
              {attentionCount} 个智能体检查未通过或运行环境待完善
            </StatusNotice>
          )}
          {canManage && grantsQuery.error && (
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
              className="governance-directory-table agent-catalog-table"
              search={false}
              cardBordered={false}
              columns={columns}
              dataSource={filteredAgents}
              loading={agentsQuery.isLoading}
              columnsStateKey="tenant-agent-center-v2"
              tableLayout="fixed"
              scroll={{ x: compact ? '100%' : 700 }}
              pagination={{
                defaultPageSize: PAGE_SIZE,
                showSizeChanger: false,
                hideOnSinglePage: true,
                showTotal: (total) => `共 ${total} 个`
              }}
              options={false}
              toolBarRender={false}
              rowClassName={
                canManage ? 'agent-directory-row admin-row-clickable' : 'agent-directory-row'
              }
              onRow={(agent) => ({
                onClick: (event) => {
                  if (!canManage) return;
                  const target = event.target;
                  if (target instanceof Element && target.closest('a, button, [role="menuitem"]'))
                    return;
                  setGrantAgentId(agent.id);
                }
              })}
            />
          )}
          {agentsReady && filteredAgents.length > 0 && filteredAgents.length <= PAGE_SIZE && (
            <div className="agent-catalog-count">当前显示 {filteredAgents.length} 条记录</div>
          )}
        </PagePanel>
      </div>

      {selectedGrant && grantAgent && agentsReady ? (
        <AgentGrantDrawer
          key={selectedGrant.grant.grantId}
          grantEntry={selectedGrant}
          resourceAction={
            canGrant &&
            shared && (
              <Link
                to={rebaseAdminHref(
                  tenantRoute(tenantId, 'resource-grants', {
                    resourceKind: 'Agent',
                    resource: grantAgent.id
                  }),
                  pathname
                )}
              >
                管理资源授权
              </Link>
            )
          }
          name={assetDisplayView(grantAgent).name.trim() || grantAgent.id}
          tenantName={tenantName}
          disabled={grantsQuery.isFetching}
          onClose={closeGrant}
        >
          {grantSummary}
        </AgentGrantDrawer>
      ) : (
        <Drawer
          open={Boolean(grantAgentId)}
          title={<RecordOverlayTitle icon={UserRoundKey}>使用授权</RecordOverlayTitle>}
          overlaySize="standard"
          destroyOnHidden
          onClose={closeGrant}
        >
          {!canManage ? (
            <ContentState
              title="无权管理智能体授权"
              description="请联系企业管理员分配智能体管理权限。"
              actions={<Button onClick={closeGrant}>返回智能体列表</Button>}
            />
          ) : grantAgent && !agentsQuery.error ? (
            <div className="agent-grant-drawer">
              {grantSummary}
              {grantsQuery.error ? (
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
                  description={
                    canGrant && shared
                      ? '选择发布版本和可见范围。安装后可在「安全与审计 → 资源授权」中分配使用权限。'
                      : '选择发布版本和可见范围。成员使用前还需安装对应版本。'
                  }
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
      )}

      <Modal
        open={createOpen}
        className="agent-access-modal"
        classNames={{ ...accessModalSlots, mask: 'enterprise-creation-backdrop' }}
        onCancel={() => setCreateOpen(false)}
        footer={
          <Button color="primary" variant="filled" onClick={() => setCreateOpen(false)}>
            取消
          </Button>
        }
        title={<span className="agent-access-heading">选择智能体创建方式</span>}
        overlaySize="standard"
        centered
        destroyOnHidden
      >
        <p className="agent-access-caption">选择创建方式，配置完成后再分配使用权限。</p>
        <div className="agent-access-grid">
          {AGENT_ACCESS_METHODS.map(({ kind, title, description, icon: Icon }) => (
            <ListItemButton
              key={kind}
              variant="card"
              data-kind={kind}
              className="agent-access-card"
              onClick={() => chooseAccessMethod(kind)}
            >
              <span className="agent-access-card-icon" aria-hidden>
                <Icon size={26} />
              </span>
              <span className="agent-access-card-main">
                <strong>{title}</strong>
                <Text className="agent-access-description" type="secondary">
                  {description}
                </Text>
              </span>
              <ChevronRight aria-hidden size={20} />
            </ListItemButton>
          ))}
        </div>
      </Modal>
      {importKind === 'source' && (
        <Modal
          open
          className="agent-source-modal"
          classNames={accessModalSlots}
          title={
            <div className="agent-import-heading">
              <FolderOpen size={22} aria-hidden />
              <span>
                从源代码导入<small>{tenantName && tenantName + ' · '}新建智能体</small>
              </span>
            </div>
          }
          overlaySize="standard"
          centered
          footer={null}
          onCancel={() => setImportKind(undefined)}
        >
          <SourceImportOptions
            onGit={() => setImportKind('git')}
            onBlank={() => {
              setImportKind(undefined);
              chooseAccessMethod('native');
            }}
          />
        </Modal>
      )}
      {importKind === 'git' && (
        <GitImportOverlay
          onCancel={() => setImportKind(undefined)}
          onStarted={(agentId, runId) => {
            setImportKind(undefined);
            navigate(
              rebaseAdminHref(agentImportStudioPath(tenantId, 'git', { agentId, runId }), pathname)
            );
          }}
        />
      )}
      {deleteTarget && (
        <AgentDeleteDialog
          agent={deleteTarget}
          onClose={() => setDeleteTarget(undefined)}
          onDeleted={() => void Promise.all([agentsQuery.refetch(), grantsQuery.refetch()])}
        />
      )}
    </ProPageContainer>
  );
}
