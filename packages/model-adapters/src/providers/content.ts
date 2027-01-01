import type { ModelContentPart, ModelGenerateRequest, ModelMessage } from '@keeco/agent-protocol';
import { ProviderHttpError } from './errors.js';

function unsupported(): never {
  throw new ProviderHttpError('provider_native_required', 400, '此内容需要兼容的原生模型协议');
}

/** Resolves only trusted attachment IDs, without altering the stored message or context digest. */
export async function materializeModelInput(
  request: ModelGenerateRequest
): Promise<ModelGenerateRequest> {
  const transcript = await Promise.all(
    request.transcript.map(async (entry) => {
      if (!entry.contentParts) return entry;
      const contentParts = await Promise.all(
        entry.contentParts.map(async (part) => {
          if (!('source' in part) || !part.source) return part;
          if (
            part.source.kind === 'provider-file' &&
            part.source.providerId !== request.mediaProviderId
          )
            unsupported();
          if (part.source.kind !== 'attachment') return part;
          if (!request.resolveMedia)
            throw new ProviderHttpError('provider_native_required', 400, '附件读取器不可用');
          const source = await request.resolveMedia(part.source, request.signal);
          if (source.mediaType !== part.source.mediaType)
            throw new ProviderHttpError('provider_invalid_response', 400, '附件媒体类型已变化');
          if (part.type === 'text') return part;
          return { ...part, source };
        })
      );
      return { ...entry, contentParts };
    })
  );
  return { ...request, transcript };
}

export function contentParts(entry: ModelMessage): readonly ModelContentPart[] {
  return entry.contentParts ?? [{ type: 'text', text: entry.content }];
}

export function wireContent(entry: ModelMessage, protocol: string): unknown[] {
  return contentParts(entry).map((part) => {
    if (part.type === 'native') {
      if (part.protocol !== protocol) unsupported();
      return part.value;
    }
    if (part.type === 'text')
      return protocol === 'gemini.generate_content'
        ? { text: part.text }
        : {
            type:
              protocol === 'openai.responses'
                ? entry.role === 'assistant'
                  ? 'output_text'
                  : 'input_text'
                : 'text',
            text: part.text
          };
    const source = part.source;
    if (source.kind === 'attachment') unsupported();
    if (source.kind === 'provider-file' && source.protocol !== protocol) unsupported();
    const uri =
      source.kind === 'inline'
        ? `data:${source.mediaType};base64,${source.data}`
        : source.kind === 'url'
          ? source.url
          : undefined;
    if (protocol === 'gemini.generate_content') {
      if (source.kind === 'inline')
        return { inlineData: { mimeType: source.mediaType, data: source.data } };
      if (source.kind === 'url')
        return { fileData: { mimeType: source.mediaType, fileUri: source.url } };
      return unsupported();
    }
    if (protocol === 'anthropic.messages') {
      if (!['image', 'file'].includes(part.type)) return unsupported();
      const encoded =
        source.kind === 'inline'
          ? { type: 'base64', media_type: source.mediaType, data: source.data }
          : source.kind === 'url'
            ? { type: 'url', url: source.url }
            : { type: 'file', file_id: source.id };
      return { type: part.type === 'file' ? 'document' : 'image', source: encoded };
    }
    if (protocol === 'openai.responses') {
      if (part.type === 'image')
        return {
          type: 'input_image',
          ...(uri
            ? { image_url: uri }
            : { file_id: source.kind === 'provider-file' ? source.id : undefined }),
          ...(part.detail ? { detail: part.detail } : {})
        };
      if (part.type === 'file')
        return {
          type: 'input_file',
          ...(source.kind === 'provider-file'
            ? { file_id: source.id }
            : source.kind === 'url'
              ? { file_url: source.url }
              : { file_data: uri, filename: part.name ?? 'attachment' })
        };
      if (part.type === 'audio' && source.kind === 'inline')
        return {
          type: 'input_audio',
          input_audio: { data: source.data, format: audioFormat(source.mediaType) }
        };
      return unsupported();
    }
    if (part.type === 'image' && uri)
      return {
        type: 'image_url',
        image_url: { url: uri, ...(part.detail ? { detail: part.detail } : {}) }
      };
    if (part.type === 'video' && uri) return { type: 'video_url', video_url: { url: uri } };
    if (part.type === 'audio' && source.kind === 'inline')
      return {
        type: 'input_audio',
        input_audio: { data: source.data, format: audioFormat(source.mediaType) }
      };
    if (part.type === 'file')
      return {
        type: 'file',
        file:
          source.kind === 'provider-file'
            ? { file_id: source.id }
            : { filename: part.name ?? 'attachment', file_data: uri }
      };
    return unsupported();
  });
}

function audioFormat(mime: string): string {
  return (
    ({ 'audio/mpeg': 'mp3', 'audio/x-wav': 'wav', 'audio/wave': 'wav' } as Record<string, string>)[
      mime
    ] ?? mime.split('/')[1]!
  );
}
