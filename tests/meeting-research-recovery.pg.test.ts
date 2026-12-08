import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { emptyMeetingDraft, type SessionMeeting } from '@keeco/contracts';
import {
  createMeetingService,
  createMeetingStore,
  meetingResearchDueAt
} from '@keeco/plugins/meeting';
import type { SessionStore } from '@keeco/plugins/sessions';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'coordinates research recovery across two PG hosts and keeps owner proofs private',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = 'meeting_recovery_' + randomBytes(8).toString('hex');
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    const services: Awaited<ReturnType<typeof createMeetingService>>[] = [];
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        'CREATE TABLE session_meetings(session_id text PRIMARY KEY,account_id text NOT NULL,body jsonb NOT NULL)'
      );
      await pool.query(await readFile('migrations/0330_meeting_append_parts.sql', 'utf8'));
      await pool.query(await readFile('migrations/0520_session_meeting_columns.sql', 'utf8'));
      await pool.query(
        'CREATE TABLE session_meeting_calls(session_id text,status text,finished_at timestamptz,created_at timestamptz)'
      );
      const accountId = newEntityId(),
        sessionId = newEntityId();
      const actor = { accountId, tenantId: newEntityId(), userId: newEntityId() };
      const meeting: SessionMeeting = {
        ...emptyMeetingDraft(),
        id: newEntityId(),
        sessionId,
        status: 'ended',
        analysis: 'idle',
        error: '',
        createdAt: '',
        updatedAt: '',
        audioIds: [],
        feedback: [],
        sources: [{ position: 1, elapsedMs: 1, text: '需要查证' }],
        processedThrough: 1,
        revision: 1,
        finalized: true,
        digest: {
          notes: [],
          overview: [],
          decisions: [],
          actions: [],
          questions: [{ text: '依据在哪里？', sources: [1] }]
        },
        research: { enabled: true, epoch: 1, modelId: 'model' }
      };
      const store = createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true });
      await store.save(accountId, meeting, {
        actor,
        attempts: 0,
        nextAttemptAt: new Date(0).toISOString()
      });
      const columns = async (id: string) =>
        (
          await pool.query(
            'SELECT owner_id,account_id,research_enabled,created_at,research_due_at,body FROM session_meetings WHERE session_id=$1',
            [id]
          )
        ).rows[0];
      const saved = await columns(sessionId);
      expect(saved).toMatchObject({
        owner_id: accountId,
        account_id: accountId,
        research_enabled: true,
        created_at: '',
        research_due_at: new Date(0).toISOString()
      });
      expect(meetingResearchDueAt(saved.body)).toBe(saved.research_due_at);
      // A process that writes only the account and the body stores the same row.
      const older = newEntityId();
      await pool.query(
        'INSERT INTO session_meetings(session_id,account_id,body) VALUES($1,$2,$3)',
        [older, accountId, JSON.stringify({ ...saved.body, sessionId: older })]
      );
      expect(await columns(older)).toMatchObject({ ...saved, body: { sessionId: older } });
      await pool.query(
        `UPDATE session_meetings SET body=jsonb_set(body,'{research,enabled}','false') WHERE session_id=$1`,
        [older]
      );
      expect(await columns(older)).toMatchObject({
        research_enabled: false,
        research_due_at: null
      });
      expect(await store.pendingResearch(new Date().toISOString(), 20)).toEqual([sessionId]);
      await pool.query('DELETE FROM session_meetings WHERE session_id=$1', [older]);
      const research = vi.fn(async () => newEntityId());
      for (let i = 0; i < 2; i++)
        services.push(
          await createMeetingService({
            store: createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true }),
            sessions: {
              getSession: async () => ({ id: sessionId, lifecycle: 'open', title: '会议' }),
              listMemberships: async () => [
                {
                  principalType: 'human',
                  principalId: actor.userId,
                  role: 'owner',
                  status: 'active'
                }
              ]
            } as unknown as SessionStore,
            verifyAudio: async () => {},
            tasks: {
              prepare: async () => '',
              submit: async () => '',
              status: async () => ({ state: 'active' }),
              prepareResearch: async () => 'draft',
              research
            }
          })
        );
      await Promise.all(services.map((service) => service.recoverResearch()));
      expect(research).toHaveBeenCalledTimes(1);
      expect((await store.read(sessionId))!.meeting).not.toHaveProperty('_researchDelivery');
      expect(await store.delivery(sessionId)).toMatchObject({ actor, attempts: 1 });
      expect(await store.list(newEntityId(), undefined, 20)).toEqual([]);
      expect(await store.list(accountId, sessionId, 20)).toEqual([]);
      expect((await services[0]!.overview(actor)).items).toHaveLength(1);
      expect(await store.pendingResearch(new Date().toISOString(), 20)).toEqual([]);
      await services[0]!.command(actor, sessionId, { action: 'research', enabled: false });
      expect(await store.delivery(sessionId)).toBeNull();
    } finally {
      await Promise.all(services.map((service) => service.dispose()));
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
