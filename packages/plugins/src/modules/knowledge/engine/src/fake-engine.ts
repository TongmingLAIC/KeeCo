/**
 * Fake knowledge engine, a verbatim port of the legacy Go
 * `knowledge/integration/fake/engine.go`: a deterministic in-memory
 * EngineAdapter for tests and for deployments that run without an external
 * retrieval engine. Retrieval returns a single synthetic chunk whose text
 * contains the query, so callers can assert round-trip behavior without a
 * real index.
 */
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

interface FakeDocument {
  readonly ref: KnowledgeEngineDocumentRef;
  readonly name: string;
  readonly content: string;
  status: string;
}

interface FakeChunk {
  readonly id: string;
  content: string;
}

export class FakeKnowledgeEngine implements KnowledgeEngineAdapter {
  readonly type = 'fake';

  private readonly datasets = new Map<string, KnowledgeDatasetSpec>();
  private readonly documents = new Map<string, FakeDocument[]>();
  private readonly chunks = new Map<string, FakeChunk[]>();
  private nextDocId = 1;
  private nextChunk = 1;

  async createDataset(spec: KnowledgeDatasetSpec): Promise<KnowledgeEngineDatasetRef> {
    const id = `fake-ds-${this.datasets.size + 1}`;
    this.datasets.set(id, spec);
    return { id };
  }

  async updateDataset(ref: KnowledgeEngineDatasetRef, spec: KnowledgeDatasetSpec): Promise<void> {
    if (!this.datasets.has(ref.id)) {
      throw new Error(`模拟引擎：未找到数据集 ${ref.id}。`);
    }
    this.datasets.set(ref.id, spec);
  }

  async deleteDataset(ref: KnowledgeEngineDatasetRef): Promise<void> {
    this.datasets.delete(ref.id);
    this.documents.delete(ref.id);
  }

  async uploadDocument(
    ref: KnowledgeEngineDatasetRef,
    content: KnowledgeDocumentContent
  ): Promise<KnowledgeEngineDocumentRef> {
    this.ensureDataset(ref.id);
    const id = `fake-doc-${this.nextDocId}`;
    this.nextDocId += 1;
    const documents = this.documents.get(ref.id) ?? [];
    documents.push({
      ref: { id },
      name: content.name,
      content: content.data.toString('utf8'),
      status: 'uploaded'
    });
    this.documents.set(ref.id, documents);
    return { id };
  }

  async parseDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<void> {
    for (const document of this.documents.get(ref.id) ?? []) {
      if (document.ref.id === doc.id) {
        document.status = 'indexed';
      }
    }
  }

  /** ensureDataset re-provisions a dataset id the platform record references
   * but this in-memory engine no longer holds. The fake engine is a
   * disposable index: a persisted engine_dataset_id can outlive this process
   * (a restart, an engine swap), so ingestion self-heals by recreating the
   * dataset in place rather than failing with "dataset not found". */
  private ensureDataset(id: string): void {
    if (!this.datasets.has(id)) {
      this.datasets.set(id, { name: id, description: '', engineConfig: {} });
    }
  }

  async replaceDocument(): Promise<void> {}

  async deleteDocument(): Promise<void> {}

  async getDocumentStatus(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<KnowledgeEngineDocumentStatus> {
    for (const document of this.documents.get(ref.id) ?? []) {
      if (document.ref.id === doc.id) {
        return {
          status: document.status,
          progress: document.status === 'indexed' ? 100 : 0,
          engineDocumentId: doc.id,
          error: ''
        };
      }
    }
    return { status: 'uploaded', progress: 0, engineDocumentId: doc.id, error: '' };
  }

  async retrieve(
    _ref: KnowledgeEngineDatasetRef,
    query: KnowledgeRetrievalQuery
  ): Promise<KnowledgeRetrievalHit[]> {
    if (query.query.trim() === '') {
      return [];
    }
    return [
      {
        text: `synthetic chunk for ${JSON.stringify(query.query)}`,
        score: 0.99,
        sourceRef: 'fake-doc-1',
        engineDocumentId: 'fake-doc-1',
        metadata: { engine: 'fake' }
      }
    ];
  }

  private chunkKey(ref: KnowledgeEngineDatasetRef, doc: KnowledgeEngineDocumentRef): string {
    return `${ref.id}/${doc.id}`;
  }

  async listChunks(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    limit: number
  ): Promise<KnowledgeEngineChunk[]> {
    let source = this.chunks.get(this.chunkKey(ref, doc)) ?? [];
    if (limit > 0 && source.length > limit) {
      source = source.slice(0, limit);
    }
    return source.map((chunk) => ({ id: chunk.id, content: chunk.content }));
  }

  async addChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const key = this.chunkKey(ref, doc);
    const id = `chunk-${this.nextChunk}`;
    this.nextChunk += 1;
    const chunks = this.chunks.get(key) ?? [];
    chunks.push({ id, content: content.content });
    this.chunks.set(key, chunks);
    return { id, content: content.content };
  }

  async updateChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const chunks = this.chunks.get(this.chunkKey(ref, doc)) ?? [];
    for (const existing of chunks) {
      if (existing.id === chunk.id) {
        existing.content = content.content;
        return { id: chunk.id, content: content.content };
      }
    }
    throw new Error(`模拟引擎：未找到分块 ${JSON.stringify(chunk.id)}。`);
  }

  async deleteChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef
  ): Promise<void> {
    const key = this.chunkKey(ref, doc);
    const chunks = this.chunks.get(key) ?? [];
    const kept = chunks.filter((existing) => existing.id !== chunk.id);
    if (kept.length === chunks.length) {
      throw new Error(`模拟引擎：未找到分块 ${JSON.stringify(chunk.id)}。`);
    }
    this.chunks.set(key, kept);
  }

  /** SortedChunkIDs: stable snapshot of chunk ids under a document for
   * assertions (legacy test helper). */
  sortedChunkIds(ref: KnowledgeEngineDatasetRef, doc: KnowledgeEngineDocumentRef): string[] {
    return (this.chunks.get(this.chunkKey(ref, doc)) ?? []).map((chunk) => chunk.id).sort();
  }

  /** SortedDatasetIDs: stable snapshot of dataset ids for assertions (legacy
   * test helper). */
  sortedDatasetIds(): string[] {
    return [...this.datasets.keys()].sort();
  }
}
