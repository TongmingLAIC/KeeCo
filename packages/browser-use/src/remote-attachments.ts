import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { OwnedAttachmentPort } from '@keeco/interaction-runtime';
import type { NodeBrokerClient } from '@keeco/interaction-node';

/** Bytes ride an authenticated, invocation-scoped channel; never arbitrary node paths. */
export class RemoteAttachmentBridge implements OwnedAttachmentPort {
  private readonly invocation = new AsyncLocalStorage<string>();
  constructor(private readonly broker: NodeBrokerClient) {}
  withInvocation<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.invocation.run(id, action);
  }
  private async request(request: unknown): Promise<Record<string, unknown>> {
    const invocationId = this.invocation.getStore();
    if (!invocationId) throw new Error('Attachment access requires an admitted invocation');
    const outcome = await this.broker.attachment({ invocationId, request });
    if (outcome.status !== 'ok' || !outcome.value || typeof outcome.value !== 'object')
      throw new Error('Remote attachment transfer refused');
    return outcome.value as Record<string, unknown>;
  }
  async write(
    input: Parameters<OwnedAttachmentPort['write']>[0]
  ): Promise<{ attachmentId: string }> {
    if (input.bytes.byteLength > 6 * 1024 * 1024)
      throw new Error('Remote attachment exceeds 6 MiB transfer budget');
    const result = await this.request({
      op: 'write',
      ...input,
      bytes: Buffer.from(input.bytes).toString('base64')
    });
    if (typeof result['attachmentId'] !== 'string')
      throw new Error('Attachment write did not produce an authoritative reference');
    return { attachmentId: result['attachmentId'] };
  }
  async open(
    input: Parameters<OwnedAttachmentPort['open']>[0]
  ): ReturnType<OwnedAttachmentPort['open']> {
    const result = await this.request({ op: 'open', ...input });
    if (result['refused']) return { refused: 'not-found' };
    if (
      typeof result['bytes'] !== 'string' ||
      typeof result['digest'] !== 'string' ||
      typeof result['mimeType'] !== 'string'
    )
      throw new Error('Malformed remote attachment');
    const bytes = Buffer.from(result['bytes'], 'base64');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (bytes.length > 6 * 1024 * 1024 || digest !== result['digest'])
      throw new Error('Remote attachment integrity check failed');
    return { bytes, digest, mimeType: result['mimeType'] };
  }
}
