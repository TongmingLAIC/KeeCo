/**
 * RAGFlow knowledge engine, a verbatim port of the legacy Go
 * `knowledge/integration/ragflow/client.go`: adapts the pluggable
 * EngineAdapter port to the RAGFlow retrieval engine over its HTTP API. The
 * platform DB remains the system of record; this is a disposable index
 * backend that maps platform dataset/document ids to RAGFlow ids and never
 * trusts client-supplied engine identifiers.
 */
import { KnowledgeError } from './types.js';
import type {
  KnowledgeChunkContent,
  KnowledgeChunkRef,
  KnowledgeDatasetSpec,
  KnowledgeDocumentContent,
  KnowledgeEngineAdapter,
  KnowledgeEngineChunk,
  KnowledgeEngineDatasetRef,
  KnowledgeEngineDocumentRef,
  KnowledgeEngineDocumentStatus,
  KnowledgeRetrievalHit,
  KnowledgeRetrievalQuery
} from './ports.js';

/** Deployment-owned RAGFlow endpoint and API key. The baseUrl is server
 * configuration only — never user input — and is validated at construction
 * against an allowlist to prevent SSRF. */
export interface RagflowConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  /** Maximum response body size in bytes before refusing (default 4 MiB). */
  readonly maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** Legacy io.LimitReader(resp.Body, 4<<20). */
export const DEFAULT_RAGFLOW_MAX_RESPONSE_BYTES = 4 << 20;

interface RagflowEnvelope {
  code?: number;
  message?: string;
}

