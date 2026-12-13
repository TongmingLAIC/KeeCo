import { MEDIA_INFERENCE_INTERFACES } from './domain/protocolRouteGraph';
import { LANGUAGE_PROTOCOLS } from '@keeco/contracts/language-protocol';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { interfaceCopy } from './interfaceCopy';
import type { AgentInputComposerModelSource } from './pluginUI/composer';
import type { ModelProtocolCapability } from './api/types';
import { PROVIDER_MODEL_CAPABILITIES, type ProviderModelCapability } from '@keeco/contracts';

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

const providerCapabilityLabels: Record<ProviderModelCapability, string> = {
  'text-input': modelInputLabels.text,
  'image-input': modelInputLabels.image,
  'audio-input': modelInputLabels.audio,
  'video-input': modelInputLabels.video,
  'document-input': modelInputLabels.document,
  'text-output': outputs.text,
  'image-output': outputs.image,
  'audio-output': outputs.audio,
  'video-output': outputs.video,
  'document-output': outputs.document,
  tools: '工具调用',
  reasoning: '推理',
  'web-search': '联网搜索'
};

export function reportedModelCapabilityLabels(model: {
  providerCapabilities?: readonly ProviderModelCapability[];
}) {
  return PROVIDER_MODEL_CAPABILITIES.filter((capability) =>
    model.providerCapabilities?.includes(capability)
  ).map((capability) => interfaceCopy(providerCapabilityLabels[capability]));
}

function composerModelFacts(model: AgentInputComposerModelSource) {
  const provider = model.catalogProviderId
    ? setupProviders().find((item) => item.id === model.catalogProviderId)
    : matchSetupProvider(model.baseUrl);
  const protocols = model.nativeProtocols ?? [];
  const declarations = model.protocolCapabilities ?? {};
  const protocol = protocols.length
    ? (LANGUAGE_PROTOCOLS.find((candidate) => protocols.includes(candidate)) ?? protocols[0])
    : (LANGUAGE_PROTOCOLS.find((candidate) => Object.hasOwn(declarations, candidate)) ??
      (Object.keys(declarations) as (keyof typeof declarations)[])[0] ??
      provider?.protocol);
  const declared = protocol ? declarations[protocol] : undefined;
  return { protocol, declared };
}

/** Vision the provider capability record names. A text model type is not a declaration. */
export function composerModelMarks(model: AgentInputComposerModelSource) {
  const { declared } = composerModelFacts(model);
  return declared?.inputModalities?.includes('image') ? [interfaceCopy('视觉')] : [];
}

/**
 * Labels taken from an explicit capability record or a configured non-chat route.
 * Model type and a stored context window are not treated as a provider declaration.
 */
export function composerModelCapabilities(model: AgentInputComposerModelSource) {
  const { protocol, declared } = composerModelFacts(model);
  const labels = new Set<string>();
  const add = (label: string) => labels.add(interfaceCopy(label));
  declared?.inputModalities?.forEach((input) => {
    if (Object.hasOwn(modelInputLabels, input)) add(modelInputLabels[input]);
  });
  declared?.outputModalities?.forEach((output) => {
    if (Object.hasOwn(outputs, output)) add(outputs[output]);
  });
  const features = model.modelFeatures ?? [];
  if (declared?.tools ?? features.includes('tools')) add('工具调用');
  if (declared?.reasoning ?? features.includes('reasoning')) add('推理');
  if (declared?.webSearch) add('联网搜索');
  if (protocol) {
    const operation = MEDIA_INFERENCE_INTERFACES.find((item) => item.protocol === protocol);
    if (operation) add(operation.label);
    else if (protocol.endsWith('.embeddings')) add('向量');
  }
  return [...labels];
}
