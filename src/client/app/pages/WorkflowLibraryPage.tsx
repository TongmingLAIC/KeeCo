import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Plus, Workflow } from 'lucide-react';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Button, ContentState, Modal } from '@keeco/components/basic';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { MarketplaceTagFilter } from './MarketplaceTagFilter';
import { CatalogEnableSwitch } from './PluginEnableSwitch';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import { workflowApi } from '@keeco/plugins/workflows/client/api/workflow';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { WorkflowCreateModal } from '@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowCreateModal';
import { WorkflowReleaseRun } from '@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowReleaseRun';
import { workflowInstallationApi } from '@keeco/plugins/workflows/client/api/workflowInstallations';
import { marketWorkflowEditorHref } from '../../shared/menu/marketRoutes';
import { CapabilityCatalogHeader } from '../workspace/CapabilitiesWorkspace';

/** Native drafts/releases and personal installation receipts are independent resources. */
export function WorkflowLibraryPage() {
  const { user } = useAuth();
  const go = useNavigate();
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
  const control = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: async () => {
      setRemoving(undefined);
      await installs.refetch();
    }
  });
  const change = (key: string, value?: string) => {
    const next = new URLSearchParams(params);
    if (key === 'q') next.delete('search');
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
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
  const canEdit =
    !user?.unavailableFeatures?.includes('workflowCatalog') &&
    (hasPermission(user?.roles ?? [], 'agent.manage') ||
      hasPermission(user?.roles ?? [], 'workflow.author'));
  return (
    <ProPageContainer scrollable title={false} className="application-store">
      <CapabilityCatalogHeader
        title={copy('工作流目录')}
        actions={
          <div className="application-search">
            <UnifiedSearchInput
              aria-label={copy('搜索工作流')}
              placeholder={copy('搜索工作流')}
              value={search}
              onChange={(value) => change('q', value)}
            />
          </div>
        }
        primaryAction={
          canEdit && (
            <Button
              type="primary"
              icon={<Plus size={16} />}
              onClick={() => change('create', 'workflow')}
            >
              {copy('创建工作流')}
            </Button>
          )
        }
      />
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
      {control.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          {copy('工作流操作失败，请刷新后重试。')}
        </StatusNotice>
      )}
      {workflowScope !== 'installed' && available.length > 0 && (
        <CapabilityList title={copy('工作流')}>
          {available.map((row) => (
            <CapabilityListItem
              key={row.id}
              name={row.name}
              description={row.description ?? ''}
              icon={<Workflow size={20} />}
              {...(canEdit ? { link: editor(row.id) } : {})}
              actions={
                row.installable &&
                row.latestRelease &&
                !installs.isError &&
                installs.isSuccess && (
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
                )
              }
            />
          ))}
        </CapabilityList>
      )}
      {workflowScope !== 'not-installed' && installed.length > 0 && (
        <CapabilityList title={copy('已安装的工作流')}>
          {installed.map((row) => {
            const source = workflows.find((item) => item.id === row.workflowId);
            const update =
              source?.installable &&
              source.latestRelease &&
              source.latestRelease.id !== row.releaseId
                ? source.latestRelease.id
                : null;
            return (
              <CapabilityListItem
                key={row.id}
                name={source?.name ?? row.workflowId}
                {...(source && canEdit ? { link: editor(source.id) } : {})}
                icon={<Workflow size={20} />}
                actions={
                  <>
                    <CatalogEnableSwitch
                      name={source?.name ?? row.workflowId}
                      checked
                      busy={control.isPending}
                      onChange={(enabled) => {
                        if (!enabled) setRemoving(row.id);
                      }}
                    />
                    <Button onClick={() => setRunning(row.id)}>{copy('运行工作流')}</Button>
                    {update && (
                      <Button
                        disabled={control.isPending}
                        onClick={() =>
                          control.mutate(() => workflowInstallationApi.update(row, update))
                        }
                      >
                        {copy('更新')}
                      </Button>
                    )}
                    <Button disabled={control.isPending} onClick={() => setRemoving(row.id)}>
                      {copy('卸载')}
                    </Button>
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
          <CapabilityListSkeleton heading label={copy('正在读取工作流')} />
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
      {selected && (
        <Modal open title={copy('运行工作流')} footer={null} onCancel={() => setRunning(undefined)}>
          <WorkflowReleaseRun
            installation={selected}
            onSessionOpened={() => setRunning(undefined)}
          />
        </Modal>
      )}
      {removal && (
        <Modal
          open
          title={copy('卸载工作流')}
          onCancel={() => setRemoving(undefined)}
          okText={copy('卸载')}
          confirmLoading={control.isPending}
          onOk={() => control.mutate(() => workflowInstallationApi.remove(removal))}
        >
          {copy('确认卸载此工作流？')}
        </Modal>
      )}
    </ProPageContainer>
  );
}
