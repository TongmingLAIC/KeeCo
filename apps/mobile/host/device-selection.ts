import { decodeBase64Text } from '@keeco/contracts/base64';
import {
  MOBILE_ATTACHMENT_CHUNK_BYTES,
  MOBILE_ATTACHMENT_MAX_BYTES,
  mobileAttachmentPayloads
} from '@keeco/contracts/mobile-attachments';
import {
  MOBILE_SELECTION_MAX_FILES,
  mobileSharedText,
  type MobileDeviceAction,
  type MobileDeviceResult
} from '@keeco/contracts/mobile-device';
import { newEntityId } from '@keeco/ids';
import type { openTrustedAttachments } from './trusted-attachment-entries.js';

export type SelectionStorage = Pick<
  Awaited<ReturnType<typeof openTrustedAttachments>>,
  'attachments' | 'artifacts'
>;

export type NativeDeviceReply = MobileDeviceResult & {
  mediaType?: string;
  sizeBytes?: number;
  name?: string;
  files?: unknown;
};

const fileList = mobileAttachmentPayloads['attachment.begin']
  .array()
  .min(1)
  .max(MOBILE_SELECTION_MAX_FILES);

/** Native reads use one offset across a selection. Validate every boundary before
 * publishing any of the files, including when a chunk spans two or more files. */
export async function importDeviceSelection(
  { attachments, artifacts }: SelectionStorage,
  actor: { tenantId: string; userId: string },
  requestId: string,
  action: MobileDeviceAction,
  reply: NativeDeviceReply,
  accepts: (type: string) => boolean,
  read: (offset: number) => string,
  authorize: () => Promise<void>
): Promise<MobileDeviceResult> {
  const multiple = reply.files !== undefined;
  const incoming = action === 'share.receive';
  if (
    multiple &&
    ((!incoming && action !== 'file.pick' && action !== 'media.pick') ||
      reply.sizeBytes !== undefined ||
      reply.mediaType !== undefined ||
      reply.name !== undefined)
  )
    throw new Error('device_invalid_selection');
  const data =
    incoming && reply.data !== undefined ? mobileSharedText.parse(reply.data) : undefined;
  if (data && !multiple) {
    if (reply.sizeBytes !== undefined || reply.mediaType !== undefined || reply.name !== undefined)
      throw new Error('device_invalid_selection');
    return { status: 'completed', data };
  }
  if (!incoming && reply.data !== undefined) throw new Error('device_invalid_selection');
  const files = fileList.parse(
    multiple
      ? reply.files
      : [
          {
            name: reply.name || 'media',
            mediaType: reply.mediaType,
            sizeBytes: reply.sizeBytes
          }
        ]
  );
  const size = files.reduce((total, file) => total + file.sizeBytes, 0);
  if (size > MOBILE_ATTACHMENT_MAX_BYTES || files.some((file) => !accepts(file.mediaType)))
    throw new Error('device_invalid_media');
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    const chunk = decodeBase64Text(read(offset));
    if (
      !chunk.length ||
      chunk.length > MOBILE_ATTACHMENT_CHUNK_BYTES ||
      offset + chunk.length > size
    )
      throw new Error('device_incomplete');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  const ids: string[] = [];
  try {
    await authorize();
    let offset = 0;
    for (const file of files) {
      const published = await attachments.publish(actor, {
        id: multiple ? newEntityId() : requestId,
        name: file.name.replace(/[\\/\p{Cc}]/gu, '_'),
        mediaType: file.mediaType,
        content: bytes.subarray(offset, offset + file.sizeBytes)
      });
      if (!published.artifactId) throw new Error('device_incomplete');
      ids.push(published.artifactId);
      offset += file.sizeBytes;
      await authorize();
    }
    return multiple
      ? { status: 'completed', attachmentIds: ids, ...(data ? { data } : {}) }
      : { status: 'completed', attachmentId: ids[0]! };
  } catch (error) {
    // Only this request's fresh publications are unpublished here. Copies already
    // referenced by other drafts retain their own blob claims.
    await Promise.allSettled(ids.map((id) => artifacts.remove(actor.tenantId, id)));
    throw error;
  }
}
