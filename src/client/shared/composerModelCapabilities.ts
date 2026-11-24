import { MEDIA_INFERENCE_INTERFACES } from './domain/protocolRouteGraph';
import { LANGUAGE_PROTOCOLS } from '@keeco/contracts/language-protocol';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { omniRouteModelDeclaration } from '@keeco/contracts/omniroute/model-declarations';
import { interfaceCopy } from './interfaceCopy';
import { interfaceLocale } from './interfaceLocale';
import type { AgentInputComposerModelSource } from './pluginUI/composer';
import type { ModelProtocolCapability } from './api/types';

type Modality = NonNullable<ModelProtocolCapability['inputModalities']>[number];
export const modelInputLabels: Record<Modality, string> = {
  text: '文本输入',
  image: '图片理解',
  audio: '音频理解',
  video: '视频理解',
  document: '文档输入'
};
const outputs: Record<Modality, string> = {
  text: '文本输出',
  image: '图片生成',
  audio: '音频生成',
  video: '视频生成',
  document: '文档输出'
};

/** A display projection only. Never grant a capability or alter an attachment or execution route. */
export function composerModelCapabilities(model: AgentInputComposerModelSource) {
  const provider = model.catalogProviderId
    ? setupProviders.find((item) => item.id === model.catalogProviderId)
    : matchSetupProvider(model.baseUrl);
  const protocols = model.nativeProtocols ?? [];
  const declarations = model.protocolCapabilities ?? {};
  const protocol = protocols.length
    ? (LANGUAGE_PROTOCOLS.find((candidate) => protocols.includes(candidate)) ?? protocols[0])
    : (LANGUAGE_PROTOCOLS.find((candidate) => Object.hasOwn(declarations, candidate)) ??
      (Object.keys(declarations) as (keyof typeof declarations)[])[0] ??
      provider?.protocol);
  const declared = protocol ? declarations[protocol] : undefined;
  const catalog =
    provider && model.upstreamModelId && (!protocol || protocol === provider.protocol)
      ? omniRouteModelDeclaration(provider.id, model.upstreamModelId)
      : undefined;
  const labels = new Set<string>();
  const add = (label: string) => labels.add(interfaceCopy(label));
  const types = model.modelTypes ?? [];
  const features = model.modelFeatures ?? [];
  const chat = types.some((type) => ['chat', 'text'].includes(type));
  const knownInputs = declared?.inputModalities;
  const knownOutputs = declared?.outputModalities;
  if (knownInputs) {
    knownInputs.forEach((input) => {
      if (Object.hasOwn(modelInputLabels, input)) add(modelInputLabels[input]);
    });
  } else {
    if (chat) add(modelInputLabels.text);
    if (catalog?.vision) add(modelInputLabels.image);
    if (catalog?.audio) add(modelInputLabels.audio);
    if (catalog?.video) add(modelInputLabels.video);
  }
  if (knownOutputs) {
    knownOutputs.forEach((output) => {
      if (Object.hasOwn(outputs, output)) add(outputs[output]);
    });
  } else if (chat) add(outputs.text);
  if (declared?.tools ?? catalog?.tools ?? features.includes('tools')) add('工具调用');
  if (declared?.reasoning ?? catalog?.reasoning ?? features.includes('reasoning')) add('推理');
  if (declared?.webSearch) add('联网搜索');
  if (protocol) {
    const operation = MEDIA_INFERENCE_INTERFACES.find((item) => item.protocol === protocol);
    if (operation) add(operation.label);
    else if (protocol.endsWith('.embeddings')) add('向量');
  }
  if (!labels.size) add('能力未标注');
  const context = model.contextLength || catalog?.contextLength;
  if (context && context > 0)
    labels.add(
      interfaceCopy('上下文 {{v0}} tokens', { v0: context.toLocaleString(interfaceLocale()) })
    );
  return [...labels];
}
