import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Info, Play, Plus, RefreshCw, Trash2, Workflow } from 'lucide-react';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Button, ContentState, IconButton, Modal } from '@keeco/components/basic';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { ListToolbar, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { MarketplaceTagFilter } from './MarketplaceTagFilter';
import { CatalogEnableSwitch } from './PluginEnableSwitch';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { capabilitySections } from '../workspace/capabilitySections';
import { CatalogAnchorBar } from './capabilities/InstalledCapabilityManagement';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { ComponentType } from 'react';
import type { Workflow as WorkflowSummary } from '@keeco/shared/api/types/workflow';
import type { WorkflowInstallation } from '@keeco/shared/api/types/workflowInstallations';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { marketWorkflowEditorHref } from '../../shared/menu/marketRoutes';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import workflowIcon from '@keeco/shared/assets/mobile/capabilities/catalog/workflowItem.svg';
import { MobileCapabilityBanner } from './capabilities/MobileCapabilityBanner';
import './capabilities/MobileCapabilityWorks.css';

const releaseChannelLabels: Record<string, string> = {
  stable: '正式版',
  beta: '测试版',
  canary: '灰度版'
};

type LibraryApi = {
  workflowApi: { listSelfWorkflows(signal: AbortSignal): Promise<WorkflowSummary[]> };
  workflowInstallationApi: {
    list(signal: AbortSignal): Promise<WorkflowInstallation[]>;
    install(id: string, releaseId: string): Promise<unknown>;
    update(row: WorkflowInstallation, releaseId: string): Promise<unknown>;
    remove(row: WorkflowInstallation): Promise<unknown>;
  };
};
type LibraryViews = {
  WorkflowCreateModal: ComponentType<{
    open: boolean;
    onCreated: (row: { id: string }) => void;
    onCancel: () => void;
  }>;
  WorkflowReleaseRun: ComponentType<{
    installation: WorkflowInstallation;
    onSessionOpened: () => void;
  }>;
};
const libraryApi = optionalContribution<LibraryApi>(
  'catalog.workflowData',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.workflowData.ts',
    { eager: true, import: 'default' }
  )
);
const libraryViews = optionalContribution<LibraryViews>(
  'catalog.workflowViews',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.workflowViews.ts',
    { eager: true, import: 'default' }
  )
);

/** Native drafts/releases and personal installation receipts are independent resources. */
export function WorkflowLibraryPage() {
  if (!libraryApi || !libraryViews) return <ContentState title={copy('当前入口不可用。')} />;
  return <WorkflowLibrary {...libraryApi} {...libraryViews} />;
}

