/**
 * Embedded knowledge engine, a verbatim port of the legacy Go
 * `knowledge/integration/embedded/engine.go`: a durable database-backed
 * engine for installations that do not operate a separate retrieval service.
 * Documents index synchronously on upload; retrieval is a bounded table scan
 * scored by a Han-aware lexical matcher.
 */
import type { StorageEngine } from '@keeco/storage';
import { KnowledgeError } from './types.js';
import { newKnowledgeId } from './memory.js';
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

const MAXIMUM_INDEXED_RUNES = 1_600;
const RETRIEVAL_SCAN_LIMIT = 2_000;

export class EmbeddedKnowledgeEngine implements KnowledgeEngineAdapter {
  readonly type = 'embedded';

  constructor(private readonly engine: StorageEngine) {}

  async createDataset(spec: KnowledgeDatasetSpec): Promise<KnowledgeEngineDatasetRef> {
    const id = newKnowledgeId();
    const now = await this.engine.now();
    await this.engine.query(
      'INSERT INTO embedded_knowledge_datasets(id,name,description,config,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [id, spec.name, spec.description, JSON.stringify(spec.engineConfig), now, now]
    );
    return { id };
  }

  async updateDataset(ref: KnowledgeEngineDatasetRef, spec: KnowledgeDatasetSpec): Promise<void> {
    const result = await this.engine.query(
      'UPDATE embedded_knowledge_datasets SET name=?,description=?,config=?,updated_at=? WHERE id=?',
      [
        spec.name,
        spec.description,
        JSON.stringify(spec.engineConfig),
        await this.engine.now(),
        ref.id
      ]
    );
    affected(result.changes);
  }

  async deleteDataset(ref: KnowledgeEngineDatasetRef): Promise<void> {
    // No FK cascade (platform rule): remove dependents explicitly.
    await this.engine.query('DELETE FROM embedded_knowledge_chunks WHERE dataset_id=?', [ref.id]);
    await this.engine.query('DELETE FROM embedded_knowledge_documents WHERE dataset_id=?', [
      ref.id
    ]);
    await this.engine.query('DELETE FROM embedded_knowledge_datasets WHERE id=?', [ref.id]);
  }

  async uploadDocument(
    ref: KnowledgeEngineDatasetRef,
    content: KnowledgeDocumentContent
  ): Promise<KnowledgeEngineDocumentRef> {
    const id = newKnowledgeId();
    const now = await this.engine.now();
    await this.engine.query(
      `INSERT INTO embedded_knowledge_documents(id,dataset_id,name,mime_type,source_content,status,created_at,updated_at)
       VALUES(?,?,?,?,?,'uploaded',?,?)`,
      [id, ref.id, content.name, content.mimeType, content.data, now, now]
    );
    try {
      await this.indexDocument(ref.id, id, content.data);
    } catch (error) {
      await this.engine.query(
        `UPDATE embedded_knowledge_documents SET status='failed',error=?,updated_at=? WHERE id=?`,
        [error instanceof Error ? error.message : String(error), await this.engine.now(), id]
      );
      throw error;
    }
    return { id };
  }

  async parseDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<void> {
    const result = await this.engine.query(
      'SELECT source_content FROM embedded_knowledge_documents WHERE id=? AND dataset_id=?',
      [doc.id, ref.id]
    );
    const row = result.rows[0];
    if (!row) {
      throw new KnowledgeError('resource_not_found', 'Resource not found.');
    }
    await this.indexDocument(ref.id, doc.id, Buffer.from(row['source_content'] as Uint8Array));
  }

