import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  KnowledgeError,
  type KnowledgeActor,
  type KnowledgeBase,
  type KnowledgeDocument,
  type KnowledgeService
} from '@keeco/knowledge';

/**
 * Knowledge REST surface, ported from the legacy Go
 * `knowledge/transport/http/handler.go`. Both roots expose the full endpoint
 * set; they differ only in list scope (legacy ListTenant/ListSelf):
 * - `POST /api/v1/knowledge/query`      — shared bases (scope tenant)
 * - `POST /api/self/v1/knowledge/query` — the caller's own bases (scope self)
 * Documents and chunks live in the retrieval engine; the platform proxies
 * editor operations over these endpoints. The legacy requirePerm
 * resource-operation port is not published yet; the actor's permission
 * set comes from the interim catalog-admin mapping in app.ts.
 */

export interface KnowledgeRouteOptions {
  /** null = degraded: every endpoint answers 503 knowledge_unavailable. */
  service: KnowledgeService | null;
  resourceActors?: (
    request: FastifyRequest
  ) => readonly { tenantId: string; userId: string }[] | null;
  resolveActor: (request: FastifyRequest) => KnowledgeActor | Promise<KnowledgeActor>;
}

/** Legacy maximumRequestBodyBytes. */
const MAX_REQUEST_BYTES = 64 << 10;
/** Legacy maximumUploadBytes: deliberately below the gateway body cap so
 * uploads traverse without exceeding it. */
const MAX_UPLOAD_BYTES = 30 << 20;

/** Legacy writeProblem status mapping. */
const ERROR_STATUS: Record<string, number> = {
  tenant_context_required: 401,
  knowledge_owner_required: 401,
  knowledge_forbidden: 403,
  resource_not_found: 404,
  knowledge_document_not_found: 404,
  resource_conflict: 409,
  invalid_limit: 400,
  upload_file_required: 400,
  upload_name_required: 400,
  upload_type_unsupported: 400,
  upload_read_failed: 400,
  upload_too_large: 413,
  knowledge_name_required: 400,
  knowledge_visibility_invalid: 400,
  knowledge_engine_config_immutable: 400,
  knowledge_engine_config_invalid: 400,
  knowledge_document_name_required: 400,
  knowledge_query_required: 400,
  chunk_content_required: 400,
  chunk_content_too_large: 400,
  chunk_id_required: 400,
  knowledge_unavailable: 503,
  knowledge_engine_unavailable: 503,
  knowledge_disabled: 503,
  knowledge_index_unavailable: 503,
  knowledge_retrieval_failed: 503,
  knowledge_source_identity_missing: 503,
  knowledge_result_invalid: 503
};

class TransportError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (error instanceof KnowledgeError || error instanceof TransportError) {
    return fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
  }
  return fail(reply, request, 503, 'knowledge_unavailable', 'Knowledge service is unavailable.');
}

/** Legacy strconv.Atoi: an unparsable limit is a 400, not a silent default. */
function parseLimit(raw: string | undefined): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return 0;
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new TransportError('invalid_limit', 'Limit must be an integer.');
  }
  return Number.parseInt(trimmed, 10);
}

/** Legacy allowedMIMEType: document formats a retrieval engine can
 * meaningfully parse; lowercase, parameters stripped. */
const ALLOWED_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/html',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/json'
]);

function allowedMIMEType(mime: string): boolean {
  return ALLOWED_MIME_TYPES.has(mime.split(';', 2)[0]!.trim().toLowerCase());
}

/** Legacy baseResponse wire shape (ownerUserId omitempty). */
function toBaseWire(base: KnowledgeBase) {
  return {
    id: base.id,
    tenantId: base.tenantId,
    ...(base.ownerUserId !== '' ? { ownerUserId: base.ownerUserId } : {}),
    name: base.name,
    description: base.description,
    kind: base.kind,
    config: base.config,
    visibility: base.visibility,
    engineType: base.engineType,
    engineDatasetId: base.engineDatasetId,
    engineConfig: base.engineConfig,
    status: base.status,
    itemCount: base.itemCount,
    enabled: base.enabled,
    createdAt: base.createdAt.toISOString(),
    updatedAt: base.updatedAt.toISOString()
  };
}

