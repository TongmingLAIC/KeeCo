/** @omniroute Adapted from open-sse/handlers/embeddingStructuredInput.ts at the
 * pinned upstream commit. KeeCo owns authorization, bounded media reads and
 * metering. No provider defaults, application imports, global fetch or fake usage. */
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import type {
  EmbeddingContent,
  MultimodalEmbeddingItem,
  NativeModelRequest
} from '@keeco/agent-protocol';
import { ProviderHttpError } from './errors.js';
import { asRecord } from './parse.js';
import { supportsEmbeddingTranslation } from './catalog.js';
export { supportsEmbeddingTranslation, MULTIMODAL_EMBEDDING_PROVIDERS } from './catalog.js';

export const EMBEDDING_ITEM_BYTES = 8 * 1024 * 1024;
export const EMBEDDING_TOTAL_BYTES = 16 * 1024 * 1024;
const invalid = (message: string): never => {
  throw new ProviderHttpError('provider_invalid_response', 400, message);
};

function content(value: unknown): EmbeddingContent {
  if (typeof value === 'string') return content({ type: 'text', text: value });
  const item = asRecord(value);
  if (item?.['type'] === 'text' && typeof item['text'] === 'string' && item['text'].length)
    return { type: 'text', text: item['text'] };
  if (!item || !['image', 'audio', 'video', 'document'].includes(String(item['type'])))
    return invalid('不支持的嵌入内容');
  const source = asRecord(item['source']);
  if (source?.['type'] === 'url' && typeof source['url'] === 'string') {
    let url: URL;
    try {
      url = new URL(source['url']);
    } catch {
      return invalid('嵌入媒体 URL 无效');
    }
    if (
      source['url'].length > 4096 ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash
    )
      return invalid('嵌入媒体需要不含凭据的 HTTPS URL');
    return {
      type: item['type'] as 'image' | 'audio' | 'video' | 'document',
      source: { type: 'url', url: url.href }
    };
  }
  if (
    source?.['type'] !== 'base64' ||
    typeof source['data'] !== 'string' ||
    typeof source['media_type'] !== 'string'
  )
    return invalid('嵌入媒体需要 base64 数据或 URL');
  const data = source['data'];
  if (
    !data ||
    data.length > Math.ceil(EMBEDDING_ITEM_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  )
    return invalid('嵌入媒体无效或过大');
  if (decodeBase64Text(data).byteLength > EMBEDDING_ITEM_BYTES)
    return invalid('嵌入媒体超过 8 MiB');
  const mime = source['media_type'].toLowerCase();
  const expected = item['type'] === 'document' ? 'application/pdf' : `${String(item['type'])}/`;
  if (
    (item['type'] === 'document' ? mime !== expected : !mime.startsWith(expected)) ||
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)
  )
    return invalid('嵌入媒体类型与其内容种类不匹配');
  return {
    type: item['type'] as 'image' | 'audio' | 'video' | 'document',
    source: { type: 'base64', data, media_type: mime }
  };
}

export function multimodalEmbeddingItems(body: Record<string, unknown>): MultimodalEmbeddingItem[] {
  if (
    Object.keys(body).some(
      (key) => !['model', 'input', 'dimensions', 'encoding_format', 'task'].includes(key)
    )
  )
    return invalid('不支持的多模态嵌入参数');
  const input = body['input'];
  if (!Array.isArray(input) || !input.length || input.length > 32)
    return invalid('多模态嵌入需要 1 到 32 个输入项');
  let bytes = 0;
  const check = (value: unknown) => {
    const part = content(value);
    if (part.type === 'text') bytes += new TextEncoder().encode(part.text).byteLength;
    else if (part.source.type === 'base64') bytes += decodeBase64Text(part.source.data).byteLength;
    if (bytes > EMBEDDING_TOTAL_BYTES) invalid('嵌入输入超过 16 MiB');
    return part;
  };
  if (body['stream'] === true) invalid('嵌入不支持流式传输');
  if (
    body['dimensions'] !== undefined &&
    (!Number.isSafeInteger(body['dimensions']) ||
      Number(body['dimensions']) < 1 ||
      Number(body['dimensions']) > 65536)
  )
    invalid('嵌入维度无效');
  if (
    body['encoding_format'] !== undefined &&
    !['float', 'base64'].includes(String(body['encoding_format']))
  )
    invalid('嵌入编码无效');
  if (
    body['task'] !== undefined &&
    ![
      'retrieval.query',
      'retrieval.passage',
      'classification',
      'clustering',
      'semantic_similarity'
    ].includes(String(body['task']))
  )
    invalid('嵌入任务无效');
  return input.map((value) => {
    const item = asRecord(value);
    if (item?.['type'] !== 'multimodal') return check(value);
    if (!Array.isArray(item['content']) || !item['content'].length || item['content'].length > 32)
      return invalid('融合嵌入内容无效');
    return { type: 'multimodal', content: item['content'].map(check) };
  });
}

