import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  DEFAULT_SESSION_TITLE,
  openSqliteProjects,
  openSqliteSessionStore,
  pgProjects,
  pgSessionStore,
  recoverConversation,
  SessionItemProjection,
  SqlSessionSearch,
  type SqlProjects,
  type SqlSessionStore
} from '@keeco/session';
import { openMigratedTestPool, testDatabaseConfigPath } from './helpers/bounded-test-database.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

for (const engine of ['sqlite', 'postgres'] as const) {
  describe.skipIf(engine === 'postgres' && !existsSync(testDatabaseConfigPath))(
    `workspace session search (${engine})`,
    () => {
      const cleanup: Array<() => Promise<unknown>> = [];
      const workspaceId = newEntityId();
      let actor: { tenantId: string; userId: string };
      let sessions: SqlSessionStore;
      let projects: SqlProjects;
      let search: SqlSessionSearch;
      beforeAll(async () => {
        if (engine === 'sqlite') {
          const root = await mkdtemp(join(tmpdir(), 'keeco-session-search-'));
          cleanup.push(() => rm(root, { recursive: true, force: true }));
          const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
          cleanup.push(() => db.close());
          const owner = await ensureTestLocalOwner(db);
          actor = { tenantId: owner.tenantId, userId: owner.userId };
          sessions = await openSqliteSessionStore(db);
          projects = await openSqliteProjects(db);
        } else {
          const config = await loadConfig(testDatabaseConfigPath);
          const pool = await openMigratedTestPool(config.database!, cleanup);
          const accounts = new AccountIdentityService(pool, {
            sessionTtlMs: 60000,
            rememberMeTtlMs: 60000,
            throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
          });
          cleanup.push(async () => accounts.close());
          const registered = await accounts.register({
            email: 'searchcontract@example.test',
            password: 'Search-Isolated-Database-2026',
            ip: null,
            userAgent: null
          });
          const row = await pool.query<{ owner_user_id: string }>(
            'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
            [registered.login.principal.authentication.accountId]
          );
          actor = { tenantId: registered.tenantId, userId: row.rows[0]!.owner_user_id };
          sessions = pgSessionStore(pool);
          projects = pgProjects(pool);
        }
        search = new SqlSessionSearch(projects, workspaceId);
      });
      afterAll(async () => {
        for (const close of cleanup.reverse()) await close();
      });
      const create = async (title: string, workspace = workspaceId) => {
        const sessionId = newEntityId();
        await sessions.createSession({
          tenantId: actor.tenantId,
          sessionId,
          workspaceId: workspace,
          ownerType: 'human',
          ownerId: actor.userId,
          title,
          now: new Date()
        });
        return sessionId;
      };
      const message = async (sessionId: string, itemId: string, text: string, inputSeq: number) => {
        const eventId = newEntityId();
        await sessions.appendEvents(actor, sessionId, [
          {
            eventId,
            source: { kind: 'session', id: sessionId, eventId },
            actor: { type: 'human', id: actor.userId },
            itemId,
            type: 'history.user_message',
            audience: 'members',
            payload: { text, inputSeq },
            occurredAt: new Date()
          }
        ]);
      };
      const find = (query: string, take = 20) => search.sessions(actor, query, take);
      it('excludes other workspaces, unadopted external history and debugging even for title hits', async () => {
        const normal = await create('同步范围 · 当前');
        const external = await create('同步范围 · 导入');
        const debug = await create('同步范围 · 调试');
        await create('同步范围 · 其他', newEntityId());
        const now = new Date().toISOString();
        await projects.engine.query('UPDATE sessions SET external_history=TRUE WHERE id=?', [
          external
        ]);
        await projects.engine.query(
          `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status,created_at,updated_at)
           VALUES(?,?,?,1,'human',?,?,'advance','{}','processed',?,?)`,
          [
            newEntityId(),
            debug,
            actor.tenantId,
            actor.userId,
            JSON.stringify({ executionBinding: { agentDebug: { agentId: newEntityId() } } }),
            now,
            now
          ]
        );
        expect((await find('同步范围')).map((r) => r.id)).toEqual([normal]);
        expect((await find('')).map((r) => r.id)).not.toContain(debug);
        expect(await search.sessions({ ...actor, userId: newEntityId() }, '同步范围', 10)).toEqual(
          []
        );
        await projects.engine.query('UPDATE sessions SET next_input_seq=2 WHERE id=?', [external]);
        expect((await find('同步范围')).map((r) => r.id).sort()).toEqual([normal, external].sort());
      });

      it('finds only the latest visible text before and after projection and after a rewind', async () => {
        const id = await create('会话修订');
        const item = newEntityId();
        const project = new SessionItemProjection({ store: sessions });
        await message(id, item, '最初版本', 1);
        expect(await find('最初版本')).toMatchObject([{ id, matched_field: 'content' }]);
        await project.advance(actor, id);
        const longText = '🧭'.repeat(201) + '关键命中' + '尾'.repeat(200);
        await message(id, item, longText, 2);
        expect(await find('最初版本')).toEqual([]);
        const pending = await find('关键命中');
        expect(pending).toHaveLength(1);
        expect(pending[0]?.excerpt).toContain('关键命中');
        expect(Array.from(pending[0]!.excerpt).length).toBeLessThanOrEqual(180);
        expect(pending[0]!.excerpt.isWellFormed()).toBe(true);
        await project.advance(actor, id);
        expect(await find('关键命中')).toMatchObject([{ id, excerpt: pending[0]!.excerpt }]);
        const eventId = newEntityId();
        await sessions.appendEvents(actor, id, [
          {
            eventId,
            source: { kind: 'session-recovery', id: eventId, eventId },
            actor: { type: 'human', id: actor.userId },
            type: 'session.conversation_restored',
            audience: 'owner',
            payload: {
              recovery: {
                version: 1,
                ranges: [
                  { fromInputSeq: 1, throughInputSeq: 2, afterEventSeq: 0, throughEventSeq: 2 }
                ]
              }
            },
            occurredAt: new Date()
          }
        ]);
        expect(await find('关键命中')).toEqual([]);
      });

      it('ranks an older owned project match ahead of a more recent message across pages', async () => {
        const id = await create('项目会议');
        const project = await projects.create(actor, {
          name: '冬季交付',
          description: '',
          commandKey: newEntityId()
        });
        await projects.engine.query(
          'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
          [id, actor.tenantId, project.id, actor.userId, new Date().toISOString()]
        );
        await projects.engine.query('UPDATE sessions SET updated_at=? WHERE id=?', [
          '2024-01-01T00:00:00.000Z',
          id
        ]);
        for (let i = 0; i < 100; i++) await create('例会 ' + i);
        const recent = await create('最新进度');
        await message(recent, newEntityId(), '冬季交付时间', 1);
        expect(await find('冬季交付', 1)).toMatchObject([
          { id, location: '冬季交付', matched_field: 'title' }
        ]);
        expect((await find('冬季交付', 2)).map((r) => r.id)).toEqual([id, recent]);
        const withoutProjects = new SqlSessionSearch(projects, workspaceId, false);
        expect(await withoutProjects.sessions(actor, '冬季交付', 2)).toMatchObject([
          { id: recent, matched_field: 'content', location: '' }
        ]);
        expect(await withoutProjects.sessions(actor, '项目会议', 2)).toMatchObject([
          { id, matched_field: 'title', location: '' }
        ]);
        await projects.engine.query(
          'DELETE FROM project_sessions WHERE session_id=? AND project_id=?',
          [id, project.id]
        );
        expect(await find('冬季交付')).toMatchObject([{ id: recent, matched_field: 'content' }]);
        expect(await find('项目会议')).toMatchObject([{ id, location: '' }]);
      });

      it('drops revoked and rewound hits when policy changes during the search', async () => {
        const workspace = newEntityId();
        const text = '检索期间的消息';
        const kept = await create('保留', workspace);
        const removed = await create('撤销成员', workspace);
        const restored = await create('回到检查点', workspace);
        await sessions.addMembership({
          tenantId: actor.tenantId,
          sessionId: removed,
          principalType: 'human',
          principalId: newEntityId(),
          role: 'owner',
          historyGrant: true,
          now: new Date()
        });
        await message(kept, newEntityId(), text, 1);
        await message(removed, newEntityId(), text, 1);
        const inputId = newEntityId();
        const eventId = newEntityId();
        const now = new Date().toISOString();
        await projects.engine.query(
          `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,status,created_at,updated_at)
           VALUES(?,?,?,1,'human',?,'advance',?,'processed',?,?)`,
          [inputId, restored, actor.tenantId, actor.userId, JSON.stringify({ text }), now, now]
        );
        await projects.engine.query('UPDATE sessions SET next_input_seq=2 WHERE id=?', [restored]);
        await sessions.appendEvents(actor, restored, [
          {
            eventId,
            source: { kind: 'session', id: restored, eventId },
            actor: { type: 'human', id: actor.userId },
            itemId: `input:${inputId}`,
            type: 'input.accepted',
            audience: 'members',
            payload: { excerpt: text, inputId, inputSeq: 1 },
            occurredAt: new Date()
          }
        ]);
        const before = new SqlSessionSearch(projects, workspace);
        expect(await before.sessions(actor, text, 10)).toHaveLength(3);
        const session = (await sessions.getSession(actor, restored))!;
        let changed = false;
        const during = new SqlSessionSearch(
          {
            ownership: projects.ownership.bind(projects),
            engine: {
              ...projects.engine,
              async query(sql, params) {
                const result = await projects.engine.query(sql, params);
                if (!changed && result.rows.some((row) => row.session_id === restored)) {
                  changed = true;
                  expect(
                    await sessions.removeMembership(
                      actor,
                      removed,
                      'human',
                      actor.userId,
                      new Date()
                    )
                  ).toEqual({ outcome: 'removed' });
                  await recoverConversation(projects.engine, {
                    tenantId: actor.tenantId,
                    sessionId: restored,
                    actorId: actor.userId,
                    inputSeq: 1,
                    expectedRevision: session.revision,
                    expectedControlRevision: session.controlRevision,
                    expectedPolicyRevision: session.policyRevision,
                    expectedEventHead: Math.max(0, session.nextEventSeq - 1)
                  });
                }
                return result;
              }
            }
          },
          workspace
        );
        expect((await during.sessions(actor, text, 10)).map((hit) => hit.id)).toEqual([kept]);
        expect(changed).toBe(true);
      });

      it('respects history, provenance and audience before selecting the newest matching snippet', async () => {
        const id = await create('成员历史');
        for (const [i, sourceInputSeq] of [1, 3, '4', 4].entries()) {
          await sessions.foldItemEvent(actor, id, {
            itemId: newEntityId(),
            kind: 'agent_message',
            parentItemId: null,
            audience: i === 3 ? 'owner' : 'members',
            throughSeq: i + 1,
            payload: { text: '发布计划 ' + i, sourceInputSeq },
            now: new Date()
          });
        }
        await projects.engine.query(
          "UPDATE session_memberships SET role='viewer',history_grant=FALSE,history_from_input_seq=3 WHERE session_id=?",
          [id]
        );
        const listedTitle = async () =>
          (
            await sessions.listSessions({ tenantId: actor.tenantId, workspaceId }, actor.userId, {
              sessionIds: [id]
            })
          ).sessions[0]?.title;
        expect(await listedTitle()).toBe(DEFAULT_SESSION_TITLE);
        expect(await find('成员历史')).toEqual([]);
        expect(await find('发布计划')).toMatchObject([
          { id, title: DEFAULT_SESSION_TITLE, excerpt: '发布计划 1' }
        ]);
        expect(await find('发布计划 0')).toEqual([]);
        expect(await find('发布计划 2')).toEqual([]);
        expect(await find('发布计划 3')).toEqual([]);
        await projects.engine.query("UPDATE sessions SET title_source='manual' WHERE id=?", [id]);
        expect(await listedTitle()).toBe('成员历史');
        expect(await find('成员历史')).toMatchObject([{ id, title: '成员历史' }]);
      });
    }
  );
}
