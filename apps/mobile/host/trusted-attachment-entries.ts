import type { ModelMediaReader } from '@keeco/model-gateway/portable';
import { BundleArtifactBlobs, withBundleArtifactReads } from './bundle-artifacts.js';
import { newEntityId } from '@keeco/ids';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import {
  ArtifactError,
  ArtifactService,
  openSqliteArtifactMetaStore,
  type ArtifactByteReader
} from '@keeco/artifacts/portable';
import { PortableDocumentHostAttachments } from '@keeco/execution-plane/portable';
import { DocumentError, type DocumentActor } from '@keeco/document/portable';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import {
  mobileAttachmentPayloads,
  MOBILE_ATTACHMENT_CHUNK_BYTES
} from '@keeco/contracts/mobile-attachments';
import { MobileArtifactBlobStore } from './artifact-blob-platform.js';
import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedFileFacility } from '../src/trusted-files.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { MobileOriginalAccess } from './mobile-originals.js';

type Actor = DocumentActor & { ownerId: string };
type Upload = {
  actor: Actor;
  name: string;
  mediaType: string;
  sizeBytes: number;
  bytes: Uint8Array;
  received: number;
  touched: number;
  busy: boolean;
  receipt?: Record<string, unknown>;
};
type ReadReply = { data: string; offset: number; nextOffset: number; done: boolean };
type Read = {
  actor: Actor;
  artifactId: string;
  reader: ArtifactByteReader;
  sizeBytes: number;
  offset: number;
  touched: number;
  busy: boolean;
  last?: ReadReply;
};
const EXPIRY_MS = 5 * 60 * 1000;
function refusal(statusCode: number, code: string, message: string): never {
  throw Object.assign(new Error(message), { statusCode, code });
}
function sameActor(a: Actor, b: Actor): boolean {
  return a.ownerId === b.ownerId && a.tenantId === b.tenantId && a.userId === b.userId;
}

