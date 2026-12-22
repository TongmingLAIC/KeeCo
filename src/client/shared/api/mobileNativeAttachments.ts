import { encodeBase64Text, decodeBase64Text } from '@keeco/contracts/base64';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type {
  MobileNativeBridge,
  MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';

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
    cleanup = false
  ): Promise<Record<string, unknown>> => {
    const result = await bridge.request(
      operation,
      payload,
      cleanup ? {} : { ...(signal ? { signal } : {}) }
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
      const opened = await call('attachment.read.open', { id });
      const readId = opened.readId;
      if (typeof readId !== 'string' || typeof opened.sizeBytes !== 'number')
        throw new Error('无法读取附件。');
      let offset = 0;
      let ended = false;
      const close = async () => {
        if (ended) return;
        ended = true;
        signal?.removeEventListener('abort', abort);
        await call('attachment.read.close', { readId }, true).catch(() => undefined);
      };
      const abort = () => {
        void close();
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        await close();
        signal.throwIfAborted();
      }
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              if (ended) {
                controller.error(new Error('附件读取已取消。'));
                return;
              }
              const reply = await call('attachment.read', { readId, offset });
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
