import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { migrate, postgresEngine } from '@keeco/storage';
import { loadConfig } from '@keeco/config';
import { pgSessionStore } from '@keeco/session';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { applyCurrentSessionColumns } from './helpers/legacy-session-schema.js';
import { SqlReplyFeedbackStore, feedbackTable } from '../apps/api/src/feedback-store.js';
import { registerResidualRoutes } from '../apps/api/src/residual.js';
import { registerSessionFeedbackRoutes } from '../apps/api/src/session-feedback.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('feedback naming cutover (isolated PostgreSQL)', () => {
  it('preserves relation identity and every stored field, then reads and updates the same reply feedback', async () => {
    const { database } = await loadConfig('.local/test-database.yaml');
    const pool = await openMigratedTestPool(database!, cleanup, '0216');
    // The current session store selects columns 0216 predates.
    await applyCurrentSessionColumns(pool);
    const store = pgSessionStore(pool);
    const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
    const sessionId = newEntityId();
    await store.createSession({
      ...scope,
      sessionId,
      ownerType: 'human',
      ownerId: 'owner',
      title: '',
      now: new Date()
    });
    const app = Fastify();
    const resolveActor = () => ({ tenantId: scope.tenantId, userId: 'owner' });
    registerResidualRoutes(app, { pool, resolveActor, authorize: async () => true });
    registerSessionFeedbackRoutes(app, {
      feedback: new SqlReplyFeedbackStore(postgresEngine(pool)),
      store,
      resolveActor
    });
    try {
      const itemId = newEntityId();
      await store.foldItemEvent(scope, sessionId, {
        itemId,
        kind: 'agent_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 2,
        payload: { text: '回答', sourceInputSeq: 1 },
        now: new Date()
      });
      const replyUrl = `/api/v1/sessions/${sessionId}/items/${itemId}/feedback`;
      const feedback = { rating: 'up', reasons: ['解决了我的问题'], details: '保留原始详情' };
      const saved = await app.inject({ method: 'POST', url: replyUrl, payload: feedback });
      expect(saved.statusCode).toBe(200);
      const savedId = saved.json().feedback.id;
      for (const url of ['/api/self/v1/feedback', '/api/self/v1/aaas/requests']) {
        const response = await app.inject({
          method: 'POST',
          url,
          payload: {
            title: '建议',
            description: '保留需求与联系方式',
            source: 'app-platform-feedback',
            contactEmail: 'example@example.test'
          }
        });
        expect(response.statusCode).toBe(201);
        if (url.endsWith('/requests')) expect(response.headers.deprecation).toBe('true');
      }
      await pool.query("UPDATE aaas_agent_requests SET status='triaged' WHERE id=$1", [savedId]);
      const before = (await pool.query('SELECT * FROM aaas_agent_requests ORDER BY id')).rows;
      const oid = (await pool.query("SELECT 'aaas_agent_requests'::regclass::oid AS oid")).rows[0]
        .oid;
      expect(await feedbackTable(postgresEngine(pool))).toBe('aaas_agent_requests');
      const schema = (await pool.query('SELECT current_schema() AS name')).rows[0].name;
      expect(await migrate(pool, 'migrations', schema, { throughVersion: '0217' })).toEqual([
        '0217_feedback_records.sql'
      ]);
      expect(await feedbackTable(postgresEngine(pool))).toBe('feedback_records');
      expect(
        (await pool.query("SELECT 'feedback_records'::regclass::oid AS oid")).rows[0].oid
      ).toBe(oid);
      expect((await pool.query('SELECT * FROM feedback_records ORDER BY id')).rows).toEqual(before);
      expect(
        (await pool.query("SELECT to_regclass('aaas_agent_requests') AS old")).rows[0].old
      ).toBeNull();
      expect(
        (
          await pool.query(
            "SELECT conname FROM pg_constraint WHERE conrelid='feedback_records'::regclass AND contype IN ('p', 'c')"
          )
        ).rows
          .map((row) => row.conname)
          .sort()
      ).toEqual(['feedback_records_pkey', 'feedback_records_status_check']);
      expect((await app.inject(replyUrl)).json().feedback).toMatchObject({
        ...feedback,
        id: savedId
      });
      const updated = await app.inject({
        method: 'POST',
        url: replyUrl,
        payload: { rating: 'down', reasons: ['代码/输出有误'], details: '更新详情' }
      });
      expect(updated.json().feedback.id).toBe(savedId);
      expect(
        (
          await pool.query('SELECT status, description FROM feedback_records WHERE id=$1', [
            savedId
          ])
        ).rows[0]
      ).toEqual({
        status: 'triaged',
        description: JSON.stringify({
          rating: 'down',
          reasons: ['代码/输出有误'],
          details: '更新详情'
        })
      });
      for (const url of ['/api/self/v1/feedback', '/api/self/v1/aaas/requests']) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url,
              payload: { title: '迁移后反馈', description: '正常入库' }
            })
          ).statusCode
        ).toBe(201);
      }
      expect((await pool.query('SELECT count(*) FROM feedback_records')).rows[0].count).toBe('5');
    } finally {
      await app.close();
    }
  });
});
