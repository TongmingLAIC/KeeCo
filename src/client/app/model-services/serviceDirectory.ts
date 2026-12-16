import {
  matchModelServiceEndpoint,
  type LocalizedText,
  type ModelServiceCatalog,
  type RegisteredModelService,
  type RegisteredModelServiceRoute,
  type SetupProvider
} from '@keeco/contracts/omniroute/model-service-setup';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  languageProviderChoices,
  operationProviderChoices,
  serviceState,
  supportsModelRoute
} from '@keeco/shared/modelConfiguration';
import { modelServiceText } from '@keeco/shared/modelServicePresentation';
import type { ModelServiceRouteChoice } from './connectionUi';

const operationLabels: Record<string, string> = {
  'model.language.generate': '对话',
  'model.image.generate': '图像生成',
  'model.image.edit': '图像编辑',
  'model.image.variation': '图片变体',
  'model.video.generate': '视频生成',
  'model.audio.generate': '音频生成',
  'model.audio.synthesize': '语音合成',
  'model.audio.transcribe': '语音转写',
  'model.audio.transcribe.realtime': '实时语音识别',
  'model.realtime.stream': '实时双向流',
  'model.audio.translate': '语音翻译',
  'model.embed': '向量',
  'model.rerank': '重排'
};

/** A way to connect: a language setup, or a registered route that serves one other operation. */
export type Offering = {
  key: string;
  label: string;
  labels?: LocalizedText;
  baseUrl: string;
  endpoint: string;
  routes: readonly RegisteredModelServiceRoute[];
  preset?: SetupProvider;
  route?: ModelServiceRouteChoice;
};
export type Service = { definition: RegisteredModelService; offerings: Offering[] };

function catalogOf(registry: ModelServiceCatalog) {
  const catalog = new Map<string, Service>();
  const offer = (definition: RegisteredModelService, offering: Offering) => {
    const entry = catalog.get(definition.id);
    if (entry) entry.offerings.push(offering);
    else catalog.set(definition.id, { definition, offerings: [offering] });
  };
  for (const preset of languageProviderChoices(registry)) {
    const registered = registry.matchEndpoint(preset.baseUrl);
    if (!registered) continue;
    const { service, endpoint } = registered;
    const routes = registry
      .routesForEndpoint(service.id, endpoint.id)
      .filter(
        (route) =>
          hostCapability('modelOperations') ||
          (supportsModelRoute(route) && 'model.language.generate' in route.operations)
      );
    offer(service, {
      key: preset.id,
      label: preset.label,
      ...(preset.labels && { labels: preset.labels }),
      baseUrl: preset.baseUrl,
      endpoint: endpoint.id,
      routes,
      preset
    });
  }
  for (const provider of operationProviderChoices(registry)) {
    const service = registry.service(provider.modelService.id);
    if (!service) continue;
    offer(service, {
      key: provider.id,
      label: provider.label,
      labels: provider.labels,
      baseUrl: provider.baseUrl,
      endpoint: provider.modelService.endpoint,
      routes: [provider.route],
      route: { ...provider, label: modelServiceText(provider.label, provider.labels) }
    });
  }
  return catalog;
}

/**
 * Saved connections belong to the registration recorded when they were saved. A custom connection
 * to an address a service now claims is shown with that service until it is saved again.
 */
export function savedService(provider: SelfMaasProviderView) {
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

export function operationNames(offerings: readonly Offering[]) {
  const names = new Set<string>();
  for (const { routes } of offerings)
    for (const route of routes)
      for (const id of Object.keys(route.operations))
        names.add(
          route.operationSchemas?.[id]?.description ||
            (operationLabels[id] ? copy(operationLabels[id]) : id)
        );
  return [...names];
}

export function servicesForHost(registry: ModelServiceCatalog) {
  const catalog = catalogOf(registry);
  return [...catalog.values()];
}

export function connectionReady(provider: SelfMaasProviderView) {
  return (
    serviceState(provider) === '已配置' &&
    !['unavailable', 'changed', 'upgraded'].includes(provider.modelService?.state ?? '')
  );
}

export function serviceStatus(provider: SelfMaasProviderView) {
  const recorded = savedService(provider);
  const state = provider.modelService?.state;
  return copy(
    recorded && 'custom' in recorded && recorded.custom
      ? '自定义连接，重新保存后按此服务处理'
      : state === 'changed' || state === 'upgraded'
        ? '服务登记已变更，请重新保存连接'
        : state === 'unavailable'
          ? '服务未安装或已被组织停用'
          : serviceState(provider)
  );
}
