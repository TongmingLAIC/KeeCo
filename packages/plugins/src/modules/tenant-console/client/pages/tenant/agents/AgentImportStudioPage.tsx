import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { App, Button, Drawer, Form, Input, Modal, Radio, Tag } from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { useContext, useId, useState } from 'react';
import { FileCode2 } from 'lucide-react';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { createClientIdempotencyKey } from '@keeco/shared/api';
import type {
  AgentConstructionSource,
  ConstructionRun,
  ConstructionRunStatus
} from '@keeco/shared/api/types/agentLifecycle';
import { ProPageContainer } from '@keeco/components/advanced';

import { formatActivityDateTime } from '@keeco/shared/format';
import {
  importDiagnosticLabel,
  importInspectionCheckLabel,
  importResolutionMessage
} from '@keeco/shared/importDiagnostics';
import { agentImportStudioPath, agentLibraryPath, agentStudioPath } from './agentRoutes';

import './agentImportStudio.css';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

type ImportStudioKind = 'git' | 'source';

interface ImportStudioValues {
  name: string;
  repositoryUrl?: string;
  commitSha?: string;
  buildPlan?: 'none' | 'dockerfile' | 'buildpacks';
}

const RUN_STATUS: Record<ConstructionRunStatus, { label: string; color: string }> = {
  accepted: { label: '等待处理', color: 'processing' },
  fetching: { label: '正在获取代码', color: 'processing' },
  parsing: { label: '正在读取内容', color: 'processing' },
  converting: { label: '正在转换工作流', color: 'processing' },
  resolving_dependencies: { label: '正在准备依赖', color: 'processing' },
  building_artifacts: { label: '正在构建执行环境', color: 'processing' },
  validating: { label: '正在进行安全检查', color: 'processing' },
  candidate_ready: { label: '等待验证', color: 'processing' },
  succeeded: { label: '导入完成', color: 'success' },
  needs_resolution: { label: '需要确认', color: 'warning' },
  blocked: { label: '未通过安全策略', color: 'error' },
  cancelled: { label: '已取消', color: 'default' },
  failed_permanent: { label: '导入失败', color: 'error' }
};
const TERMINAL = new Set<ConstructionRunStatus>([
  'succeeded',
  'needs_resolution',
  'blocked',
  'cancelled',
  'failed_permanent'
]);

function createGitAgentSpec(name: string, repositoryUrl: string) {
  if (!agentAuthoring) throw new Error('智能体创建功能暂不可用');
  const { createInitialAgentSpec, buildAgentKey } = agentAuthoring;
  return createInitialAgentSpec({
    key: buildAgentKey(name),
    name,
    goal: `从 Git 仓库 ${repositoryUrl} 导入的智能体`,
    sandbox: true
  });
}

function gitSource(values: ImportStudioValues): AgentConstructionSource {
  return {
    kind: 'git',
    version: 'git/v2',
    git: {
      repositoryUrl: values.repositoryUrl?.trim() ?? '',
      commitSha: values.commitSha?.trim() ?? '',
      ...(values.buildPlan && values.buildPlan !== 'none'
        ? {
            buildPlan: {
              kind: values.buildPlan,
              descriptorPath: values.buildPlan === 'dockerfile' ? 'Dockerfile' : 'project.toml'
            }
          }
        : {})
    }
  };
}

function useLibraryHref() {
  const { tid: tenantId } = useAdminRouteQuery();
  const { pathname } = useLocation();
  return rebaseAdminHref(agentLibraryPath(tenantId), pathname);
}