  async replaceDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    content: KnowledgeDocumentContent
  ): Promise<void> {
    const result = await this.engine.query(
      `UPDATE embedded_knowledge_documents
       SET name=?,mime_type=?,source_content=?,status='uploaded',error='',updated_at=?
       WHERE id=? AND dataset_id=?`,
      [content.name, content.mimeType, content.data, await this.engine.now(), doc.id, ref.id]
    );
    affected(result.changes);
    await this.indexDocument(ref.id, doc.id, content.data);
  }

  async deleteDocument(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<void> {
    await this.engine.query(
      'DELETE FROM embedded_knowledge_chunks WHERE dataset_id=? AND document_id=?',
      [ref.id, doc.id]
    );
    await this.engine.query(
      'DELETE FROM embedded_knowledge_documents WHERE id=? AND dataset_id=?',
      [doc.id, ref.id]
    );
  }

  async getDocumentStatus(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef
  ): Promise<KnowledgeEngineDocumentStatus> {
    const result = await this.engine.query(
      'SELECT status,error FROM embedded_knowledge_documents WHERE id=? AND dataset_id=?',
      [doc.id, ref.id]
    );
    const row = result.rows[0];
    if (!row) {
      throw new KnowledgeError('resource_not_found', 'Resource not found.');
    }
    const status = String(row['status']);
    return {
      status,
      progress: status === 'indexed' ? 100 : 0,
      engineDocumentId: doc.id,
      error: String(row['error'])
    };
  }

  async listChunks(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    limit: number
  ): Promise<KnowledgeEngineChunk[]> {
    const effective = limit > 0 ? limit : 100;
    const result = await this.engine.query(
      `SELECT id,content FROM embedded_knowledge_chunks
       WHERE dataset_id=? AND document_id=? ORDER BY ordinal,id LIMIT ?`,
      [ref.id, doc.id, effective]
    );
    return result.rows.map((row) => ({ id: String(row['id']), content: String(row['content']) }));
  }

  async addChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const id = newKnowledgeId();
    const value = content.content.trim();
    const now = await this.engine.now();
    await this.engine.query(
      `INSERT INTO embedded_knowledge_chunks(id,dataset_id,document_id,ordinal,content,created_at,updated_at)
       SELECT ?,?,?,COALESCE(MAX(ordinal)+1,0),?,?,? FROM embedded_knowledge_chunks
       WHERE dataset_id=? AND document_id=?`,
      [id, ref.id, doc.id, value, now, now, ref.id, doc.id]
    );
    return { id, content: value };
  }

  async updateChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef,
    content: KnowledgeChunkContent
  ): Promise<KnowledgeEngineChunk> {
    const value = content.content.trim();
    const result = await this.engine.query(
      `UPDATE embedded_knowledge_chunks SET content=?,updated_at=?
       WHERE id=? AND dataset_id=? AND document_id=?`,
      [value, await this.engine.now(), chunk.id, ref.id, doc.id]
    );
    affected(result.changes);
    return { id: chunk.id, content: value };
  }

  async deleteChunk(
    ref: KnowledgeEngineDatasetRef,
    doc: KnowledgeEngineDocumentRef,
    chunk: KnowledgeChunkRef
  ): Promise<void> {
    const result = await this.engine.query(
      'DELETE FROM embedded_knowledge_chunks WHERE id=? AND dataset_id=? AND document_id=?',
      [chunk.id, ref.id, doc.id]
    );
    affected(result.changes);
  }

  async retrieve(
    ref: KnowledgeEngineDatasetRef,
    query: KnowledgeRetrievalQuery
  ): Promise<KnowledgeRetrievalHit[]> {
    const result = await this.engine.query(
      `SELECT chunk.document_id,document.name,chunk.content
       FROM embedded_knowledge_chunks chunk
       JOIN embedded_knowledge_documents document
         ON document.id=chunk.document_id AND document.status='indexed'
       WHERE chunk.dataset_id=?
       ORDER BY chunk.document_id,chunk.ordinal LIMIT ?`,
      [ref.id, RETRIEVAL_SCAN_LIMIT]
    );
    const candidates: { documentId: string; name: string; content: string; score: number }[] = [];
    for (const row of result.rows) {
      const content = String(row['content']);
      const score = lexicalScore(query.query, content);
      if (score > 0) {
        candidates.push({
          documentId: String(row['document_id']),
          name: String(row['name']),
          content,
          score
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const limit =
      query.topK <= 0 || query.topK > candidates.length ? candidates.length : query.topK;
    return candidates.slice(0, limit).map((candidate) => ({
      engineDocumentId: candidate.documentId,
      text: candidate.content,
      score: candidate.score,
      sourceRef: candidate.name,
      metadata: { engine: 'embedded', documentName: candidate.name }
    }));
  }

  /** Re-split and replace the document's chunks, then mark the document indexed. */
  private async indexDocument(datasetId: string, documentId: string, data: Buffer): Promise<void> {
    const chunks = splitContent(data.toString('utf8'));
    if (chunks.length === 0) {
      throw new Error('embedded knowledge: document contains no indexable text');
    }
    const now = await this.engine.now();
    await this.engine.transaction([
      {
        sql: 'DELETE FROM embedded_knowledge_chunks WHERE document_id=? AND dataset_id=?',
        params: [documentId, datasetId]
      },
      ...chunks.map((content, ordinal) => ({
        sql: 'INSERT INTO embedded_knowledge_chunks(id,dataset_id,document_id,ordinal,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        params: [newKnowledgeId(), datasetId, documentId, ordinal, content, now, now]
      })),
      {
        sql: `UPDATE embedded_knowledge_documents SET status='indexed',error='',updated_at=?
       WHERE id=? AND dataset_id=?`,
        params: [now, documentId, datasetId]
      }
    ]);
  }
}

/** Legacy splitContent: CRLF normalised, blank-line paragraphs, each
 * paragraph hard-split at 1600 code points, whitespace-only fragments dropped. */
export function splitContent(value: string): string[] {
  const normalized = value.replaceAll('\r\n', '\n');
  const paragraphs = normalized.split('\n\n');
  const result: string[] = [];
  for (const paragraph of paragraphs) {
    let runes = [...paragraph.trim()];
    while (runes.length > 0) {
      const end = Math.min(runes.length, MAXIMUM_INDEXED_RUNES);
      const chunk = runes.slice(0, end).join('').trim();
      if (chunk !== '') {
        result.push(chunk);
      }
      runes = runes.slice(end);
    }
  }
  return result;
}

/** Legacy lexicalScore: fraction of query terms present in the content. */
export function lexicalScore(query: string, content: string): number {
  const queryTerms = lexicalTerms(query);
  if (queryTerms.size === 0) {
    return 0;
  }
  const contentTerms = lexicalTerms(content);
  let matches = 0;
  for (const term of queryTerms) {
    if (contentTerms.has(term)) {
      matches += 1;
    }
  }
  return matches / queryTerms.size;
}

const HAN = /\p{Script=Han}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Legacy lexicalTerms: lowercase Han single characters plus adjacent Han
 * bigrams, and alphanumeric words longer than one character. */
export function lexicalTerms(value: string): Set<string> {
  const runes = [...value.toLowerCase()];
  const terms = new Set<string>();
  let word = '';
  const flush = (): void => {
    if (word.length > 1) {
      terms.add(word);
    }
    word = '';
  };
  for (const [index, current] of runes.entries()) {
    if (HAN.test(current)) {
      flush();
      terms.add(current);
      const next = runes[index + 1];
      if (next !== undefined && HAN.test(next)) {
        terms.add(current + next);
      }
      continue;
    }
    if (LETTER_OR_DIGIT.test(current)) {
      word += current;
    } else {
      flush();
    }
  }
  flush();
  return terms;
}

/** Legacy affected(): zero rows maps to the not-found error. */
function affected(rowCount: number): void {
  if (!rowCount) {
    throw new KnowledgeError('resource_not_found', 'Resource not found.');
  }
}
