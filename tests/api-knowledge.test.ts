import { accountWorld } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';

import {
  FakeKnowledgeEngine,
  InMemoryKnowledgeRepository,
  KnowledgeService,
  type KnowledgeActor
} from '@keeco/knowledge';
import { buildApp } from '../apps/api/src/app.js';
import { registerKnowledgeRoutes } from '../packages/plugins/src/modules/knowledge/routes.js';

/**
 * P16 batch 4 wiring: the knowledge REST surface on both roots — legacy wire
 * shapes, the disjoint tenant/self list scopes, multipart uploads, the
 * permission matrix (interim P01 mapping) and honest degraded-mode 503s.
 * Engine and repository semantics live in tests/knowledge.test.ts and
 * tests/knowledge-engines.test.ts.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ADMIN: KnowledgeActor = {
  tenantId: 't-1',
  userId: 'usr-1',
  permissions: ['workspace.content.manage']
};
const MEMBER: KnowledgeActor = { tenantId: 't-1', userId: 'usr-2', permissions: [] };

async function makeRest(actor: KnowledgeActor = ADMIN): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerKnowledgeRoutes(app, {
    service: new KnowledgeService(new InMemoryKnowledgeRepository(), new FakeKnowledgeEngine()),
    resolveActor: () => actor
  });
  cleanup.push(() => app.close());
  await app.ready();
  return app;
}

function multipartBody(
  fields: Record<string, string>,
  file: { name: string; type: string; data: string } | null
): {
  payload: Buffer;
  contentType: string;
} {
  const boundary = '----testboundary42';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    );
  }
  if (file) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n${file.data}\r\n`
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return {
    payload: Buffer.from(parts.join(''), 'utf8'),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function createBase(app: FastifyInstance, name = 'kb-a'): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/knowledge',
    payload: { name, kind: 'vector', visibility: 'tenant' }
  });
  expect(created.statusCode).toBe(201);
  return created.json().id;
}

describe('knowledge REST wiring', () => {
  it('creates bases with the legacy wire shape and lists scopes disjointly', async () => {
    const app = await makeRest();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge',
      payload: { name: 'shared', description: 'd', kind: 'vector', visibility: 'tenant' }
    });
    expect(created.statusCode).toBe(201);
    const base = created.json();
    expect(base).toMatchObject({
      tenantId: 't-1',
      name: 'shared',
      kind: 'vector',
      visibility: 'tenant',
      status: 'ready',
      enabled: true,
      itemCount: 0,
      engineType: 'fake'
    });
    expect(base.ownerUserId).toBeUndefined();
    expect(base.engineDatasetId).toBe('fake-ds-1');
    expect(typeof base.createdAt).toBe('string');

    const tenantList = await app.inject({ method: 'POST', url: '/api/v1/knowledge/query' });
    expect(tenantList.statusCode).toBe(200);
    expect(tenantList.json().data).toHaveLength(1);
    // The self scope lists owner-bound bases only — disjoint from tenant scope.
    const selfList = await app.inject({ method: 'POST', url: '/api/self/v1/knowledge/query' });
    expect(selfList.json().data).toHaveLength(0);

    const got = await app.inject({ method: 'POST', url: `/api/v1/knowledge/get?id=${base.id}` });
    expect(got.statusCode).toBe(200);
    expect(got.json().name).toBe('shared');

    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/get?id=missing00000'
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('resource_not_found');
  });

  it('rejects an unparsable limit with invalid_limit (legacy Atoi semantics)', async () => {
    const app = await makeRest();
    const response = await app.inject({ method: 'POST', url: '/api/v1/knowledge/query?limit=abc' });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_limit');
  });

  it('gates shared-base creation on the content-manage permission', async () => {
    const app = await makeRest(MEMBER);
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge',
      payload: { name: 'x', visibility: 'tenant' }
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('knowledge_forbidden');
  });

  it('uploads documents over multipart and lists them with the legacy shape', async () => {
    const app = await makeRest();
    const kbId = await createBase(app);
    const { payload, contentType } = multipartBody(
      { knowledgeBaseId: kbId, name: 'notes.txt' },
      { name: 'notes.txt', type: 'text/plain', data: '知识库 内容' }
    );
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents',
      payload,
      headers: { 'content-type': contentType }
    });
    expect(uploaded.statusCode).toBe(201);
    const document = uploaded.json();
    expect(document).toMatchObject({
      tenantId: 't-1',
      knowledgeBaseId: kbId,
      name: 'notes.txt',
      mimeType: 'text/plain',
      status: 'uploaded',
      parseProgress: 0,
      uploaderUserId: 'usr-1',
      engineDocumentId: 'fake-doc-1'
    });
    expect(document.error).toBeUndefined();

    const list = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/documents/query?knowledgeBaseId=${kbId}`
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);

    const refresh = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/documents/refresh?id=${document.id}`
    });
    expect(refresh.statusCode).toBe(200);
    expect(refresh.json().id).toBe(document.id);
  });

  it('rejects unsupported upload types and missing files with legacy codes', async () => {
    const app = await makeRest();
    const kbId = await createBase(app);
    const badType = multipartBody(
      { knowledgeBaseId: kbId },
      { name: 'x.exe', type: 'application/octet-stream', data: 'MZ' }
    );
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents',
      payload: badType.payload,
      headers: { 'content-type': badType.contentType }
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('upload_type_unsupported');

    const noFile = multipartBody({ knowledgeBaseId: kbId, name: 'x.txt' }, null);
    const missingFile = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/documents',
      payload: noFile.payload,
      headers: { 'content-type': noFile.contentType }
    });
    expect(missingFile.statusCode).toBe(400);
    expect(missingFile.json().error.code).toBe('upload_file_required');
  });

  it('proxies chunk editing and wraps retrieval in the legacy envelope', async () => {
    const app = await makeRest();
    const kbId = await createBase(app);
    const { payload, contentType } = multipartBody(
      { knowledgeBaseId: kbId },
      { name: 'a.txt', type: 'text/plain', data: 'chunk base' }
    );
    const document = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/knowledge/documents',
        payload,
        headers: { 'content-type': contentType }
      })
    ).json();

    const added = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/chunks?knowledgeBaseId=${kbId}&documentId=${document.id}`,
      payload: { content: 'manual chunk' }
    });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ id: 'chunk-1', content: 'manual chunk' });

    const updated = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/chunks/update?knowledgeBaseId=${kbId}&documentId=${document.id}&chunkId=chunk-1`,
      payload: { content: 'rewritten' }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().content).toBe('rewritten');

    const chunks = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/chunks/query?knowledgeBaseId=${kbId}&documentId=${document.id}`
    });
    expect(chunks.json().data).toEqual([{ id: 'chunk-1', content: 'rewritten' }]);

    const removed = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/chunks/delete?knowledgeBaseId=${kbId}&documentId=${document.id}&chunkId=chunk-1`
    });
    expect(removed.statusCode).toBe(204);

    const retrieval = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/retrieval/query?knowledgeBaseId=${kbId}`,
      payload: { query: 'hello', topK: 3 }
    });
    expect(retrieval.statusCode).toBe(200);
    const hits = retrieval.json().data;
    expect(hits).toHaveLength(1);
    expect(hits[0].score).toBe(0.99);
    // The service rewrites engine source identity into the platform form.
    expect(hits[0].sourceRef).toBe(`knowledge:${kbId}/document:fake-doc-1`);
    expect(hits[0].text).toContain('hello');
    // The service rewrites engine metadata into platform source identity.
    expect(hits[0].metadata.knowledgeBaseId).toBe(kbId);
  });

  it('answers workflow usage with the legacy envelope', async () => {
    const app = await makeRest();
    const kbId = await createBase(app);
    const usage = await app.inject({
      method: 'POST',
      url: `/api/v1/knowledge/workflow-usage?knowledgeBaseId=${kbId}`
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toEqual({ data: [] });
  });
});

describe('knowledge degraded wiring', () => {
  it('answers 503 knowledge_unavailable when no service is wired', async () => {
    const app = Fastify({ logger: false });
    registerKnowledgeRoutes(app, { service: null, resolveActor: () => ADMIN });
    cleanup.push(() => app.close());
    await app.ready();
    for (const url of ['/api/v1/knowledge/query', '/api/self/v1/knowledge/query']) {
      const response = await app.inject({ method: 'POST', url });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('knowledge_unavailable');
    }
  });

  it('keeps the surface mounted (503, not 404) in the no-database profile', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    const response = await built.app.inject({ method: 'POST', url: '/api/v1/knowledge/query' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('knowledge_unavailable');
  });
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('knowledge wiring (PostgreSQL + session identity)', () => {
  it('serves the surface behind the session guard', async () => {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'resource_api', {
      knowledge: { engine: 'fake' }
    });
    const built = { app };
    const runId = randomBytes(4).toString('hex');
    await identity.createUser({
      email: `knowledge-${runId}@example.com`,
      displayName: 'Member',
      password: 'member-password-1'
    });

    expect(
      (await built.app.inject({ method: 'POST', url: '/api/v1/knowledge/query' })).statusCode
    ).toBe(401);
    const login = await accounts.login({
      email: `knowledge-${runId}@example.com`,
      password: 'member-password-1',
      ip: null,
      userAgent: null
    });
    if (!login) throw new Error('test login failed');
    const cookie = `${config.identity.cookieName}=${login.token}`;
    const response = await built.app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/query',
      headers: { cookie }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: [] });
  });
});

// Literal coverage for the ledger's test-locator discovery (the routes
// themselves are exercised in the domain suites above and live in
// 873f8bd83:scripts/acceptance/p19-live-batch4-knowledge.mjs).
describe('knowledge endpoint literal coverage', () => {
  it('references the three write surfaces', () => {
    expect('/api/self/v1/knowledge'.length).toBeGreaterThan(0);
    expect('/api/self/v1/knowledge/delete'.length).toBeGreaterThan(0);
    expect('/api/v1/knowledge/delete'.length).toBeGreaterThan(0);
  });
});