export function GitImportOverlay({
  agentId,
  standalone = false,
  onStarted,
  onCancel
}: {
  /** Set when importing another commit for an existing Git agent. */
  agentId?: string;
  standalone?: boolean;
  onStarted: (agentId: string, runId: string) => void;
  onCancel: () => void;
}) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { useCreateAgent, useStartAgentConstruction, agentLifecycleApi } = agentAuthoring;

  const { message } = App.useApp();
  const formId = useId();
  const tenantName = useContext(ManagementToolbarContext)?.name;
  const { tid: tenantId } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const createAgent = useCreateAgent();
  const startConstruction = useStartAgentConstruction();
  const pageDraft = useManagementFormDraft(true, pending);

  async function submit(values: ImportStudioValues) {
    setPending(true);
    setError(undefined);
    try {
      const targetId =
        agentId ??
        (
          await createAgent.mutateAsync({
            name: values.name.trim(),
            spec: createGitAgentSpec(values.name.trim(), values.repositoryUrl?.trim() ?? '')
          })
        ).id;
      const draft = await agentLifecycleApi.getDraft(targetId);
      const run = await startConstruction.mutateAsync({
        agentId: targetId,
        body: {
          expectedDraftVersion: draft.version,
          idempotencyKey: createClientIdempotencyKey('git-construction'),
          source: gitSource(values)
        }
      });
      pageDraft.saved(() => onStarted(targetId, run.id));
      void message.success('导入任务已开始');
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : '导入任务未能开始，请重试');
    } finally {
      setPending(false);
    }
  }

  const form = (
    <Form<ImportStudioValues>
      id={formId}
      className="agent-git-import-form"
      onValuesChange={pageDraft.changed}
      layout="vertical"
      disabled={pending}
      onFinish={(values) => void submit(values)}
    >
      {!agentId && (
        <Form.Item
          name="name"
          label="智能体名称"
          rules={[{ required: true, whitespace: true, message: '请输入智能体名称' }]}
        >
          <Input
            className="agent-import-input"
            placeholder="输入智能体名称"
            maxLength={100}
            showCount
          />
        </Form.Item>
      )}
      <Form.Item
        name="repositoryUrl"
        label="Git 仓库"
        rules={[{ required: true, type: 'url', message: '请输入完整仓库地址' }]}
      >
        <Input
          className="agent-import-input"
          placeholder="https://git.example.com/team/agent.git"
        />
      </Form.Item>
      <Form.Item
        name="commitSha"
        label="Commit SHA"
        extra={
          <span className="agent-import-commit-note">
            导入仅使用此次提交。仓库更新后，需要手动导入新的提交。
          </span>
        }
        rules={[
          {
            required: true,
            pattern: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/,
            message: '请输入完整的 40 或 64 位 Commit SHA'
          }
        ]}
      >
        <Input className="agent-import-input" placeholder="固定的 40 或 64 位 Commit SHA" />
      </Form.Item>
      <Form.Item
        className="agent-import-build"
        name="buildPlan"
        label="构建方式"
        initialValue="none"
      >
        <Radio.Group
          className="agent-import-build-plans"
          options={[
            { label: '仅导入工作流', value: 'none' },
            { label: 'Dockerfile', value: 'dockerfile' },
            { label: '自动识别', value: 'buildpacks' }
          ]}
        />
      </Form.Item>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </Form>
  );
  const actions = (
    <div className="agent-git-import-actions">
      <Button color="primary" variant="filled" disabled={pending} onClick={onCancel}>
        取消
      </Button>
      <Button type="primary" htmlType="submit" form={formId} loading={pending}>
        {agentId ? '导入此提交' : '开始导入'}
      </Button>
    </div>
  );
  if (standalone)
    return (
      <>
        {form}
        {actions}
      </>
    );
  if (agentId) {
    return (
      <Modal
        open
        centered
        title="导入新的提交"
        overlaySize="standard"
        footer={actions}
        onCancel={() => !pending && onCancel()}
      >
        {form}
      </Modal>
    );
  }
  return (
    <Drawer
      open
      rootClassName="agent-git-import"
      overlaySize="standard"
      onClose={() => !pending && onCancel()}
      footer={actions}
      title={
        <div className="agent-import-heading">
          <FileCode2 size={22} aria-hidden />
          <span>
            从 Git 仓库导入<small>{tenantName && tenantName + ' · '}新建智能体</small>
          </span>
        </div>
      }
    >
      <DetailSection
        title="仓库信息"
        description="平台将按固定提交读取代码，生成智能体草稿并进行安全检查。"
      >
        {form}
        <p className="agent-import-alternative">
          不需要导入代码？
          <Link to={rebaseAdminHref(agentStudioPath(tenantId), pathname)}>从空白开始配置</Link>
        </p>
      </DetailSection>
    </Drawer>
  );
}

