import { localizedAssetField, localizedAssetTags, type AssetLocalization } from '@keeco/contracts';
import { i18n } from './i18n';

/** Display-only metadata; identifiers, permissions and execution bindings remain untouched. */
export function catalogCategories(asset: unknown, language = i18n.language) {
  return localizedAssetTags(asset, language);
}

const modelCategories: Record<string, readonly [string, string]> = {
  text: ['文本', 'Text'],
  chat: ['对话', 'Chat'],
  llm: ['语言模型', 'Language model'],
  image: ['图像', 'Image'],
  vision: ['图像理解', 'Vision'],
  multimodal: ['多模态', 'Multimodal'],
  audio: ['音频', 'Audio'],
  speech: ['语音', 'Speech'],
  video: ['视频', 'Video'],
  embedding: ['向量嵌入', 'Embeddings'],
  embeddings: ['向量嵌入', 'Embeddings'],
  rerank: ['重排序', 'Reranking'],
  reranker: ['重排序', 'Reranking'],
  reasoning: ['推理', 'Reasoning'],
  thinking: ['推理', 'Reasoning'],
  code: ['编程', 'Coding'],
  coding: ['编程', 'Coding'],
  tool_calling: ['工具调用', 'Tool calling'],
  function_calling: ['工具调用', 'Tool calling'],
  tools: ['工具调用', 'Tool calling'],
  json: ['结构化输出', 'Structured output'],
  structured_output: ['结构化输出', 'Structured output'],
  image_generation: ['图像生成', 'Image generation'],
  video_generation: ['视频生成', 'Video generation'],
  tts: ['语音合成', 'Speech synthesis'],
  asr: ['语音识别', 'Speech recognition']
};

export interface ModelCatalogMetadata extends AssetLocalization {
  modelTypes?: string[];
  capabilities?: string[];
  nativeProtocols?: string[];
}
export interface ModelReferenceMetadata extends AssetLocalization {
  modalities?: string[];
  modelTypes?: string[];
  capabilities?: string[];
}
export function modelCategoryLabel(value: string, language = i18n.language): string {
  const chinese = language.toLowerCase().startsWith('zh');
  const trimmed = value.trim();
  if (!trimmed) return '';
  const known =
    modelCategories[trimmed.toLowerCase().replace(/[ -]/g, '_')] ??
    Object.values(modelCategories).find((pair) => pair.includes(trimmed));
  return known ? known[chinese ? 0 : 1] : trimmed;
}
export function modelCatalogTags(
  model: ModelCatalogMetadata,
  reference?: ModelReferenceMetadata,
  language = i18n.language
): string[] {
  const chinese = language.toLowerCase().startsWith('zh');
  const values = [
    ...catalogCategories(model, language).map((tag) => tag.label),
    ...(reference?.modalities ?? []),
    ...(model.modelTypes?.length ? model.modelTypes : (reference?.modelTypes ?? [])),
    ...(model.capabilities?.length ? model.capabilities : (reference?.capabilities ?? []))
  ];
  if (model.nativeProtocols?.includes('dashscope.asr.realtime')) {
    values.push('audio', chinese ? '实时语音识别' : 'Real-time speech recognition');
  }
  return [
    ...new Set(
      values.flatMap((raw) => {
        const label = modelCategoryLabel(raw, language);
        return label ? [label] : [];
      })
    )
  ];
}

export function modelCatalogDescription(
  model: ModelCatalogMetadata,
  reference?: ModelReferenceMetadata,
  language = i18n.language
): string {
  const own =
    localizedAssetField(model, 'description', language).trim() ||
    localizedAssetField(model, 'summary', language).trim();
  if (own) return own;
  const published = reference ? localizedAssetField(reference, 'description', language).trim() : '';
  if (published) return published;
  if (model.nativeProtocols?.includes('dashscope.asr.realtime')) {
    return language.toLowerCase().startsWith('zh')
      ? '将连续语音实时转为文字，可用于会议录音。'
      : 'Transcribe continuous speech in real time for meeting recordings.';
  }
  return '';
}
