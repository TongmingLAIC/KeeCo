import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, ContentState, LoadFailure, UnifiedSearchInput } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { MarketDetailBack } from '@keeco/components/advanced/market/MarketDetailBack';
import {
  ProviderAdministration,
  ProviderMark
} from '@keeco/components/advanced/ProviderConnectionFields';
import {
  CapabilityCardGrid,
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import {
  operationNames,
  savedService,
  servicesForHost,
  serviceStatus,
  type Offering
} from './serviceDirectory';
import {
  useModelServiceCatalog,
  useSelfMaasModels,
  useSelfMaasProviders
} from '@keeco/shared/hooks';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { capabilitySections } from '../workspace/capabilitySections';
import { modelServiceText } from '@keeco/shared/modelServicePresentation';
import {
  CatalogAnchorBar,
  InstalledCapabilityTabs,
  useInstalledCapabilityCounts
} from '../pages/capabilities/InstalledCapabilityManagement';
import { hasModelAction } from './modelAction';
import { ModelServiceConnectionDialog } from './ModelServiceConnectionDialog';
import { SelfModelDialog } from '../pages/SelfModelDialog';

export default function ModelServiceCatalogPage() {
  const mobile = useMobileForm();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const go = useNavigate();
  const registry = useModelServiceCatalog();
  const services = useMemo(() => servicesForHost(registry), [registry]);
  const selected = services.find(({ definition }) => definition.id === params.get('service'));
  const search = params.get('q') ?? '';
  const managementView = params.get('view') === 'installed';
  const providerList = useSelfMaasProviders();
  const models = useSelfMaasModels({ enabled: Boolean(selected) || managementView });
  const [dialog, setDialog] = useState<{ offering?: Offering; provider?: SelfMaasProviderView }>();
  const [addingTo, setAddingTo] = useState<SelfMaasProviderView>();
  const list = useRef<HTMLDivElement>(null);
  const focusKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    setDialog(undefined);
    setAddingTo(undefined);
    if (!selected && focusKey.current)
      list.current?.querySelector<HTMLElement>(`[data-plugin-key="${focusKey.current}"]`)?.focus();
    focusKey.current = selected?.definition.id;
  }, [selected?.definition.id]);
  const searchMatch = search.trim().toLowerCase();
  const filtered = services.filter(({ definition, offerings }) =>
    [
      definition.name,
      definition.title,
      modelServiceText(definition.title, definition.titles),
      ...operationNames(offerings),
      ...offerings.flatMap(({ key, label, labels, preset, routes }) => [
        key,
        label,
        modelServiceText(label, labels),
        preset?.suggestedModel ?? '',
        ...routes.flatMap(({ id, protocol, operations }) => [
          id,
          protocol,
          ...Object.keys(operations)
        ])
      ])
    ].some((candidate) => candidate.toLowerCase().includes(searchMatch))
  );
  const providersByService = new Map<string, SelfMaasProviderView[]>();
  for (const provider of providerList.data ?? []) {
    const service = savedService(provider);
    if (!service) continue;
    const providers = providersByService.get(service.id);
    if (providers) providers.push(provider);
    else providersByService.set(service.id, [provider]);
  }
  const installedCounts = useInstalledCapabilityCounts(managementView);
  const savedProviders = (providerList.data ?? []).filter((provider) => savedService(provider));
  const searchMatchLower = search.trim().toLowerCase();
  const managedProviders = savedProviders.filter((provider) => {
    const service = services.find(
      ({ definition }) => definition.id === savedService(provider)?.id
    );
    return [
      provider.alias,
      provider.name,
      provider.baseUrl,
      service && modelServiceText(service.definition.title, service.definition.titles)
    ].some((candidate) => (candidate ?? '').toLowerCase().includes(searchMatchLower));
  });

  function back() {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('service');
        return next;
      },
      { replace: true, state: location.state }
    );
  }

  const managementDialogs = (
    <>
      {dialog && (
        <ModelServiceConnectionDialog
          choice={dialog.offering?.key ?? 'custom'}
          route={dialog.provider ? undefined : dialog.offering?.route}
          hidden={Boolean(addingTo)}
          onAddModel={setAddingTo}
          provider={dialog.provider}
          models={
            dialog.provider
              ? models.data?.filter(({ providerId }) => providerId === dialog.provider?.id)
              : undefined
          }
          onClose={() => setDialog(undefined)}
          onConnected={async (_defaultSaved, savedProvider) => {
            if (dialog.provider || dialog.offering?.route || !savedProvider) {
              setDialog(undefined);
              return;
            }
            if (selected && savedService(savedProvider)?.id !== selected.definition.id) {
              setDialog(undefined);
              return;
            }
            const result = await models.refetch({ cancelRefetch: false });
            if (result.isSuccess)
              setDialog((current) =>
                current === dialog ? { ...dialog, provider: savedProvider } : current
              );
          }}
        />
      )}
      {addingTo && (
        <SelfModelDialog
          provider={addingTo}
          models={(models.data ?? []).filter(({ providerId }) => providerId === addingTo.id)}
          onClose={() => setAddingTo(undefined)}
        />
      )}
    </>
  );

  const searchField = (
    <div className="application-search">
      <UnifiedSearchInput
        type="search"
        aria-label={copy('搜索供应商或模型能力')}
        placeholder={copy('搜索供应商或模型能力')}
        value={search}
        allowClear
        onChange={(value) =>
          setParams(
            (current) => {
              const next = new URLSearchParams(current);
              if (value) next.set('q', value);
              else next.delete('q');
              return next;
            },
            { replace: true, state: location.state }
          )
        }
      />
    </div>
  );

  // The models tab of the installed-capability management page: saved
  // connections only, sharing the tab row and search with the other tabs.
  if (!selected && managementView)
    return (
      <ProPageContainer scrollable title={false} className="application-store">
        <PageHeader
          className="catalog-page-header plugin-catalog-heading"
          title={copy('模型服务')}
          leading={
            <MarketDetailBack
              placement="heading"
              label={copy('返回市场')}
              onBack={() =>
                setParams(
                  (current) => {
                    const next = new URLSearchParams(current);
                    next.delete('view');
                    return next;
                  },
                  { replace: true, state: location.state }
                )
              }
            />
          }
        />
        <CatalogAnchorBar
          bar={
            <>
              <InstalledCapabilityTabs
                category="models"
                counts={installedCounts.counts}
                onChange={(tab) => go(`/market/${tab}?view=installed`)}
              />
              <div className="plugin-catalog-sticky-search">{searchField}</div>
            </>
          }
        />
        <div ref={list} className="model-service-directory">
          {providerList.isPending ? (
            <ContentState busy title={copy('读取中')} />
          ) : providerList.isError ? (
            <LoadFailure title={copy('模型服务读取失败')} onRetry={providerList.refetch} />
          ) : managedProviders.length ? (
            <CapabilityList title={copy('已连接的模型服务')} layout="list">
              {managedProviders.map((provider) => {
                const recorded = savedService(provider)!;
                const offerings =
                  services.find(({ definition }) => definition.id === recorded.id)?.offerings ??
                  [];
                const offering = offerings.find((item) => item.endpoint === recorded.endpoint);
                const addDirect =
                  offering?.route &&
                  !offering.routes.some(({ protocol }) => hasModelAction([protocol]));
                const count = models.data?.filter(
                  (model) => model.providerId === provider.id && model.status === 'enabled'
                ).length;
                return (
                  <CapabilityListItem
                    key={provider.id}
                    name={provider.alias || provider.name}
                    icon={<ProviderMark name={provider.name} address={provider.baseUrl} />}
                    description={provider.baseUrl}
                    meta={[
                      serviceStatus(provider),
                      ...(count === undefined ? [] : [copy('已启用 {{count}} 个模型', { count })])
                    ].join(' · ')}
                    actions={
                      <>
                        <ProviderAdministration provider={provider} />
                        <Button
                          disabled={models.data === undefined}
                          onClick={() =>
                            addDirect
                              ? setAddingTo(provider)
                              : setDialog({ offering, provider })
                          }
                        >
                          {copy(addDirect ? '添加模型' : '管理模型')}
                        </Button>
                      </>
                    }
                  />
                );
              })}
            </CapabilityList>
          ) : (
            <ContentState
              title={copy(search ? '没有匹配的模型服务' : '暂无已连接的模型服务')}
              actions={
                search ? undefined : (
                  <Button onClick={() => setParams({}, { state: location.state })}>
                    {copy('浏览模型服务')}
                  </Button>
                )
              }
            />
          )}
        </div>
        {managementDialogs}
      </ProPageContainer>
    );

  if (!selected)
    return (
      <ProPageContainer scrollable title={false} className="application-store">
        <PageHeader
          className="catalog-page-header plugin-catalog-heading"
          title={copy('模型服务')}
          description={mobile ? undefined : copy('浏览、连接和管理可用的模型服务')}
        />
        {!mobile && (
          <CatalogAnchorBar
            bar={
              <>
                <ViewTabs
                  id="model-catalog-sections"
                  label={copy('能力分类')}
                  value="models"
                  onChange={(key) => {
                    if (key !== 'models') go(`/market/${key}`);
                  }}
                  items={capabilitySections.map(({ key, label: sectionLabel }) => ({
                    key,
                    label: copy(sectionLabel)
                  }))}
                />
                <div className="plugin-catalog-sticky-search">{searchField}</div>
              </>
            }
          />
        )}
        <div ref={list} className="model-service-directory">
          {filtered.length ? (
            <CapabilityCardGrid>
              {filtered.map(({ definition, offerings }) => {
                const first = offerings[0]!;
                const next = new URLSearchParams(params);
                next.set('service', definition.id);
                const count = providersByService.get(definition.id)?.length ?? 0;
                return (
                  <CapabilityListItem
                    key={definition.id}
                    name={modelServiceText(definition.title, definition.titles)}
                    focusKey={definition.id}
                    status={<ChevronRight size={17} aria-hidden />}
                    link={{ to: { search: `?${next}` } }}
                    icon={<ProviderMark name={first.label} address={first.baseUrl} />}
                    description={operationNames(offerings).join(' · ')}
                    meta={count > 0 ? copy('{{count}} 个已保存的连接', { count }) : undefined}
                  />
                );
              })}
            </CapabilityCardGrid>
          ) : (
            <ContentState title={copy('没有匹配的模型服务')} />
          )}
        </div>
      </ProPageContainer>
    );

  const { definition, offerings } = selected;
  const icon = offerings[0]!;
  const connections = providersByService.get(definition.id) ?? [];
  return (
    <ProPageContainer scrollable title={false} className="application-store">
      <PluginDetailLayout
        resourceKind="model"
        name={modelServiceText(definition.title, definition.titles)}
        icon={<ProviderMark name={icon.label} address={icon.baseUrl} />}
        onBack={back}
        backLabel={copy('返回模型服务目录')}
        showcase={
          <>
            {providerList.isPending && <ContentState busy title={copy('读取中')} />}
            {providerList.isError && (
              <LoadFailure title={copy('模型服务读取失败')} onRetry={providerList.refetch} />
            )}
            {models.isError && (
              <LoadFailure title={copy('模型列表读取失败')} onRetry={models.refetch} />
            )}
            {connections.length > 0 && (
              <CapabilityList title={copy('已保存的连接')} layout="list">
                {connections.map((provider) => {
                  const recorded = savedService(provider);
                  const offering = offerings.find((item) => item.endpoint === recorded?.endpoint);
                  const addDirect =
                    offering?.route &&
                    !offering.routes.some(({ protocol }) => hasModelAction([protocol]));
                  const count = models.data?.filter(
                    (model) => model.providerId === provider.id && model.status === 'enabled'
                  ).length;
                  return (
                    <CapabilityListItem
                      key={provider.id}
                      name={provider.alias || provider.name}
                      icon={<ProviderMark name={provider.name} address={provider.baseUrl} />}
                      description={provider.baseUrl}
                      meta={[
                        serviceStatus(provider),
                        ...(count === undefined ? [] : [copy('已启用 {{count}} 个模型', { count })])
                      ].join(' · ')}
                      actions={
                        <>
                          <ProviderAdministration provider={provider} />
                          <Button
                            disabled={models.data === undefined}
                            onClick={() =>
                              addDirect ? setAddingTo(provider) : setDialog({ offering, provider })
                            }
                          >
                            {copy(addDirect ? '添加模型' : '管理模型')}
                          </Button>
                        </>
                      }
                    />
                  );
                })}
              </CapabilityList>
            )}
            <CapabilityList title={copy('连接方式')} layout="list">
              {offerings.map((offering) => (
                <CapabilityListItem
                  key={offering.key}
                  name={modelServiceText(offering.label, offering.labels)}
                  icon={<ProviderMark name={offering.label} address={offering.baseUrl} />}
                  description={operationNames([offering]).join(' · ')}
                  meta={offering.baseUrl}
                  actions={
                    <Button variant="outlined" onClick={() => setDialog({ offering })}>
                      {copy('添加连接')}
                    </Button>
                  }
                />
              ))}
            </CapabilityList>
          </>
        }
      />
      {managementDialogs}
    </ProPageContainer>
  );
}