function GitImportStudioPage() {
  const { tid: tenantId } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const libraryHref = useLibraryHref();
  const [searchParams, setSearchParams] = useSearchParams();
  const agentId = searchParams.get('id')?.trim() || undefined;
  const runId = searchParams.get('run')?.trim() || undefined;

  const showRun = (id: string, run: string) =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('id', id);
        next.set('run', run);
        return next;
      },
      { replace: true }
    );

  if (agentId) {
    return <GitImportRecord key={agentId} agentId={agentId} runId={runId} onStarted={showRun} />;
  }

  return (
    <ProPageContainer surface="admin">
      <div className="governance-page">
        <PageHeader
          title="从 Git 仓库导入"
          description="平台按固定提交拉取仓库，生成智能体草稿并完成安全检查。"
          back={{ label: '返回智能体管理', onBack: () => navigate(libraryHref) }}
        />
        <PagePanel
          title="仓库信息"
          description="平台按固定提交拉取仓库，生成智能体草稿并完成安全检查。"
        >
          <GitImportOverlay standalone onStarted={showRun} onCancel={() => navigate(libraryHref)} />
        </PagePanel>
        <p className="agent-import-alternative">
          不需要导入代码？
          <Link to={rebaseAdminHref(agentStudioPath(tenantId), pathname)}>从空白开始配置</Link>
        </p>
      </div>
    </ProPageContainer>
  );
}

function latestRun(runs: ConstructionRun[] | undefined) {
  return runs?.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
}

function GitImportRecord({
  agentId,
  runId,
  onStarted
}: {
  agentId: string;
  runId?: string;
  onStarted: (agentId: string, runId: string) => void;
}) {
  if (!agentAuthoring) return <UnavailableSurface />;
  const { useAgent, useAgentConstructionRun, useAgentConstructionRuns, presentCatalogRelease } =
    agentAuthoring;

  const { tid: tenantId } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const libraryHref = useLibraryHref();
  const [reimporting, setReimporting] = useState(false);
  const agentQuery = useAgent(agentId);
  const runQuery = useAgentConstructionRun(agentId, runId);
  const runsQuery = useAgentConstructionRuns(agentId, 'git', { enabled: !runId });
  const run = runId ? runQuery.data : latestRun(runsQuery.data);
  const runRead = runId ? runQuery : runsQuery;
  const name = agentQuery.data ? String(agentQuery.data.name).trim() || agentId : '';
  const status = run ? RUN_STATUS[run.status] : undefined;
  const running = run ? !TERMINAL.has(run.status) : false;
  const grantHref = rebaseAdminHref(tenantRoute(tenantId, 'agent', { grant: agentId }), pathname);

  return (
    <ProPageContainer surface="admin">
      <div className="governance-page">
        <PageHeader
          title={name || 'Git 导入'}
          meta={
            status && (
              <Tag color={status.color} bordered={false}>
                {status.label}
              </Tag>
            )
          }
          description="Git 仓库导入的智能体按固定提交构建，导入新的提交会生成新的草稿。"
          back={{ label: '返回智能体管理', onBack: () => navigate(libraryHref) }}
          actions={
            <>
              <Link className="agent-import-link" to={grantHref}>
                管理授权
              </Link>
              <Button
                loading={runRead.isFetching}
                onClick={() => void Promise.all([agentQuery.refetch(), runRead.refetch()])}
              >
                刷新
              </Button>
            </>
          }
          primaryAction={
            !reimporting && (
              <Button type="primary" onClick={() => setReimporting(true)}>
                导入新的提交
              </Button>
            )
          }
        />
        {reimporting && (
          <GitImportOverlay
            agentId={agentId}
            onStarted={(id, next) => {
              setReimporting(false);
              onStarted(id, next);
            }}
            onCancel={() => setReimporting(false)}
          />
        )}
        <div className="enterprise-detail-grid">
          <PagePanel
            title="最近一次导入"
            description="导入按固定提交构建，导入新的提交会生成新的草稿。"
            aria-busy={runRead.isLoading}
          >
            {agentQuery.error ? (
              <ContentState
                tone="error"
                title="无法读取这个智能体"
                description={agentQuery.error.message || undefined}
                actions={<Button onClick={() => navigate(libraryHref)}>返回智能体管理</Button>}
              />
            ) : runRead.isLoading ? (
              <ContentState busy title="正在读取导入记录" />
            ) : runRead.error ? (
              <ContentState
                tone="error"
                title="导入记录读取失败"
                description={runRead.error.message || undefined}
                actions={<Button onClick={() => void runRead.refetch()}>重试</Button>}
              />
            ) : !run ? (
              <ContentState
                title="还没有导入记录"
                description="导入一个固定提交后，这里会显示进度和检查结果。"
                actions={
                  <Button type="primary" onClick={() => setReimporting(true)}>
                    导入提交
                  </Button>
                }
              />
            ) : (
              <div className="agent-import-run">
                {run.status === 'succeeded' && (
                  <StatusNotice
                    as="div"
                    tone="success"
                    role="status"
                    className="agent-import-notice"
                  >
                    导入完成。发布后可在智能体管理中为成员授权使用。
                  </StatusNotice>
                )}
                <DetailSection title="导入进度">
                  <FieldGrid
                    items={[
                      {
                        label: '状态',
                        value: (
                          <>
                            {status?.label}
                            {running && <span className="agent-import-hint">（自动刷新）</span>}
                          </>
                        )
                      },
                      { label: '开始时间', value: formatActivityDateTime(run.createdAt) },
                      { label: '最近更新', value: formatActivityDateTime(run.updatedAt) },
                      { label: '导入记录', value: run.id, copy: true }
                    ]}
                  />
                </DetailSection>
                {run.resolutionItems.length > 0 && (
                  <DetailSection title="需要确认的事项">
                    <ul className="agent-import-list" aria-label="需要确认的事项">
                      {run.resolutionItems.map((item) => (
                        <li key={item.code + item.path}>
                          {importResolutionMessage(item.code, item.message)}
                          <small>{item.path}</small>
                        </li>
                      ))}
                    </ul>
                  </DetailSection>
                )}
                {run.diagnosticCodes.length > 0 && (
                  <DetailSection title="诊断代码">
                    <p className="agent-import-text">
                      {run.diagnosticCodes.map(importDiagnosticLabel).join('、')}
                    </p>
                  </DetailSection>
                )}
                {run.artifactInspection?.checks.length ? (
                  <DetailSection title="构建检查">
                    <ul className="agent-import-list">
                      {run.artifactInspection.checks.map((check) => (
                        <li key={check.key}>
                          {importInspectionCheckLabel(check.key, check.summary)}
                        </li>
                      ))}
                    </ul>
                  </DetailSection>
                ) : null}
                <DetailSection title="构建日志">
                  <p className="agent-import-text">
                    构建日志在此部署中不可用。导入进度、需要确认的事项和诊断代码以上方记录为准。
                  </p>
                </DetailSection>
              </div>
            )}
          </PagePanel>
          <PagePanel title="发布信息">
            <FieldGrid
              columns={1}
              items={[
                { label: '来源', value: 'Git 仓库' },
                { label: '智能体', value: name || agentId },
                {
                  label: '发布状态',
                  value: agentQuery.data?.releaseStatus
                    ? presentCatalogRelease(agentQuery.data.releaseStatus)
                    : '—'
                },
                { label: '使用授权', value: <Link to={grantHref}>管理授权</Link> }
              ]}
            />
          </PagePanel>
        </div>
      </div>
    </ProPageContainer>
  );
}

