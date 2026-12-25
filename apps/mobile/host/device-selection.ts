import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import {
  MOBILE_ATTACHMENT_CHUNK_BYTES,
  MOBILE_ATTACHMENT_MAX_BYTES,
  mobileAttachmentPayloads
} from '@keeco/contracts/mobile-attachments';
import {
  MOBILE_SELECTION_MAX_FILES,
  mobileDeviceFileChunk,
  mobileDeviceImagePreview,
  mobileSharedText,
  type MobileDeviceAction,
  type MobileDeviceFileRequest,
  type MobileDeviceResult
} from '@keeco/contracts/mobile-device';
import { newEntityId } from '@keeco/ids';
import type { openTrustedAttachments } from './trusted-attachment-entries.js';

export type SelectionStorage = Pick<
  Awaited<ReturnType<typeof openTrustedAttachments>>,
  'attachments' | 'artifacts' | 'originals'
>;

export type NativeDeviceReply = MobileDeviceResult & {
  linkOriginals?: boolean;
  mediaType?: string;
  sizeBytes?: number;
  name?: string;
  files?: unknown;
  writable?: boolean;
  canOpen?: boolean;
};

const fileList = mobileAttachmentPayloads['attachment.begin']
  .array()
  .min(1)
  .max(MOBILE_SELECTION_MAX_FILES);

const previewFile = mobileDeviceImagePreview.pick({ name: true, mediaType: true, sizeBytes: true });
const originalFile = mobileDeviceFileChunk.omit({
  data: true,
  offset: true,
  nextOffset: true,
  done: true
});
export type DirectDeviceState = {
  mode: 'preview' | MobileDeviceFileRequest['mode'];
  offset: number;
  metadata?: string;
};

export function directDeviceResult(
  state: DirectDeviceState,
  reply: NativeDeviceReply,
  accepts: (type: string) => boolean,
  read: (offset: number) => string
): MobileDeviceResult {
  if (state.mode === 'open') {
    if (reply.status !== 'opened') throw new Error('device_invalid_result');
    return { status: 'opened' };
  }
  if (reply.status !== 'completed' || reply.files !== undefined || reply.data !== undefined)
    throw new Error('device_invalid_result');
  if (state.mode === 'replace') {
    return { status: 'completed', digest: mobileDeviceFileChunk.shape.digest.parse(reply.digest) };
  }
  const { name, mediaType, sizeBytes, digest, writable, canOpen } = reply;
  const file =
    state.mode === 'preview'
      ? previewFile.parse({ name, mediaType, sizeBytes })
      : originalFile.parse({ name, mediaType, sizeBytes, digest, writable, canOpen });
  const { metadata, offset } = state;
  const fields = JSON.stringify(file);
  if (!accepts(file.mediaType) || (metadata !== undefined && metadata !== fields))
    throw new Error('device_invalid_media');
  const data = file.sizeBytes ? mobileDeviceImagePreview.shape.data.parse(read(offset)) : '';
  const chunk = decodeBase64Text(data);
  const nextOffset = offset + chunk.length;
  if (
    (!chunk.length && file.sizeBytes > 0) ||
    chunk.length > MOBILE_ATTACHMENT_CHUNK_BYTES ||
    nextOffset > file.sizeBytes ||
    encodeBase64Text(chunk) !== data
  )
    throw new Error('device_incomplete');
  state.metadata = fields;
  state.offset = nextOffset;
  const part = { offset, nextOffset, data, done: nextOffset === file.sizeBytes };
  return 'digest' in file
    ? { status: 'completed', file: { ...file, ...part } }
    : { status: 'completed', preview: { ...file, ...part } };
}

/** Native reads use one offset across a selection. Validate every boundary before
 * publishing any of the files, including when a chunk spans two or more files. */
export async function importDeviceSelection(
  { attachments, artifacts, originals }: SelectionStorage,
  actor: { tenantId: string; userId: string },
  requestId: string,
  action: MobileDeviceAction,
  reply: NativeDeviceReply,
  accepts: (type: string) => boolean,
  read: (offset: number) => string,
  authorize: () => Promise<void>,
  manualPicker?: number
): Promise<MobileDeviceResult> {
  const multiple = reply.files !== undefined;
  const incoming = action === 'share.receive';
  // A provider cannot silently turn a request for original files into an import.
  if (
    (manualPicker !== undefined || reply.linkOriginals !== undefined) &&
    (action !== 'file.pick' || manualPicker === undefined || reply.linkOriginals !== true)
  )
    throw new Error('file_original_unavailable');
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
      const input = {
        name: file.name.replace(/[\\/\p{Cc}]/gu, '_'),
        mediaType: file.mediaType,
        content: bytes.subarray(offset, offset + file.sizeBytes)
      };
      let id: string | undefined;
      if (reply.linkOriginals === true) {
        if (!originals || manualPicker === undefined) throw new Error('file_original_unavailable');
        const original = await artifacts.referenceOriginal({
          ...input,
          tenantId: actor.tenantId,
          createdBy: actor.userId,
          async seal(record) {
            await authorize();
            const locator = await originals
              .retain(record, manualPicker, ids.length)
              .catch(() => null);
            if (!locator) throw new Error('file_original_unavailable');
            return locator;
          }
        });
        id = original.id;
      } else {
        id = (
          await attachments.publish(actor, { id: multiple ? newEntityId() : requestId, ...input })
        ).artifactId;
      }
      if (!id) throw new Error('device_incomplete');
      ids.push(id);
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
