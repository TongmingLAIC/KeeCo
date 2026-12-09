import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlKnowledgeRepository } from '../packages/plugins/src/modules/knowledge/sql-repository.js';
import {
  InMemoryKnowledgeRepository,
  KnowledgeService,
  type KnowledgeActor,
  type KnowledgeEngineAdapter,
  type KnowledgeRepository,
  type KnowledgeRetrievalHit
} from '@keeco/knowledge';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P16 batch 3 contract: knowledge-base CRUD with the disjoint tenant/self
 * scopes, the document ingestion state machine (tombstones, COALESCE progress
 * updates, bounded pending sweep), lazy engine binding, and the retrieval
 * path that never fabricates recall. Runs identically against the in-memory
 * and PostgreSQL adapters. PostgreSQL repository contracts use isolated
 * schemas because the pending sweep claims a bounded cross-tenant batch.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const newTenant = (): string => `t-${randomBytes(3).toString('hex')}`;
const ADMIN: KnowledgeActor = {
  tenantId: '',
  userId: 'u-admin',
  permissions: ['workspace.content.manage']
};
const MEMBER: KnowledgeActor = { tenantId: '', userId: 'u-member', permissions: [] };

function contractSuite(
  label: string,
  make: () => Promise<{ repository: KnowledgeRepository }>
): void {
  describe(`knowledge repository (${label})`, () => {
    it('creates bases with defaults and lists scopes disjointly', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const shared = await repository.create(tenant, {
        name: 'shared',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      });
      expect(shared.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      expect(shared).toMatchObject({
        status: 'ready',
        enabled: true,
        itemCount: 0,
        engineType: '',
        engineDatasetId: ''
      });
      const personal = await repository.create(tenant, {
        name: 'personal',
        description: '',
        kind: 'vector',
        visibility: 'private',
        ownerUserId: 'u-1',
        config: {},
        engineConfig: {}
      });
      const tenantScope = await repository.list(tenant, 'u-1', 'tenant', 50);
      expect(tenantScope.map((base) => base.id)).toEqual([shared.id]);
      const selfScope = await repository.list(tenant, 'u-1', 'self', 50);
      expect(selfScope.map((base) => base.id)).toEqual([personal.id]);
      // Another user's self list is empty; another tenant sees nothing.
      expect(await repository.list(tenant, 'u-2', 'self', 50)).toEqual([]);
      expect(await repository.list(newTenant(), 'u-1', 'tenant', 50)).toEqual([]);
    });

    it('enforces UNIQUE(tenant, name) as resource_conflict', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const input = {
        name: 'dup',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      };
      await repository.create(tenant, input);
      await expect(repository.create(tenant, input)).rejects.toMatchObject({
        code: 'resource_conflict'
      });
      // The same name under another tenant is fine.
      await expect(repository.create(newTenant(), input)).resolves.toBeTruthy();
    });

    it('updates with pointer semantics and rejects missing rows', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const base = await repository.create(tenant, {
        name: 'alpha',
        description: 'd',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: { a: 1 },
        engineConfig: {}
      });
      const updated = await repository.update(tenant, base.id, { description: 'd2' });
      expect(updated).toMatchObject({ name: 'alpha', description: 'd2', config: { a: 1 } });
      await expect(repository.get(tenant, 'missing0000')).rejects.toMatchObject({
        code: 'resource_not_found'
      });
      await expect(repository.update(tenant, 'missing0000', { name: 'x' })).rejects.toMatchObject({
        code: 'resource_not_found'
      });
      await repository.delete(tenant, base.id);
      await expect(repository.get(tenant, base.id)).rejects.toMatchObject({
        code: 'resource_not_found'
      });
    });

    it('binds an engine dataset only onto an unbound base', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const base = await repository.create(tenant, {
        name: 'bindable',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      });
      const bound = await repository.bindEngineDataset(tenant, base.id, 'embedded', 'ds-1');
      expect(bound).toMatchObject({
        engineType: 'embedded',
        engineDatasetId: 'ds-1',
        status: 'ready'
      });
      // Race loser re-reads the committed winner instead of replacing it.
      const loser = await repository.bindEngineDataset(tenant, base.id, 'embedded', 'ds-2');
      expect(loser.engineDatasetId).toBe('ds-1');
    });

    it('tracks documents with tombstone deletes and COALESCE progress', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const base = await repository.create(tenant, {
        name: 'docs',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      });
      const document = await repository.createDocument(tenant, {
        knowledgeBaseId: base.id,
        name: 'a.txt',
        mimeType: 'text/plain',
        sizeBytes: 12,
        checksum: '',
        uploaderUserId: 'u-1',
        data: Buffer.from('hello world')
      });
      expect(document.status).toBe('uploading');
      expect((await repository.get(tenant, base.id)).itemCount).toBe(1);
      // COALESCE semantics: empty status/engine id and zero progress keep the
      // stored values; error is always written.
      const progressed = await repository.updateDocumentProgress(tenant, document.id, {
        status: 'uploaded',
        engineDocumentId: 'eng-1',
        error: ''
      });
      expect(progressed).toMatchObject({ status: 'uploaded', engineDocumentId: 'eng-1' });
      const kept = await repository.updateDocumentProgress(tenant, document.id, {
        status: '',
        parseProgress: 0,
        engineDocumentId: '',
        error: 'transient'
      });
      expect(kept).toMatchObject({ status: 'uploaded', parseProgress: 0, error: 'transient' });
      // Terminal states reject further progress writes.
      await repository.updateDocumentProgress(tenant, document.id, {
        status: 'indexed',
        parseProgress: 100,
        error: ''
      });
      await expect(
        repository.updateDocumentProgress(tenant, document.id, { status: 'parsing', error: '' })
      ).rejects.toMatchObject({ code: 'resource_not_found' });
      // Tombstone: invisible to readers, decrements the count, keeps engine id.
      await repository.deleteDocument(tenant, document.id);
      await expect(repository.getDocument(tenant, document.id)).rejects.toMatchObject({
        code: 'resource_not_found'
      });
      expect(await repository.listDocuments(tenant, base.id, 50)).toEqual([]);
      expect((await repository.get(tenant, base.id)).itemCount).toBe(0);
      expect(
        await repository.deletedEngineDocumentIds(tenant, base.id, ['eng-1', 'eng-x'])
      ).toEqual(new Set(['eng-1']));
      await repository.completeDocumentDeletion(tenant, document.id);
    });

    it('sweeps pending documents with a two-minute claim rotation', async () => {
      const { repository } = await make();
      const tenant = newTenant();
      const base = await repository.create(tenant, {
        name: 'pending',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      });
      const bound = await repository.bindEngineDataset(tenant, base.id, 'embedded', 'ds-1');
      expect(bound.engineDatasetId).toBe('ds-1');
      const document = await repository.createDocument(tenant, {
        knowledgeBaseId: base.id,
        name: 'p.txt',
        mimeType: 'text/plain',
        sizeBytes: 3,
        checksum: '',
        uploaderUserId: 'u-1',
        data: Buffer.from('abc')
      });
      // Uploading without an engine id is not pending. The sweep itself
      // remains cross-tenant; PostgreSQL runs in an isolated schema so old
      // pending documents cannot fill its bounded batch or steal the claim.
      const pendingFor = async (): Promise<string[]> =>
        (await repository.listPendingDocuments(50))
          .filter((item) => item.document.tenantId === tenant)
          .map((item) => item.document.id);
      expect(await pendingFor()).toEqual([]);
      await repository.updateDocumentProgress(tenant, document.id, {
        status: 'uploaded',
        engineDocumentId: 'eng-9',
        error: ''
      });
      const pending = await repository.listPendingDocuments(50);
      expect(
        pending.filter((item) => item.document.tenantId === tenant).map((item) => item.document.id)
      ).toEqual([document.id]);
      expect(pending.find((item) => item.document.id === document.id)).toMatchObject({
        engineType: 'embedded',
        engineDatasetId: 'ds-1'
      });
      // The claim rotated next_poll_at: an immediate second sweep is empty.
      expect(await pendingFor()).toEqual([]);
    });
  });
}

