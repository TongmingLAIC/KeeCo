import { byteRange } from './byte-range.js';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import { managementRequestContext } from './management-credentials.js';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import {
  DocumentError,
  documentByteBudget,
  assertDocumentResources,
  validId,
  type DocumentActor,
  type DocumentAttachment,
  type DocumentAttachments
} from '@keeco/document';

/**
 * Agent attachment surface — upload (multipart), metadata, text window and
 * parse retry over the P13 artifact plane (DocumentHostAttachments port).
 * Text extraction runs inline for text-based media types (status 'ready');
 * binary formats (PDF/Office) answer the honest 'pending' status until the
 * P14 parsing adapters are composed — never a fabricated extraction.
 */

export interface AgentAttachmentRouteOptions {
  attachments: DocumentAttachments | null;
  referenceOriginal?: (
    actor: DocumentActor,
    token: string,
    mediaType: string
  ) => Promise<DocumentAttachment>;
  authorizeReceipt?: (actor: DocumentActor) => Promise<boolean>;
  publication?: (
    request: FastifyRequest,
    actor: DocumentActor,
    attachment: DocumentAttachment,
    publish: () => Promise<DocumentAttachment>,
    consume: (published: DocumentAttachment) => Promise<unknown>
  ) => Promise<unknown>;
  admission?: <T>(
    request: FastifyRequest,
    actor: DocumentActor,
    capability: string,
    args: Record<string, unknown>,
    action: () => Promise<T>
  ) => Promise<T>;
  resolveActor?: (request: FastifyRequest) => DocumentActor | null;
  extractAttachmentText?: (
    actor: DocumentActor,
    id: string
  ) => Promise<import('@keeco/document/portable').AttachmentTextExtraction>;
  documentAccess?: <T>(
    request: FastifyRequest,
    actor: DocumentActor,
    attachmentId: string,
    work: () => Promise<T>
  ) => Promise<T>;
}

const ERROR_STATUS: Record<string, number> = {
  document_invalid: 400,
  document_not_found: 404,
  document_idempotency_conflict: 409
};

const TEXT_MEDIA_PREFIXES = ['text/'];
const TEXT_MEDIA_TYPES = new Set(['application/json']);

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ error: { code, message, requestId: request.id } });
}

function actorOf(request: FastifyRequest): DocumentActor | null {
  const principal = request.sessionPrincipal;
  if (!principal || principal.user.tenantId === '' || principal.user.id === '') return null;
  return { tenantId: principal.user.tenantId, userId: principal.user.id };
}

function isTextual(mediaType: string): boolean {
  const base = mediaType.split(';', 2)[0]!.trim().toLowerCase();
  return TEXT_MEDIA_PREFIXES.some((p) => base.startsWith(p)) || TEXT_MEDIA_TYPES.has(base);
}

export function agentAttachmentView(
  attachment: DocumentAttachment,
  extracted?: import('@keeco/document/portable').AttachmentTextExtraction | { error: string }
): Record<string, unknown> {
  const content = attachment.content;
  const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const textual = isTextual(attachment.mediaType);
  const nativeInputReady =
    /^(image|audio|video)\//.test(attachment.mediaType) ||
    attachment.mediaType === 'application/pdf';
  const parsed = extracted && !('error' in extracted) ? extracted : null;
  const text = textual ? content.toString('utf8') : (parsed?.text ?? '');
  const ready = textual || parsed !== null;
  const parseDigest = ready ? `sha256:${createHash('sha256').update(text).digest('hex')}` : '';
  return {
    id: attachment.id,
    ...(attachment.originalFile && { originalFile: true }),
    name: attachment.name,
    mediaType: attachment.mediaType,
    sizeBytes: content.length,
    contentDigest,
    ...(parseDigest !== '' ? { parseDigest } : {}),
    storedCharacters: text.length,
    extractedCharacters: text.length,
    truncated: parsed?.truncated ?? false,
    status: ready || nativeInputReady ? 'ready' : extracted ? 'failed' : 'pending',
    nativeInputReady,
    textExtractionStatus: ready ? 'ready' : extracted ? 'failed' : 'not_required',
    ...(extracted && 'error' in extracted
      ? {
          parseDiagnostic: extracted.error,
          ...(!nativeInputReady ? { error: extracted.error } : {})
        }
      : {}),
    ...(parsed ? { parserVersion: parsed.parserVersion } : {}),
    ...(ready ? { preview: text.length > 200 ? `${text.slice(0, 200)}…` : text } : {}),
    createdAt: new Date().toISOString()
  };
}