/** Resolve sequentially with one aggregate cap, as in OmniRoute's resolveInlineItems. */
export async function resolveEmbeddingMedia(
  body: Record<string, unknown>,
  read?: (url: string, remaining: number) => Promise<{ bytes: Uint8Array; mediaType: string }>
): Promise<Record<string, unknown>> {
  const items = multimodalEmbeddingItems(body);
  let remaining = EMBEDDING_TOTAL_BYTES;
  const resolve = async (part: EmbeddingContent): Promise<EmbeddingContent> => {
    if (part.type === 'text') {
      remaining -= new TextEncoder().encode(part.text).byteLength;
      if (remaining < 0) invalid('嵌入输入超过 16 MiB');
      return part;
    }
    if (part.source.type === 'url') {
      if (!read || remaining <= 0) return invalid('嵌入媒体读取器不可用或字节预算已耗尽');
      const result = await read(part.source.url, Math.min(remaining, EMBEDDING_ITEM_BYTES));
      if (!result.bytes.length || result.bytes.length > Math.min(remaining, EMBEDDING_ITEM_BYTES))
        return invalid('嵌入媒体超过其字节预算');
      part = content({
        type: part.type,
        source: {
          type: 'base64',
          media_type: result.mediaType,
          data: encodeBase64Text(result.bytes)
        }
      }) as Exclude<EmbeddingContent, { type: 'text' }>;
    }
    if (part.source.type !== 'base64') return invalid('嵌入媒体尚未解析');
    remaining -= decodeBase64Text(part.source.data).byteLength;
    if (remaining < 0) invalid('嵌入输入超过 16 MiB');
    return part;
  };
  const resolved: MultimodalEmbeddingItem[] = [];
  for (const item of items) {
    if (item.type === 'multimodal') {
      const parts: EmbeddingContent[] = [];
      for (const part of item.content) parts.push(await resolve(part));
      resolved.push({ type: 'multimodal', content: parts });
    } else resolved.push(await resolve(item));
  }
  return { ...body, input: resolved };
}

