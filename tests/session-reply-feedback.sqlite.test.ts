import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore } from '@keeco/session';
import { isEntityId, newEntityId } from '@keeco/ids';
import { openSqliteReplyFeedbackStore } from '../apps/api/src/feedback-store.js';
import { registerSessionFeedbackRoutes } from '../apps/api/src/session-feedback.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feedback-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'owner.db'));
  cleanup.push(() => db.close());
  const store = await openSqliteSessionStore(db);
  const scope = { tenantId: newEntityId() };
  const userId = newEntityId();
  const sessionId = newEntityId();
  const itemId = `run:${newEntityId()}`;
  await store.createSession({
    ...scope,
    sessionId,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: userId,
    title: '',
    now: new Date()
  });
  await store.foldItemEvent(scope, sessionId, {
    itemId,
    kind: 'agent_message',
    parentItemId: null,
    audience: 'members',
    throughSeq: 2,
    payload: { text: '保存的回复', sourceInputSeq: 1 },
    now: new Date()
  });
  const feedback = await openSqliteReplyFeedbackStore(db);
  const app = Fastify();
  cleanup.push(() => app.close());
  registerSessionFeedbackRoutes(app, {
    store,
    feedback,
    resolveActor: (request) =>
      request.headers['x-user'] === 'anonymous'
        ? null
        : {
            tenantId: String(request.headers['x-tenant'] ?? scope.tenantId),
            userId: String(request.headers['x-user'] ?? userId)
          }
  });
  return {
    app,
    store,
    db,
    scope,
    userId,
    sessionId,
    itemId,
    url: `/api/v1/sessions/${sessionId}/items/${encodeURIComponent(itemId)}/feedback`,
    reopen: async () => {
      await db.close();
      db = await SqliteDatabase.open(join(root, 'owner.db'));
      return openSqliteReplyFeedbackStore(db);
    }
  };
}
const positive = { rating: 'up', reasons: ['解决了我的问题'], details: '有帮助' };
it('persists concurrent retries as one UUID v7 record and preserves identity across reopen', async () => {
  const h = await setup();
  const responses = await Promise.all(
    Array.from({ length: 4 }, () => h.app.inject({ method: 'POST', url: h.url, payload: positive }))
  );
  expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
  const ids = responses.map((r) => r.json().feedback.id);
  expect(new Set(ids).size).toBe(1);
  expect(isEntityId(ids[0])).toBe(true);
  const negative = { rating: 'down', reasons: ['代码/输出有误'], details: '需要核对' };
  expect(
    (await h.app.inject({ method: 'POST', url: h.url, payload: negative })).json().feedback
  ).toMatchObject({ ...negative, id: ids[0] });
  expect((await h.app.inject(h.url)).json().feedback).toMatchObject(negative);
  const reopened = await h.reopen();
  expect(
    await reopened.read({ ...h.scope, userId: h.userId, sessionId: h.sessionId, itemId: h.itemId })
  ).toMatchObject({ ...negative, id: ids[0] });
});
it('enforces session visibility, per-user ownership, revocation, and strict feedback input', async () => {
  const h = await setup();
  for (const headers of [
    { 'x-user': 'anonymous' },
    { 'x-user': newEntityId() },
    { 'x-tenant': newEntityId() }
  ]) {
    for (const method of ['GET', 'POST'] as const)
      expect(
        (
          await h.app.inject({
            method,
            url: h.url,
            headers,
            ...(method === 'POST' ? { payload: positive } : {})
          })
        ).statusCode
      ).toBe(headers['x-user'] === 'anonymous' ? 401 : 404);
  }
  const reader = newEntityId();
  await h.store.addMembership({
    ...h.scope,
    sessionId: h.sessionId,
    principalType: 'human',
    principalId: reader,
    role: 'viewer',
    historyGrant: true,
    now: new Date()
  });
  await h.app.inject({ method: 'POST', url: h.url, payload: positive });
  expect((await h.app.inject({ url: h.url, headers: { 'x-user': reader } })).json()).toEqual({
    feedback: null
  });
  const other = await h.app.inject({
    method: 'POST',
    url: h.url,
    headers: { 'x-user': reader },
    payload: positive
  });
  expect(other.statusCode).toBe(200);
  await h.store.removeMembership(h.scope, h.sessionId, 'human', reader, new Date());
  expect((await h.app.inject({ url: h.url, headers: { 'x-user': reader } })).statusCode).toBe(404);
  const limited = newEntityId();
  await h.store.addMembership({
    ...h.scope,
    sessionId: h.sessionId,
    principalType: 'human',
    principalId: limited,
    role: 'viewer',
    historyGrant: false,
    historyFromInputSeq: 2,
    now: new Date()
  });
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: h.url,
        headers: { 'x-user': limited },
        payload: positive
      })
    ).statusCode
  ).toBe(404);
  for (const payload of [
    { ...positive, userId: reader },
    { ...positive, reasons: ['其他', '其他'] },
    { ...positive, reasons: ['代码/输出有误'] },
    { ...positive, reasons: [], details: ' ' }
  ])
    expect((await h.app.inject({ method: 'POST', url: h.url, payload })).statusCode).toBe(400);
});