contractSuite('memory', () => Promise.resolve({ repository: new InMemoryKnowledgeRepository() }));

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('knowledge repository (PostgreSQL)', () => {
  async function makePg(): Promise<{ repository: KnowledgeRepository }> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `knowledge_contract_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    return { repository: new SqlKnowledgeRepository(postgresEngine(pool, { detached: true })) };
  }

  contractSuite('pg', makePg);

  it('lists workflow usage through KnowledgeRetrieve input literals', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `knowledge_usage_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const repository = new SqlKnowledgeRepository(postgresEngine(pool, { detached: true }));
    const tenant = newTenant();
    const base = await repository.create(tenant, {
      name: 'used',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    const suffix = randomBytes(3).toString('hex');
    await pool.query(
      `INSERT INTO workflows (id, tenant_id, name, created_by, updated_by) VALUES ($1, $2, to_jsonb($3::text), 'seed', 'seed')`,
      [`wf-${suffix}`, tenant, '检索流程']
    );
    await pool.query(
      `INSERT INTO workflow_drafts (id, tenant_id, workflow_id, spec, digest, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'seed', 'seed')`,
      [
        `wd-${suffix}`,
        tenant,
        `wf-${suffix}`,
        JSON.stringify({
          nodes: [{ type: 'KnowledgeRetrieve', input: { knowledgeBaseId: base.id } }]
        }),
        `sha256:${'d'.repeat(64)}`
      ]
    );
    const usage = await repository.listWorkflowUsage(tenant, base.id);
    expect(usage).toEqual([
      { workflowId: `wf-${suffix}`, name: '检索流程', version: 1, source: 'input' }
    ]);
    expect(await repository.listWorkflowUsage(tenant, 'missing0000')).toEqual([]);
  });
});

