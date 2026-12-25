import {
  modelSocketQuery,
  type ModelAdapterDeclaration
} from '@keeco/contracts/model-operation-schema';
import {
  isSetupLanguageProtocol,
  LANGUAGE_PROTOCOLS,
  type LanguageProtocol
} from '@keeco/contracts/language-protocol';
import { modelProtocolRoles } from '@keeco/contracts/model-protocol';
import {
  connectionModelService,
  modelServiceDirectory,
  modelServiceRoutesForEndpoint,
  type RegisteredModelServiceRoute,
  type SetupProvider
} from '@keeco/contracts/omniroute/model-service-setup';
import { composerModelCapabilities } from './composerModelCapabilities';
import type { AgentInputComposerModelSource } from './pluginUI/composer';
import type { ModelProtocol } from './api/types';
import type { ProviderView } from './api/types/models';
import { MEDIA_INFERENCE_INTERFACES } from './domain/protocolRouteGraph';
import { hostCapability } from './host/hostCapabilities';
import { interfaceCopy } from './interfaceCopy';

const languageProtocolLabels: Record<LanguageProtocol, string> = {
  'openai.chat': 'OpenAI Chat Completions',
  'openai.responses': 'OpenAI Responses',
  'anthropic.messages': 'Anthropic Messages',
  'gemini.generate_content': 'Gemini GenerateContent'
};

export const LANGUAGE_PROTOCOL_OPTIONS: Array<{ value: LanguageProtocol; label: string }> =
  LANGUAGE_PROTOCOLS.map((protocol) => ({
    value: protocol,
    label: languageProtocolLabels[protocol]
  }));

export function supportsModelRoute(route: RegisteredModelServiceRoute) {
  return (
    hostCapability('modelOperations') || (!route.adapter && route.protocol !== 'model.extension')
  );
}

/** Endpoints without a preferred setup still have a usable language route. */
export function languageProviderChoices(
  registry = modelServiceDirectory.catalog()
): readonly SetupProvider[] {
  const choices = registry.setupProviders.filter(({ baseUrl, protocol }) => {
    const route = registry.matchRoute(baseUrl, protocol);
    return route && supportsModelRoute(route);
  });
  for (const service of registry.services) {
    for (const endpoint of service.endpoints) {
      if (
        choices.some(
          ({ modelService }) =>
            modelService.id === service.id && modelService.endpoint === endpoint.id
        )
      )
        continue;
      const route = registry
        .routesForEndpoint(service.id, endpoint.id)
        .find((route) => isSetupLanguageProtocol(route.protocol) && supportsModelRoute(route));
      if (!route || !isSetupLanguageProtocol(route.protocol)) continue;
      choices.push({
        id: `${service.id}#${route.id}`,
        label: endpoint.title ?? service.title,
        labels: endpoint.title ? endpoint.titles : service.titles,
        baseUrl: endpoint.baseUrl,
        protocol: route.protocol,
        modelService: route.modelService,
        presentation: service.presentation,
        credentials: endpoint.credentials,
        connection: endpoint.connection
      });
    }
  }
  return choices;
}

/** The language route a stored model answers on; other model kinds have none. */
export function modelLanguageProtocol(
  model: Pick<AgentInputComposerModelSource, 'nativeProtocols'>
): LanguageProtocol | undefined {
  return LANGUAGE_PROTOCOLS.find((protocol) => model.nativeProtocols?.includes(protocol));
}

/** The one phrase for whether a self-connected service can be called right now. */
export function serviceState(service: Pick<ProviderView, 'status' | 'credentialStatus'>) {
  return service.status === 'disabled'
    ? '已停用'
    : service.credentialStatus === 'missing'
      ? '需要填写密钥'
      : service.credentialStatus === 'unavailable'
        ? '密钥暂不可用'
        : '已配置';
}

export function modelTypeLabel(kind: string): string {
  const labels: Record<string, string> = {
    text: '文本',
    chat: '对话',
    audio: '音频',
    image: '图像',
    video: '视频',
    document: '文档',
    embedding: '向量',
    rerank: '重排',
    extension: '模型扩展',
    realtime: '实时双向流',
    asr: '语音识别'
  };
  return interfaceCopy(labels[kind] ?? '其他模态');
}

export const catalogOperations = [
  ...MEDIA_INFERENCE_INTERFACES.map(({ protocol, label }) => ({
    protocol,
    label,
    type: modelProtocolRoles[protocol]
  })),
  { protocol: 'ark.chat' as const, label: 'Ark Chat', type: 'text' },
  { protocol: 'openai.embeddings' as const, label: '向量', type: 'embedding' },
  { protocol: 'multimodal.embeddings' as const, label: '多模态向量', type: 'embedding' },
  { protocol: 'gemini.embeddings' as const, label: 'Gemini 向量', type: 'embedding' },
  { protocol: 'llamacpp.embeddings' as const, label: 'llama.cpp 向量', type: 'embedding' },
  { protocol: 'jina.embeddings' as const, label: 'Jina 向量', type: 'embedding' },
  { protocol: 'ark.multimodal.embeddings' as const, label: '方舟多模态向量', type: 'embedding' },
  { protocol: 'model.extension' as const, label: '模型扩展', type: 'extension' }
] satisfies { protocol: ModelProtocol; label: string; type: string }[];