/** Bounded attachment transport. Publication and access remain with the shared owner. */
export async function openTrustedAttachments(
  driver: Parameters<typeof openSqliteArtifactMetaStore>[0],
  files: TrustedFileFacility,
  resolveCurrent: () => Promise<TrustedLocalOwnerView | null>,
  now: () => number = Date.now,
  understand?: (
    actor: DocumentActor,
    id: string
  ) => Promise<import('@keeco/document/portable').AttachmentUnderstanding>,
  originals?: MobileOriginalAccess,
  accepts?: (name: string) => boolean
) {
  const meta = await openSqliteArtifactMetaStore(driver);
  const blobs = new MobileArtifactBlobStore(files);
  const artifactService = new ArtifactService(
    meta,
    withBundleArtifactReads(blobs, await BundleArtifactBlobs.open(driver)),
    undefined,
    undefined,
    undefined,
    originals
  );
  const checkResources = (bytes: number) => {
    if (bytes > 16 * 1024 * 1024)
      throw new DocumentError('document_invalid', '文件超过本机处理预算。');
  };
  const attachments = new PortableDocumentHostAttachments(artifactService, meta, {
    checkResources
  });
  const documentContent = new PortableDocumentHostAttachments(artifactService, meta, {
    namespace: 'document-content',
    checkResources
  });
  const uploads = new Map<string, Upload>();
  const reads = new Map<string, Read>();
  const active = new Set<Promise<unknown>>();
  let closed = false;
  const actor = async (): Promise<Actor> => {
    if (closed) refusal(503, 'attachment_unavailable', '附件服务已关闭。');
    const account = await resolveCurrent();
    if (!account?.scope || account.scope.status !== 'active')
      refusal(401, 'authentication_required', '请重新打开 KeeCo。');
    return {
      ownerId: account.ownerId,
      tenantId: account.scope.tenantId,
      userId: account.scope.userId
    };
  };
  const revalidate = async (expected: Actor) => {
    if (!sameActor(expected, await actor())) refusal(403, 'permission_denied', '无权访问该附件。');
  };
  const prune = async () => {
    for (const [id, upload] of uploads)
      if (!upload.busy && now() - upload.touched > EXPIRY_MS) uploads.delete(id);
    for (const [id, read] of reads)
      if (!read.busy && now() - read.touched > EXPIRY_MS) {
        await read.reader.close();
        reads.delete(id);
      }
  };
  const entries = new Map<string, TrustedEntryHandler>();
  const register = <K extends keyof typeof mobileAttachmentPayloads>(
    operation: K,
    handle: (raw: unknown, current: Actor) => Promise<unknown>
  ) =>
    entries.set(operation, (raw) => {
      const work = (async () => {
        const parsed = mobileAttachmentPayloads[operation].safeParse(raw);
        if (!parsed.success)
          throw new TrustedEntryFailure('trusted_payload_invalid', 'invalid attachment request');
        try {
          const current = await actor();
          await prune();
          return await handle(parsed.data, current);
        } catch (error) {
          if (error instanceof ArtifactError && error.code === 'artifact_digest_mismatch')
            return {
              ok: false,
              status: 409,
              code: error.code,
              message: '文件内容已变化，请重新选择。'
            };
          if (error instanceof ArtifactError && error.code === 'artifact_gone')
            return {
              ok: false,
              status: 410,
              code: error.code,
              message: '无法读取文件，请检查文件和读取权限。'
            };
          if (error instanceof DocumentError)
            return {
              ok: false,
              status:
                error.code === 'document_not_found'
                  ? 404
                  : error.code === 'document_idempotency_conflict'
                    ? 409
                    : 400,
              code: error.code,
              message: error.code === 'document_not_found' ? '附件不存在。' : '附件请求无效。'
            };
          if (error instanceof Error && 'statusCode' in error)
            return {
              ok: false,
              status: error.statusCode,
              code: 'code' in error ? error.code : 'attachment_request_failed',
              message: error.message
            };
          throw error;
        }
      })();
      active.add(work);
      void work.then(
        () => active.delete(work),
        () => active.delete(work)
      );
      return work;
    });
  const ownedUpload = (id: string, current: Actor) => {
    const upload = uploads.get(id);
    if (!upload || !sameActor(upload.actor, current))
      refusal(404, 'attachment_upload_missing', '上传已过期，请重新选择文件。');
    if (upload.busy) refusal(409, 'attachment_busy', '附件正在保存，请稍后重试。');
    upload.touched = now();
    return upload;
  };
  const ownedRead = (id: string, current: Actor) => {
    const read = reads.get(id);
    if (!read || !sameActor(read.actor, current))
      refusal(404, 'attachment_read_missing', '附件读取已结束，请重新打开。');
    if (read.busy) refusal(409, 'attachment_busy', '附件正在读取，请稍后重试。');
    read.touched = now();
    return read;
  };
  const inputMetadata = async (current: Actor, id: string) => {
    const saved = await attachments.metadata(current, id);
    const mime = saved.mediaType.split(';')[0]!.trim().toLowerCase();
    const nativeInputReady = /^(image|audio|video)\//u.test(mime) || mime === 'application/pdf';
    let textExtractionStatus: 'ready' | 'failed' | 'not_required' = nativeInputReady
      ? 'not_required'
      : 'failed';
    let characters = 0;
    let truncated = false;
    // The mobile host has no background parser. Only report readiness for paths
    // also consumed by the session input adapter, never a permanently pending job.
    if (!nativeInputReady) {
      try {
        if (mime.startsWith('text/') || mime === 'application/json') {
          const file = await attachments.read(current, id);
          characters = decodeUtf8Bytes(file.content).length;
          textExtractionStatus = 'ready';
        } else if (understand && accepts?.(saved.name)) {
          const result = await understand(current, id);
          if (result.contentDigest === saved.digest && result.coverage !== 'no-extractable-text') {
            characters = result.text.length;
            truncated = result.coverage === 'partial';
            textExtractionStatus = 'ready';
          }
        }
      } catch {
        textExtractionStatus = 'failed';
      }
    }
    await revalidate(current);
    return {
      ...saved,
      nativeInputReady,
      status: textExtractionStatus === 'failed' ? 'failed' : 'ready',
      textExtractionStatus,
      extractedCharacters: characters,
      storedCharacters: characters,
      truncated
    };
  };
  register('attachment.begin', async (raw, current) => {
    const input = mobileAttachmentPayloads['attachment.begin'].parse(raw);
    if ([...uploads.values()].filter((upload) => !upload.receipt).length >= 2)
      refusal(429, 'attachment_upload_limit', '请等待当前文件上传完成。');
    // Receipts support transport retry, but never grow the in-memory operation ledger unboundedly.
    while (uploads.size >= 10) {
      const completed = [...uploads].find(([, upload]) => upload.receipt && !upload.busy);
      if (!completed) break;
      uploads.delete(completed[0]);
    }
    const uploadId = newEntityId();
    uploads.set(uploadId, {
      ...input,
      actor: current,
      bytes: new Uint8Array(input.sizeBytes),
      received: 0,
      touched: now(),
      busy: false
    });
    return { uploadId, chunkBytes: MOBILE_ATTACHMENT_CHUNK_BYTES };
  });
  register('attachment.append', async (raw, current) => {
    const input = mobileAttachmentPayloads['attachment.append'].parse(raw);
    const upload = ownedUpload(input.uploadId, current);
    if (upload.receipt) refusal(409, 'attachment_already_committed', '附件已保存。');
    const chunk = decodeBase64Text(input.data);
    if (
      !chunk.length ||
      chunk.length > MOBILE_ATTACHMENT_CHUNK_BYTES ||
      encodeBase64Text(chunk) !== input.data
    )
      refusal(400, 'attachment_chunk_invalid', '文件分块无效。');
    const end = input.offset + chunk.length;
    if (
      input.offset < upload.received &&
      end <= upload.received &&
      chunk.every((value, index) => upload.bytes[input.offset + index] === value)
    )
      return { receivedBytes: upload.received };
    if (input.offset !== upload.received || end > upload.sizeBytes)
      refusal(409, 'attachment_offset_conflict', '文件上传进度不一致，请重试。');
    upload.bytes.set(chunk, input.offset);
    upload.received = end;
    return { receivedBytes: end };
  });
  register('attachment.commit', async (raw, current) => {
    const { uploadId } = mobileAttachmentPayloads['attachment.commit'].parse(raw);
    const upload = ownedUpload(uploadId, current);
    if (upload.receipt) return upload.receipt;
    if (upload.received !== upload.sizeBytes)
      refusal(409, 'attachment_incomplete', '文件尚未上传完整。');
    upload.busy = true;
    try {
      const published = await attachments.publish(current, {
        id: uploadId,
        name: upload.name,
        mediaType: upload.mediaType,
        content: upload.bytes
      });
      await revalidate(current);
      const saved = await inputMetadata(current, published.artifactId!);
      upload.receipt = {
        id: saved.artifactId,
        name: saved.name,
        mediaType: saved.mediaType,
        sizeBytes: saved.sizeBytes,
        contentDigest: saved.digest,
        storedCharacters: saved.storedCharacters,
        extractedCharacters: saved.extractedCharacters,
        truncated: saved.truncated,
        status: saved.status,
        nativeInputReady: saved.nativeInputReady,
        textExtractionStatus: saved.textExtractionStatus,
        createdAt: new Date(now()).toISOString()
      };
      upload.bytes = new Uint8Array();
      return upload.receipt;
    } finally {
      upload.busy = false;
    }
  });
  register('attachment.cancel', async (raw, current) => {
    const { uploadId } = mobileAttachmentPayloads['attachment.cancel'].parse(raw);
    const upload = ownedUpload(uploadId, current);
    if (upload.receipt) refusal(409, 'attachment_already_committed', '附件已保存。');
    uploads.delete(uploadId);
    return { canceled: true };
  });
  register('attachment.metadata', async (raw, current) =>
    inputMetadata(current, mobileAttachmentPayloads['attachment.metadata'].parse(raw).id)
  );
  register('attachment.read.open', async (raw, current) => {
    if (reads.size >= 4) refusal(429, 'attachment_read_limit', '请关闭其他附件后重试。');
    const { id } = mobileAttachmentPayloads['attachment.read.open'].parse(raw);
    const { metadata, reader } = await attachments.openReader(current, id);
    try {
      await revalidate(current);
      if (reads.size >= 4) refusal(429, 'attachment_read_limit', '请关闭其他附件后重试。');
      const readId = newEntityId();
      reads.set(readId, {
        actor: current,
        artifactId: metadata.artifactId,
        reader,
        sizeBytes: metadata.sizeBytes,
        offset: 0,
        touched: now(),
        busy: false
      });
      return {
        readId,
        sizeBytes: metadata.sizeBytes,
        name: metadata.name,
        mediaType: metadata.mediaType
      };
    } catch (error) {
      await reader.close();
      throw error;
    }
  });
  register('attachment.read', async (raw, current) => {
    const { readId, offset } = mobileAttachmentPayloads['attachment.read'].parse(raw);
    const read = ownedRead(readId, current);
    read.busy = true;
    try {
      await attachments.assertReadable(current, read.artifactId);
      if (read.last?.offset === offset) return read.last;
      if (offset !== read.offset || read.last?.done)
        refusal(409, 'attachment_offset_conflict', '附件读取进度不一致，请重新打开。');
      const chunk = await read.reader.next();
      await revalidate(current);
      const bytes = chunk.done ? new Uint8Array() : chunk.value;
      const nextOffset = offset + bytes.length;
      if (nextOffset > read.sizeBytes || (chunk.done && nextOffset !== read.sizeBytes))
        throw new Error('attachment_read_truncated');
      const done = chunk.done || nextOffset === read.sizeBytes;
      if (done) await read.reader.close();
      read.offset = nextOffset;
      read.last = { offset, nextOffset, done, data: encodeBase64Text(bytes) };
      return read.last;
    } catch (error) {
      await read.reader.close();
      reads.delete(readId);
      throw error;
    } finally {
      read.busy = false;
    }
  });
  register('attachment.read.close', async (raw, current) => {
    const { readId } = mobileAttachmentPayloads['attachment.read.close'].parse(raw);
    const read = ownedRead(readId, current);
    await read.reader.close();
    reads.delete(readId);
    return { closed: true };
  });
  const readMedia: ModelMediaReader = async (principal, source, signal) => {
    signal?.throwIfAborted();
    const current = await actor();
    if (
      principal.serviceAccountId ||
      current.tenantId !== principal.tenantId ||
      current.userId !== principal.userId
    )
      throw new Error('model_attachment_owner_changed');
    const file = await attachments.read(current, source.attachmentId);
    signal?.throwIfAborted();
    const mime = (value: string) => value.split(';')[0]!.trim().toLowerCase();
    if (mime(source.mediaType) !== mime(file.mediaType))
      throw new Error('model_attachment_media_type_changed');
    if (
      !file.originalFile &&
      ((source.byteSize !== undefined && source.byteSize !== file.content.byteLength) ||
        (source.digest && source.digest !== 'sha256:' + sha256BytesHex(file.content)))
    )
      throw new Error('model_attachment_version_changed');
    await revalidate(current);
    signal?.throwIfAborted();
    return { kind: 'inline', mediaType: source.mediaType, data: encodeBase64Text(file.content) };
  };
  return {
    entries,
    readMedia,
    understand,
    artifacts: artifactService,
    ...(originals ? { originals } : {}),
    attachments,
    publishDeviceFrame(
      expectedOwner: string,
      frame: { byteSize: number; sha256: string; mimeType: string },
      source: AsyncIterable<Uint8Array>,
      authorize: () => Promise<void>
    ): Promise<string> {
      const work = (async () => {
        const current = await actor();
        if (
          current.ownerId !== expectedOwner ||
          frame.byteSize < 1 ||
          frame.byteSize > 786432 ||
          frame.mimeType !== 'image/jpeg' ||
          !/^[0-9a-f]{64}$/.test(frame.sha256)
        )
          throw new Error('device_frame_owner_invalid');
        await authorize();
        const content = async function* () {
          let size = 0;
          for await (const chunk of source) {
            await revalidate(current);
            await authorize();
            size += chunk.length;
            if (chunk.length > 65536 || size > frame.byteSize)
              throw new Error('device_frame_size_invalid');
            yield chunk;
          }
          if (size !== frame.byteSize) throw new Error('device_frame_size_invalid');
          await revalidate(current);
          await authorize();
        };
        const { record } = await artifactService.put({
          tenantId: current.tenantId,
          createdBy: current.userId,
          name: 'device-frame.jpg',
          mediaType: frame.mimeType,
          content: content(),
          expectedDigest: `sha256:${frame.sha256}`,
          recoveryPolicy: 'retire-on-interruption'
        });
        try {
          await revalidate(current);
          await authorize();
          return record.id;
        } catch (error) {
          await artifactService.remove(current.tenantId, record.id);
          throw error;
        }
      })();
      active.add(work);
      void work.finally(() => active.delete(work)).catch(() => {});
      return work;
    },
    documentObjects: {
      async get(key: string): Promise<Uint8Array | null> {
        const current = await actor();
        try {
          const value = await documentContent.read(
            current,
            sha256BytesHex(new TextEncoder().encode(key))
          );
          await revalidate(current);
          return value.content;
        } catch (error) {
          if (error instanceof DocumentError && error.code === 'document_not_found') return null;
          throw error;
        }
      },
      async put(key: string, bytes: Uint8Array, mediaType: string) {
        const current = await actor();
        const result = await documentContent.publish(current, {
          id: sha256BytesHex(new TextEncoder().encode(key)),
          name: 'document-content',
          mediaType,
          content: bytes
        });
        await revalidate(current);
        return result;
      }
    },
    async dispose() {
      closed = true;
      await Promise.allSettled([...active]);
      uploads.clear();
      await blobs.close();
      reads.clear();
    }
  };
}
