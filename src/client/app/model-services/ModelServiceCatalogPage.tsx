import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, ContentState, LoadFailure, UnifiedSearchInput } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { ProviderMark } from '@keeco/components/advanced/ProviderConnectionFields';
import {
  CapabilityCardGrid,
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import {
  matchModelServiceEndpoint,
  type LocalizedText,
  type ModelServiceCatalog,
  type RegisteredModelService,
  type SetupProvider
} from '@keeco/contracts/omniroute/model-service-setup';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import {
  useModelServiceCatalog,
  useSelfMaasModels,
  useSelfMaasProviders
} from '@keeco/shared/hooks';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { catalogOperations, serviceState } from '@keeco/shared/modelConfiguration';
import { modelServiceText } from '@keeco/shared/modelServicePresentation';
import { CapabilityCatalogHeader } from '../workspace/CapabilitiesWorkspace';
import type { ModelServiceRouteChoice } from './connectionUi';
import { ModelServiceConnectionDialog } from './ModelServiceConnectionDialog';

const operationLabels: Record<string, string> = {
  'model.language.generate': '对话',
  'model.image.generate': '图像生成',
  'model.image.edit': '图像编辑',
  'model.video.generate': '视频生成',
  'model.audio.generate': '音频生成',
  'model.audio.synthesize': '语音合成',
  'model.audio.transcribe': '语音转写',
  'model.embed': '向量',
  'model.rerank': '重排'
};

/** A way to connect: a language setup, or a registered route that serves one other operation. */
type Offering = {
  key: string;
  label: string;
  labels?: LocalizedText;
  baseUrl: string;
  endpoint: string;
  operations: string[];
  routeIds: string[];
  preset?: SetupProvider;
  route?: ModelServiceRouteChoice;
};
type Service = { definition: RegisteredModelService; offerings: Offering[] };

function catalogOf(registry: ModelServiceCatalog) {
  const catalog = new Map<string, Service>();
  const offer = (definition: RegisteredModelService, offering: Offering) => {
    const entry = catalog.get(definition.id);
    if (entry) entry.offerings.push(offering);
    else catalog.set(definition.id, { definition, offerings: [offering] });
  };
  for (const preset of registry.setupProviders) {
    const registered = registry.matchEndpoint(preset.baseUrl);
    if (!registered) continue;
    const { service, endpoint } = registered;
    const routes = registry.routesForEndpoint(service.id, endpoint.id);
    offer(service, {
      key: preset.id,
      label: preset.label,
      ...(preset.labels && { labels: preset.labels }),
      baseUrl: preset.baseUrl,
      endpoint: endpoint.id,
      operations: routes.flatMap((route) => Object.keys(route.operations)),
      routeIds: routes.map(({ id }) => id),
      preset
    });
  }
  for (const service of registry.services)
    for (const endpoint of service.endpoints) {
      if (catalog.get(service.id)?.offerings.some((item) => item.endpoint === endpoint.id))
        continue;
      for (const route of registry.routesForEndpoint(service.id, endpoint.id)) {
        const operation = catalogOperations.find(({ protocol }) => protocol === route.protocol);
        if (!operation) continue;
        offer(service, {
          key: `${service.id}#${route.id}`,
          label: service.title,
          ...(service.titles && { labels: service.titles }),
          baseUrl: endpoint.baseUrl,
          endpoint: endpoint.id,
          operations: Object.keys(route.operations),
          routeIds: [route.id],
          route: {
            label: modelServiceText(service.title, service.titles),
            baseUrl: endpoint.baseUrl,
            protocol: operation.protocol
          }
        });
      }
    }
  return catalog;
}

/**
 * Saved connections belong to the registration recorded when they were saved. A custom connection
 * to an address a service now claims is shown with that service until it is saved again.
 */
function savedService(provider: SelfMaasProviderView) {
  if (provider.modelService) return provider.modelService;
  const registered = matchModelServiceEndpoint(provider.baseUrl);
  return (
    registered && {
      id: registered.service.id,
      endpoint: registered.endpoint.id,
      custom: provider.modelService === null
    }
  );
}

function operationNames(offerings: readonly Offering[]) {
  const operations = new Set(offerings.flatMap(({ operations }) => operations));
  return [...operations].flatMap((operation) => {
    const label = operationLabels[operation];
    return label ? [copy(label)] : [];
  });
}

export default function ModelServiceCatalogPage() {
  const [params, setParams] = useSearchParams();
  const registry = useModelServiceCatalog();
  const catalog = useMemo(() => catalogOf(registry), [registry]);
  const services = [...catalog.values()].flatMap((service) => {
    const offerings = service.offerings.filter(
      (offering) => !offering.route || hostCapability('modelOperations')
    );
    return offerings.length ? [{ ...service, offerings }] : [];
  });
  const selected = services.find(({ definition }) => definition.id === params.get('service'));
  const search = params.get('q') ?? '';
  const providerList = useSelfMaasProviders();
  const models = useSelfMaasModels({ enabled: Boolean(selected) });
  const [dialog, setDialog] = useState<{ offering?: Offering; provider?: SelfMaasProviderView }>();
  useEffect(() => setDialog(undefined), [selected?.definition.id]);
  const list = useRef<HTMLDivElement>(null);
  const searchMatch = search.trim().toLowerCase();
  const filtered = services.filter(({ definition, offerings }) =>
    [
      definition.name,
      definition.title,
      modelServiceText(definition.title, definition.titles),
      ...operationNames(offerings),
      ...offerings.flatMap(({ key, label, labels, preset, routeIds }) => [
        key,
        label,
        modelServiceText(label, labels),
        preset?.suggestedModel ?? '',
        ...routeIds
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

  function back() {
    const focusKey = selected?.definition.id;
    setDialog(undefined);
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('service');
        return next;
      },
      { replace: true }
    );
    requestAnimationFrame(() => {
      list.current?.querySelector<HTMLElement>(`[data-plugin-key="${focusKey}"]`)?.focus();
    });
  }

  if (!selected)
    return (
      <ProPageContainer scrollable title={false} className="application-store">
        <CapabilityCatalogHeader
          title={copy('模型服务')}
          actions={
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
                    { replace: true }
                  )
                }
              />
            </div>
          }
        />
        <div ref={list}>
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
                  const state = provider.modelService?.state;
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
                        copy(
                          recorded && 'custom' in recorded && recorded.custom
                            ? '自定义连接，重新保存后按此服务处理'
                            : state === 'changed' || state === 'upgraded'
                              ? '服务登记已变更，请重新保存连接'
                              : state === 'unavailable'
                                ? '服务未安装或已被组织停用'
                                : serviceState(provider)
                        ),
                        ...(count === undefined ? [] : [copy('已启用 {{count}} 个模型', { count })])
                      ].join(' · ')}
                      actions={
                        <Button
                          disabled={models.data === undefined}
                          onClick={() => setDialog({ offering, provider })}
                        >
                          {copy(offering?.route ? '添加模型' : '管理模型')}
                        </Button>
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
      {dialog && (
        <ModelServiceConnectionDialog
          choice={dialog.offering?.key ?? 'custom'}
          route={dialog.offering?.route}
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
            if (savedService(savedProvider)?.id !== definition.id) {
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
    </ProPageContainer>
  );
}
