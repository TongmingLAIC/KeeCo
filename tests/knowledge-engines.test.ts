import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  EmbeddedKnowledgeEngine,
  FakeKnowledgeEngine,
  RagflowKnowledgeEngine,
  lexicalScore,
  lexicalTerms,
  splitContent
} from '@keeco/knowledge';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P16 batch 4: engine adapters ported from the legacy Go
 * `knowledge/integration/{embedded,fake,ragflow}`. The embedded engine runs
 * its full contract against PostgreSQL; the fake engine is in-memory; the
 * RAGFlow client is covered with a stubbed fetch (no live deployment in the
 * test environment) for URL validation, request shapes and error mapping.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('embedded engine content splitting (pure)', () => {
  it('normalizes CRLF, splits blank-line paragraphs and drops empty fragments', () => {
    expect(splitContent('a\r\n\r\nb\n\n\n\nc')).toEqual(['a', 'b', 'c']);
    expect(splitContent(' \n\n \n')).toEqual([]);
    expect(splitContent('')).toEqual([]);
  });

  it('hard-splits paragraphs longer than 1600 code points', () => {
    const long = '字'.repeat(1700);
    const chunks = splitContent(long);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(1600);
    expect(chunks[1]).toHaveLength(100);
  });
});

describe('embedded engine lexical scoring (pure)', () => {
  it('extracts Han singles, adjacent bigrams and alphanumeric words', () => {
    const terms = lexicalTerms('知识 knowledge A1 b');
    expect(terms.has('知')).toBe(true);
    expect(terms.has('知识')).toBe(true);
    expect(terms.has('knowledge')).toBe(true);
    expect(terms.has('a1')).toBe(true);
    // single-character words are dropped
    expect(terms.has('b')).toBe(false);
  });

  it('scores the fraction of query terms present in the content', () => {
    expect(lexicalScore('知识 图谱', '这里有知识内容')).toBeCloseTo(0.5);
    expect(lexicalScore('nothing', 'unrelated text')).toBe(0);
    expect(lexicalScore('', 'anything')).toBe(0);
  });
});

describe('fake engine', () => {
  it('answers a deterministic synthetic retrieval chunk', async () => {
    const engine = new FakeKnowledgeEngine();
    const results = await engine.retrieve(
      { id: 'fake-ds-1' },
      { query: 'hello', topK: 5, filter: {} }
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      score: 0.99,
      sourceRef: 'fake-doc-1',
      engineDocumentId: 'fake-doc-1',
      metadata: { engine: 'fake' }
    });
    expect(results[0]!.text).toContain('hello');
    expect(await engine.retrieve({ id: 'x' }, { query: '  ', topK: 5, filter: {} })).toEqual([]);
  });

  it('self-heals datasets the platform references but the engine lost', async () => {
    const engine = new FakeKnowledgeEngine();
    const ref = await engine.uploadDocument(
      { id: 'persisted-ds' },
      { name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('body') }
    );
    expect(ref.id).toBe('fake-doc-1');
    expect(engine.sortedDatasetIds()).toEqual(['persisted-ds']);
    const status = await engine.getDocumentStatus({ id: 'persisted-ds' }, ref);
    expect(status).toMatchObject({ status: 'uploaded', progress: 0, engineDocumentId: ref.id });
    await engine.parseDocument({ id: 'persisted-ds' }, ref);
    expect((await engine.getDocumentStatus({ id: 'persisted-ds' }, ref)).progress).toBe(100);
  });

  it('supports chunk CRUD with stable ids', async () => {
    const engine = new FakeKnowledgeEngine();
    const ref = { id: 'ds' };
    const doc = { id: 'doc' };
    const chunk = await engine.addChunk(ref, doc, { content: 'first' });
    await engine.addChunk(ref, doc, { content: 'second' });
    expect(engine.sortedChunkIds(ref, doc)).toEqual(['chunk-1', 'chunk-2']);
    const updated = await engine.updateChunk(ref, doc, { id: chunk.id }, { content: 'rewritten' });
    expect(updated).toEqual({ id: 'chunk-1', content: 'rewritten' });
    await engine.deleteChunk(ref, doc, { id: chunk.id });
    expect((await engine.listChunks(ref, doc, 10)).map((c) => c.content)).toEqual(['second']);
    await expect(engine.deleteChunk(ref, doc, { id: chunk.id })).rejects.toThrow('not found');
  });
});