/** Legacy documentResponse wire shape (error omitempty). */
function toDocumentWire(document: KnowledgeDocument) {
  return {
    id: document.id,
    tenantId: document.tenantId,
    knowledgeBaseId: document.knowledgeBaseId,
    name: document.name,
    mimeType: document.mimeType,
    sizeBytes: document.sizeBytes,
    checksum: document.checksum,
    uploaderUserId: document.uploaderUserId,
    status: document.status,
    parseProgress: document.parseProgress,
    engineDocumentId: document.engineDocumentId,
    ...(document.error !== '' ? { error: document.error } : {}),
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString()
  };
}

export function registerKnowledgeRoutes(
  app: FastifyInstance,
  options: KnowledgeRouteOptions
): void {
  const { service, resolveActor } = options;

  // Multipart uploads parse to a raw buffer; the handler runs the buffer
  // through the platform Response/FormData parser (Node built-in undici).
  // Guarded like gateway-native's registration: Fastify content-type parsers
  // are app-global, and the native media routes may have registered this
  // parser already (with a larger body limit but the same buffer semantics).
  if (!app.hasContentTypeParser('multipart/form-data'))
    app.addContentTypeParser(
      'multipart/form-data',
      { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
      (_request, body, done) => done(null, body)
    );

  const actorOf = async (request: FastifyRequest): Promise<KnowledgeActor> => {
    const actor = await resolveActor(request);
    if (actor.tenantId.trim() === '') {
      throw new TransportError('tenant_context_required', 'Tenant context is required.');
    }
    return actor;
  };

  const requireService = (): KnowledgeService => {
    if (service === null) {
      throw new TransportError('knowledge_unavailable', 'Knowledge service is unavailable.');
    }
    return service;
  };

  const onQuery = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const limit = parseLimit((request.query as { limit?: string }).limit);
      const raw = ((request.query as { scope?: string }).scope ?? 'tenant').trim();
      const scope = raw === 'self' ? 'self' : 'tenant';
      const actors = options.resourceActors?.(request) ?? [actor];
      const pages = await Promise.all(
        actors
          .filter((subject) => subject.tenantId)
          .map((subject) => requireService().list({ ...subject, permissions: [] }, scope, limit))
      );
      const items = pages
        .flat()
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id));
      return reply.send({
        data: items.slice(0, limit > 0 ? Math.min(limit, 200) : 50).map(toBaseWire)
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onGet = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      return reply.send(toBaseWire(await requireService().get(actor, id)));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const body = (request.body ?? {}) as {
        name?: string;
        description?: string;
        kind?: string;
        visibility?: string;
        config?: Record<string, unknown>;
        engineConfig?: Record<string, unknown>;
      };
      const base = await requireService().create(actor, {
        name: typeof body.name === 'string' ? body.name : '',
        description: typeof body.description === 'string' ? body.description : '',
        kind: typeof body.kind === 'string' ? body.kind : '',
        visibility: typeof body.visibility === 'string' ? body.visibility : '',
        ownerUserId: '',
        config: body.config ?? {},
        engineConfig: body.engineConfig ?? {}
      });
      return reply.code(201).send(toBaseWire(base));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onUpdate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      const body = (request.body ?? {}) as {
        name?: string;
        description?: string;
        kind?: string;
        config?: Record<string, unknown>;
        engineConfig?: Record<string, unknown>;
        enabled?: boolean;
      };
      const base = await requireService().update(actor, id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.config !== undefined ? { config: body.config } : {}),
        ...(body.engineConfig !== undefined ? { engineConfig: body.engineConfig } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {})
      });
      return reply.send(toBaseWire(base));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onRemove = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      await requireService().delete(actor, id);
      return reply.code(204).send();
    } catch (error) {
      return sendError(error, request, reply);
    }
  };
  // ---- documents ----

  const onDocumentsQuery = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const query = request.query as { knowledgeBaseId?: string; limit?: string };
      const limit = parseLimit(query.limit);
      const items = await requireService().listDocuments(actor, query.knowledgeBaseId ?? '', limit);
      return reply.send({ data: items.map(toDocumentWire) });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onDocumentsGet = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      return reply.send(toDocumentWire(await requireService().getDocument(actor, id)));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onDocumentsCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const raw = request.body;
      if (!Buffer.isBuffer(raw)) {
        throw new TransportError('upload_file_required', 'A file is required.');
      }
      const contentType = String(request.headers['content-type'] ?? '');
      let form: FormData;
      try {
        form = await new Response(new Uint8Array(raw), {
          headers: { 'content-type': contentType }
        }).formData();
      } catch {
        throw new TransportError('upload_too_large', 'Upload exceeds the maximum size.');
      }
      const knowledgeBaseId = String(form.get('knowledgeBaseId') ?? '').trim();
      let name = String(form.get('name') ?? '').trim();
      const file = form.get('file');
      if (!(file instanceof File)) {
        throw new TransportError('upload_file_required', 'A file is required.');
      }
      if (name === '') name = file.name;
      if (name === '') {
        throw new TransportError('upload_name_required', 'A document name is required.');
      }
      if (!allowedMIMEType(file.type)) {
        throw new TransportError('upload_type_unsupported', 'The file type is not supported.');
      }
      const data = Buffer.from(await file.arrayBuffer());
      const document = await requireService().createDocument(actor, knowledgeBaseId, {
        knowledgeBaseId,
        name,
        mimeType: file.type,
        sizeBytes: data.length,
        // Legacy transport never computed a checksum; the column keeps the
        // legacy empty value until the pipeline starts filling it.
        checksum: '',
        uploaderUserId: actor.userId,
        data
      });
      return reply.code(201).send(toDocumentWire(document));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onDocumentsRefresh = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      return reply.send(toDocumentWire(await requireService().syncDocumentProgress(actor, id)));
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onDocumentsDelete = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const id = (request.query as { id?: string }).id ?? '';
      await requireService().deleteDocument(actor, id);
      return reply.code(204).send();
    } catch (error) {
      return sendError(error, request, reply);
    }
  };
  // ---- chunks ----

  const onChunksQuery = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const query = request.query as {
        knowledgeBaseId?: string;
        documentId?: string;
        limit?: string;
      };
      const limit = parseLimit(query.limit);
      const chunks = await requireService().listChunks(
        actor,
        query.knowledgeBaseId ?? '',
        query.documentId ?? '',
        limit
      );
      return reply.send({
        data: chunks.map((chunk) => ({ id: chunk.id, content: chunk.content }))
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onChunksCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const query = request.query as { knowledgeBaseId?: string; documentId?: string };
      const body = (request.body ?? {}) as { content?: string };
      const chunk = await requireService().addChunk(
        actor,
        query.knowledgeBaseId ?? '',
        query.documentId ?? '',
        { content: typeof body.content === 'string' ? body.content : '' }
      );
      return reply.code(201).send({ id: chunk.id, content: chunk.content });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onChunksUpdate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const query = request.query as {
        knowledgeBaseId?: string;
        documentId?: string;
        chunkId?: string;
      };
      const body = (request.body ?? {}) as { content?: string };
      const chunk = await requireService().updateChunk(
        actor,
        query.knowledgeBaseId ?? '',
        query.documentId ?? '',
        query.chunkId ?? '',
        { content: typeof body.content === 'string' ? body.content : '' }
      );
      return reply.send({ id: chunk.id, content: chunk.content });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onChunksDelete = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const query = request.query as {
        knowledgeBaseId?: string;
        documentId?: string;
        chunkId?: string;
      };
      await requireService().deleteChunk(
        actor,
        query.knowledgeBaseId ?? '',
        query.documentId ?? '',
        query.chunkId ?? ''
      );
      return reply.code(204).send();
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  // ---- retrieval & usage ----

  const onRetrievalQuery = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const knowledgeBaseId = (request.query as { knowledgeBaseId?: string }).knowledgeBaseId ?? '';
      const body = (request.body ?? {}) as {
        query?: string;
        topK?: number;
        filter?: Record<string, unknown>;
      };
      const results = await requireService().retrieve(actor, knowledgeBaseId, {
        query: typeof body.query === 'string' ? body.query : '',
        topK: typeof body.topK === 'number' ? body.topK : 0,
        filter: body.filter ?? {}
      });
      return reply.send({
        data: results.map((result) => ({
          text: result.text,
          score: result.score,
          sourceRef: result.sourceRef,
          metadata: result.metadata
        }))
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  const onWorkflowUsage = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await actorOf(request);
      const knowledgeBaseId = (request.query as { knowledgeBaseId?: string }).knowledgeBaseId ?? '';
      const usages = await requireService().listWorkflowUsage(actor, knowledgeBaseId);
      return reply.send({
        data: usages.map((usage) => ({
          workflowId: usage.workflowId,
          name: usage.name,
          version: usage.version,
          source: usage.source
        }))
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  };

  // Unified /api/v1 surface: scope comes from the query parameter (and the
  // authenticated actor's authorization), never from a path prefix.
  app.post('/api/v1/knowledge/query', onQuery);
  app.post('/api/v1/knowledge/get', onGet);
  app.post('/api/v1/knowledge', { bodyLimit: MAX_REQUEST_BYTES }, onCreate);
  app.post('/api/v1/knowledge/update', { bodyLimit: MAX_REQUEST_BYTES }, onUpdate);
  app.post('/api/v1/knowledge/delete', onRemove);
  app.post('/api/v1/knowledge/documents/query', onDocumentsQuery);
  app.post('/api/v1/knowledge/documents/get', onDocumentsGet);
  app.post('/api/v1/knowledge/documents', onDocumentsCreate);
  app.post('/api/v1/knowledge/documents/refresh', onDocumentsRefresh);
  app.post('/api/v1/knowledge/documents/delete', onDocumentsDelete);
  app.post('/api/v1/knowledge/chunks/query', onChunksQuery);
  app.post('/api/v1/knowledge/chunks', { bodyLimit: MAX_REQUEST_BYTES }, onChunksCreate);
  app.post('/api/v1/knowledge/chunks/update', { bodyLimit: MAX_REQUEST_BYTES }, onChunksUpdate);
  app.post('/api/v1/knowledge/chunks/delete', onChunksDelete);
  app.post('/api/v1/knowledge/retrieval/query', { bodyLimit: MAX_REQUEST_BYTES }, onRetrievalQuery);
  app.post('/api/v1/knowledge/workflow-usage', onWorkflowUsage);

  // Legacy-path compatibility aliases (the imported frontend still calls the
  // self-surface paths): pure path mapping to the same /api/v1 handlers, no
  // separate logic. The list alias pins scope=self via a query override.
  const selfAlias =
    (handler: (request: FastifyRequest, reply: FastifyReply) => unknown) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      request.query = { ...(request.query as object), scope: 'self' };
      return handler(request, reply);
    };
  app.post('/api/self/v1/knowledge/query', selfAlias(onQuery));
  app.post('/api/self/v1/knowledge/get', onGet);
  app.post('/api/self/v1/knowledge', { bodyLimit: MAX_REQUEST_BYTES }, onCreate);
  app.post('/api/self/v1/knowledge/update', { bodyLimit: MAX_REQUEST_BYTES }, onUpdate);
  app.post('/api/self/v1/knowledge/delete', onRemove);
  app.post('/api/self/v1/knowledge/documents/query', onDocumentsQuery);
  app.post('/api/self/v1/knowledge/documents/get', onDocumentsGet);
  app.post('/api/self/v1/knowledge/documents', onDocumentsCreate);
  app.post('/api/self/v1/knowledge/documents/refresh', onDocumentsRefresh);
  app.post('/api/self/v1/knowledge/documents/delete', onDocumentsDelete);
  app.post('/api/self/v1/knowledge/chunks/query', onChunksQuery);
  app.post('/api/self/v1/knowledge/chunks', { bodyLimit: MAX_REQUEST_BYTES }, onChunksCreate);
  app.post(
    '/api/self/v1/knowledge/chunks/update',
    { bodyLimit: MAX_REQUEST_BYTES },
    onChunksUpdate
  );
  app.post('/api/self/v1/knowledge/chunks/delete', onChunksDelete);
  app.post(
    '/api/self/v1/knowledge/retrieval/query',
    { bodyLimit: MAX_REQUEST_BYTES },
    onRetrievalQuery
  );
  app.post('/api/self/v1/knowledge/workflow-usage', onWorkflowUsage);
}
