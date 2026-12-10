import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// Product features the Web host also serves, read through the personal host's own routes.
const cleanup: (() => Promise<unknown>)[] = [];
let host: PersonalLocalRuntime;
let headers: Record<string, string>;
const get = (url: string, custom = headers) => host.app.inject({ url, headers: custom });

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-shared-features-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_shared'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'isolated-shared',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated-shared', key }),
        historical: async () => null,
        close: async () => {}
      },
      admissionRuns: true
    }
  );
  cleanup.push(() => host.close());
  const { token } = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_shared=${token}`
  };
}, 120_000);
afterAll(async () => {
  for (const close of cleanup.reverse()) await close();
});

it('serves skill upgrade proposals from the same skills owner as the Web host', async () => {
  const path = `/api/v1/sessions/${newEntityId()}/skill-upgrades/sug_${'0'.repeat(32)}`;
  expect(
    host.app.hasRoute({
      method: 'POST',
      url: '/api/v1/sessions/:sessionId/skill-upgrades/:requestId/decision'
    })
  ).toBe(true);
  expect(host.runtime.context.skills.released).toBe(false);
  const read = await get(path);
  expect(read.statusCode).toBe(404);
  expect(read.json()).toEqual({ error: { code: 'skill_upgrade_not_found' } });
  expect((await get(path, { host: '127.0.0.1' })).statusCode).toBe(401);
});

it('grounds session recommendations in the owner highlights and refuses foreign sessions', async () => {
  const personal = await get('/api/v1/session-recommendations');
  expect(personal.statusCode).toBe(200);
  expect(personal.json()).toEqual({ recommendations: [] });
  expect((await get('/api/v1/session-recommendations?sessionId=' + newEntityId())).json()).toEqual({
    recommendations: []
  });
  expect((await get('/api/v1/session-recommendations', { host: '127.0.0.1' })).statusCode).toBe(
    401
  );
  const me = (await get('/api/v1/me')).json();
  expect(me.unavailableFeatures).not.toContain('sessionRecommendations');
});

it('keeps a knowledge base, indexes an uploaded document and retrieves from it', async () => {
  const post = (url: string, payload?: object) =>
    host.app.inject({ method: 'POST', url, headers, ...(payload ? { payload } : {}) });
  const created = await post('/api/self/v1/knowledge', {
    name: '产品手册',
    visibility: 'private'
  });
  expect(created.statusCode).toBe(201);
  const baseId = created.json().id as string;
  const form = new FormData();
  form.append('knowledgeBaseId', baseId);
  form.append(
    'file',
    new Blob(['退款流程：七天内可无理由退款。\n\n发票在订单完成后开具。'], { type: 'text/plain' }),
    '售后.txt'
  );
  const upload = new Request('http://localhost', { method: 'POST', body: form });
  const uploaded = await host.app.inject({
    method: 'POST',
    url: '/api/self/v1/knowledge/documents',
    headers: { ...headers, 'content-type': upload.headers.get('content-type')! },
    payload: Buffer.from(await upload.arrayBuffer())
  });
  expect(uploaded.statusCode).toBe(201);
  const hits = await post('/api/v1/knowledge/retrieval/query?knowledgeBaseId=' + baseId, {
    query: '退款',
    topK: 1
  });
  expect(hits.statusCode).toBe(200);
  expect(hits.json().data).toHaveLength(1);
  expect(hits.json().data[0].sourceRef).toContain(`knowledge:${baseId}/document:`);
  expect(hits.json().data[0].text).toContain('七天内可无理由退款');
  expect((await post('/api/self/v1/knowledge/query')).json().data).toMatchObject([
    { id: baseId, itemCount: 1 }
  ]);
  expect((await post('/api/v1/knowledge/workflow-usage?knowledgeBaseId=' + baseId)).json()).toEqual(
    { data: [] }
  );
  expect((await get('/api/v1/me')).json().unavailableFeatures).not.toContain('knowledge');
});