/** Endpoints with no setup language connect through a declared operation. */
export function operationProviderChoices(registry = modelServiceDirectory.catalog()) {
  if (!hostCapability('modelOperations')) return [];
  return registry.services.flatMap((service) =>
    service.endpoints.flatMap((endpoint) => {
      const routes = registry.routesForEndpoint(service.id, endpoint.id);
      if (routes.some(({ protocol }) => isSetupLanguageProtocol(protocol))) return [];
      return routes.flatMap((route) => {
        const operation = catalogOperations.find(({ protocol }) => protocol === route.protocol);
        if (!operation) return [];
        return [
          {
            id: `${service.id}#${route.id}`,
            label: endpoint.title ?? service.title,
            labels: endpoint.title ? endpoint.titles : service.titles,
            baseUrl: endpoint.baseUrl,
            protocol: operation.protocol,
            presentation: service.presentation,
            modelService: route.modelService,
            credentials: endpoint.credentials,
            connection: endpoint.connection,
            route
          }
        ];
      });
    })
  );
}

export function providerDirectoryChoices(
  includeOperations: boolean,
  registry = modelServiceDirectory.catalog()
) {
  const providers = languageProviderChoices(registry);
  return includeOperations ? [...providers, ...operationProviderChoices(registry)] : providers;
}

export function modelConnectionOptions(provider: Pick<ProviderView, 'baseUrl' | 'modelService'>) {
  const registered = connectionModelService({
    baseUrl: provider.baseUrl,
    modelService: provider.modelService
  });
  const routes =
    registered && (!provider.modelService || provider.modelService.state === 'registered')
      ? modelServiceRoutesForEndpoint(registered.service.id, registered.endpoint.id).filter(
          supportsModelRoute
        )
      : provider.modelService
        ? []
        : undefined;
  const languages = LANGUAGE_PROTOCOL_OPTIONS.filter(
    ({ value }) => !routes || routes.some(({ protocol }) => protocol === value)
  );
  const operations = catalogOperations.filter(({ protocol }) =>
    routes
      ? routes.some((route) => route.protocol === protocol)
      : ![
          'model.extension',
          'model.realtime',
          'video.generations',
          'ark.chat',
          'ark.multimodal.embeddings',
          'ark.audio.generations',
          'ark.video'
        ].includes(protocol)
  );
  return { languages, operations, routes };
}

export function canSelectForChat(model: AgentInputComposerModelSource) {
  if (!model.nativeProtocols) return true;
  return model.nativeProtocols.some(
    (protocol) =>
      Object.hasOwn(modelProtocolRoles, protocol) && modelProtocolRoles[protocol] === 'language'
  );
}

export function catalogCapabilityLabels(model: AgentInputComposerModelSource, includeTypes = true) {
  const types = includeTypes ? (model.modelTypes ?? []).map(modelTypeLabel) : [];
  const declared = composerModelCapabilities(model);
  const features = model.modelFeatures ?? [];
  const known = [
    ...types,
    ...features
      .filter((feature) => feature !== 'tools' && feature !== 'reasoning')
      .map((feature) =>
        feature === 'realtime-transcription' ? interfaceCopy('实时转写') : interfaceCopy(feature)
      ),
    ...catalogOperations
      .filter(({ protocol }) => model.nativeProtocols?.includes(protocol))
      .map(({ label }) => interfaceCopy(label)),
    ...declared.filter((label) => label !== interfaceCopy('能力未标注'))
  ];
  return known.length ? [...new Set(known)] : declared;
}

export function modelAdapterPaths(protocol: string, adapter: ModelAdapterDeclaration) {
  const { path, video } = adapter;
  if (protocol === 'model.realtime' || protocol === 'dashscope.asr.realtime') {
    return [adapter, ...Object.values(adapter.sockets ?? {})].map((target) => {
      const query = new URLSearchParams({
        ...modelSocketQuery(target),
        ...(adapter.queryCredential && { [adapter.queryCredential]: '{API Key}' })
      }).toString();
      return 'WebSocket ' + target.path + (query ? '?' + decodeURIComponent(query) : '');
    });
  }
  if (!video)
    return [
      path,
      ...(adapter.poll?.filePath ? ['GET ' + adapter.poll.filePath + '?file_id={fileId}'] : [])
    ];
  return [
    'POST ' + path,
    video.statusMethod
      ? 'POST ' + video.statusPath + ' (' + video.statusField + ')'
      : 'GET ' +
        video.statusPath +
        (video.statusQuery ? '?' + video.statusQuery + '={taskId}' : '/{taskId}'),
    ...(video.filePath ? ['GET ' + video.filePath + '?file_id={fileId}'] : []),
    ...(video.cancelPath ? ['DELETE ' + video.cancelPath + '/{taskId}'] : []),
    ...(video.contentPath
      ? ['GET ' + video.contentPath + '/{taskId}' + (video.contentSuffix ? '/content?index=0' : '')]
      : [])
  ];
}