function textWindow(
  attachment: DocumentAttachment,
  offset: number,
  limit: number,
  parsed?: import('@keeco/document/portable').AttachmentTextExtraction
): Record<string, unknown> {
  const text = isTextual(attachment.mediaType)
    ? attachment.content.toString('utf8')
    : (parsed?.text ?? '');
  const contentDigest = `sha256:${createHash('sha256').update(attachment.content).digest('hex')}`;
  const parseDigest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const slice = text.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  return {
    id: attachment.id,
    contentDigest,
    parseDigest,
    parseStatus: isTextual(attachment.mediaType) || parsed ? 'ready' : 'pending',
    extractedCharacters: text.length,
    storedCharacters: text.length,
    sourceTruncated: parsed?.truncated ?? false,
    offset,
    nextOffset: nextOffset < text.length ? nextOffset : 0,
    content: slice
  };
}

export function registerAgentAttachmentRoutes(
  app: FastifyInstance,
  options: AgentAttachmentRouteOptions
): void {
  const { attachments } = options;
  const resolveActor = options.resolveActor ?? actorOf;
  const authorized = (capability: string, handler: RouteHandlerMethod): RouteHandlerMethod =>
    async function (request, reply) {
      const actor = resolveActor(request);
      if (!options.admission || !actor) return handler.call(this, request, reply);
      try {
        return await options.admission(
          request,
          actor,
          capability,
          {
            ...((request.query ?? {}) as Record<string, unknown>),
            ...(capability === 'files.manage' ||
            (capability === 'files.import' &&
              options.referenceOriginal &&
              !Buffer.isBuffer(request.body))
              ? { requiresRead: true }
              : {})
          },
          async () => handler.call(this, request, reply)
        );
      } catch (error) {
        if (
          error instanceof Error &&
          'statusCode' in error &&
          'applicationPublicMessage' in error
        ) {
          reply.removeHeader('content-length').removeHeader('content-type');
          return fail(
            reply,
            request,
            Number(error.statusCode),
            'file_access_failed',
            String(error.applicationPublicMessage)
          );
        }
        throw error;
      }
    };
  const extract = (request: FastifyRequest, actor: DocumentActor, attachmentId: string) => {
    const work = () => options.extractAttachmentText!(actor, attachmentId);
    return options.documentAccess
      ? options.documentAccess(request, actor, attachmentId, work)
      : work();
  };
  const viewOf = async (
    request: FastifyRequest,
    actor: DocumentActor,
    attachment: DocumentAttachment
  ) => {
    if (
      isTextual(attachment.mediaType) ||
      /^(image|audio|video)\//.test(attachment.mediaType) ||
      !options.extractAttachmentText
    )
      return agentAttachmentView(attachment);
    try {
      return agentAttachmentView(attachment, await extract(request, actor, attachment.id));
    } catch (error) {
      if (error instanceof Error && 'applicationPublicMessage' in error) throw error;
      return agentAttachmentView(attachment, { error: '附件解析失败或格式不受支持。' });
    }
  };

  // The multipart/form-data parser is registered once in the knowledge
  // module (document uploads share the same 30 MiB body limit); registering
  // it here too would fail with FST_ERR_CTP_ALREADY_PRESENT.

  const readAttachment = async (
    actor: DocumentActor,
    attachmentId: string
  ): Promise<DocumentAttachment | null> => {
    if (attachments === null) return null;
    try {
      return await attachments.read(actor, attachmentId);
    } catch (error) {
      if (error instanceof DocumentError && error.code === 'document_not_found') return null;
      throw error;
    }
  };

  const upload: RouteHandlerMethod = async (request, reply) => {
    const actor = resolveActor(request);
    if (actor === null) return fail(reply, request, 401, 'unauthorized', 'unauthorized');
    if (attachments === null) {
      return fail(
        reply,
        request,
        503,
        'agent_attachment_unavailable',
        'Agent attachments require the Document attachment plane.'
      );
    }
    const raw = request.body;
    if (!Buffer.isBuffer(raw)) {
      if (options.referenceOriginal && !Object.keys(request.query ?? {}).length) {
        const selection = z
          .strictObject({
            originalToken: z.string().regex(/^fsel_[a-f0-9]{32}$/),
            mediaType: z
              .string()
              .max(200)
              .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i)
          })
          .safeParse(raw);
        if (!selection.success)
          return fail(reply, request, 400, 'invalid_request', '文件授权无效，请重新选择。');
        const reference = await options.referenceOriginal(
          actor,
          selection.data.originalToken,
          selection.data.mediaType
        );
        const view = await viewOf(request, actor, reference);
        reply.code(201).header('cache-control', 'no-store');
        return view;
      }
      return fail(reply, request, 400, 'invalid_request', 'A multipart file body is required.');
    }
    const contentType = String(request.headers['content-type'] ?? '');
    let form: FormData;
    try {
      form = await new Response(new Uint8Array(raw), {
        headers: { 'content-type': contentType }
      }).formData();
    } catch {
      return fail(reply, request, 400, 'invalid_request', 'The upload body is invalid.');
    }
    const file = form.get('file');
    if (!(file instanceof File)) {
      return fail(reply, request, 400, 'invalid_request', 'A file field is required.');
    }
    if (file.size === 0) {
      return fail(reply, request, 400, 'invalid_request', '文件内容为空。');
    }
    try {
      assertDocumentResources(file.size, '附件上传');
    } catch (error) {
      return fail(
        reply,
        request,
        413,
        'resource_limit',
        error instanceof Error ? error.message : '附件上传资源不足。'
      );
    }
    const content = Buffer.from(await file.arrayBuffer());
    const id = newEntityId();
    const attachment = {
      id,
      name: file.name,
      mediaType: file.type || 'application/octet-stream',
      content
    };
    const publish = () => attachments.publish(actor, attachment);
    // Consume the response under the same guarded publication, including uploaded bytes.
    const consume = async (published: DocumentAttachment) => {
      reply.code(201);
      return viewOf(request, actor, { ...published, content });
    };
    return options.publication
      ? options.publication(request, actor, attachment, publish, consume)
      : consume(await publish());
  };

  const detail: RouteHandlerMethod = async (request, reply) => {
    const actor = resolveActor(request);
    if (actor === null) return fail(reply, request, 401, 'unauthorized', 'unauthorized');
    const attachmentId = String((request.query as { attachmentId?: unknown }).attachmentId ?? '');
    if (!validId(attachmentId)) {
      return fail(reply, request, 400, 'invalid_request', 'attachmentId is required');
    }
    const attachment = await readAttachment(actor, attachmentId);
    if (attachment === null) {
      if (attachments === null) {
        return fail(
          reply,
          request,
          503,
          'agent_attachment_unavailable',
          'Agent attachments require the Document attachment plane.'
        );
      }
      return fail(reply, request, 404, 'document_not_found', 'Attachment not found.');
    }
    reply.header('cache-control', 'no-store');
    return viewOf(request, actor, attachment);
  };

  const textContent: RouteHandlerMethod = async (request, reply) => {
    const actor = resolveActor(request);
    if (actor === null) return fail(reply, request, 401, 'unauthorized', 'unauthorized');
    const query = request.query as Record<string, string | undefined>;
    const attachmentId = String(query['attachmentId'] ?? '');
    if (!validId(attachmentId)) {
      return fail(reply, request, 400, 'invalid_request', 'attachmentId is required');
    }
    const attachment = await readAttachment(actor, attachmentId);
    if (attachment === null) {
      return fail(reply, request, 404, 'document_not_found', 'Attachment not found.');
    }
    let parsed: import('@keeco/document/portable').AttachmentTextExtraction | undefined;
    if (!isTextual(attachment.mediaType) && options.extractAttachmentText) {
      try {
        parsed = await extract(request, actor, attachment.id);
      } catch (error) {
        if (error instanceof Error && 'applicationPublicMessage' in error) throw error;
        return fail(
          reply,
          request,
          422,
          'agent_attachment_parse_failed',
          '附件解析失败或格式不受支持。'
        );
      }
    }
    if (!isTextual(attachment.mediaType) && !parsed) {
      return fail(
        reply,
        request,
        503,
        'agent_attachment_parse_unavailable',
        'Text extraction for this media type requires the Document parsing adapters.'
      );
    }
    const offset = Math.max(0, Number.parseInt(query['offset'] ?? '0', 10) || 0);
    const limit = Math.min(
      50_000,
      Math.max(1, Number.parseInt(query['limit'] ?? '20000', 10) || 20_000)
    );
    const window = textWindow(attachment, offset, limit, parsed);
    // G5 parse recovery: a caller that pinned the content/parse digests (the
    // values an earlier window returned) must never receive a DIFFERENT
    // version spliced into the same paged read — a refresh resumes the same
    // digest pair or fails honestly. Unpinned first reads stay open.
    const pinnedContent = query['contentDigest']?.trim() || undefined;
    const pinnedParse = query['parseDigest']?.trim() || undefined;
    if (pinnedContent && pinnedContent !== window.contentDigest) {
      return fail(
        reply,
        request,
        409,
        'attachment_content_changed',
        '附件内容已更新，请重新读取。'
      );
    }
    if (pinnedParse && pinnedParse !== window.parseDigest) {
      return fail(
        reply,
        request,
        409,
        'attachment_parse_changed',
        '附件解析版本已更新，请重新读取。'
      );
    }
    reply.header('cache-control', 'no-store');
    return window;
  };

  const retryParse: RouteHandlerMethod = async (request, reply) => {
    const actor = resolveActor(request);
    if (actor === null) return fail(reply, request, 401, 'unauthorized', 'unauthorized');
    const attachmentId = String((request.query as { attachmentId?: unknown }).attachmentId ?? '');
    if (!validId(attachmentId)) {
      return fail(reply, request, 400, 'invalid_request', 'attachmentId is required');
    }
    const attachment = await readAttachment(actor, attachmentId);
    if (attachment === null) {
      return fail(reply, request, 404, 'document_not_found', 'Attachment not found.');
    }
    // Retry is idempotent for text types (extraction is deterministic);
    // binary formats honestly stay pending until P14 adapters land.
    return viewOf(request, actor, attachment);
  };

  const download: RouteHandlerMethod = async (request, reply) => {
    const actor = resolveActor(request);
    if (actor === null) {
      return fail(reply, request, 401, 'unauthorized', 'unauthorized');
    }
    if (attachments === null) {
      return fail(
        reply,
        request,
        503,
        'agent_attachment_unavailable',
        'Agent attachment download requires the Document attachment plane.'
      );
    }
    const attachmentId = String((request.query as { attachmentId?: unknown }).attachmentId ?? '');
    if (!validId(attachmentId)) {
      return fail(reply, request, 400, 'invalid_request', 'attachmentId is required');
    }
    try {
      const file = await attachments.read(actor, attachmentId);
      const size = file.content.length;
      const contentType =
        file.mediaType === 'text/markdown' && isUtf8(file.content) && !file.content.includes(0)
          ? 'text/markdown; charset=utf-8'
          : file.mediaType;
      if (options.referenceOriginal)
        reply
          .header('content-security-policy', "sandbox; default-src 'none'")
          .header('x-content-type-options', 'nosniff');
      reply
        .header('cache-control', 'private, no-store')
        .header('accept-ranges', 'bytes')
        .header('content-type', contentType);
      const etag = file.artifactId ? `"${file.artifactId}"` : undefined;
      if (etag) reply.header('etag', etag);
      const range = request.headers.range;
      if (range && (!request.headers['if-range'] || request.headers['if-range'] === etag)) {
        const bounds = byteRange(range, size);
        if (!bounds) return reply.code(416).header('content-range', `bytes */${size}`).send();
        const { start, end } = bounds;
        return reply
          .code(206)
          .header('content-range', `bytes ${start}-${end}/${size}`)
          .header('content-length', end - start + 1)
          .send(file.content.subarray(start, end + 1));
      }
      return reply.header('content-length', size).send(file.content);
    } catch (error) {
      if (error instanceof Error && 'applicationPublicMessage' in error) throw error;
      if (error instanceof DocumentError) {
        return fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
      }
      return fail(reply, request, 500, 'internal_error', 'Attachment download failed.');
    }
  };

  const uploadOptions = { bodyLimit: documentByteBudget() + 65536 };
  app.post('/api/v1/agent-attachments', uploadOptions, authorized('files.import', upload));
  if (options.authorizeReceipt)
    app.post(
      '/api/v1/observability/workflow-receipts',
      uploadOptions,
      async function (request, reply) {
        const scope = managementRequestContext.getStore()?.scope,
          actor = resolveActor(request);
        if (
          !actor ||
          !scope?.tenantId ||
          actor.tenantId !== scope.tenantId ||
          actor.userId !== scope.userId ||
          !(await options.authorizeReceipt!(actor))
        )
          return fail(reply, request, 403, 'forbidden', '需要企业智能体管理权限。');
        const query = request.query as Record<string, unknown>;
        if (Object.keys(query).some((k) => !['tenantId', '__tenant', 'tid'].includes(k)))
          return fail(reply, request, 400, 'invalid_request', '回执上传参数无效。');
        return authorized('files.import', upload).call(this, request, reply);
      }
    );
  app.post('/api/self/v1/agent-attachments', uploadOptions, authorized('files.import', upload));
  app.get('/api/v1/agent-attachments/detail', authorized('files.read', detail));
  app.get('/api/self/v1/agent-attachments/detail', authorized('files.read', detail));
  app.get('/api/v1/agent-attachments/text', authorized('files.read', textContent));
  app.get('/api/self/v1/agent-attachments/text', authorized('files.read', textContent));
  app.post('/api/v1/agent-attachments/parse/retry', authorized('files.manage', retryParse));
  app.post('/api/self/v1/agent-attachments/parse/retry', authorized('files.manage', retryParse));
  // Binary/range download: bytes stay untouched by the response compression
  // registered in app-core (arbitrary media types, byte-exact ranges).
  app.get(
    '/api/v1/agent-attachments/download',
    { compress: false },
    authorized('files.read', download)
  );
  app.get(
    '/api/self/v1/agent-attachments/download',
    { compress: false },
    authorized('files.read', download)
  );
}