/** @omniroute One Content per input, never one fused vector for an entire batch. */
export function prepareMultimodalEmbeddingRequest(
  request: NativeModelRequest,
  upstream: string,
  model: string
): NativeModelRequest {
  if (request.body instanceof FormData || !supportsEmbeddingTranslation(request.protocol, upstream))
    throw new ProviderHttpError('provider_native_required', 400, '不支持的嵌入协议。');
  if (upstream === 'llamacpp.embeddings' && request.body['task'] !== undefined)
    throw new ProviderHttpError('provider_native_required', 400, '该提供方不支持嵌入任务选择。');
  const items = multimodalEmbeddingItems(request.body);
  if (upstream === 'ark.multimodal.embeddings') {
    if (items.length !== 1)
      return invalid('Ark 每个请求只返回一个向量。请发送单个项或单个融合组。');
    if (request.body['task'] !== undefined) return invalid('Ark 未实现共享的嵌入任务参数');
    const dimensions = request.body['dimensions'];
    if (dimensions !== undefined && dimensions !== 1024 && dimensions !== 2048)
      return invalid('Ark 支持嵌入维度 1024 和 2048');
    const item = items[0]!;
    const input = (item.type === 'multimodal' ? item.content : [item]).map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if ((part.type !== 'image' && part.type !== 'video') || part.source.type !== 'base64')
        return invalid('Ark 嵌入接受文本、图像和视频');
      const type = part.type === 'image' ? 'image_url' : 'video_url';
      return { type, [type]: { url: `data:${part.source.media_type};base64,${part.source.data}` } };
    });
    return {
      ...request,
      protocol: upstream,
      body: {
        model,
        input,
        encoding_format: 'float',
        ...(dimensions === undefined ? {} : { dimensions })
      }
    };
  }
  const part = (item: EmbeddingContent): Record<string, unknown> => {
    if (item.type === 'text') return { text: item.text };
    if (item.source.type !== 'base64') return invalid('嵌入媒体必须在派发前解析');
    const { data, media_type } = item.source;
    if (upstream === 'gemini.embeddings') return { inlineData: { mimeType: media_type, data } };
    const uri = `data:${media_type};base64,${data}`;
    if (upstream === 'jina.embeddings')
      return { [item.type === 'document' ? 'pdf' : item.type]: uri };
    if (item.type === 'image') return { type: 'image_url', image_url: { url: uri } };
    if (item.type === 'video') return { type: 'input_video', input_video: { url: uri } };
    if (item.type === 'audio') {
      const format = (
        {
          'audio/wav': 'wav',
          'audio/x-wav': 'wav',
          'audio/mpeg': 'mp3',
          'audio/mp3': 'mp3',
          'audio/flac': 'flac',
          'audio/x-flac': 'flac'
        } as Record<string, string>
      )[media_type];
      if (format) return { type: 'input_audio', input_audio: { data, format } };
    }
    throw new ProviderHttpError(
      'provider_native_required',
      400,
      'This embedding provider does not support the content type'
    );
  };
  const contents = items.map((item) =>
    (item.type === 'multimodal' ? item.content : [item]).map(part)
  );
  if (upstream === 'gemini.embeddings') {
    const extras = {
      ...(request.body['dimensions'] !== undefined
        ? { outputDimensionality: request.body['dimensions'] }
        : {}),
      ...(request.body['task']
        ? {
            taskType: String(request.body['task'])
              .replace('retrieval.query', 'RETRIEVAL_QUERY')
              .replace('retrieval.passage', 'RETRIEVAL_DOCUMENT')
              .toUpperCase()
          }
        : {})
    };
    return {
      ...request,
      protocol: upstream,
      operation: contents.length === 1 ? 'inference' : 'batch',
      body:
        contents.length === 1
          ? { model: `models/${model}`, content: { parts: contents[0] }, ...extras }
          : {
              requests: contents.map((parts) => ({
                model: `models/${model}`,
                content: { parts },
                ...extras
              }))
            }
    };
  }
  const input = contents.map((parts) =>
    parts.length === 1 && 'text' in parts[0]! && upstream === 'llamacpp.embeddings'
      ? parts[0]!['text']
      : upstream === 'jina.embeddings' && parts.length === 1
        ? parts[0]
        : {
            content: parts.map((value) =>
              upstream === 'llamacpp.embeddings' && 'text' in value
                ? { type: 'text', text: value['text'] }
                : value
            )
          }
  );
  return { ...request, protocol: upstream, body: { ...request.body, input, model } };
}

export function normalizeMultimodalEmbeddingResponse(
  value: unknown,
  upstream: string,
  request: Record<string, unknown>,
  model: string
): Record<string, unknown> {
  const body = asRecord(value);
  if (!body) throw new ProviderHttpError('provider_invalid_response', 502, '嵌入响应无效');
  let data: unknown = body['data'];
  let usage: unknown = body['usage'];
  if (upstream === 'ark.multimodal.embeddings') {
    const vector = asRecord(data)?.['embedding'];
    if (
      !Array.isArray(vector) ||
      !vector.length ||
      !vector.every((value) => typeof value === 'number' && Number.isFinite(value))
    )
      throw new ProviderHttpError('provider_invalid_response', 502, 'Ark 嵌入响应无效');
    data = [{ index: 0, embedding: vector }];
  }
  if (upstream === 'gemini.embeddings') {
    const vectors = Array.isArray(body['embeddings']) ? body['embeddings'] : [body['embedding']];
    data = vectors.map((item, index) => ({ index, embedding: asRecord(item)?.['values'] }));
    const metadata = asRecord(body['usageMetadata']);
    const tokens = metadata?.['promptTokenCount'];
    usage =
      Number.isSafeInteger(tokens) && Number(tokens) >= 0
        ? { prompt_tokens: tokens, total_tokens: tokens }
        : undefined;
  }
  if (Array.isArray(data) && request['encoding_format'] === 'base64')
    data = data.map((value) => {
      const row = asRecord(value),
        vector = row?.['embedding'];
      if (
        !row ||
        !Array.isArray(vector) ||
        !vector.every((v) => typeof v === 'number' && Number.isFinite(v))
      )
        return value;
      const bytes = new Uint8Array(vector.length * 4),
        view = new DataView(bytes.buffer);
      vector.forEach((v, index) => view.setFloat32(index * 4, v, true));
      return { ...row, embedding: encodeBase64Text(bytes) };
    });
  return { object: 'list', model, data, ...(usage !== undefined ? { usage } : {}) };
}
