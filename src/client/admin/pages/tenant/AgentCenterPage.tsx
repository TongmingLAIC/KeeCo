import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  Alert,
  Badge,
  Button,
  Drawer,
  Input,
  Modal,
  Select,
  StatusNotice,
  Typography
} from '@keeco/components/basic';
import { type ProColumns } from '@keeco/components/advanced/ProControls';
import { Code2, GitBranch, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { Agent, AgentDeletionCounts } from '@keeco/shared/api/types/agentLifecycle';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { useAgents } from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { useResolvedAvatarUrl } from '@keeco/plugins/authoring/client/agentWorkflow/useResolvedAvatarUrl';
import { useTenantAgentGrants } from '@keeco/plugins/agents/client/hooks/catalog';
import { DataProTable, ListToolbar, ProPageContainer } from '@keeco/components/advanced';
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

export function agentCreatePath(tenantId: string, task: 'new' | 'import' = 'new') {
  if (task === 'import') {
    return tenantRoute(tenantId, 'agent', { task });
  }
  return agentStudioPath(tenantId);
}

export function canPublishAgentFromLibrary(agent: Agent) {
  return isPlatformNativeAgent(agent.sourceKind);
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
  const avatarUrl = useResolvedAvatarUrl(agent.avatarRef ?? null);

  return (
    <div className="agent-catalog-identity">
      <span className="agent-catalog-avatar" data-avatar-state={avatarUrl ? 'image' : 'initial'}>
        {avatarUrl ? (
          <img src={avatarUrl} alt="" loading="lazy" />
        ) : (
          <span aria-hidden>{name.charAt(0).toUpperCase()}</span>
        )}
      </span>
      <span className="agent-catalog-identity-text">
        {href ? (
          <Link to={href} className="agent-catalog-name">
            {name}
          </Link>
        ) : (
          <span className="agent-catalog-name">{name}</span>
        )}
        <span className="agent-catalog-meta">{presentCatalogSourceLine(agent)}</span>
      </span>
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

export default function AgentCenterPage() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tid: tenantId } = useAdminRouteQuery();

  const agentsQuery = useAgents();
  const grantsQuery = useTenantAgentGrants();
  const [createOpen, setCreateOpen] = useState(false);
  const [grantAgentId, setGrantAgentId] = useState<string>();
  const [deleteAgent, setDeleteAgent] = useState<Agent>();
  const [keyword, setKeyword] = useState('');
  const [source, setSource] = useState('all');
  const [release, setRelease] = useState('all');
  const grantFromQuery = searchParams.get('grant')?.trim() || undefined;

  useEffect(() => {
    if (grantFromQuery) setGrantAgentId(grantFromQuery);
  }, [grantFromQuery]);

  const agents = agentsQuery.error ? [] : (agentsQuery.data ?? []);
  const filteredAgents = useMemo(
    () => agents.filter((agent) => agentMatchesCatalog(agent, { keyword, source, release })),
    [agents, keyword, release, source]
  );
  const filtersActive = Boolean(keyword.trim() || source !== 'all' || release !== 'all');
  const grantAgent = agents.find((agent) => agent.id === grantAgentId);
  const selectedGrant = grantAgentId ? findAgentGrant(grantAgentId, grantsQuery.data) : undefined;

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
              <span>{inspection.label}</span>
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
            return <span>未发布</span>;
          }
          return (
            <div className="agent-catalog-stack">
              <span>{presentCatalogRelease(agent.releaseStatus)}</span>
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
          const tone =
            auth.color === 'success' || auth.color === 'warning' ? auth.color : 'default';
          return (
            <div className="agent-catalog-stack">
              <Badge status={tone} text={auth.label} />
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
              variant: 'outlined',
              onClick: () => setGrantAgentId(agent.id)
            },
            {
              key: 'requests',
              label: '查看模型请求',
              onClick: () =>
                navigate(
                  rebaseAdminHref(tenantRoute(tenantId, 'traces', { agentId: agent.id }), pathname)
                )
            },
            {
              key: 'delete',
              label: '删除',
              ariaLabel: `删除 · ${name}`,
              danger: true,
              onClick: () => setDeleteAgent(agent)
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

  return (
    <ProPageContainer surface="admin" className="agent-governance-page">
      {grantsQuery.error && (
        <Alert
          className="agent-governance-alert"
          type="warning"
          title="智能体授权记录读取失败"
          action={<Button onClick={() => void grantsQuery.refetch()}>重试</Button>}
        />
      )}
      <ListToolbar
        className="agent-directory-toolbar"
        actions={
          <>
            <EnterpriseCreatorReviewEntry kind="agent" tenantId={tenantId} />
            <Button
              variant="outlined"
              loading={agentsQuery.isFetching || grantsQuery.isFetching}
              onClick={() => void Promise.all([agentsQuery.refetch(), grantsQuery.refetch()])}
            >
              刷新
            </Button>
            <Button type="primary" icon={<Plus size={15} />} onClick={() => setCreateOpen(true)}>
              新建智能体
            </Button>
          </>
        }
      >
        <Input
          aria-label="搜索智能体"
          placeholder="名称、简介或来源"
          value={keyword}
          allowClear
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Select
          aria-label="来源"
          value={source}
          className="agent-catalog-filter"
          options={[
            { value: 'all', label: '全部来源' },
            { value: 'native', label: '平台原生' },
            { value: 'git', label: 'Git 仓库' },
            { value: 'source', label: '源代码' },
            { value: 'oci', label: 'OCI 镜像（已停用）' },
            { value: 'template', label: '模板' }
          ]}
          onChange={setSource}
        />
        <Select
          aria-label="发布状态"
          value={release}
          className="agent-catalog-filter agent-catalog-filter-release"
          options={[
            { value: 'all', label: '全部发布状态' },
            { value: 'not_released', label: '未发布' },
            { value: 'revoked', label: '已撤销' },
            { value: 'stable', label: '正式版已发布' },
            { value: 'beta', label: '测试版已发布' },
            { value: 'canary', label: '灰度版已发布' }
          ]}
          onChange={setRelease}
        />
        <Button
          type="text"
          disabled={!filtersActive}
          onClick={() => {
            setKeyword('');
            setSource('all');
            setRelease('all');
          }}
        >
          重置
        </Button>
      </ListToolbar>
      <DataProTable<Agent, AgentQueryForm>
        rowKey="id"
        className="agent-lifecycle-agent-table"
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
          showTotal: (total) => `共 ${total} 个 · 20 个 / 页`
        }}
        loadError={
          agentsQuery.error
            ? {
                message: '智能体列表加载失败',
                onRetry: () => void agentsQuery.refetch()
              }
            : null
        }
        options={false}
        toolBarRender={false}
        locale={{
          emptyText: (
            <Text type="secondary">
              {keyword.trim() ? '没有匹配的智能体，请调整搜索条件' : '暂无智能体'}
            </Text>
          )
        }}
      />

      <Drawer
        open={Boolean(grantAgentId)}
        title={`${grantAgent?.name || '智能体'} · 使用范围`}
        overlaySize="standard"
        destroyOnHidden
        onClose={() => {
          setGrantAgentId(undefined);
          if (searchParams.has('grant')) {
            const next = new URLSearchParams(searchParams);
            next.delete('grant');
            setSearchParams(next, { replace: true });
          }
        }}
      >
        {selectedGrant ? (
          <SandboxManifestGrantsTab
            grantEntry={selectedGrant}
            packageKey={selectedGrant?.release.key}
            disabled={grantsQuery.isLoading}
          />
        ) : grantAgent && !grantsQuery.isLoading && !grantsQuery.error ? (
          <AgentGrantCreatePanel key={grantAgent.id} agent={grantAgent} />
        ) : (
          <Text type="secondary">
            {grantsQuery.error ? '授权记录加载失败，请刷新后重试' : '正在加载授权记录…'}
          </Text>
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

      {deleteAgent && (
        <AgentDeleteDialog
          agent={deleteAgent}
          onClose={() => setDeleteAgent(undefined)}
          onDeleted={() => void Promise.all([agentsQuery.refetch(), grantsQuery.refetch()])}
        />
      )}
    </ProPageContainer>
  );
}