// ---------- service with a fake engine ----------

class FakeEngine implements KnowledgeEngineAdapter {
  readonly type = 'fake';
  datasets = new Map<string, { name: string }>();
  documents = new Map<string, { name: string; status: string; data: Buffer }>();
  chunks = new Map<string, { id: string; content: string }[]>();
  retrievalResults: KnowledgeRetrievalHit[] = [];
  failUpload = false;
  failRetrieve = false;
  private sequence = 0;

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  async createDataset(spec: { name: string }) {
    const id = this.nextId('ds');
    this.datasets.set(id, { name: spec.name });
    return { id };
  }
  async updateDataset() {}
  async deleteDataset(ref: { id: string }) {
    this.datasets.delete(ref.id);
  }
  async uploadDocument(_ref: { id: string }, content: { name: string; data: Buffer }) {
    if (this.failUpload) throw new Error('engine upload failed');
    const id = this.nextId('doc');
    this.documents.set(id, { name: content.name, status: 'uploaded', data: content.data });
    return { id };
  }
  async parseDocument() {}
  async replaceDocument() {}
  async deleteDocument(_ref: { id: string }, doc: { id: string }) {
    this.documents.delete(doc.id);
  }
  async getDocumentStatus(_ref: { id: string }, doc: { id: string }) {
    const stored = this.documents.get(doc.id);
    return {
      status: stored?.status ?? 'indexed',
      progress: stored?.status === 'indexed' ? 100 : 0,
      engineDocumentId: doc.id,
      error: ''
    };
  }
  async listChunks(_ref: { id: string }, doc: { id: string }) {
    return this.chunks.get(doc.id) ?? [];
  }
  async addChunk(_ref: { id: string }, doc: { id: string }, content: { content: string }) {
    const chunk = { id: this.nextId('ck'), content: content.content.trim() };
    this.chunks.set(doc.id, [...(this.chunks.get(doc.id) ?? []), chunk]);
    return chunk;
  }
  async updateChunk(
    _ref: { id: string },
    doc: { id: string },
    chunk: { id: string },
    content: { content: string }
  ) {
    const list = this.chunks.get(doc.id) ?? [];
    const found = list.find((item) => item.id === chunk.id);
    if (!found) throw new Error('chunk missing');
    found.content = content.content.trim();
    return found;
  }
  async deleteChunk(_ref: { id: string }, doc: { id: string }, chunk: { id: string }) {
    this.chunks.set(
      doc.id,
      (this.chunks.get(doc.id) ?? []).filter((item) => item.id !== chunk.id)
    );
  }
  async retrieve() {
    if (this.failRetrieve) throw new Error('engine down');
    return this.retrievalResults;
  }
}