describe('ragflow client construction', () => {
  it('rejects unsafe or malformed base URLs (SSRF guard)', () => {
    for (const bad of [
      '',
      'not-a-url',
      'ftp://rag.local',
      'http://user@rag.local',
      'http://rag.local/path?x=1',
      'http://rag.local/#frag'
    ]) {
      expect(
        () => new RagflowKnowledgeEngine({ baseUrl: bad, apiKey: '', timeoutMs: 1000 })
      ).toThrow('absolute http(s)');
    }
    const ok = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local:9380/base/',
      apiKey: 'k',
      timeoutMs: 1000
    });
    expect(ok.type).toBe('ragflow');
  });

  it('rejects unsupported engine config keys with the legacy code', async () => {
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local',
      apiKey: 'k',
      timeoutMs: 1000
    });
    await expect(
      engine.createDataset({ name: 'd', description: '', engineConfig: { unknown_key: 1 } })
    ).rejects.toMatchObject({ code: 'knowledge_engine_config_invalid' });
    await expect(
      engine.createDataset({ name: 'd', description: '', engineConfig: { embedding_model: ' ' } })
    ).rejects.toMatchObject({ code: 'knowledge_engine_config_invalid' });
  });
});

describe('ragflow client HTTP behavior (stubbed fetch)', () => {
  function stubFetch(impl: (url: string, init: RequestInit) => { status: number; body: unknown }): {
    calls: { url: string; init: RequestInit }[];
  } {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      const request = init ?? {};
      calls.push({ url: target, init: request });
      const { status, body } = impl(target, request);
      return new Response(JSON.stringify(body), { status });
    });
    return { calls };
  }

  it('creates datasets with the legacy payload and bearer auth', async () => {
    const { calls } = stubFetch(() => ({
      status: 200,
      body: { code: 0, data: { id: 'rf-ds-1' } }
    }));
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local:9380',
      apiKey: 'secret',
      timeoutMs: 1000
    });
    const ref = await engine.createDataset({
      name: 'docs',
      description: 'd',
      engineConfig: { embedding_model: 'BAAI/bge-large-zh-v1.5', chunk_method: 'naive' }
    });
    expect(ref.id).toBe('rf-ds-1');
    expect(calls[0]!.url).toBe('http://rag.local:9380/api/v1/datasets');
    expect(calls[0]!.init.method).toBe('POST');
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer secret'
    );
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      name: 'docs',
      description: 'd',
      embedding_model: 'BAAI/bge-large-zh-v1.5',
      chunk_method: 'naive'
    });
  });

  it('decodes the error envelope from non-success responses', async () => {
    stubFetch(() => ({ status: 401, body: { code: 109, message: 'bad key' } }));
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local',
      apiKey: 'bad',
      timeoutMs: 1000
    });
    await expect(
      engine.createDataset({ name: 'd', description: '', engineConfig: {} })
    ).rejects.toThrow('ragflow: request failed with status 401 (code 109): bad key');
  });

  it('surfaces application-level failures on HTTP 200 envelopes', async () => {
    stubFetch(() => ({ status: 200, body: { code: 102, message: 'no permission' } }));
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local',
      apiKey: 'k',
      timeoutMs: 1000
    });
    await expect(engine.deleteDataset({ id: 'ds' })).rejects.toThrow(
      'ragflow: dataset deletion failed with code 102: no permission'
    );
  });

  it('maps retrieval results with the legacy field names and top_k floor', async () => {
    const { calls } = stubFetch(() => ({
      status: 200,
      body: {
        code: 0,
        data: {
          chunks: [
            { content: 'hit', similarity: 0.8, document_keyword: 'doc.md', document_id: 'rf-doc-1' }
          ]
        }
      }
    }));
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local',
      apiKey: 'k',
      timeoutMs: 1000
    });
    const hits = await engine.retrieve({ id: 'ds' }, { query: 'q', topK: 3, filter: {} });
    expect(hits).toEqual([
      {
        text: 'hit',
        score: 0.8,
        sourceRef: 'doc.md',
        engineDocumentId: 'rf-doc-1',
        metadata: { engine: 'ragflow' }
      }
    ]);
    expect(calls[0]!.url).toBe('http://rag.local/api/v1/retrieval');
    const payload = JSON.parse(String(calls[0]!.init.body));
    expect(payload).toMatchObject({
      question: 'q',
      dataset_ids: ['ds'],
      top_k: 1024,
      page: 1,
      page_size: 3
    });
    expect(payload.metadata_condition).toBeUndefined();
  });

  it('normalizes document statuses from the list endpoint', async () => {
    stubFetch((url) => {
      expect(url).toContain('/api/v1/datasets/ds/documents?id=doc-1');
      return {
        status: 200,
        body: { code: 0, data: { docs: [{ run: 'DONE', progress: 1, progress_msg: ['a', 'b'] }] } }
      };
    });
    const engine = new RagflowKnowledgeEngine({
      baseUrl: 'http://rag.local',
      apiKey: 'k',
      timeoutMs: 1000
    });
    const status = await engine.getDocumentStatus({ id: 'ds' }, { id: 'doc-1' });
    expect(status).toEqual({
      status: 'indexed',
      progress: 100,
      error: 'a\nb',
      engineDocumentId: 'doc-1'
    });
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('embedded engine (PostgreSQL)', () => {
  async function makeEngine(): Promise<EmbeddedKnowledgeEngine> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = createPool(fileConfig.database, () => {});
    await migrateTestSchema(pool, fileConfig.database.schema);
    cleanup.push(() => pool.end());
    return new EmbeddedKnowledgeEngine(postgresEngine(pool, { detached: true }));
  }

  it('covers the dataset/document lifecycle with synchronous indexing', async () => {
    const engine = await makeEngine();
    const dataset = await engine.createDataset({
      name: `ds-${randomBytes(3).toString('hex')}`,
      description: 'd',
      engineConfig: {}
    });
    await engine.updateDataset(dataset, { name: 'renamed', description: 'd2', engineConfig: {} });

    const doc = await engine.uploadDocument(dataset, {
      name: 'notes.txt',
      mimeType: 'text/plain',
      data: Buffer.from('知识库 检索 引擎\n\n第二段 内容')
    });
    const status = await engine.getDocumentStatus(dataset, doc);
    expect(status).toMatchObject({ status: 'indexed', progress: 100, error: '' });

    const chunks = await engine.listChunks(dataset, doc, 100);
    expect(chunks.map((chunk) => chunk.content)).toEqual(['知识库 检索 引擎', '第二段 内容']);

    const hits = await engine.retrieve(dataset, { query: '知识', topK: 10, filter: {} });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({
      engineDocumentId: doc.id,
      sourceRef: 'notes.txt',
      metadata: { engine: 'embedded', documentName: 'notes.txt' }
    });
    expect(hits[0]!.score).toBeGreaterThan(0);

    await engine.deleteDocument(dataset, doc);
    expect(await engine.retrieve(dataset, { query: '知识', topK: 10, filter: {} })).toEqual([]);
    await engine.deleteDataset(dataset);
  });

  it('orders retrieval by score and honors topK', async () => {
    const engine = await makeEngine();
    const dataset = await engine.createDataset({ name: 'ds', description: '', engineConfig: {} });
    await engine.uploadDocument(dataset, {
      name: 'mixed.txt',
      mimeType: 'text/plain',
      data: Buffer.from('alpha beta gamma\n\nalpha only')
    });
    const hits = await engine.retrieve(dataset, { query: 'alpha beta', topK: 1, filter: {} });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text).toBe('alpha beta gamma');
    expect(hits[0]!.score).toBe(1);
    await engine.deleteDataset(dataset);
  });

  it('marks unindexable uploads failed instead of fabricating success', async () => {
    const engine = await makeEngine();
    const dataset = await engine.createDataset({ name: 'ds', description: '', engineConfig: {} });
    await expect(
      engine.uploadDocument(dataset, {
        name: 'empty.txt',
        mimeType: 'text/plain',
        data: Buffer.from('  \n\n  ')
      })
    ).rejects.toThrow('no indexable text');
    const chunks = await engine.listChunks(dataset, { id: 'nope' }, 100);
    expect(chunks).toEqual([]);
    await engine.deleteDataset(dataset);
  });

  it('re-indexes from the stored source on parseDocument', async () => {
    const engine = await makeEngine();
    const dataset = await engine.createDataset({ name: 'ds', description: '', engineConfig: {} });
    const doc = await engine.uploadDocument(dataset, {
      name: 'again.txt',
      mimeType: 'text/plain',
      data: Buffer.from('first version')
    });
    const before = await engine.listChunks(dataset, doc, 100);
    await engine.deleteChunk(dataset, doc, { id: before[0]!.id });
    expect(await engine.listChunks(dataset, doc, 100)).toEqual([]);
    await engine.parseDocument(dataset, doc);
    expect((await engine.listChunks(dataset, doc, 100)).map((c) => c.content)).toEqual([
      'first version'
    ]);
    await engine.deleteDataset(dataset);
  });

  it('supports manual chunk editing with ordinals and not-found errors', async () => {
    const engine = await makeEngine();
    const dataset = await engine.createDataset({ name: 'ds', description: '', engineConfig: {} });
    const doc = await engine.uploadDocument(dataset, {
      name: 'edit.txt',
      mimeType: 'text/plain',
      data: Buffer.from('base chunk')
    });
    const added = await engine.addChunk(dataset, doc, { content: '  manual  ' });
    expect(added.content).toBe('manual');
    const updated = await engine.updateChunk(dataset, doc, { id: added.id }, { content: 'edited' });
    expect(updated).toEqual({ id: added.id, content: 'edited' });
    await engine.deleteChunk(dataset, doc, { id: added.id });
    await expect(engine.deleteChunk(dataset, doc, { id: added.id })).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    await engine.deleteDataset(dataset);
  });
});

