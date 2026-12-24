import { PluginMarketActions } from './PluginMarketActions';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Button, ContentState, Modal } from '@keeco/components/basic';
import { CatalogEnableSwitch } from './PluginEnableSwitch';
import {
  canTogglePublishedResource,
  resourceStatus,
  setPublishedResourceEnabled
} from './publishedPluginResources';
import type { AppStoreInstallation } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { pluginResourcesApi, type PluginResourceDetail } from '@keeco/shared/api/pluginResources';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { agentMentionNavigationState } from '@keeco/shared/pluginUI/agentLaunchNavigation';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { PluginVersionSection } from '@keeco/components/advanced/market/PluginVersionSection';
import { PluginDocumentation } from './PluginDocumentation';
import { PluginMemberList } from './PluginMemberList';
import type { PluginPackage } from './pluginLibraryPresentation';
import type { PluginDetailSection } from '@keeco/components/advanced/market/PluginDetailLayout';
import { ChevronRight, Settings2 } from 'lucide-react';
import { catalogCopy, type CatalogCategory } from '../workspace/capabilitySections';
import { CapabilitySourceTag } from './CapabilitySourceTag';
import { packageOrigin } from './capabilityOrigin';
import { packagePurpose, pluginPurposes } from './pluginDirectory';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { ResourceInstallActions } from './plugin-resources/ResourceInstallActions';
import { ResourceInstallationSettings } from './plugin-resources/ResourceInstallationSettings';
import { installationStatus } from '@keeco/shared/pluginUI/installationStatus';

export function PublishedPluginResourceRecord({
  detail,
  pkg,
  icon,
  category,
  management,
  status,
  onManage,
  onDetail,
  installations,
  scope,
  onBack
}: {
  detail: PluginResourceDetail;
  pkg: PluginPackage;
  icon: ReactNode;
  category: CatalogCategory;
  management: boolean;
  status: string;
  onManage(): void;
  onDetail(): void;
  installations: AppStoreInstallation[];
  scope: string[];
  onBack(): void;
}) {
  const labels = catalogCopy[category];
  const client = useQueryClient();
  const [enabling, setEnabling] = useState(false);
  const factsRef = useRef<HTMLElement>(null);
  const owned = useQuery({
    queryKey: [...scope, 'item-installations', detail.item.id],
    enabled: installations.length === 0,
    retry: false,
    queryFn: async ({ signal }) =>
      (
        await pluginResourcesApi.installations(
          signal,
          detail.item.kind === 'agent' ? 'agent' : 'skill'
        )
      ).filter((row) => row.itemId === detail.item.id && row.realizationState !== 'uninstalled')
  });
  const currentInstallations = installations.length > 0 ? installations : (owned.data ?? []);
  const headerInstallation =
    currentInstallations.length === 1 && canTogglePublishedResource(currentInstallations[0]!)
      ? currentInstallations[0]
      : undefined;
  const controls = currentInstallations.map((installation) => (
    <PublishedInstallation
      key={installation.id}
      installation={installation}
      detail={detail}
      scope={scope}
      management={management}
      hideToggle={installation.id === headerInstallation?.id}
    />
  ));
  const install = <ResourceInstallActions detail={detail} installations={[]} queryScope={scope} />;
  const manifest = detail.version.manifest;
  const sections: PluginDetailSection[] = [];
  if (!management) {
    if (manifest.presentation?.body)
      sections.push({
        key: 'documentation',
        label: copy(detail.item.kind === 'skill' ? '技能说明' : '智能体说明'),
        children: (
          <PluginDocumentation
            files={[]}
            markdown={manifest.presentation.body}
            presentation="reading"
            documentTitle={detail.item.name}
          />
        )
      });
    if (manifest.schemaVersion === 2) {
      for (const kind of ['agent', 'skill'] as const) {
        const members = manifest.composition.provides
          .filter((row) => row.kind === kind)
          .map((row) => ({
            key: row.key,
            name: row.key,
            summary: '',
            source: row.locator.kind === 'artifact-path' ? row.locator.path : row.locator.symbol
          }));
        if (members.length)
          sections.push({
            key: kind,
            label: copy(kind === 'skill' ? '技能' : '智能体'),
            children: <PluginMemberList pkg={pkg} members={members} kind={kind} />
          });
      }
      if (manifest.composition.contains.length)
        sections.push({
          key: 'contains',
          label: copy('包含的资源'),
          children: <PublishedContents rows={manifest.composition.contains} scope={scope} />
        });
    }
  }
  const pluginPage = category === 'plugins';
  if (!pluginPage) {
    if (controls.length) sections.push({ key: 'installations', children: controls });
    else if (management) sections.push({ key: 'install', children: install });
  }
  return (
    <div className={management ? 'plugin-settings-record' : 'plugin-record'}>
      <PluginDetailLayout
        resourceKind={detail.item.kind === 'agent' ? 'agent' : 'skill'}
        name={detail.item.name}
        titleTags={!pluginPage && <PluginCatalogStatus state={status} />}
        publisher={
          <>
            <CapabilitySourceTag
              origin={packageOrigin(pkg)}
              to={detail.item.kind === 'skill' ? '/market/skills?view=discover' : undefined}
            />
            {detail.item.kind === 'agent' && detail.item.publisherName}
          </>
        }
        description={detail.item.summary}
        icon={icon}
        backLabel={copy(management ? labels.settings : labels.back)}
        backInlineLabel={copy(management ? labels.settings : labels.name)}
        onBack={onBack}
        actions={
          <>
            {headerInstallation && (
              <CatalogEnableSwitch
                name={detail.item.name}
                checked={headerInstallation.desiredState === 'enabled'}
                busy={enabling}
                onChange={(enabled) => {
                  setEnabling(true);
                  void setPublishedResourceEnabled(headerInstallation, enabled)
                    .then(() => client.invalidateQueries({ queryKey: scope }))
                    .finally(() => setEnabling(false));
                }}
              />
            )}
            {management ? (
              <Button variant="outlined" onClick={onDetail}>
                {copy('查看详情')}
              </Button>
            ) : (
              currentInstallations.length > 0 && (
                <Button variant="outlined" icon={<Settings2 size={16} />} onClick={onManage}>
                  {copy('管理')}
                </Button>
              )
            )}
          </>
        }
        more={
          !management &&
          category === 'plugins' &&
          currentInstallations.some((row) => resourceStatus(row) === 'active') && (
            <PluginMarketActions
              name={detail.item.name}
              pkg={pkg}
              busy={enabling}
              onDetail={() => factsRef.current?.focus()}
              detailLabel={copy('关于插件')}
            />
          )
        }
        factsRef={factsRef}
        primaryAction={!pluginPage && !management && !currentInstallations.length && install}
        sections={sections}
        factsHeading={copy('关于')}
        facts={[
          {
            label: copy('分类'),
            value: copy(pluginPurposes[packagePurpose(pkg)])
          },
          { label: copy('版本'), value: detail.version.label }
        ]}
      >
        {pluginPage && (
          <PluginVersionSection
            version={detail.version.label}
            status={!controls.length && <PluginCatalogStatus state={status} />}
            actions={!controls.length && install}
          >
            {controls}
          </PluginVersionSection>
        )}
      </PluginDetailLayout>
    </div>
  );
}

