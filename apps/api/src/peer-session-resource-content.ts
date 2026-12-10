import { PEER_RESOURCE_CHUNK_BYTES, PEER_RESOURCE_MAX_BYTES } from '@keeco/contracts';
import type { SessionResources } from '@keeco/plugins/sessions';

export class PeerSessionResourceContent {
  private cached?: { key: string; digest: string; bytes: Uint8Array };
  private eviction?: ReturnType<typeof setTimeout>;

  clear() {
    clearTimeout(this.eviction);
    delete this.cached;
  }

  async read(
    resources: Pick<SessionResources, 'describe' | 'read'>,
    args: Parameters<SessionResources['read']>,
    offset: unknown
  ) {
    if (
      typeof offset !== 'string' ||
      !/^(0|[1-9]\d{0,8})$/.test(offset) ||
      Number(offset) % PEER_RESOURCE_CHUNK_BYTES !== 0 ||
      Number(offset) >= PEER_RESOURCE_MAX_BYTES
    )
      throw Object.assign(new Error('文件分块位置无效。'), {
        statusCode: 400,
        code: 'peer_request_invalid'
      });
    const start = Number(offset);
    // Cached bytes carry no authority. Recheck the exact version and its visible session link for every chunk.
    const description = await resources.describe(...args);
    if (!description) return null;
    if (description.contentLength > PEER_RESOURCE_MAX_BYTES)
      throw Object.assign(new Error('此文件超过移动预览的大小限制。'), {
        statusCode: 413,
        code: 'peer_resource_too_large'
      });
    if (start && start >= description.contentLength)
      throw Object.assign(new Error('分块超出文件范围。'), {
        statusCode: 416,
        code: 'peer_range_invalid'
      });
    const [scope, actor, sessionId, resourceId, versionRef] = args;
    const key = JSON.stringify([scope.tenantId, actor.id, sessionId, resourceId, versionRef]);
    let cached = this.cached;
    if (cached?.key !== key || cached.digest !== description.digest) {
      const content = await resources.read(...args);
      if (!content) return null;
      if (
        content.digest !== description.digest ||
        content.bytes.byteLength !== description.contentLength
      )
        throw Object.assign(new Error('资源版本已变化。'), {
          statusCode: 409,
          code: 'resource_digest_mismatch'
        });
      cached = { key, digest: content.digest, bytes: content.bytes };
      this.cached = cached;
    }
    clearTimeout(this.eviction);
    this.eviction = setTimeout(() => this.clear(), 30_000);
    this.eviction.unref();
    return {
      offset: start,
      total: cached.bytes.length,
      digest: cached.digest,
      mediaType: description.mediaType ?? 'application/octet-stream',
      ...(description.name ? { name: description.name } : {}),
      data: Buffer.from(
        cached.bytes.buffer,
        cached.bytes.byteOffset + start,
        Math.min(PEER_RESOURCE_CHUNK_BYTES, cached.bytes.length - start)
      ).toString('base64')
    };
  }
}