function WorkflowLibrary({
  workflowApi,
  workflowInstallationApi,
  WorkflowCreateModal,
  WorkflowReleaseRun
}: LibraryApi & LibraryViews) {
  const mobile = useMobileForm();
  const { user } = useAuth();
  const go = useNavigate();
  const location = useLocation();
  const { previous, back } = useRouteReturn();
  const [params, setParams] = useSearchParams();
  const scope = [authSubjectId(user), user?.tenantId];
  const display = useAssetDisplay();
  const catalog = useQuery({
    queryKey: [...queryKeys.agentLifecycle.selfWorkflows, ...scope],
    queryFn: ({ signal }) => workflowApi.listSelfWorkflows(signal),
    select: (rows) => rows.map(display)
  });
  const installs = useQuery({
    queryKey: [...queryKeys.agentLifecycle.workflowInstallations, ...scope],
    queryFn: ({ signal }) => workflowInstallationApi.list(signal)
  });
  const [running, setRunning] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [updating, setUpdating] = useState<{ id: string; releaseId: string; version: number }>();
  const control = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: async () => {
      setRemoving(undefined);
      setUpdating(undefined);
      await installs.refetch();
    }
  });
  const change = (key: string, value?: string) => {
    const next = new URLSearchParams(params);
    if (key === 'q') next.delete('search');
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'detail' && !value && previous?.pathname === location.pathname && back()) return;
    setParams(next, { replace: key !== 'detail' || !value, state: location.state });
  };
  const search = params.get('q') ?? params.get('search') ?? '';
  const workflowScope = params.get('group') ?? '';
  const query = search.trim().toLocaleLowerCase();
  const workflows = catalog.data ?? [];
  const receipts = installs.data?.filter((row) => row.status === 'installed') ?? [];
  const visible = workflows.filter((row) =>
    [row.name, row.description, ...(row.tags ?? [])].some((value) =>
      value?.toLocaleLowerCase().includes(query)
    )
  );
  const installedIds = new Set(receipts.map((row) => row.workflowId));
  const available = visible.filter((row) => !installedIds.has(row.id));
  const editor = (id: string) => ({
    to: marketWorkflowEditorHref(id),
    state: {
      marketReturnTo: { pathname: '/market/workflows', search: params.size ? '?' + params : '' }
    }
  });
  const installed = receipts.filter((row) => {
    const workflow = workflows.find((item) => item.id === row.workflowId);
    return !query || (workflow ? visible.includes(workflow) : row.id.includes(query));
  });
  const selected = receipts.find((row) => row.id === running);
  const removal = receipts.find((row) => row.id === removing);
  const upgrade = receipts.find(
    (row) => row.id === updating?.id && row.version === updating.version
  );
  const target =
    upgrade &&
    workflows.find(
      (row) =>
        row.id === upgrade.workflowId &&
        row.installable &&
        row.latestRelease?.id === updating?.releaseId
    );
  const canEdit =
    !user?.unavailableFeatures?.includes('workflowCatalog') &&
    (hasPermission(user?.roles ?? [], 'agent.manage') ||
      hasPermission(user?.roles ?? [], 'workflow.author'));
  const showDetail = (key: string) => {
    if (!control.isPending) control.reset();
    change('detail', key);
  };
  const info = (name: string, key: string) => (
    <IconButton
      label={copy('{{v0}}，查看详情', { v0: name })}
      icon={<Info size={16} />}
      onClick={() => showDetail(key)}
    />
  );
  const installationActions = (
    row: (typeof installed)[number],
    source: (typeof workflows)[number] | undefined
  ) => {
    const releaseId = source?.installable && source.latestRelease?.id;
    const remove = () => {
      control.reset();
      setRemoving(row.id);
    };
    return (
      <>
        {releaseId && releaseId !== row.releaseId && (
          <IconButton
            label={copy('更新')}
            icon={<RefreshCw size={16} />}
            disabled={control.isPending}
            onClick={() => {
              control.reset();
              setUpdating({ id: row.id, version: row.version, releaseId });
            }}
          />
        )}
        <IconButton
          label={copy('卸载')}
          icon={<Trash2 size={16} />}
          disabled={control.isPending}
          onClick={remove}
        />
        <CatalogEnableSwitch
          name={source?.name ?? row.workflowId}
          checked
          busy={control.isPending}
          onChange={(enabled) => {
            if (!enabled) remove();
          }}
        />
      </>
    );
  };
  const dialogs = (
    <>
      {selected && (
        <Modal open title={copy('运行工作流')} footer={null} onCancel={() => setRunning(undefined)}>
          <WorkflowReleaseRun
            installation={selected}
            onSessionOpened={() => setRunning(undefined)}
          />
        </Modal>
      )}
      {upgrade && target?.latestRelease && updating && (
        <Modal
          open
          title={copy('更新') + ' · ' + target.name}
          onCancel={() => setUpdating(undefined)}
          okText={copy('更新')}
          cancelText={copy('取消')}
          confirmLoading={control.isPending}
          onOk={() =>
            control.mutate(() => workflowInstallationApi.update(upgrade, updating.releaseId))
          }
        >
          <dl className="capability-import-facts">
            <div>
              <dt>{copy('名称')}</dt>
              <dd>{target.name}</dd>
            </div>
            <div>
              <dt>{copy('发布渠道')}</dt>
              <dd>{releaseChannelLabels[target.latestRelease.channel] ?? '其他渠道'}</dd>
            </div>
            <div>
              <dt>{copy('发布日期')}</dt>
              <dd>{new Date(target.latestRelease.createdAt).toLocaleDateString()}</dd>
            </div>
            {target.latestRelease.releaseNotes && (
              <div>
                <dt>{copy('更新说明')}</dt>
                <dd>{target.latestRelease.releaseNotes}</dd>
              </div>
            )}
          </dl>
          {control.isError && (
            <StatusNotice tone="error" role="alert">
              {copy('工作流操作失败，请刷新后重试。')}
            </StatusNotice>
          )}
        </Modal>
      )}
      {removal && (
        <Modal
          open
          title={copy('卸载工作流')}
          onCancel={() => setRemoving(undefined)}
          okText={copy('卸载')}
          confirmLoading={control.isPending}
          onOk={() =>
            control.mutate(() => workflowInstallationApi.remove(removal), {
              onSuccess: () => {
                if (params.get('detail') === 'installed:' + removal.id) change('detail');
              }
            })
          }
        >
          <p>{copy('确认卸载此工作流？')}</p>
          <strong>
            {workflows.find((row) => row.id === removal.workflowId)?.name ?? removal.workflowId}
          </strong>
          {control.isError && (
            <StatusNotice tone="error" role="alert">
              {copy('工作流操作失败，请刷新后重试。')}
            </StatusNotice>
          )}
        </Modal>
      )}
    </>
  );
  const detailKey = params.get('detail');
  const receipt = installed.find((row) => 'installed:' + row.id === detailKey);
  const detail = receipt
    ? workflows.find((row) => row.id === receipt.workflowId)
    : available.find((row) => row.id === detailKey);
  const release = detail?.latestRelease;
  if (
    detail &&
    (receipt || (detail.installable && release)) &&
    installs.isSuccess &&
    !installs.isError
  ) {
    return (
      <ProPageContainer scrollable title={false} className="application-store workflow-directory">
        <PluginDetailLayout
          name={detail.name}
          backInlineLabel={copy('工作流详情')}
          backLabel={copy('返回工作流目录')}
          onBack={() => change('detail')}
          icon={<Workflow size={24} />}
          titleTags={
            receipt ? (
              <PluginCatalogStatus state="active" label={copy('已安装')} />
            ) : (
              <PluginCatalogStatus state="not-installed" />
            )
          }
          actions={receipt && installationActions(receipt, detail)}
          primaryAction={
            receipt ? (
              <Button
                type="primary"
                aria-label={copy('运行工作流')}
                onClick={() => setRunning(receipt.id)}
              >
                {copy('运行')}
              </Button>
            ) : (
              release && (
                <Button
                  type="primary"
                  loading={control.isPending}
                  onClick={() =>
                    control.mutate(() => workflowInstallationApi.install(detail.id, release.id), {
                      onSuccess: () => change('detail')
                    })
                  }
                >
                  {copy('安装')}
                </Button>
              )
            )
          }
        >
          <dl className="capability-import-facts">
            {detail.description && (
              <div>
                <dt>{copy('目标')}</dt>
                <dd>{detail.description}</dd>
              </div>
            )}
            <div>
              <dt>{copy('版本')}</dt>
              <dd>{detail.version}</dd>
            </div>
            {release?.channel && (
              <div>
                <dt>{copy('发布渠道')}</dt>
                <dd>{releaseChannelLabels[release.channel] ?? '其他渠道'}</dd>
              </div>
            )}
            {release?.createdAt && (
              <div>
                <dt>{copy('发布日期')}</dt>
                <dd>{new Date(release.createdAt).toLocaleDateString()}</dd>
              </div>
            )}
            {release?.releaseNotes && (
              <div>
                <dt>{copy('更新说明')}</dt>
                <dd>{release.releaseNotes}</dd>
              </div>
            )}
          </dl>
          {control.isError && !target && !removal && (
            <StatusNotice tone="error" role="alert">
              {copy('工作流操作失败，请刷新后重试。')}
            </StatusNotice>
          )}
        </PluginDetailLayout>
        {dialogs}
      </ProPageContainer>
    );
  }
  const icon = mobile ? <img src={workflowIcon} alt="" /> : <Workflow size={18} />;
  const layout = mobile ? 'list' : 'grid';
  return (
    <ProPageContainer scrollable title={false} className="application-store workflow-directory">
      <PageHeader
        className="catalog-page-header plugin-catalog-heading"
        title={copy('工作流目录')}
        description={mobile ? undefined : copy('发现、安装和管理自己的工作流')}
        actions={
          canEdit && (
            <Button
              className="mobile-work-create"
              mobileAction={mobile ? 'primary' : undefined}
              type="primary"
              icon={<Plus size={16} />}
              onClick={() => change('create', 'workflow')}
            >
              {copy('创建工作流')}
            </Button>
          )
        }
      />
      {!mobile && (
        <CatalogAnchorBar
          bar={
            <>
              <ViewTabs
                id="workflow-catalog-sections"
                label={copy('能力分类')}
                value="workflows"
                onChange={(key) => {
                  if (key !== 'workflows') go(`/market/${key}`);
                }}
                items={capabilitySections.map(({ key, label: sectionLabel }) => ({
                  key,
                  label: copy(sectionLabel)
                }))}
              />
              <div className="plugin-catalog-sticky-search">
                <div className="application-search">
                  <UnifiedSearchInput
                    presentation={mobile ? 'mobile' : 'default'}
                    aria-label={copy('搜索工作流')}
                    placeholder={copy('搜索工作流')}
                    value={search}
                    onChange={(value) => change('q', value)}
                  />
                </div>
              </div>
            </>
          }
        />
      )}
      {mobile &&
        catalog.isSuccess &&
        installs.isSuccess &&
        !query &&
        !workflowScope &&
        workflows.length > 0 && (
          <MobileCapabilityBanner
            icon={icon}
            title={copy('工作流目录')}
            meta={copy('{{count}} 个已安装', { count: receipts.length })}
            description={workflows
              .slice(0, 3)
              .map((workflow) => workflow.name)
              .join(' · ')}
          />
        )}
      <ListToolbar divided className="plugin-catalog-tag-bar">
        <div className="plugin-catalog-tags">
          <MarketplaceTagFilter
            ariaLabel={copy('工作流目录')}
            value={workflowScope}
            options={[
              { value: '', label: copy('全部') },
              { value: 'installed', label: copy('已安装') },
              { value: 'not-installed', label: copy('未安装') }
            ]}
            onChange={(value) => change('group', value || undefined)}
          />
        </div>
      </ListToolbar>
      <LoadFailureScope>
        {catalog.isError && (
          <LoadFailure title={copy('无法读取工作流')} onRetry={catalog.refetch} />
        )}
        {installs.isError && (
          <LoadFailure title={copy('暂时无法读取安装状态。')} onRetry={installs.refetch} />
        )}
      </LoadFailureScope>
      {control.isError && !target && !removal && (
        <StatusNotice as="p" tone="error" role="alert">
          {copy('工作流操作失败，请刷新后重试。')}
        </StatusNotice>
      )}
      {workflowScope !== 'installed' && available.length > 0 && (
        <CapabilityList layout={layout} title={copy('工作流')}>
          {available.map((row) => (
            <CapabilityListItem
              key={row.id}
              name={row.name}
              description={row.description ?? ''}
              icon={icon}
              {...(canEdit
                ? { link: editor(row.id) }
                : row.installable && row.latestRelease && installs.isSuccess && !installs.isError
                  ? { onOpen: () => showDetail(row.id) }
                  : {})}
              actions={
                row.installable &&
                row.latestRelease &&
                !installs.isError &&
                installs.isSuccess && (
                  <>
                    {canEdit && info(row.name, row.id)}
                    <CatalogEnableSwitch
                      name={row.name}
                      checked={false}
                      busy={control.isPending}
                      onChange={(enabled) => {
                        if (enabled && row.latestRelease)
                          control.mutate(() =>
                            workflowInstallationApi.install(row.id, row.latestRelease!.id)
                          );
                      }}
                    />
                  </>
                )
              }
            />
          ))}
        </CapabilityList>
      )}
      {workflowScope !== 'not-installed' && installed.length > 0 && (
        <CapabilityList layout={layout} title={copy('已安装的工作流')}>
          {installed.map((row) => {
            const source = workflows.find((item) => item.id === row.workflowId);
            const key = 'installed:' + row.id;
            return (
              <CapabilityListItem
                key={row.id}
                name={source?.name ?? row.workflowId}
                description={source?.description ?? ''}
                {...(source && canEdit
                  ? { link: editor(source.id) }
                  : source
                    ? { onOpen: () => showDetail(key) }
                    : {})}
                icon={icon}
                actions={
                  <>
                    {source && canEdit && info(source.name, key)}
                    <IconButton
                      label={copy('运行工作流')}
                      icon={<Play size={16} />}
                      onClick={() => setRunning(row.id)}
                    />
                    {installationActions(row, source)}
                  </>
                }
              />
            );
          })}
        </CapabilityList>
      )}
      {(workflowScope === 'installed'
        ? !installed.length
        : workflowScope === 'not-installed'
          ? !available.length
          : !visible.length && !installed.length) &&
        !catalog.isError &&
        !installs.isError &&
        (catalog.isPending || installs.isPending ? (
          <CapabilityListSkeleton layout={layout} heading label={copy('正在读取工作流')} />
        ) : (
          <ContentState title={copy(query ? '没有匹配的工作流' : '暂无工作流')} />
        ))}
      {canEdit && params.get('create') === 'workflow' && (
        <WorkflowCreateModal
          open
          onCancel={() => change('create')}
          onCreated={(row) => go(marketWorkflowEditorHref(row.id), { replace: true })}
        />
      )}
      {dialogs}
    </ProPageContainer>
  );
}