function PublishedContents({
  rows,
  scope
}: {
  rows: { key: string; itemId: string; versionId: string }[];
  scope: string[];
}) {
  const [selected, setSelected] = useState<(typeof rows)[number]>();
  const child = useQuery({
    queryKey: [...scope, 'contained-resource', selected?.itemId, selected?.versionId],
    enabled: !!selected,
    retry: false,
    queryFn: async ({ signal }) => {
      const record = await pluginResourcesApi.detail(selected!.itemId, signal);
      if (record.item.id !== selected!.itemId || record.version.id !== selected!.versionId)
        throw Error('version_unavailable');
      return record;
    }
  });
  return (
    <>
      <ul className="plugin-features">
        {rows.map((row) => (
          <li key={row.key}>
            <Button onClick={() => setSelected(row)}>
              {row.key}
              <ChevronRight aria-hidden size={16} />
            </Button>
          </li>
        ))}
      </ul>
      {selected && (
        <Modal
          open
          onCancel={() => setSelected(undefined)}
          footer={null}
          overlaySize="form"
          title={child.data?.item.name ?? selected.key}
        >
          {child.data ? (
            <>
              <p>{child.data.item.summary}</p>
              <p>
                {child.data.item.publisherName} · {child.data.version.label}
              </p>
              {child.data.version.manifest.presentation?.body && (
                <PluginDocumentation
                  files={[]}
                  markdown={child.data.version.manifest.presentation.body}
                  presentation="reading"
                />
              )}
            </>
          ) : (
            <ContentState
              busy={child.isPending}
              title={copy(child.isError ? '无法读取此资源的指定版本' : '正在读取文档')}
              actions={
                child.isError && (
                  <Button variant="outlined" onClick={() => void child.refetch()}>
                    {copy('重试')}
                  </Button>
                )
              }
            />
          )}
        </Modal>
      )}
    </>
  );
}

