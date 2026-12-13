import { z } from 'zod';
import { decodeBase64Text, encodeBase64Text } from './base64.js';
import { sha256BytesHex } from './sha256.js';

export const PEER_RESOURCE_CHUNK_BYTES = 32 * 1024;
export const PEER_RESOURCE_MAX_BYTES = 32 * 1024 * 1024;
export const SESSION_PROJECT_FILE_PREFIX = 'project-file-call:';

export function sessionProjectFileReference(itemId: string, version: number, digest: string) {
  return {
    resourceId: SESSION_PROJECT_FILE_PREFIX + itemId,
    versionRef: 'v' + version + ':' + digest.replace(/^sha256:/, '')
  };
}
export const peerResourceChunkSchema = z.strictObject({
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().max(PEER_RESOURCE_MAX_BYTES),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  data: z.string().max(Math.ceil(PEER_RESOURCE_CHUNK_BYTES / 3) * 4),
  mediaType: z.string().min(1).max(255),
  name: z.string().max(1000).optional()
});

export async function readPeerSessionResource(
  read: (offset: number) => Promise<unknown>,
  maxBytes?: (name: string, mediaType: string) => number
) {
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  let digest: string | undefined;
  let offset = 0;
  for (;;) {
    const part = peerResourceChunkSchema.parse(await read(offset));
    if (!bytes && maxBytes && part.total > maxBytes(part.name ?? '', part.mediaType))
      throw new Error('文件超过当前预览大小限制，无法渲染。');
    if (
      part.offset !== offset ||
      (bytes && (part.digest !== digest || part.total !== bytes.length))
    )
      throw new Error('文件版本已变化，请重新打开。');
    const chunk = decodeBase64Text(part.data);
    if (
      chunk.length !== Math.min(PEER_RESOURCE_CHUNK_BYTES, part.total - offset) ||
      encodeBase64Text(chunk) !== part.data
    )
      throw new Error('文件内容不完整，请重试。');
    bytes ??= new Uint8Array(part.total);
    digest = part.digest;
    bytes.set(chunk, offset);
    offset += chunk.length;
    if (offset === bytes.length) {
      if ('sha256:' + sha256BytesHex(bytes) !== digest)
        throw new Error('文件内容校验失败，请重新打开。');
      return { bytes, mediaType: part.mediaType, name: part.name };
    }
  }
}
