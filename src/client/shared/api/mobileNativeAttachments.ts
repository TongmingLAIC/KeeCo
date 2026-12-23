import { encodeBase64Text, decodeBase64Text } from '@keeco/contracts/base64';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type {
  MobileNativeBridge,
  MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';
import { getSessionGeneration } from './session';

// All short-lived bridge instances share the host's four reader slots.
let activeReaders = 0;
const waitingReaders = new Set<() => void>();
async function reserveReader(signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (activeReaders < 4) {
    activeReaders++;
    return;
  }
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      waitingReaders.delete(start);
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      waitingReaders.delete(start);
      reject(signal?.reason);
    };
    waitingReaders.add(start);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function releaseReader() {
  const next = waitingReaders.values().next().value;
  if (next) next();
  else activeReaders--;
}

export async function mobileNativeAttachmentResponse(
  bridge: MobileNativeBridge,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
  signal?: AbortSignal
): Promise<Response | null> {
  if (!path.startsWith('/api/self/v1/agent-attachments')) return null;
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  const call = async (
    operation: MobileNativeOperation,
    payload: Record<string, unknown>,
    finishOnAbort = false
  ): Promise<Record<string, unknown>> => {
    const result = await bridge.request(
      operation,
      payload,
      !finishOnAbort && signal ? { signal } : {}
    );
    if (!result || typeof result !== 'object') throw new Error('附件服务返回无效结果。');
    const value = result as Record<string, unknown>;
    if (value.ok === false)
      throw Object.assign(
        new Error(typeof value.message === 'string' ? value.message : '附件暂不可用。'),
        { status: value.status, code: value.code }
      );
    return value;
  };
  try {
    if (method === 'POST' && path === '/api/self/v1/agent-attachments') {
      const file = body instanceof FormData ? body.get('file') : null;
      if (!(file instanceof File)) return json(400, { error: { message: '请选择文件。' } });
      if (file.size < 1 || file.size > 16 * 1024 * 1024)
        return json(413, { error: { message: '请选择不超过 16 MB 的文件。' } });
      const opened = await call('attachment.begin', {
        name: file.name,
        mediaType: file.type || 'application/octet-stream',
        sizeBytes: file.size
      });
      const uploadId = opened.uploadId;
      if (typeof uploadId !== 'string') throw new Error('附件上传未建立。');
      let committed = false;
      try {
        for (let offset = 0; offset < file.size; offset += 65536) {
          signal?.throwIfAborted();
          await call('attachment.append', {
            uploadId,
            offset,
            data: encodeBase64Text(
              new Uint8Array(await file.slice(offset, offset + 65536).arrayBuffer())
            )
          });
        }
        const saved = await call('attachment.commit', { uploadId });
        committed = true;
        return json(200, saved);
      } finally {
        if (!committed) await call('attachment.cancel', { uploadId }, true).catch(() => undefined);
      }
    }
    const id = query.get('attachmentId');
    if (method === 'GET' && path.endsWith('/download') && id) {
      const generation = getSessionGeneration();
      await reserveReader(signal);
      let readId: string | undefined;
      let pending: ReturnType<typeof call> | undefined;
      let offset = 0;
      let ended = false;
      const check = () => {
        signal?.throwIfAborted();
        if (ended || generation !== getSessionGeneration()) throw new Error('附件读取已取消。');
      };
      const close = async () => {
        if (ended) return;
        ended = true;
        signal?.removeEventListener('abort', abort);
        // The host rejects close while a chunk is being read.
        await pending?.catch(() => undefined);
        if (readId) await call('attachment.read.close', { readId }, true).catch(() => undefined);
        releaseReader();
      };
      const abort = () => {
        void close();
      };
      try {
        check();
        const opened = await call('attachment.read.open', { id }, true);
        if (typeof opened.readId === 'string') readId = opened.readId;
        check();
        if (!readId || typeof opened.sizeBytes !== 'number') throw new Error('无法读取附件。');
        signal?.addEventListener('abort', abort, { once: true });
        const stream = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              try {
                check();
                pending = call('attachment.read', { readId, offset }, true);
                const reply = await pending;
                check();
                if (
                  typeof reply.data !== 'string' ||
                  reply.offset !== offset ||
                  typeof reply.done !== 'boolean'
                )
                  throw new Error('附件读取失败。');
                const bytes = decodeBase64Text(reply.data);
                offset += bytes.length;
                if (
                  reply.nextOffset !== offset ||
                  offset > (opened.sizeBytes as number) ||
                  (!reply.done && bytes.length === 0) ||
                  (reply.done && offset !== opened.sizeBytes)
                )
                  throw new Error('附件内容不完整。');
                if (bytes.length) controller.enqueue(bytes);
                if (reply.done) {
                  await close();
                  controller.close();
                }
              } catch (error) {
                await close();
                controller.error(error);
              }
            },
            cancel: close
          },
          { highWaterMark: 1 }
        );
        return new Response(stream, {
          headers: {
            'content-type': String(opened.mediaType),
            'content-length': String(opened.sizeBytes),
            'cache-control': 'no-store'
          }
        });
      } catch (error) {
        await close();
        throw error;
      }
    }
    if (method === 'GET' && path.endsWith('/detail') && id) {
      const value = await call('attachment.metadata', { id });
      if (value.artifactId !== id || (value.status !== 'ready' && value.status !== 'failed'))
        throw new Error(interfaceCopy('无法核对附件状态，请更新 KeeCo 后重试。'));
      return json(200, {
        ...value,
        id: value.artifactId,
        contentDigest: value.digest
      });
    }
    return json(503, { error: { message: '此文件操作暂不可用。' } });
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error as { status?: unknown; code?: unknown; message?: unknown };
    return json(typeof detail.status === 'number' ? detail.status : 503, {
      error: {
        code: detail.code ?? 'attachment_unavailable',
        message: typeof detail.message === 'string' ? detail.message : '附件暂不可用。'
      }
    });
  }
}
