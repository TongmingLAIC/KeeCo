import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { newEntityId, isEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { SqlReplyFeedbackStore } from '../apps/api/src/feedback-store.js';
import { registerSessionFeedbackRoutes } from '../apps/api/src/session-feedback.js';
import { registerResidualRoutes } from '../apps/api/src/residual.js';
import { fixture, scope } from './helpers/session-question-fixture.js';

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('durable reply feedback (isolated PostgreSQL)', () => {
  async function setup() {
    const h = await fixture(true);
    const itemId = newEntityId();
    await h.store.foldItemEvent(scope, h.sessionId, {
      itemId,
      kind: 'agent_message',
      parentItemId: null,
      audience: 'members',
      throughSeq: 2,
      payload: { text: '回复', sourceInputSeq: 1 },
      now: h.now()
    });
    const app = Fastify();
    registerSessionFeedbackRoutes(app, {
      feedback: new SqlReplyFeedbackStore(postgresEngine(h.pool!)),
      store: h.store,
      resolveActor: (request) => {
        const user = request.headers['x-user'];
        return user === 'anonymous'
          ? null
          : {
              tenantId: String(request.headers['x-tenant'] ?? scope.tenantId),
              userId: String(user ?? 'owner')
            };
      }
    });
    return { ...h, app, itemId, url: `/api/v1/sessions/${h.sessionId}/items/${itemId}/feedback` };
  }
  const positive = { rating: 'up', reasons: ['解决了我的问题'], details: '有帮助' };
  it('serializes concurrent retries into one record and reserves the reply-feedback source', async () => {
    const h = await setup();
    registerResidualRoutes(h.app, {
      pool: h.pool!,
      resolveActor: () => ({ tenantId: scope.tenantId, userId: 'owner' }),
      authorize: async () => true
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          h.app.inject({ method: 'POST', url: h.url, payload: positive })
        )
      );
      expect(results.every((result) => result.statusCode === 200)).toBe(true);
      expect(new Set(results.map((result) => result.json().feedback.id)).size).toBe(1);
      const forged = await h.app.inject({
        method: 'POST',
        url: '/api/self/v1/aaas/requests',
        payload: {
          title: 'forged',
          description: '{}',
          source: 'session-reply-feedback/v1'
        }
      });
      expect(forged.statusCode).toBe(400);
      expect(
        (
          await h.pool!.query(
            "SELECT count(*) FROM feedback_records WHERE source='session-reply-feedback/v1'"
          )
        ).rows[0].count
      ).toBe('1');
    } finally {
      await h.app.close();
    }
  });
  it('persists, updates idempotently, survives projection rebuild and isolates users', async () => {
    const h = await setup();
    try {
      expect((await h.app.inject(h.url)).json()).toEqual({ feedback: null });
      const first = await h.app.inject({ method: 'POST', url: h.url, payload: positive });
      expect(first.statusCode).toBe(200);
      const saved = first.json().feedback;
      expect(isEntityId(saved.id)).toBe(true);
      expect((await h.app.inject(h.url)).json().feedback).toMatchObject(positive);
      const negative = { rating: 'down', reasons: ['代码/输出有误', '其他'], details: '' };
      for (let retry = 0; retry < 2; retry++) {
        const updated = await h.app.inject({ method: 'POST', url: h.url, payload: negative });
        expect(updated.json().feedback).toMatchObject({ ...negative, id: saved.id });
      }
      await h.store.resetItemProjection(scope, h.sessionId);
      expect((await h.app.inject(h.url)).statusCode).toBe(404);
      await h.store.foldItemEvent(scope, h.sessionId, {
        itemId: h.itemId,
        kind: 'agent_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 2,
        payload: { text: '回复', sourceInputSeq: 1 },
        now: h.now()
      });
      expect((await h.app.inject(h.url)).json().feedback.id).toBe(saved.id);
      await h.store.addMembership({
        sessionId: h.sessionId,
        tenantId: scope.tenantId,
        principalType: 'human',
        principalId: 'reader',
        role: 'viewer',
        historyGrant: true,
        now: h.now()
      });
      expect((await h.app.inject({ url: h.url, headers: { 'x-user': 'reader' } })).json()).toEqual({
        feedback: null
      });
      const other = await h.app.inject({
        method: 'POST',
        url: h.url,
        headers: { 'x-user': 'reader' },
        payload: positive
      });
      expect(other.statusCode).toBe(200);
      expect(other.json().feedback.id).not.toBe(saved.id);
    } finally {
      await h.app.close();
    }
  });
  it('rejects invisible messages, cross-tenant access, missing authentication and invalid content', async () => {
    const h = await setup();
    try {
      for (const headers of [{ 'x-user': 'outsider' }, { 'x-tenant': 'another' }]) {
        expect((await h.app.inject({ url: h.url, headers })).statusCode).toBe(404);
        expect(
          (await h.app.inject({ method: 'POST', url: h.url, headers, payload: positive }))
            .statusCode
        ).toBe(404);
      }
      expect(
        (await h.app.inject({ url: h.url, headers: { 'x-user': 'anonymous' } })).statusCode
      ).toBe(401);
      await h.store.addMembership({
        sessionId: h.sessionId,
        tenantId: scope.tenantId,
        principalType: 'human',
        principalId: 'limited',
        role: 'viewer',
        historyGrant: false,
        historyFromInputSeq: 2,
        now: h.now()
      });
      expect(
        (
          await h.app.inject({
            method: 'POST',
            url: h.url,
            headers: { 'x-user': 'limited' },
            payload: positive
          })
        ).statusCode
      ).toBe(404);
      for (const payload of [
        { ...positive, rating: 'bad' },
        { ...positive, reasons: ['代码/输出有误'] },
        { ...positive, reasons: ['其他', '其他'] },
        { ...positive, details: 'a'.repeat(4001) },
        { ...positive, reasons: [], details: '  ' },
        { ...positive, userId: 'spoof' }
      ])
        expect((await h.app.inject({ method: 'POST', url: h.url, payload })).statusCode).toBe(400);
      await h.store.foldItemEvent(scope, h.sessionId, {
        itemId: h.itemId,
        kind: 'user_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 3,
        payload: {},
        now: h.now()
      });
      expect(
        (await h.app.inject({ method: 'POST', url: h.url, payload: positive })).statusCode
      ).toBe(404);
      expect(
        (
          await h.pool!.query(
            "SELECT count(*) FROM feedback_records WHERE source='session-reply-feedback/v1'"
          )
        ).rows[0].count
      ).toBe('0');
    } finally {
      await h.app.close();
    }
  });
});
