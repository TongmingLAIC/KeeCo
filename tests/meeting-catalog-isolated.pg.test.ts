import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { emptyMeetingDraft, meetingDigestSchema, type SessionMeeting } from '@keeco/contracts';
import { createMeetingStore } from '@keeco/plugins/meeting';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'filters meeting dates and cursor pages in an isolated PostgreSQL schema',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = 'meeting_catalog_' + randomBytes(8).toString('hex');
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        'CREATE TABLE session_meetings(session_id text PRIMARY KEY, account_id text NOT NULL, body jsonb NOT NULL)'
      );
      const accountId = newEntityId();
      const store = createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true });
      const record = (createdAt: string): SessionMeeting => ({
        ...emptyMeetingDraft(),
        id: newEntityId(),
        sessionId: newEntityId(),
        status: 'ended',
        createdAt,
        updatedAt: createdAt,
        analysis: 'idle',
        error: '',
        audioIds: [],
        feedback: []
      });
      const january = record('2024-01-15T08:00:00.000Z');
      const february = record('2024-02-01T08:00:00.000Z');
      january.revision = 2;
      january.revisions = [
        {
          revision: 2,
          at: january.updatedAt,
          callId: 'legacy-stored-call',
          modelId: 'persistence-only',
          through: 1,
          final: false,
          digest: meetingDigestSchema.parse({
            notes: [],
            overview: [],
            decisions: [],
            actions: [],
            questions: []
          }),
          captureIssues: []
        }
      ];
      january.sources.push({ position: 1, elapsedMs: 1, text: 'Stored transcript fixture' });
      await pool.query('INSERT INTO session_meetings VALUES($1,$2,$3::jsonb)', [
        january.sessionId,
        accountId,
        JSON.stringify(january)
      ]);
      await pool.query(await readFile('migrations/0330_meeting_append_parts.sql', 'utf8'));
      await pool.query(await readFile('migrations/0520_session_meeting_columns.sql', 'utf8'));
      expect((await store.read(january.sessionId))?.meeting.sources).toEqual(january.sources);
      expect((await store.read(january.sessionId))?.meeting.revisions).toEqual(january.revisions);
      january.sources.push({ position: 2, elapsedMs: 2, text: 'Appended persistence fixture' });
      await store.save(accountId, january);
      expect((await store.read(january.sessionId))?.meeting.sources).toEqual(january.sources);
      expect(
        (
          await pool.query('SELECT body FROM session_meetings WHERE session_id=$1', [
            january.sessionId
          ])
        ).rows[0].body.sources
      ).toEqual([]);
      await store.save(accountId, february);
      await store.save(newEntityId(), record('2024-01-16T08:00:00.000Z'));
      expect(
        (await store.list(accountId, undefined, 20, true)).map((item) => item.sessionId)
      ).toEqual([february.sessionId, january.sessionId]);
      expect(
        (await store.list(accountId, february.sessionId, 20, true)).map((item) => item.sessionId)
      ).toEqual([january.sessionId]);
      expect(
        (
          await store.list(accountId, undefined, 20, true, {
            from: january.createdAt,
            until: february.createdAt
          })
        ).map((item) => item.sessionId)
      ).toEqual([january.sessionId]);
      expect(
        await store.list(accountId, undefined, 20, true, { until: january.createdAt })
      ).toEqual([]);
      expect(await store.list(accountId, undefined, 20, false)).toEqual([]);
      // Final domain checks abort the original acquired-client transaction, including appended parts.
      await expect(
        store.save(accountId, { ...january, durationMs: 999 }, undefined, async () => {
          throw new Error('current-policy-denied');
        })
      ).rejects.toThrow('current-policy-denied');
      expect((await store.read(january.sessionId))?.meeting.durationMs).toBe(january.durationMs);
      await pool.query(
        'CREATE TABLE session_meeting_calls(session_id text,status text,finished_at timestamptz,created_at timestamptz)'
      );
      await expect(
        store.coordinate(
          january.sessionId,
          async (scoped) => {
            await scoped.save(accountId, {
              ...january,
              sources: [...january.sources, { position: 3, elapsedMs: 3, text: 'must roll back' }]
            });
          },
          async () => {
            throw new Error('revoked-before-commit');
          }
        )
      ).rejects.toThrow('revoked-before-commit');
      expect((await store.read(january.sessionId))?.meeting.sources).toEqual(january.sources);
      await pool.query(
        await readFile('migrations/rollback/0330_meeting_append_parts.down.sql', 'utf8')
      );
      expect(
        (
          await pool.query('SELECT body FROM session_meetings WHERE session_id=$1', [
            january.sessionId
          ])
        ).rows[0].body.revisions
      ).toEqual(january.revisions);
      expect(
        (
          await pool.query('SELECT body FROM session_meetings WHERE session_id=$1', [
            january.sessionId
          ])
        ).rows[0].body.sources
      ).toEqual(january.sources);
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
