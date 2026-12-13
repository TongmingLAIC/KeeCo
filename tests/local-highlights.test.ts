import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

let runtime: PersonalLocalRuntime, root: string;
let headers: Record<string, string>, actor: { tenantId: string; userId: string; ownerId: string };
let projectId: string, sessionId: string, itemId: string, highlightId: string;
const key = randomBytes(32);
const get = (url: string) => runtime.app.inject({ url, headers });
const post = (url: string, payload: object = {}) =>
  runtime.app.inject({ method: 'POST', url, headers, payload });
const db = () => runtime.runtime.context.sqliteDatabase;
async function boot() {
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_highlights'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-highlights',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-highlights', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const auth = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-highlights'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_highlights=${auth.token}`
  };
  const me = (await get('/api/v1/me')).json();
  expect(me, 'authenticated local actor').toMatchObject({ kind: 'local-owner' });
  expect(me).not.toHaveProperty('accountId');
  actor = { tenantId: me.scope.tenantId, userId: me.scope.userId, ownerId: me.ownerId };
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-highlights-'));
  await boot();
  const created = await post('/api/v1/projects', {
    name: '收藏验收',
    commandKey: 'highlights-project'
  });
  expect(created.statusCode, created.body).toBe(200);
  projectId = created.json().project.id;
  const session = await runtime.runtime.context.personalLocalSessions.store.createSession({
    sessionId: newEntityId(),
    tenantId: actor.tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: actor.userId,
    title: '收藏来源',
    now: new Date(),
    management: { commandKey: 'highlights-session', projectId }
  });
  sessionId = session.id;
  itemId = newEntityId();
  await db().query(
    'INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,?,?,?)',
    [
      itemId,
      sessionId,
      actor.tenantId,
      'user_message',
      JSON.stringify({ text: `需要收藏的重要内容${'正文'.repeat(300)}尾部关键词`, inputSeq: 1 }),
      new Date().toISOString()
    ]
  );
});
afterAll(async () => {
  await runtime?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('mounts authenticated local project, session and personal lists with truthful empty states', async () => {
  for (const path of [
    '/api/v1/highlights',
    `/api/v1/projects/${projectId}/highlights`,
    `/api/v1/sessions/${sessionId}/highlights`
  ]) {
    const result = await get(path);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ highlights: [], total: 0, nextCursor: null });
  }
  expect(
    (await runtime.app.inject({ url: '/api/v1/highlights', headers: { host: '127.0.0.1' } }))
      .statusCode
  ).toBe(401);
  expect((await get(`/api/v1/projects/${newEntityId()}/highlights`)).statusCode).toBe(403);
  expect((await get(`/api/v1/sessions/${newEntityId()}/highlights`)).statusCode).toBe(403);
  expect((await get(`/api/v1/sessions/${sessionId}/highlights/discovery`)).json().canManage).toBe(
    false
  );
  expect(
    (await post(`/api/v1/sessions/${sessionId}/highlights/discovery/configure`, { enabled: true }))
      .statusCode
  ).toBe(400);
});
it('persists one authoritative favorite across concurrent retries and all three scopes', async () => {
  const input = {
    scope: { kind: 'session', sessionId },
    type: 'quote',
    source: { kind: 'session_item', sessionId, itemId },
    title: '重要观点'
  };
  const pair = await Promise.all([
    post('/api/v1/highlights', input),
    post('/api/v1/highlights', input)
  ]);
  for (const result of pair) expect(result.statusCode, result.body).toBe(200);
  highlightId = pair[0]!.json().id;
  expect(highlightId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(pair[1]!.json().id).toBe(highlightId);
  for (const path of [
    '/api/v1/highlights',
    `/api/v1/projects/${projectId}/highlights`,
    `/api/v1/sessions/${sessionId}/highlights`
  ]) {
    expect((await get(path)).json()).toMatchObject({
      total: 1,
      highlights: [{ id: highlightId, source: { available: true } }]
    });
  }
  expect((await get(`/api/v1/sessions/${sessionId}/highlights/count`)).json()).toBe(1);
  expect((await get('/api/v1/highlights?origin=system')).json().total).toBe(0);
  expect((await get('/api/v1/highlights?type=file')).json().total).toBe(0);
  expect((await get('/api/v1/highlights?q=尾部关键词')).json().total).toBe(1);
  expect(
    (await post('/api/v1/highlights', { ...input, actor: { id: newEntityId() } })).statusCode
  ).toBe(400);
  expect(
    (await post('/api/v1/highlights', { ...input, source: { ...input.source, quote: '伪造原文' } }))
      .statusCode
  ).toBe(400);
});
it('supports edit conflicts, personal preferences, cancellation and recovery', async () => {
  const current = (await get(`/api/v1/highlights/${highlightId}`)).json();
  const edit = (revision: number) =>
    runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/highlights/${highlightId}`,
      headers,
      payload: { expectedRevision: revision, note: '保存的备注' }
    });
  expect((await edit(current.revision)).statusCode).toBe(200);
  expect((await edit(current.revision)).statusCode).toBe(409);
  for (const action of ['pin', 'feature', 'hide'])
    expect((await post(`/api/v1/highlights/${highlightId}/${action}`)).statusCode).toBe(200);
  expect((await get('/api/v1/highlights')).json().total).toBe(0);
  expect((await get('/api/v1/highlights?hidden=hidden')).json()).toMatchObject({
    total: 1,
    highlights: [{ pinnedForMe: true, featured: true }]
  });
  expect((await post(`/api/v1/highlights/${highlightId}/dismiss`)).statusCode).toBe(200);
  expect((await get('/api/v1/highlights?hidden=all&status=dismissed')).json().total).toBe(1);
  expect((await post(`/api/v1/highlights/${highlightId}/restore`)).statusCode).toBe(200);
  expect((await post(`/api/v1/highlights/${highlightId}/unhide`)).statusCode).toBe(200);
});
it('retains favorites and preferences through a host restart', async () => {
  await runtime.close();
  await boot();
  expect((await get(`/api/v1/projects/${projectId}/highlights`)).json()).toMatchObject({
    total: 1,
    highlights: [{ id: highlightId, note: '保存的备注', pinnedForMe: true, featured: true }]
  });
});
it('enforces source history, membership and recovery boundaries before counts and search', async () => {
  await db().query(
    'UPDATE session_memberships SET history_grant=0,history_from_input_seq=2 WHERE session_id=?',
    [sessionId]
  );
  expect((await get('/api/v1/highlights?q=重要')).json().total).toBe(0);
  expect((await get(`/api/v1/highlights/${highlightId}`)).statusCode).toBe(404);
  await db().query('UPDATE session_memberships SET history_grant=1 WHERE session_id=?', [
    sessionId
  ]);
  expect((await get('/api/v1/highlights')).json().total).toBe(1);
  await db().query("UPDATE session_memberships SET status='revoked' WHERE session_id=?", [
    sessionId
  ]);
  expect((await get(`/api/v1/projects/${projectId}/highlights`)).json().total).toBe(0);
  await db().query("UPDATE session_memberships SET status='active' WHERE session_id=?", [
    sessionId
  ]);
  await db().query('DELETE FROM session_items WHERE id=?', [itemId]);
  // A deleted item no longer carries the audience its favorite was read under.
  expect((await get(`/api/v1/highlights/${highlightId}`)).statusCode).toBe(404);
  expect(
    (
      await db().query('SELECT redacted,title,note,excerpt FROM highlights WHERE id=?', [
        highlightId
      ])
    ).rows
  ).toEqual([{ redacted: 1, title: '来源已不可用', note: null, excerpt: null }]);
  expect((await get('/api/v1/highlights?q=重要观点')).json().total).toBe(0);
});