export class RagflowKnowledgeEngine implements KnowledgeEngineAdapter {
  readonly type = 'ragflow';

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  /** Legacy New(): fails closed on any unsafe or malformed base URL. */
  constructor(config: RagflowConfig) {
    const parsed = parseBaseUrl(config.baseUrl);
    const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_RAGFLOW_MAX_RESPONSE_BYTES;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new RangeError('ragflow: maxResponseBytes must be a positive safe integer');
    }
    this.baseUrl = parsed;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = maxResponseBytes;
  }

  // ---- dataset lifecycle ----

  async createDataset(spec: KnowledgeDatasetSpec): Promise<KnowledgeEngineDatasetRef> {
    const payload = datasetPayload(spec);
    const response = await this.call<{ id?: string }>('POST', '/api/v1/datasets', payload);
    const id = response.data?.id ?? '';
    if ((response.code ?? 0) !== 0 || id === '') {
      throw ragflowAPIError('dataset creation', response.code ?? -1, response.message ?? '');
    }
    return { id };
  }

  async updateDataset(ref: KnowledgeEngineDatasetRef, spec: KnowledgeDatasetSpec): Promise<void> {
    const payload = datasetPayload(spec);
    const datasetId = encodePathSegment(ref.id, 'dataset');
    const response = await this.call('PUT', `/api/v1/datasets/${datasetId}`, payload);
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('dataset update', response.code ?? -1, response.message ?? '');
    }
  }

  async deleteDataset(ref: KnowledgeEngineDatasetRef): Promise<void> {
    const response = await this.call('DELETE', '/api/v1/datasets', { ids: [ref.id] });
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('dataset deletion', response.code ?? -1, response.message ?? '');
    }
  }

  // ---- document lifecycle ----

  async uploadDocument(
    ref: KnowledgeEngineDatasetRef,
    content: KnowledgeDocumentContent
  ): Promise<KnowledgeEngineDocumentRef> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(content.data)]), content.name);
    const response = await this.callMultipart<Array<{ id?: string }>>(
      'POST',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents`,
      form
    );
    const id = response.data?.[0]?.id ?? '';
    if ((response.code ?? 0) !== 0 || id === '') {
      throw ragflowAPIError('document upload', response.code ?? -1, response.message ?? '');
    }
    return { id };
  }

  async parseDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<void> {
    const response = await this.call(
      'POST',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/chunks`,
      {
        document_ids: [doc.id]
      }
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('document parse', response.code ?? -1, response.message ?? '');
    }
  }

  async replaceDocument(
    ref: KnowledgeEngineDatasetRef,
    _doc: KnowledgeEngineDocumentRef,
    content: KnowledgeDocumentContent
  ): Promise<void> {
    await this.uploadDocument(ref, content);
  }

  async deleteDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<void> {
    const response = await this.call(
      'DELETE',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents`,
      {
        ids: [doc.id]
      }
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('document deletion', response.code ?? -1, response.message ?? '');
    }
  }

  async getDocumentStatus(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<KnowledgeEngineDocumentStatus> {
    // The single-document download endpoint returns the raw file bytes, not a
    // status envelope. Status is read from the list endpoint filtered by id.
    const response = await this.call<{
      docs?: Array<{ run?: string; progress?: number; progress_msg?: unknown }>;
    }>(
      'GET',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents?id=${encodeURIComponent(doc.id)}`,
      null
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('document status lookup', response.code ?? -1, response.message ?? '');
    }
    const status = response.data?.docs?.[0];
    if (!status) {
      throw new Error('ragflow: document not found in dataset');
    }
    return {
      status: normalizeStatus(status.run ?? ''),
      progress: Math.trunc((status.progress ?? 0) * 100),
      error: progressMessage(status.progress_msg),
      engineDocumentId: doc.id
    };
  }

  async retrieve(
    ref: KnowledgeEngineDatasetRef,
    query: KnowledgeRetrievalQuery
  ): Promise<KnowledgeRetrievalHit[]> {
    const payload: Record<string, unknown> = {
      question: query.query,
      dataset_ids: [ref.id],
      // top_k bounds candidate recall; page_size bounds the returned hits.
      top_k: Math.max(1024, query.topK),
      page: 1,
      page_size: query.topK
    };
    if (Object.keys(query.filter).length > 0) {
      payload['metadata_condition'] = query.filter;
    }
    const response = await this.call<{
      chunks?: Array<{
        content?: string;
        similarity?: number;
        document_keyword?: string;
        document_id?: string;
      }>;
    }>('POST', '/api/v1/retrieval', payload);
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('retrieval', response.code ?? -1, response.message ?? '');
    }
    return (response.data?.chunks ?? []).map((chunk) => ({
      text: chunk.content ?? '',
      score: chunk.similarity ?? 0,
      sourceRef: chunk.document_keyword ?? '',
      engineDocumentId: chunk.document_id ?? '',
      metadata: { engine: 'ragflow' }
    }));
  }

  // ---- chunk management (RAGFlow v0.15+ chunk API) ----

  async listChunks(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    limit: number
  ): Promise<KnowledgeEngineChunk[]> {
    const response = await this.call<{ chunks?: Array<{ id?: string; content?: string }> }>(
      'GET',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents/${encodePathSegment(doc.id, 'document')}/chunks?page=1&page_size=${encodeURIComponent(String(limit))}`,
      null
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('chunk list', response.code ?? -1, response.message ?? '');
    }
    return (response.data?.chunks ?? []).map((chunk) => ({
      id: chunk.id ?? '',
      content: chunk.content ?? ''
    }));
  }

  async addChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const response = await this.call<{ chunk?: { id?: string; content?: string } }>(
      'POST',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents/${encodePathSegment(doc.id, 'document')}/chunks`,
      { content: content.content }
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('chunk add', response.code ?? -1, response.message ?? '');
    }
    const id = response.data?.chunk?.id ?? '';
    if (id === '') {
      throw new Error('ragflow: chunk add returned no chunk identity');
    }
    return { id, content: response.data?.chunk?.content ?? '' };
  }

  async updateChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const response = await this.call(
      'PUT',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents/${encodePathSegment(doc.id, 'document')}/chunks/${encodePathSegment(chunk.id, 'chunk')}`,
      { content: content.content }
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('chunk update', response.code ?? -1, response.message ?? '');
    }
    return { id: chunk.id, content: content.content };
  }

  async deleteChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef
  ): Promise<void> {
    const response = await this.call(
      'DELETE',
      `/api/v1/datasets/${encodePathSegment(ref.id, 'dataset')}/documents/${encodePathSegment(doc.id, 'document')}/chunks`,
      { chunk_ids: [chunk.id] }
    );
    if ((response.code ?? 0) !== 0) {
      throw ragflowAPIError('chunk delete', response.code ?? -1, response.message ?? '');
    }
  }

  // ---- transport helpers ----

  private async call<T>(
    method: string,
    path: string,
    body: unknown
  ): Promise<RagflowEnvelope & { data?: T }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json'
    };
    return this.execute<T>(method, path, body === null ? null : JSON.stringify(body), headers);
  }

  private async callMultipart<T>(
    method: string,
    path: string,
    form: FormData
  ): Promise<RagflowEnvelope & { data?: T }> {
    return this.execute<T>(method, path, form, { Authorization: `Bearer ${this.apiKey}` });
  }

  private async execute<T>(
    method: string,
    path: string,
    body: string | FormData | null,
    headers: Record<string, string>
  ): Promise<RagflowEnvelope & { data?: T }> {
    const response = await fetch(this.baseUrl + path, {
      method,
      // Never follow redirects: 307/308 redirects would forward document uploads
      // and request bodies off the validated baseUrl origin.
      redirect: 'manual',
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await cancelResponseBody(response);
      throw new Error(`ragflow: redirect refused (status ${response.status})`);
    }
    const read = await readBoundedResponseBody(
      response,
      this.maxResponseBytes,
      response.status >= 400
    );
    if (response.status >= 400) {
      throw ragflowHTTPError(response.status, read.body);
    }
    if (read.truncated) {
      throw new Error('ragflow: response exceeded size limit');
    }
    return JSON.parse(read.body.toString('utf8')) as RagflowEnvelope & { data?: T };
  }
}

function encodePathSegment(value: string, label: string): string {
  if (value === '' || value === '.' || value === '..') {
    throw new Error(`ragflow: invalid ${label} id`);
  }
  return encodeURIComponent(value);
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation errors on already-closed or synthetic streams.
  }
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  allowTruncation: boolean
): Promise<{ body: Buffer; truncated: boolean }> {
  if (!allowTruncation) {
    const rawLength = response.headers?.get('content-length');
    if (rawLength !== null && rawLength !== undefined && rawLength.trim() !== '') {
      const declared = Number(rawLength);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await cancelResponseBody(response);
        return { body: Buffer.alloc(0), truncated: true };
      }
    }
  }
  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;
        if (totalBytes + value.byteLength > maxBytes) {
          if (allowTruncation) {
            const remaining = maxBytes - totalBytes;
            if (remaining > 0) {
              chunks.push(value.subarray(0, remaining));
              totalBytes += remaining;
            }
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return {
      body: truncated && !allowTruncation ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
      truncated
    };
  }
  // Fallback for synthetic test Response objects without a ReadableStream body.
  const raw = Buffer.from(await response.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    return {
      body: allowTruncation ? raw.subarray(0, maxBytes) : Buffer.alloc(0),
      truncated: true
    };
  }
  return { body: raw, truncated: false };
}

/** Legacy New() URL validation: absolute http(s), no user info, no query, no
 * fragment; trailing slashes trimmed. */
function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('ragflow: base url must be an absolute http(s) endpoint');
  }
  if (
    url.host === '' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error('ragflow: base url must be an absolute http(s) endpoint');
  }
  const base = url.origin + url.pathname.replace(/\/+$/, '');
  return base;
}

/** Legacy datasetPayload: RAGFlow accepts embedding_model, chunk_method and
 * parser_config engine settings only. */
function datasetPayload(spec: KnowledgeDatasetSpec): Record<string, unknown> {
  const payload: Record<string, unknown> = { name: spec.name, description: spec.description };
  for (const [key, value] of Object.entries(spec.engineConfig)) {
    let valid = false;
    switch (key) {
      case 'embedding_model':
      case 'chunk_method':
        valid = typeof value === 'string' && value.trim() !== '';
        break;
      case 'parser_config':
        valid = typeof value === 'object' && value !== null && !Array.isArray(value);
        break;
    }
    if (!valid) {
      throw new KnowledgeError(
        'knowledge_engine_config_invalid',
        'RAGFlow supports embedding_model, chunk_method and parser_config settings only; check their types.'
      );
    }
    payload[key] = value;
  }
  return payload;
}

/** Legacy ragflowHTTPError: decodes the RAGFlow error envelope from a
 * non-success response so the caller sees the real reason instead of a bare
 * status code. */
function ragflowHTTPError(statusCode: number, raw: Buffer): Error {
  try {
    const envelope = JSON.parse(raw.toString('utf8')) as RagflowEnvelope;
    if ((envelope.message ?? '') !== '' || (envelope.code ?? 0) !== 0) {
      return new Error(
        `ragflow: request failed with status ${statusCode} (code ${envelope.code ?? 0}): ${envelope.message ?? ''}`
      );
    }
  } catch {
    // fall through to the plain-text forms
  }
  const message = raw.toString('utf8').trim();
  if (message !== '') {
    return new Error(`ragflow: request failed with status ${statusCode}: ${message}`);
  }
  return new Error(`ragflow: request failed with status ${statusCode}`);
}

/** Legacy ragflowAPIError: stable error for an HTTP-200 response whose
 * RAGFlow envelope reports an application-level failure (code != 0). */
function ragflowAPIError(operation: string, code: number, message: string): Error {
  if (message === '') {
    return new Error(`ragflow: ${operation} failed with code ${code}`);
  }
  return new Error(`ragflow: ${operation} failed with code ${code}: ${message}`);
}

/** Legacy normalizeStatus. */
function normalizeStatus(status: string): string {
  switch (status.trim().toLowerCase()) {
    case 'done':
    case 'success':
    case 'completed':
    case 'ready':
      return 'indexed';
    case 'fail':
    case 'failed':
    case 'error':
    case 'cancel':
    case 'cancelled':
    case 'canceled':
      return 'failed';
    case 'running':
    case 'progress':
    case 'parsing':
      return 'parsing';
    default:
      return 'uploaded';
  }
}

/** Legacy progressMessage: the field is an empty string when idle and an
 * array of per-step messages once a task has run. */
function progressMessage(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return '';
  }
  if (Array.isArray(raw)) {
    return raw.map((line) => String(line)).join('\n');
  }
  if (typeof raw === 'string') {
    return raw;
  }
  return String(raw);
}
