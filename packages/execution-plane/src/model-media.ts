import { createHash } from 'node:crypto';
import type { DocumentAttachments } from '@keeco/document';
import type { ModelMediaReader, ModelOutputWriter } from '@keeco/model-gateway';
import { newEntityId } from '@keeco/ids';

/** Only the trusted attachment owner can identify a live OS file. */
export function documentModelMediaReader(attachments: DocumentAttachments): ModelMediaReader {
  return async (principal, source, signal) => {
    signal?.throwIfAborted();
    const file = await attachments.read(principal, source.attachmentId);
    signal?.throwIfAborted();
    const digest = `sha256:${createHash('sha256').update(file.content).digest('hex')}`;
    if (!file.originalFile && source.digest && source.digest !== digest)
      throw new Error('model_attachment_version_changed');
    const mediaType = file.mediaType.split(';')[0]!.trim().toLowerCase();
    if (source.mediaType.split(';')[0]!.trim().toLowerCase() !== mediaType)
      throw new Error('model_attachment_media_type_changed');
    return {
      kind: 'inline',
      mediaType: source.mediaType,
      data: Buffer.from(file.content).toString('base64')
    };
  };
}

/** Keep binary model outputs out of transcript/journal rows; Document owns their bytes. */
export function documentModelOutputWriter(attachments?: DocumentAttachments): ModelOutputWriter {
  return async (principal, response, signal) => {
    if (!response.contentParts) return response;
    const contentParts = [];
    for (const part of response.contentParts) {
      signal?.throwIfAborted();
      if (part.type === 'text' || part.type === 'native' || part.source.kind !== 'inline') {
        contentParts.push(part);
        continue;
      }
      const source = part.source;
      if (!attachments) throw new Error('model_attachment_writer_unavailable');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source.data))
        throw new Error('model_media_invalid_encoding');
      const content = Buffer.from(source.data, 'base64');
      const id = newEntityId();
      const extension =
        (
          {
            'image/png': 'png',
            'image/jpeg': 'jpg',
            'image/webp': 'webp',
            'audio/wav': 'wav',
            'audio/mpeg': 'mp3',
            'audio/pcm': 'pcm',
            'video/mp4': 'mp4'
          } as Record<string, string>
        )[source.mediaType.split(';')[0]!] ?? 'bin';
      const name = part.name ?? `model-output.${extension}`;
      await attachments.publish(principal, { id, name, mediaType: source.mediaType, content });
      contentParts.push({
        ...part,
        name,
        source: {
          kind: 'attachment' as const,
          attachmentId: id,
          mediaType: source.mediaType,
          byteSize: content.length,
          digest: `sha256:${createHash('sha256').update(content).digest('hex')}`
        }
      });
    }
    return { ...response, contentParts };
  };
}