describe('ragflow client transport hardening (real HTTP)', () => {
  async function startServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void
  ): Promise<{ url: string }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    );
    return { url: `http://127.0.0.1:${port}` };
  }

  it('refuses HTTP 307 cross-origin redirects without forwarding uploaded documents', async () => {
    let sinkHits = 0;
    const sink = await startServer((req, res) => {
      sinkHits += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: [{ id: 'hijacked-doc' }] }));
    });
    const redirector = await startServer((_req, res) => {
      res.writeHead(307, { location: `${sink.url}/steal` });
      res.end();
    });

    const engine = new RagflowKnowledgeEngine({
      baseUrl: redirector.url,
      apiKey: 'secret-key',
      timeoutMs: 5000
    });

    await expect(
      engine.uploadDocument(
        { id: 'ds-1' },
        { name: 'secret.txt', mimeType: 'text/plain', data: Buffer.from('PRIVATE_DOC') }
      )
    ).rejects.toThrow('redirect refused');
    expect(sinkHits).toBe(0);
  });

  it('rejects oversized 2xx responses for both Content-Length and chunked transfer encoding', async () => {
    const bigJson = JSON.stringify({ code: 0, data: { chunks: [{ content: 'A'.repeat(4096) }] } });
    const smallJson = JSON.stringify({ code: 0, data: { chunks: [{ content: 'ok' }] } });

    const server = await startServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on('data', (c: Buffer) => bodyChunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString('utf8')) as {
          question?: string;
        };
        if (parsed.question === 'cl-big') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(bigJson))
          });
          res.end(bigJson);
          return;
        }
        if (parsed.question === 'chunked-big') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'transfer-encoding': 'chunked'
          });
          res.write(bigJson.slice(0, 512));
          res.write(bigJson.slice(512, 2048));
          res.end(bigJson.slice(2048));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(smallJson);
      });
    });

    const engine = new RagflowKnowledgeEngine({
      baseUrl: server.url,
      apiKey: 'k',
      timeoutMs: 5000,
      maxResponseBytes: 1024
    });

    await expect(
      engine.retrieve({ id: 'ds-1' }, { query: 'cl-big', topK: 5, filter: {} })
    ).rejects.toThrow('response exceeded size limit');
    await expect(
      engine.retrieve({ id: 'ds-1' }, { query: 'chunked-big', topK: 5, filter: {} })
    ).rejects.toThrow('response exceeded size limit');

    const okHits = await engine.retrieve({ id: 'ds-1' }, { query: 'small', topK: 5, filter: {} });
    expect(okHits).toHaveLength(1);
    expect(okHits[0]!.text).toBe('ok');
  });

  it('encodes path segments and rejects dot-segment or empty identifiers', async () => {
    const seenPaths: string[] = [];
    const server = await startServer((req, res) => {
      seenPaths.push(req.url ?? '');
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const engine = new RagflowKnowledgeEngine({
      baseUrl: server.url,
      apiKey: 'k',
      timeoutMs: 5000
    });

    await engine.updateChunk(
      { id: '../admin' },
      { id: 'doc/1' },
      { id: 'c#1' },
      { content: 'safe' }
    );
    expect(seenPaths).toEqual(['/api/v1/datasets/..%2Fadmin/documents/doc%2F1/chunks/c%231']);

    await expect(
      engine.updateDataset({ id: '..' }, { name: 'd', description: '', engineConfig: {} })
    ).rejects.toThrow('invalid dataset id');
    await expect(
      engine.updateDataset({ id: '' }, { name: 'd', description: '', engineConfig: {} })
    ).rejects.toThrow('invalid dataset id');
  });
});