it('loads memory favorites, paginates without duplicates and redacts superseded memory', async () => {
  const surviving = newEntityId();
  await db().query(
    'INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,?,?,?)',
    [
      surviving,
      sessionId,
      actor.tenantId,
      'user_message',
      JSON.stringify({ text: '仍在会话中的内容', inputSeq: 1 }),
      new Date().toISOString()
    ]
  );
  const kept = await post('/api/v1/highlights', {
    scope: { kind: 'session', sessionId },
    type: 'quote',
    source: { kind: 'session_item', sessionId, itemId: surviving }
  });
  expect(kept.statusCode, kept.body).toBe(200);
  const save = await post(`/api/v1/projects/${projectId}/memory`, {
    commandId: 'highlight-memory-1',
    memory: { text: '项目记忆：统一个人体验。' }
  });
  expect(save.statusCode, save.body).toBe(200);
  const marked = await post('/api/v1/highlights', {
    scope: { kind: 'project', projectId },
    type: 'memory_change',
    source: { kind: 'memory_record', scopeKind: 'project', scopeId: projectId }
  });
  expect(marked.statusCode, marked.body).toBe(200);
  const memoryId = marked.json().id;
  expect(marked.json().excerpt).toContain('统一个人体验');
  const first = (await get(`/api/v1/projects/${projectId}/highlights?limit=1`)).json();
  expect(first.total).toBe(2);
  expect(first.nextCursor).toBeTypeOf('string');
  const second = (
    await get(`/api/v1/projects/${projectId}/highlights?limit=1&cursor=${first.nextCursor}`)
  ).json();
  expect(second.total).toBe(2);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.highlights, ...second.highlights].map((v) => v.id)).size).toBe(2);
  const appended = await post(`/api/v1/projects/${projectId}/memory`, {
    commandId: 'highlight-memory-append',
    memory: { text: '项目记忆：统一个人体验。\n新增下一步安排。' }
  });
  expect(appended.statusCode, appended.body).toBe(200);
  expect((await get(`/api/v1/highlights/${memoryId}`)).json()).toMatchObject({
    excerpt: '项目记忆：统一个人体验。',
    canEdit: true,
    source: { available: true }
  });
  const updated = await post(`/api/v1/projects/${projectId}/memory`, {
    commandId: 'highlight-memory-2',
    memory: { text: '修订后的项目记忆' }
  });
  expect(updated.statusCode, updated.body).toBe(200);
  expect((await get(`/api/v1/highlights/${memoryId}`)).json()).toMatchObject({
    title: '记忆或来源已变化',
    excerpt: null,
    occurrence: null,
    source: { available: false }
  });
  expect((await get('/api/v1/highlights?q=统一个人体验')).json().total).toBe(0);
});
