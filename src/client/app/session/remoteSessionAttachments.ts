import { z } from 'zod';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import {
  PEER_SESSION_ATTACHMENT_MAX_BYTES,
  PEER_SESSION_ATTACHMENT_CHUNK_BYTES
} from '@keeco/contracts';
import { apiCommand, ApiError } from '../../shared/api';
import {
  getAgentAttachment,
  readAgentAttachmentBlob,
  uploadAgentAttachment
} from '../../shared/api/agentAttachments';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';
import { performMobileDeviceAction } from '../../shared/api/mobileDevice';
import type { AgentAttachmentView } from '../../shared/api/types';
import type { RemoteSessionTarget } from './SessionAccess';

export function createRemoteSessionAttachments(target: RemoteSessionTarget) {
  const request = async <T>(operation: string, body: object, signal?: AbortSignal): Promise<T> => {
    const result = await apiCommand<{ status: number; body: T & { error?: { message?: string } } }>(
      '/api/v1/connectors/devices/lan/sessions-request',
      {
        version: 1,
        pairingId: target.pairingId,
        grantId: target.grantId,
        targetDeviceId: target.deviceId,
        sessionId: target.sessionId,
        method: 'POST',
        path: `/api/v1/sessions/${target.sessionId}/attachments/${operation}`,
        query: {},
        body
      },
      { signal }
    );
    if (result.status >= 400)
      throw new ApiError(result.status, result.body.error?.message ?? '远端附件请求失败');
    return result.body;
  };
  const get = (id: string) => request<AgentAttachmentView>('detail', { attachmentId: id });
  const upload = async (file: File): Promise<AgentAttachmentView> => {
    if (!file.size || file.size > PEER_SESSION_ATTACHMENT_MAX_BYTES)
      throw new Error('文件为空或超过 16 MiB');
    const started = z
      .object({
        uploadId: z.string().uuid({ version: 'v7' }),
        chunkBytes: z.literal(PEER_SESSION_ATTACHMENT_CHUNK_BYTES)
      })
      .parse(
        await request('begin', {
          name: file.name,
          mediaType: file.type || 'application/octet-stream',
          sizeBytes: file.size
        })
      );
    const uploadId = started.uploadId;
    // Native bridge envelopes are limited to 256 KiB, including base64 and
    // request metadata. The peer limit is a maximum, not a required block size.
    const chunkBytes = Math.min(started.chunkBytes, 128 * 1024);
    try {
      for (let offset = 0; offset < file.size; offset += chunkBytes) {
        const chunk = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
        const result = await request<{ receivedBytes: number }>('append', {
          uploadId,
          offset,
          data: encodeBase64Text(chunk)
        });
        if (result.receivedBytes !== offset + chunk.length) throw new Error('附件上传进度不一致');
      }
      type CommitState = {
        state: 'pending' | 'completed' | 'failed';
        attachment?: AgentAttachmentView;
        code?: string;
      };
      let committed = await request<CommitState>('commit', { uploadId });
      const deadline = Date.now() + 120000;
      while (committed.state === 'pending' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        committed = await request<CommitState>('status', { uploadId });
      }
      if (committed.state !== 'completed' || !committed.attachment)
        throw new Error(
          committed.state === 'pending' ? '远端仍在保存附件，请稍后检查。' : '远端附件保存失败。'
        );
      return committed.attachment;
    } catch (error) {
      await request('cancel', { uploadId }).catch(() => {});
      throw error;
    }
  };
  const readBlob = async (id: string, signal?: AbortSignal): Promise<Blob> => {
    const view = await get(id);
    if (view.sizeBytes > PEER_SESSION_ATTACHMENT_MAX_BYTES) throw new Error('附件超过读取大小限制');
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let offset = 0;
    while (offset < view.sizeBytes) {
      const packet = z
        .object({
          offset: z.number().int().nonnegative(),
          nextOffset: z.number().int().nonnegative(),
          done: z.boolean(),
          sizeBytes: z.number().int().nonnegative(),
          data: z.string().max(87384)
        })
        .parse(await request('read', { attachmentId: id, offset }, signal));
      const bytes = new Uint8Array(decodeBase64Text(packet.data));
      if (
        !bytes.length ||
        packet.offset !== offset ||
        packet.nextOffset !== offset + bytes.length ||
        packet.sizeBytes !== view.sizeBytes ||
        packet.nextOffset > view.sizeBytes ||
        packet.done !== (packet.nextOffset === view.sizeBytes)
      )
        throw new Error('附件读取进度不一致');
      chunks.push(bytes);
      offset = packet.nextOffset;
    }
    return new Blob(chunks, { type: view.mediaType });
  };
  return {
    get,
    upload,
    readBlob,
    async savePhoto(id: string) {
      const view = await get(id);
      const blob = await readBlob(id);
      const local = await uploadAgentAttachment(new File([blob], view.name, { type: blob.type }));
      await performMobileDeviceAction('photo.save', { attachmentId: local.id });
    },
    async importLocal(id: string) {
      const local = await getAgentAttachment(id);
      const bytes = await readAgentAttachmentBlob(id, undefined, PEER_SESSION_ATTACHMENT_MAX_BYTES);
      return upload(new File([bytes], local.name, { type: local.mediaType }));
    },
    async download(id: string, name: string, signal?: AbortSignal) {
      const blob = await readBlob(id, signal);
      signal?.throwIfAborted();
      if (hasMobileNativeCarrier()) {
        const local = await uploadAgentAttachment(new File([blob], name, { type: blob.type }));
        signal?.throwIfAborted();
        await performMobileDeviceAction('file.export', { attachmentId: local.id }, signal);
      } else {
        const url = URL.createObjectURL(blob),
          link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.append(link);
        try {
          link.click();
        } finally {
          link.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      }
    }
  };
}