function makeService(engine: FakeEngine | null = new FakeEngine()) {
  const repository = new InMemoryKnowledgeRepository();
  const service = new KnowledgeService(repository, engine);
  return { service, repository, engine };
}

const asAdmin = (tenantId: string): KnowledgeActor => ({ ...ADMIN, tenantId });
const asMember = (tenantId: string): KnowledgeActor => ({ ...MEMBER, tenantId });

describe('knowledge service', () => {
  it('enforces the visibility matrix on create/read/write', async () => {
    const { service } = makeService();
    const tenant = newTenant();
    await expect(
      service.create(asMember(tenant), {
        name: 'shared',
        description: '',
        kind: '',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      })
    ).rejects.toMatchObject({ code: 'knowledge_forbidden' });
    const shared = await service.create(asAdmin(tenant), {
      name: 'shared',
      description: '',
      kind: '',
      visibility: '',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    expect(shared).toMatchObject({ kind: 'vector', visibility: 'tenant', engineType: 'fake' });
    expect(shared.engineDatasetId).not.toBe('');
    const personal = await service.create(asMember(tenant), {
      name: 'mine',
      description: '',
      kind: 'vector',
      visibility: 'private',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    expect(personal.ownerUserId).toBe('u-member');
    // Members read shared bases; only the owner reads a private base.
    await expect(service.get(asAdmin(tenant), shared.id)).resolves.toMatchObject({ id: shared.id });
    await expect(service.get(asAdmin(tenant), personal.id)).rejects.toMatchObject({
      code: 'knowledge_forbidden'
    });
    await expect(
      service.create(asAdmin(tenant), {
        name: 'x',
        description: '',
        kind: 'vector',
        visibility: 'bogus',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      })
    ).rejects.toMatchObject({ code: 'knowledge_visibility_invalid' });
    await expect(
      service.create(asAdmin(tenant), {
        name: '  ',
        description: '',
        kind: 'vector',
        visibility: 'tenant',
        ownerUserId: '',
        config: {},
        engineConfig: {}
      })
    ).rejects.toMatchObject({ code: 'knowledge_name_required' });
  });

  it('locks engine config after binding and trims update names', async () => {
    const { service } = makeService();
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'cfg',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: { chunking: 'a' }
    });
    await expect(
      service.update(asAdmin(tenant), base.id, { engineConfig: { chunking: 'b' } })
    ).rejects.toMatchObject({ code: 'knowledge_engine_config_immutable' });
    await expect(service.update(asAdmin(tenant), base.id, { name: ' ' })).rejects.toMatchObject({
      code: 'knowledge_name_required'
    });
    const updated = await service.update(asAdmin(tenant), base.id, { name: ' renamed ' });
    expect(updated.name).toBe('renamed');
  });

  it('creates documents through the engine and mirrors upload failures', async () => {
    const { service, engine } = makeService();
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'ingest',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    const document = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'a.txt',
      mimeType: 'text/plain',
      sizeBytes: 5,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('hello')
    });
    expect(document).toMatchObject({ status: 'uploaded' });
    expect(document.engineDocumentId).not.toBe('');
    engine!.failUpload = true;
    await expect(
      service.createDocument(asAdmin(tenant), base.id, {
        knowledgeBaseId: base.id,
        name: 'b.txt',
        mimeType: 'text/plain',
        sizeBytes: 5,
        checksum: '',
        uploaderUserId: '',
        data: Buffer.from('world')
      })
    ).rejects.toThrow('engine upload failed');
    const documents = await service.listDocuments(asAdmin(tenant), base.id, 50);
    expect(documents.find((item) => item.name === 'b.txt')?.status).toBe('failed');
  });

  it('refuses ingestion and retrieval without an engine (degraded mode)', async () => {
    const { service } = makeService(null);
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'degraded',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    expect(base.engineDatasetId).toBe('');
    await expect(
      service.createDocument(asAdmin(tenant), base.id, {
        knowledgeBaseId: base.id,
        name: 'a.txt',
        mimeType: 'text/plain',
        sizeBytes: 1,
        checksum: '',
        uploaderUserId: '',
        data: Buffer.from('x')
      })
    ).rejects.toMatchObject({ code: 'knowledge_engine_unavailable' });
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: 'q', topK: 0, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_engine_unavailable' });
    // Chunk reads resolve the document first (legacy resolveChunkTarget): a
    // missing document is resource_not_found even in degraded mode.
    await expect(service.listChunks(asAdmin(tenant), base.id, 'doc-1', 0)).rejects.toMatchObject({
      code: 'resource_not_found'
    });
    // With a real (unbound) document the engine guard answers unavailable.
    const { service: degradedService, repository } = makeService(null);
    const degradedBase = await degradedService.create(asAdmin(tenant), {
      name: 'degraded-2',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    const orphan = await repository.createDocument(tenant, {
      knowledgeBaseId: degradedBase.id,
      name: 'orphan.txt',
      mimeType: 'text/plain',
      sizeBytes: 1,
      checksum: '',
      uploaderUserId: 'u-admin',
      data: Buffer.from('x')
    });
    await expect(
      degradedService.listChunks(asAdmin(tenant), degradedBase.id, orphan.id, 0)
    ).rejects.toMatchObject({ code: 'knowledge_engine_unavailable' });
  });

  it('retrieve enforces readiness, filters deleted sources, and rewrites refs', async () => {
    const { service, engine } = makeService();
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'retrieval',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: '  ', topK: 0, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_query_required' });
    const live = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'live.txt',
      mimeType: 'text/plain',
      sizeBytes: 4,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('live')
    });
    const gone = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'gone.txt',
      mimeType: 'text/plain',
      sizeBytes: 4,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('gone')
    });
    await service.deleteDocument(asAdmin(tenant), gone.id);
    engine!.retrievalResults = [
      {
        engineDocumentId: gone.engineDocumentId,
        text: 'tombstoned',
        score: 0.9,
        sourceRef: 'gone.txt',
        metadata: {}
      },
      {
        engineDocumentId: live.engineDocumentId,
        text: 'live passage',
        score: 0.8,
        sourceRef: 'live.txt',
        metadata: { k: 1 }
      },
      {
        engineDocumentId: live.engineDocumentId,
        text: '   ',
        score: 0.7,
        sourceRef: 'live.txt',
        metadata: {}
      }
    ];
    const results = await service.retrieve(asAdmin(tenant), base.id, {
      query: 'q',
      topK: 5,
      filter: {}
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      text: 'live passage',
      sourceRef: `knowledge:${base.id}/document:${live.engineDocumentId}`
    });
    expect(results[0]!.metadata).toMatchObject({
      title: 'live.txt',
      knowledgeBaseId: base.id,
      uri: `/knowledge?id=${base.id}&scope=tenant`,
      k: 1
    });
    // Deleted-source exclusion is authoritative; engine errors never leak data.
    engine!.failRetrieve = true;
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: 'q', topK: 5, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_retrieval_failed' });
    // Disabled bases and invalid engine payloads fail bounded.
    await service.update(asAdmin(tenant), base.id, { enabled: false });
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: 'q', topK: 5, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_disabled' });
    await service.update(asAdmin(tenant), base.id, { enabled: true });
    engine!.failRetrieve = false;
    engine!.retrievalResults = [
      { engineDocumentId: '', text: 'x', score: 1, sourceRef: 'x', metadata: {} }
    ];
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: 'q', topK: 5, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_source_identity_missing' });
    engine!.retrievalResults = [
      { engineDocumentId: 'eng-x', text: 'x', score: Number.NaN, sourceRef: 'x', metadata: {} }
    ];
    await expect(
      service.retrieve(asAdmin(tenant), base.id, { query: 'q', topK: 5, filter: {} })
    ).rejects.toMatchObject({ code: 'knowledge_result_invalid' });
  });

  it('proxies chunk editing with authorization and validation', async () => {
    const { service, engine } = makeService();
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'chunks',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    const document = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'c.txt',
      mimeType: 'text/plain',
      sizeBytes: 4,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('data')
    });
    const added = await service.addChunk(asAdmin(tenant), base.id, document.id, {
      content: '  手工补充  '
    });
    expect(added.content).toBe('手工补充');
    expect(await service.listChunks(asAdmin(tenant), base.id, document.id, 0)).toHaveLength(1);
    const updated = await service.updateChunk(asAdmin(tenant), base.id, document.id, added.id, {
      content: '修订'
    });
    expect(updated.content).toBe('修订');
    // Member without content-manage cannot write chunks on a tenant base.
    await expect(
      service.addChunk(asMember(tenant), base.id, document.id, { content: 'x' })
    ).rejects.toMatchObject({ code: 'knowledge_forbidden' });
    await expect(
      service.addChunk(asAdmin(tenant), base.id, document.id, { content: ' ' })
    ).rejects.toMatchObject({ code: 'chunk_content_required' });
    await expect(
      service.deleteChunk(asAdmin(tenant), base.id, document.id, ' ')
    ).rejects.toMatchObject({ code: 'chunk_id_required' });
    await service.deleteChunk(asAdmin(tenant), base.id, document.id, added.id);
    expect(engine!.chunks.get(document.engineDocumentId)).toEqual([]);
  });

  it('pollIngestionProgress advances parse and completes remote deletion', async () => {
    const { service, engine } = makeService();
    const tenant = newTenant();
    const base = await service.create(asAdmin(tenant), {
      name: 'poll',
      description: '',
      kind: 'vector',
      visibility: 'tenant',
      ownerUserId: '',
      config: {},
      engineConfig: {}
    });
    const document = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'p.txt',
      mimeType: 'text/plain',
      sizeBytes: 4,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('data')
    });
    // First sweep: uploaded → parse triggered → terminal when engine reports indexed.
    engine!.documents.get(document.engineDocumentId)!.status = 'indexed';
    const advanced = await service.pollIngestionProgress(50);
    expect(advanced).toBe(1);
    const synced = await service.getDocument(asAdmin(tenant), document.id);
    expect(synced).toMatchObject({ status: 'indexed', parseProgress: 100 });
    // Deletion cleanup path: tombstone → remote delete → complete.
    const second = await service.createDocument(asAdmin(tenant), base.id, {
      knowledgeBaseId: base.id,
      name: 'q.txt',
      mimeType: 'text/plain',
      sizeBytes: 4,
      checksum: '',
      uploaderUserId: '',
      data: Buffer.from('data2')
    });
    await service.deleteDocument(asAdmin(tenant), second.id);
    // deleteDocument already cleans synchronously; the poller finds nothing due
    // to the claim rotation, which is the legacy behavior for the same sweep.
    expect(engine!.documents.has(second.engineDocumentId)).toBe(false);
  });
});