function PublishedInstallation({
  management,
  installation,
  detail,
  scope,
  hideToggle = false
}: {
  management: boolean;
  installation: AppStoreInstallation;
  detail: PluginResourceDetail;
  scope: string[];
  hideToggle?: boolean;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const capacity = detail.item.kind === 'agent' ? { allowAgent: true } : { maxSkills: 8 };
  const state = useQuery({
    queryKey: [...scope, 'published-installation', installation.id, capacity],
    queryFn: ({ signal }) => pluginResourcesApi.installation(installation.id, signal, capacity),
    retry: false,
    refetchInterval: (query) =>
      ['pending', 'preparing'].includes(query.state.data?.operation.phase ?? '') ? 700 : false
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const pending = useRef(false);
  const receipt = useRef<{ operation: string; key: string } | null>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const result = state.data;
  const current = result?.installation ?? installation;
  const enabled = current.desiredState === 'enabled';
  const stable = ['ready', 'disabled', 'failed'].includes(current.realizationState);
  async function perform(action: 'enable' | 'disable' | 'retry' | 'use') {
    if (pending.current || !result || state.isError) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'use') {
        const selection = await pluginResourcesApi.sessionSelection(current.id, capacity);
        if (!live.current) return;
        if (
          detail.item.kind === 'agent' &&
          selection.agentId &&
          selection.agentInstallationId === current.id
        ) {
          navigate('/session', {
            state: agentMentionNavigationState({
              id: selection.agentId,
              name: detail.item.name,
              installationId: current.id,
              ...(selection.agentInstallationRevisionId
                ? { installationRevisionId: selection.agentInstallationRevisionId }
                : {})
            })
          });
        } else if (
          detail.item.kind === 'skill' &&
          selection.skills.length &&
          selection.skills.every((pin) => pin.storeInstallationId === current.id)
        ) {
          navigate('/session', {
            state: {
              launchSkills: selection.skills.map((pin) => ({ ...pin, name: detail.item.name }))
            }
          });
        } else throw Error(copy('安装绑定已变化，请刷新后重试。'));
        return;
      }
      if (action === 'retry') await pluginResourcesApi.retry(current.operationId);
      else {
        const operation = [current.id, current.controlRevision, action].join('/');
        if (receipt.current?.operation !== operation)
          receipt.current = {
            operation,
            key: createClientIdempotencyKey('plugin-resource-control')
          };
        await pluginResourcesApi.control(current.id, {
          action,
          expectedRevision: current.controlRevision,
          idempotencyKey: receipt.current.key
        });
        receipt.current = null;
      }
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('操作失败，请重试。'));
    } finally {
      if (action !== 'use')
        await Promise.all([
          client.invalidateQueries({ queryKey: scope }),
          client.invalidateQueries({ queryKey: installedSkillCatalogKey }),
          client.invalidateQueries({ queryKey: ['session-installed-agents'] })
        ]);
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  return (
    <SettingsSection className="plugin-setting-section" title={copy('安装状态')}>
      <p>
        {copy(installationStatus(current))} {result?.effective?.version?.label}
      </p>
      {state.isError && (
        <LoadFailure title={copy('暂时无法读取安装状态。')} onRetry={state.refetch} />
      )}
      {result && !state.isError && (
        <>
          {result.actions?.useInSessionAvailable && (
            <Button type="primary" disabled={busy} onClick={() => void perform('use')}>
              {copy('在会话中使用')}
            </Button>
          )}
          {management && stable && !hideToggle && (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void perform(enabled ? 'disable' : 'enable')}
            >
              {copy(enabled ? '停用' : '启用')}
            </Button>
          )}
          {management && result.operation.phase === 'failed' && (
            <Button variant="outlined" disabled={busy} onClick={() => void perform('retry')}>
              {copy('重试')}
            </Button>
          )}
        </>
      )}
      {management && (
        <ResourceInstallActions
          detail={detail}
          installations={[current]}
          queryScope={scope}
          unavailable={state.isError || busy}
        />
      )}
      {management &&
        result?.effective?.plan.graph.some((node) => node.manifest.configuration?.length) && (
          <ResourceInstallationSettings
            installation={result}
            queryScope={scope}
            unavailable={busy || state.isError}
          />
        )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </SettingsSection>
  );
}