export default function AgentImportStudioPage({ kind }: { kind: ImportStudioKind }) {
  if (kind === 'source') return <SourceImportUnavailable />;
  return <GitImportStudioPage />;
}

function SourceImportUnavailable() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { tid: tenantId } = useAdminRouteQuery();
  const href = (path: string) => rebaseAdminHref(path, pathname);
  return (
    <ProPageContainer surface="admin">
      <div className="governance-page">
        <PageHeader
          title="从源代码导入"
          back={{
            label: '返回智能体管理',
            onBack: () => navigate(href(agentLibraryPath(tenantId)))
          }}
        />
        <PagePanel>
          <SourceImportOptions
            onGit={() => navigate(href(agentImportStudioPath(tenantId, 'git')))}
            onBlank={() => navigate(href(agentStudioPath(tenantId)))}
          />
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}

export function SourceImportOptions({
  onGit,
  onBlank
}: {
  onGit: () => void;
  onBlank: () => void;
}) {
  return (
    <ContentState
      title="源代码包导入尚未开放"
      icon={<FileCode2 size={36} aria-hidden />}
      description="已有代码可从 Git 仓库导入，也可以直接配置智能体。"
      actions={
        <>
          <Button color="primary" variant="filled" onClick={onGit}>
            Git 仓库导入
          </Button>
          <Button type="primary" onClick={onBlank}>
            从空白配置开始
          </Button>
        </>
      }
    />
  );
}
