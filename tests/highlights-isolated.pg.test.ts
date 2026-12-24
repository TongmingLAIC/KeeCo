import { sessionItemVisibleSql } from '@keeco/session';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
/**
 * Isolated acceptance for Highlights (重点) — docs/plans/2026-10-11-highlights-design.md.
 *
 * Throwaway schema + temp attachment directory + own cookie name + real
 * migrations + buildApp, exactly like tests/project-memory-isolated.pg.test.ts.
 * The app's own discovery loop is stopped through its operability decoration;
 * a test-owned HighlightsDiscovery (fake semantic analyzer, manual tick())
 * drives the background streams deterministically.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgOwnsPersonalPluginPartition, pgPluginOwner } from '@keeco/identity';
import {
  HighlightsDiscovery,
  SqlHighlights,
  type HighlightsSemanticAnalyzer
} from '@keeco/highlights';
import { buildApp } from '../apps/api/src/app.js';

interface Actor {
  headers: { cookie: string };
  actor: { tenantId: string; userId: string };
}

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'highlights: marking lifecycle, human-only cancellation, projections and auto-discovery',
  async () => {
    const config = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    const schema = 'highlights_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-highlights-'));
    const database = boundedTestDatabase(config.database!, schema);
    const runtimeTenantId = newEntityId();
    // Same logical execution authority as the app's pool: the agent_runs
    // admission trigger rejects rows whose session belongs to another scope.
    const pool = createPool(database, () => {}, config.runtime?.authority ?? 'keeco-local');
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          runtime: { tenantId: runtimeTenantId },
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      // The app's background discovery would race the test's deterministic
      // ticks; stop it through the wired handle (same instances, no second
      // authority).
      const wired = (
        app as unknown as {
          highlights?: { discovery: HighlightsDiscovery | null };
        }
      ).highlights;
      await wired?.discovery?.stop();

      const highlights = new SqlHighlights(postgresEngine(pool, { detached: true }), {
        owner: 'account'
      });
      let analyzerMode: 'ok' | 'throw' = 'ok';
      const analyzer: HighlightsSemanticAnalyzer = {
        analyze: async (input) => {
          if (analyzerMode === 'throw') throw new Error('model unavailable');
          // Anchor on the newest user message and quote its first clause, so
          // each analyzed exchange proposes its own exact span.
          const userMessage = [...input.messages]
            .reverse()
            .find((message) => message.role === 'user');
          const excerpt = userMessage
            ? userMessage.text.indexOf('，') > 0
              ? userMessage.text.slice(0, userMessage.text.indexOf('，'))
              : userMessage.text.replace(/。$/, '')
            : null;
          return {
            candidates: [
              ...(userMessage && excerpt
                ? [
                    {
                      type: 'decision' as const,
                      title: `决定：${excerpt}`,
                      excerpt,
                      reason: '用户在消息中明确拍板。',
                      itemId: userMessage.itemId,
                      confirmation: 'human_confirmed' as const
                    }
                  ]
                : []),
              // A paraphrase that matches no stored span must never land.
              {
                type: 'observation' as const,
                title: '伪造的观点',
                excerpt: '这句原文里根本没有',
                reason: '不应入库',
                itemId: input.messages[0]!.itemId,
                confirmation: 'proposed' as const
              }
            ]
          };
        }
      };
      const discovery = new HighlightsDiscovery(pool, highlights, {
        sessionItemVisibleSql,
        analyzer,
        logger: { warn: () => undefined }
      });
      // Initialize stream checkpoints now: history is not back-filled.
      await discovery.tick();

      const enrolled = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'highlights-owner@example.test',
          password: 'Highlights-isolated-123',
          displayName: 'owner'
        }
      });
      expect(enrolled.statusCode, enrolled.body).toBe(201);
      const otherEnrolled = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'highlights-other@example.test',
          password: 'Highlights-isolated-123',
          displayName: 'other'
        }
      });
      expect(otherEnrolled.statusCode, otherEnrolled.body).toBe(201);
      async function login(email: string): Promise<Actor> {
        const result = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email, password: 'Highlights-isolated-123' }
        });
        expect(result.statusCode, result.body).toBe(200);
        const cookies = result.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0]! : String(cookies)).split(';')[0]!;
        const user = (
          await pool.query<{ id: string; tenant_id: string }>(
            'SELECT id,tenant_id FROM identity_users WHERE email=$1',
            [email]
          )
        ).rows[0]!;
        return { headers: { cookie }, actor: { tenantId: user.tenant_id, userId: user.id } };
      }
      const owner = await login('highlights-owner@example.test');
      const other = await login('highlights-other@example.test');
      const otherAccount = (
        await pool.query<{ account_id: string }>(
          'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
          [other.actor.userId]
        )
      ).rows[0]!.account_id;
      const guestId = newEntityId();
      await pool.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
         VALUES($1,$2,'highlights-guest@example.test','Viewer member','active','[]','unusable:account',now(),now())`,
        [guestId, owner.actor.tenantId]
      );
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [guestId, otherAccount, owner.actor.tenantId]
      );
      other.actor = { userId: guestId, tenantId: owner.actor.tenantId };
      // A linked guest account never takes ownership of this personal plugin partition.
      const expectedOwner = (
        await pool.query<{ account_id: string }>(
          'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
          [owner.actor.userId]
        )
      ).rows[0]!.account_id;
      expect(await pgPluginOwner(pool, owner.actor.tenantId)).toEqual({
        kind: 'account',
        id: expectedOwner
      });
      expect(await pgOwnsPersonalPluginPartition(pool, owner.actor)).toBe(true);
      expect(await pgOwnsPersonalPluginPartition(pool, other.actor)).toBe(false);

      const createdProject = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { name: '重点验收项目', description: '', commandKey: 'hl' }
      });
      expect(createdProject.statusCode, createdProject.body).toBe(200);
      const project = createdProject.json().project as { id: string; revision: number };
      const sessions = await app.inject({ url: '/api/v1/sessions', headers: owner.headers });
      expect(sessions.statusCode, sessions.body).toBe(200);
      const bundles = await app.inject({
        url: '/api/v1/standard-plugins/installations',
        headers: owner.headers
      });
      expect(bundles.statusCode, bundles.body).toBe(200);
      const sessionsBundle = bundles
        .json()
        .find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/sessions'
        );
      expect(sessionsBundle).toBeDefined();
      const guestSettings = await app.inject({
        url: `/api/v1/plugins/installations/${sessionsBundle.installation.id}/permissions`,
        headers: other.headers
      });
      expect(guestSettings.statusCode, guestSettings.body).toBe(403);

      const credential = await app.inject({
        method: 'POST',
        url: '/api/v1/session-drafts',
        headers: owner.headers
      });
      const started = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers: owner.headers,
        payload: {
          submissionToken: credential.json().submissionToken,
          projectId: project.id,
          kind: 'context',
          text: '重点验收'
        }
      });
      expect(started.statusCode, started.body).toBe(200);
      const sessionId = started.json().sessionId as string;
      const sessionRow = (
        await pool.query<{ tenant_id: string; workspace_id: string }>(
          'SELECT tenant_id, workspace_id FROM sessions WHERE id=$1',
          [sessionId]
        )
      ).rows[0]!;

      async function insertItem(
        kind: 'user_message' | 'agent_message',
        text: string
      ): Promise<string> {
        const id = newEntityId();
        const seq = String(
          (
            await pool.query(
              'SELECT COALESCE(MAX(through_seq),0)+1 AS next FROM session_items WHERE session_id=$1',
              [sessionId]
            )
          ).rows[0]!.next
        );
        await pool.query(
          `INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload)
           VALUES($1,$2,$3,$4,'members',$5,$6)`,
          [id, sessionId, sessionRow.tenant_id, kind, seq, JSON.stringify({ text })]
        );
        return id;
      }
      const userText = '我们决定先做可用性测试，下周一开始执行。';
      const userItemId = await insertItem('user_message', userText);
      const agentItemId = await insertItem('agent_message', '好的，我会为可用性测试准备任务清单。');

      // Any run on the session gives the semantic stream its model fallback.
      const runId = newEntityId();
      await pool.query(
        `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
           status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id)
         VALUES($1,$2,$3,'test',$4,'digest','settled',$5::jsonb,'{}'::jsonb,'{}'::jsonb,0,'{}'::jsonb,'{}'::jsonb,now(),now(),$6)`,
        [
          runId,
          sessionRow.tenant_id,
          sessionRow.workspace_id,
          'hl-' + runId,
          JSON.stringify({ modelId: 'echo-test' }),
          sessionId
        ]
      );

      // ---- human marking over HTTP -----------------------------------------------------------
      expect(
        (await app.inject({ url: '/api/v1/highlights', headers: { cookie: '' } })).statusCode
      ).toBe(401);
      const whole = await app.inject({
        method: 'POST',
        url: '/api/v1/highlights',
        headers: owner.headers,
        payload: {
          scope: { kind: 'session', sessionId },
          type: 'quote',
          source: { kind: 'session_item', sessionId, itemId: userItemId }
        }
      });
      expect(whole.statusCode, whole.body).toBe(200);
      expect(whole.json()).toMatchObject({
        actor: { kind: 'human', id: owner.actor.userId },
        source: { kind: 'session_item', available: true, sessionId }
      });
      const wholeId = whole.json().id as string;
      // Re-marking the same source is idempotent (no pile-up of duplicates).
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/highlights',
            headers: owner.headers,
            payload: {
              scope: { kind: 'session', sessionId },
              type: 'quote',
              source: { kind: 'session_item', sessionId, itemId: userItemId }
            }
          })
        ).json().id
      ).toBe(wholeId);
      const quoted = await app.inject({
        method: 'POST',
        url: '/api/v1/highlights',
        headers: owner.headers,
        payload: {
          scope: { kind: 'session', sessionId },
          type: 'quote',
          source: { kind: 'session_item', sessionId, itemId: userItemId, quote: '先做可用性测试' }
        }
      });
      expect(quoted.statusCode, quoted.body).toBe(200);
      expect(quoted.json().excerpt).toBe('先做可用性测试');
      expect(quoted.json().source.locator).toMatchObject({
        itemId: userItemId,
        quote: '先做可用性测试'
      });
      // The server re-verifies quotes against stored text; paraphrase is refused.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/highlights',
            headers: owner.headers,
            payload: {
              scope: { kind: 'session', sessionId },
              type: 'quote',
              source: {
                kind: 'session_item',
                sessionId,
                itemId: userItemId,
                quote: '原文没有的句子'
              }
            }
          })
        ).statusCode
      ).toBe(400);
      // Actor identity is server-assigned; a body cannot claim it.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/highlights',
            headers: owner.headers,
            payload: {
              scope: { kind: 'session', sessionId },
              type: 'quote',
              source: { kind: 'session_item', sessionId, itemId: agentItemId },
              actorKind: 'human'
            }
          })
        ).statusCode
      ).toBe(400);

      const sessionList = async (query = '', headers = owner.headers) =>
        app.inject({ url: `/api/v1/sessions/${sessionId}/highlights${query}`, headers });
      expect(((await sessionList()).json() as { total: number }).total).toBe(2);
      expect(((await sessionList('?origin=mine')).json() as { total: number }).total).toBe(2);
      expect(((await sessionList('?origin=system')).json() as { total: number }).total).toBe(0);
      expect(
        (
          await app.inject({
            url: `/api/v1/sessions/${sessionId}/highlights/count`,
            headers: owner.headers
          })
        ).json()
      ).toBe(2);
      // Non-members see nothing of the session scope.
      expect((await sessionList('', other.headers)).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            url: `/api/v1/sessions/${sessionId}/highlights/count`,
            headers: other.headers
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ url: `/api/v1/highlights/${wholeId}`, headers: other.headers }))
          .statusCode
      ).toBe(404);

      // A viewer member can read and mark, but cannot cancel someone else's mark.
      await pool.query(
        `INSERT INTO session_memberships (session_id,tenant_id,principal_type,principal_id,status,id,role,history_grant)
         VALUES($1,$2,'human',$3,'active',$4,'viewer',true)`,
        [sessionId, sessionRow.tenant_id, other.actor.userId, newEntityId()]
      );
      const sharedList = await sessionList('', other.headers);
      expect(sharedList.statusCode, sharedList.body).toBe(200);
      expect((await highlights.listSession(other.actor, sessionId)).total).toBe(2);
      const viewerMark = await app.inject({
        method: 'POST',
        url: '/api/v1/highlights',
        headers: other.headers,
        payload: {
          scope: { kind: 'session', sessionId },
          type: 'quote',
          source: { kind: 'session_item', sessionId, itemId: agentItemId }
        }
      });
      expect(viewerMark.statusCode, viewerMark.body).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${wholeId}/dismiss`,
            headers: other.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(403);

      // ---- edit / dismiss / restore ----------------------------------------------------------
      const edited = await app.inject({
        method: 'PATCH',
        url: `/api/v1/highlights/${quoted.json().id}`,
        headers: owner.headers,
        payload: { expectedRevision: quoted.json().revision, title: '可用性测试的决定' }
      });
      expect(edited.statusCode, edited.body).toBe(200);
      expect(edited.json().title).toBe('可用性测试的决定');
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/highlights/${quoted.json().id}`,
            headers: owner.headers,
            payload: { expectedRevision: quoted.json().revision, title: '过时标题' }
          })
        ).statusCode
      ).toBe(409);
      const dismissed = await app.inject({
        method: 'POST',
        url: `/api/v1/highlights/${quoted.json().id}/dismiss`,
        headers: owner.headers,
        payload: {}
      });
      expect(dismissed.statusCode, dismissed.body).toBe(200);
      expect(dismissed.json().status).toBe('dismissed');
      expect(
        (await pool.query('SELECT count(*)::int AS count FROM highlight_suppressions')).rows[0]!
          .count
      ).toBe(1);
      expect(((await sessionList()).json() as { total: number }).total).toBe(2);
      expect(
        (
          (await sessionList('?includeDismissed=true')).json() as {
            highlights: { id: string; status: string }[];
          }
        ).highlights
      ).toContainEqual(expect.objectContaining({ id: quoted.json().id, status: 'dismissed' }));
      // Human cancellation wins: the system stream cannot re-create the
      // dismissed (source event + locator).
      const quotedLocator = quoted.json().source.locator as Record<string, unknown>;
      expect(
        await highlights.systemCreate({
          tenantId: sessionRow.tenant_id,
          scope: { kind: 'session', id: sessionId },
          task: 'semantic-analysis',
          type: 'quote',
          title: '系统复活尝试',
          source: {
            kind: 'session_item',
            id: userItemId,
            locator: quotedLocator,
            eventKey: 'resurrect-attempt'
          },
          systemKey: 'resurrect:' + quoted.json().id
        })
      ).toEqual({ outcome: 'suppressed' });
      expect(
        (
          await pool.query(
            `SELECT count(*)::int AS count FROM highlights WHERE title='系统复活尝试'`
          )
        ).rows[0]!.count
      ).toBe(0);
      // Restore keeps the same identity and lifts the suppression.
      const restored = await app.inject({
        method: 'POST',
        url: `/api/v1/highlights/${quoted.json().id}/restore`,
        headers: owner.headers,
        payload: {}
      });
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.json().id).toBe(quoted.json().id);
      expect(restored.json().status).toBe('active');
      expect(
        (await pool.query('SELECT count(*)::int AS count FROM highlight_suppressions')).rows[0]!
          .count
      ).toBe(0);
      // Hide-for-me and pin are per-user display state only.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${wholeId}/hide`,
            headers: owner.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          (await app.inject({ url: '/api/v1/highlights', headers: owner.headers })).json() as {
            highlights: { id: string }[];
          }
        ).highlights.some((row) => row.id === wholeId)
      ).toBe(false);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${wholeId}/unhide`,
            headers: owner.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${wholeId}/pin`,
            headers: owner.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          (await app.inject({ url: '/api/v1/highlights', headers: owner.headers })).json() as {
            highlights: { id: string; pinnedForMe: boolean }[];
          }
        ).highlights[0]
      ).toMatchObject({ id: wholeId, pinnedForMe: true });

      // ---- project projection ----------------------------------------------------------------
      const projectMemory = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/memory`,
        headers: owner.headers,
        payload: {
          commandId: 'hl-memory',
          expectedRevision: 0,
          memory: { text: '项目记忆基线。' },
          enabled: true
        }
      });
      expect(projectMemory.statusCode, projectMemory.body).toBe(200);
      const projectMark = await app.inject({
        method: 'POST',
        url: '/api/v1/highlights',
        headers: owner.headers,
        payload: {
          scope: { kind: 'project', projectId: project.id },
          type: 'memory_change',
          source: { kind: 'memory_record', scopeKind: 'project', scopeId: project.id }
        }
      });
      expect(projectMark.statusCode, projectMark.body).toBe(200);
      const projectList = (
        await app.inject({
          url: `/api/v1/projects/${project.id}/highlights`,
          headers: owner.headers
        })
      ).json() as { highlights: { id: string; scope: { kind: string } }[]; total: number };
      // Session marks roll up by query; project marks live in the project scope.
      expect(projectList.highlights).toContainEqual(expect.objectContaining({ id: wholeId }));
      expect(projectList.highlights).toContainEqual(
        expect.objectContaining({
          id: projectMark.json().id,
          scope: expect.objectContaining({ kind: 'project' })
        })
      );
      expect(
        (
          await app.inject({
            url: `/api/v1/projects/${project.id}/highlights`,
            headers: other.headers
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${projectMark.json().id}/feature`,
            headers: owner.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(200);
      const featuredList = (
        await app.inject({
          url: `/api/v1/projects/${project.id}/highlights`,
          headers: owner.headers
        })
      ).json() as { highlights: { id: string; featured: boolean }[] };
      expect(featuredList.highlights.find((row) => row.id === projectMark.json().id)).toMatchObject(
        {
          id: projectMark.json().id,
          featured: true
        }
      );

      // ---- discovery: memory + semantic streams ----------------------------------------------
      const accountId = (
        await pool.query<{ account_id: string }>(
          `SELECT m.account_id FROM identity_account_memberships m
           JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
           WHERE m.user_id=$1 AND m.status='linked' LIMIT 1`,
          [owner.actor.userId]
        )
      ).rows[0]!.account_id;
      const recordId = newEntityId();
      const memoryVersion = async (revision: number, data: object) =>
        pool.query(`INSERT INTO memory_versions(record_id,revision,data) VALUES($1,$2,$3::jsonb)`, [
          recordId,
          revision,
          JSON.stringify(data)
        ]);
      const memoryRow = async (row: {
        revision: number;
        title: string;
        body: string | null;
        enabled?: boolean;
        deleted?: boolean;
      }) =>
        pool.query(
          `INSERT INTO memory_records(id,scope_kind,scope_id,owner_account_id,tenant_id,title,body,revision,enabled,deleted)
           VALUES($1,'personal',$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body,
             revision=EXCLUDED.revision, enabled=EXCLUDED.enabled, deleted=EXCLUDED.deleted,
             updated_at=now()`,
          [
            recordId,
            accountId,
            accountId,
            sessionRow.tenant_id,
            row.title,
            row.body,
            row.revision,
            row.enabled ?? true,
            row.deleted ?? false
          ]
        );
      await memoryRow({ revision: 1, title: '发布策略', body: '先在小范围验证，再对外发布。' });
      await memoryVersion(1, {
        title: '发布策略',
        body: '先在小范围验证，再对外发布。',
        enabled: true
      });
      await discovery.tick();
      // The project's memory row lands its own highlight in the same tick;
      // the personal one is identified by scope, never by list position.
      const personalMemoryRows = async () =>
        (
          await app.inject({
            url: '/api/v1/highlights?origin=system&type=memory_change&includeDismissed=true',
            headers: owner.headers
          })
        ).json() as {
          highlights: {
            id: string;
            title: string;
            excerpt: string | null;
            scope: { kind: string; id: string };
          }[];
        };
      const memoryRowCount = async (activeOnly = false) =>
        (
          await pool.query(
            `SELECT count(*)::int AS count FROM highlights
             WHERE actor_kind='system' AND type='memory_change' AND source_id=$1
               ${activeOnly ? "AND status='active'" : ''}`,
            [recordId]
          )
        ).rows[0]!.count;
      const memoryList = await personalMemoryRows();
      const personalMemory = memoryList.highlights.find((row) => row.scope.kind === 'personal');
      expect(personalMemory).toMatchObject({
        title: '个人记忆已建立 · 第 1 版',
        excerpt: '先在小范围验证，再对外发布。',
        scope: { kind: 'personal', id: accountId }
      });
      // The same semantic window produced exactly one decision — anchored to
      // the human message, quote exact, paraphrase dropped.
      const semanticList = (
        await app.inject({
          url: `/api/v1/sessions/${sessionId}/highlights?origin=system`,
          headers: owner.headers
        })
      ).json() as {
        highlights: {
          type: string;
          title: string;
          excerpt: string | null;
          occurrence: Record<string, unknown>;
        }[];
      };
      const decisions = semanticList.highlights.filter((row) => row.type === 'decision');
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        title: '决定：我们决定先做可用性测试',
        excerpt: '我们决定先做可用性测试',
        occurrence: { confirmation: 'human_confirmed' }
      });
      expect(semanticList.highlights.some((row) => row.title === '伪造的观点')).toBe(false);

      // No-op writes produce nothing; real revisions remain separate facts.
      await memoryRow({ revision: 2, title: '发布策略', body: '先在小范围验证，再对外发布。' });
      await memoryVersion(2, {
        title: '发布策略',
        body: '先在小范围验证，再对外发布。',
        enabled: true
      });
      await discovery.tick();
      expect(await memoryRowCount()).toBe(1);
      await memoryRow({ revision: 3, title: '发布策略', body: '先完成内部评审，再对外发布。' });
      await memoryVersion(3, {
        title: '发布策略',
        body: '先完成内部评审，再对外发布。',
        enabled: true
      });
      await discovery.tick();
      expect(await memoryRowCount()).toBe(2);
      expect(
        (await personalMemoryRows()).highlights.find((row) => row.scope.kind === 'personal')
      ).toMatchObject({
        excerpt: '先完成内部评审，再对外发布。'
      });
      // Forgotten memory: the fact only — no body retained anywhere.
      await memoryRow({
        revision: 4,
        title: '发布策略',
        body: null,
        enabled: false,
        deleted: true
      });
      await memoryVersion(4, { title: '发布策略', body: null, enabled: false, deleted: true });
      await discovery.tick();
      expect(
        (await personalMemoryRows()).highlights.find((row) => row.scope.kind === 'personal')
      ).toMatchObject({ title: '记忆或来源已变化', excerpt: null });
      expect(
        (
          await pool.query(
            `SELECT count(*)::int AS count FROM highlights WHERE excerpt LIKE '%小范围%'`
          )
        ).rows[0]!.count
      ).toBe(0);
      // Human cancellation suppresses this exact event; later revisions are new facts.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/highlights/${personalMemory!.id}/dismiss`,
            headers: owner.headers,
            payload: {}
          })
        ).statusCode
      ).toBe(200);
      await memoryRow({ revision: 5, title: '发布策略', body: '第五版内容。' });
      await memoryVersion(5, { title: '发布策略', body: '第五版内容。', enabled: true });
      await discovery.tick();
      expect(await memoryRowCount(true)).toBe(3);

      // ---- discovery: approval receipts ------------------------------------------------------
      const approval = async (callId: string, tool: string, status: string, expires: Date) =>
        pool.query(
          `INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,
             status,writer_fence,expires_at,decided_at,decided_by)
           VALUES($1,$2,$3,$4,'digest',$5,'fence',$6,now(),$7)`,
          [runId, sessionId, callId, tool, status, expires, owner.actor.userId]
        );
      await approval('call-1', 'web_search', 'approved', new Date(Date.now() + 3600_000));
      await discovery.tick();
      const authorizationList = (
        await app.inject({
          url: `/api/v1/sessions/${sessionId}/highlights?origin=system&type=authorization`,
          headers: owner.headers
        })
      ).json() as { highlights: { title: string; currentStatus: string | null }[] };
      expect(authorizationList.highlights).toHaveLength(1);
      expect(authorizationList.highlights[0]).toMatchObject({
        title: '授权使用 web_search',
        currentStatus: '有效'
      });
      // Separate requests, rejection and expiry remain distinct authorization facts.
      await approval('call-2', 'web_search', 'approved', new Date(Date.now() + 3600_000));
      await approval('call-3', 'file_read', 'approved', new Date(Date.now() - 1000));
      await approval('call-4', 'shell_exec', 'rejected', new Date(Date.now() + 3600_000));
      await discovery.tick();
      const authorizations = (
        await app.inject({
          url: `/api/v1/sessions/${sessionId}/highlights?origin=system&type=authorization&includeDismissed=true`,
          headers: owner.headers
        })
      ).json() as { highlights: { title: string; currentStatus: string | null }[] };
      expect(authorizations.highlights).toHaveLength(5);
      expect(
        authorizations.highlights.find((row) => row.title === '授权使用 web_search')
      ).toMatchObject({ currentStatus: '有效' });
      expect(
        authorizations.highlights.find((row) => row.title === '授权使用 file_read')
      ).toMatchObject({
        currentStatus: '已到期'
      });
      expect(authorizations.highlights.some((row) => row.title === '授权使用 shell_exec')).toBe(
        false
      );

      // ---- model unavailability never breaks the event streams --------------------------------
      analyzerMode = 'throw';
      await insertItem('user_message', '我们决定再补充一轮验收。');
      await insertItem('agent_message', '已记录补充验收范围。');
      await discovery.tick();
      expect(
        (
          await app.inject({ url: '/api/v1/highlights/discovery-status', headers: owner.headers })
        ).json()
      ).toMatchObject({ discovery: { semantic: { status: 'failed' } } });
      expect(
        (
          await app.inject({
            url: `/api/v1/sessions/${sessionId}/highlights?origin=system&type=decision`,
            headers: owner.headers
          })
        ).json().total
      ).toBe(1);
      // The memory stream keeps working while the model is down.
      await memoryRow({ revision: 6, title: '发布策略', body: '第六版内容。' });
      await memoryVersion(6, { title: '发布策略', body: '第六版内容。', enabled: true });
      await discovery.tick();
      expect(
        (
          await app.inject({ url: '/api/v1/highlights/discovery-status', headers: owner.headers })
        ).json()
      ).toMatchObject({ discovery: { memory: { status: 'ok' } } });
      // Recovery: the analyzer returns and new exchanges land again.
      analyzerMode = 'ok';
      await discovery.retry(sessionId);
      await discovery.stop();
      await insertItem('user_message', '我们决定把发布时间定在月底。');
      await insertItem('agent_message', '已同步发布时间。');
      await discovery.tick();
      const decisionsAfter = (
        await app.inject({
          url: `/api/v1/sessions/${sessionId}/highlights?origin=system&type=decision`,
          headers: owner.headers
        })
      ).json() as { highlights: { excerpt: string }[]; total: number };
      expect(decisionsAfter.total).toBe(3);
      expect(decisionsAfter.highlights.some((row) => row.excerpt!.includes('再补充'))).toBe(true);
      expect(
        decisionsAfter.highlights.some((row) => row.excerpt!.includes('发布时间定在月底'))
      ).toBe(true);

      // Regression: source audience + history grants apply to every projection,
      // detail, counts, search and mutation. A mark never widens source access.
      const privateItem = await insertItem('user_message', '仅所有者可见的路线图秘密');
      await pool.query("UPDATE session_items SET audience='owner' WHERE id=$1", [privateItem]);
      const privateMark = await highlights.create(owner.actor, {
        scope: { kind: 'session', sessionId },
        type: 'quote',
        source: { kind: 'session_item', sessionId, itemId: privateItem }
      });
      expect(await highlights.read(other.actor, privateMark.id)).toBeNull();
      expect((await highlights.listPersonal(other.actor, { q: '路线图秘密' })).total).toBe(0);
      expect(
        (await highlights.listSession(other.actor, sessionId, { q: '路线图秘密' })).total
      ).toBe(0);
      await expect(highlights.setPinned(other.actor, privateMark.id, true)).rejects.toThrow();
      expect(
        (await highlights.listPersonal(other.actor, { origin: 'mine' })).highlights.every(
          (h) => h.actor.id === other.actor.userId
        )
      ).toBe(true);
      await pool.query(
        'UPDATE session_memberships SET history_grant=false,history_from_input_seq=1000 WHERE session_id=$1 AND principal_id=$2',
        [sessionId, other.actor.userId]
      );
      expect(await highlights.read(other.actor, wholeId)).toBeNull();
      expect((await highlights.listSession(other.actor, sessionId)).total).toBe(0);
      await expect(
        highlights.edit(other.actor, viewerMark.json().id, {
          expectedRevision: viewerMark.json().revision,
          title: '无历史权限不能编辑'
        })
      ).rejects.toThrow();
      await pool.query(
        'UPDATE session_memberships SET history_grant=true WHERE session_id=$1 AND principal_id=$2',
        [sessionId, other.actor.userId]
      );

      // Mixed pin/feature/time order must page exactly once with stable totals.
      const all = await highlights.listPersonal(owner.actor, { limit: 100 });
      const seen: string[] = [];
      let next: string | null = null;
      do {
        const page = await highlights.listPersonal(owner.actor, {
          limit: 2,
          ...(next ? { cursor: next } : {})
        });
        expect(page.total).toBe(all.total);
        seen.push(...page.highlights.map((h) => h.id));
        next = page.nextCursor;
      } while (next);
      expect(seen).toEqual(all.highlights.map((h) => h.id));
      expect(new Set(seen).size).toBe(seen.length);
      expect(
        seen.every((id) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
        )
      ).toBe(true);
      await highlights.setHidden(owner.actor, wholeId, true);
      expect(
        (await highlights.listSession(owner.actor, sessionId)).highlights.some(
          (h) => h.id === wholeId
        )
      ).toBe(false);
      expect(
        (await highlights.listProject(owner.actor, project.id)).highlights.some(
          (h) => h.id === wholeId
        )
      ).toBe(false);
      expect(
        (await highlights.listPersonal(owner.actor, { hidden: 'hidden' })).highlights.some(
          (h) => h.id === wholeId
        )
      ).toBe(true);
      await highlights.setHidden(owner.actor, wholeId, false);
      await highlights.setFeatured(owner.actor, wholeId, true);
      expect((await highlights.read(owner.actor, wholeId))?.featured).toBe(true);

      // Human title survives subsequent additive revisions; partial forgetting
      // physically removes copied text from titles, notes, quotes and op logs.
      const currentMemory = (await personalMemoryRows()).highlights.find(
        (h) => h.scope.kind === 'personal'
      )!;
      const currentView = (await highlights.read(owner.actor, currentMemory.id))!;
      await highlights.edit(owner.actor, currentView.id, {
        expectedRevision: currentView.revision,
        title: '人类整理的标题',
        note: '第六版内容。'
      });
      await memoryRow({ revision: 7, title: '发布策略', body: '第六版内容。\n新增一条计划。' });
      await memoryVersion(7, {
        title: '发布策略',
        body: '第六版内容。\n新增一条计划。',
        enabled: true
      });
      await discovery.tick();
      expect((await highlights.read(owner.actor, currentView.id))?.title).toBe('人类整理的标题');
      await memoryRow({ revision: 8, title: '发布策略', body: '新增一条计划。' });
      await memoryVersion(8, { title: '发布策略', body: '新增一条计划。', enabled: true });
      await discovery.tick();
      const derived = await pool.query(
        `SELECT to_jsonb(h)::text text FROM highlights h WHERE source_id=$1`,
        [recordId]
      );
      expect(derived.rows.every((row) => !row.text.includes('第六版内容'))).toBe(true);
      expect(
        (
          await pool.query(
            `SELECT to_jsonb(o)::text text FROM highlight_ops o JOIN highlights h ON h.id=o.highlight_id WHERE h.source_id=$1`,
            [recordId]
          )
        ).rows.every((row) => !row.text.includes('第六版内容'))
      ).toBe(true);
      expect((await highlights.read(owner.actor, currentView.id))?.canEdit).toBe(false);

      // Pause applies to semantic discovery only; durable jobs survive restart.
      await discovery.configure(sessionId, false);
      const pausedItem = await insertItem('user_message', '我们决定保留暂停期间的待整理内容。');
      await discovery.tick();
      expect(
        (
          await pool.query('SELECT status FROM highlight_discovery_jobs WHERE source_id=$1', [
            pausedItem
          ])
        ).rows[0]?.status
      ).toBe('pending');
      await discovery.configure(sessionId, true);
      const restarted = new HighlightsDiscovery(pool, highlights, {
        sessionItemVisibleSql,
        analyzer,
        semanticBudget: 50
      });
      await restarted.tick();
      expect(
        (
          await pool.query('SELECT status FROM highlight_discovery_jobs WHERE source_id=$1', [
            pausedItem
          ])
        ).rows[0]?.status
      ).toBe('done');
      // A later cancellation is an independent authoritative event, same grant.
      await pool.query(
        "UPDATE agent_run_tool_approvals SET status='cancelled',decided_at=now() WHERE run_id=$1 AND call_id='call-1'",
        [runId]
      );
      await restarted.tick();
      const revoke = (
        await highlights.listSession(owner.actor, sessionId, { type: 'authorization' })
      ).highlights;
      expect(
        revoke.some((h) => h.title === '撤销授权 web_search' && h.currentStatus === '已撤销')
      ).toBe(true);
      const before = (await pool.query('SELECT count(*)::int n FROM highlights')).rows[0].n;
      await restarted.tick();
      expect((await pool.query('SELECT count(*)::int n FROM highlights')).rows[0].n).toBe(before);

      // ---- personal overview isolation --------------------------------------------------------
      const ownerPersonal = (
        await app.inject({
          url: '/api/v1/highlights?includeDismissed=true',
          headers: owner.headers
        })
      ).json() as { highlights: { id: string }[] };
      expect(new Set(ownerPersonal.highlights.map((row) => row.id)).size).toBe(
        ownerPersonal.highlights.length
      );
      expect(ownerPersonal.highlights.some((row) => row.id === viewerMark.json().id)).toBe(true);
      await pool.query('DELETE FROM session_memberships WHERE session_id=$1 AND principal_id=$2', [
        sessionId,
        other.actor.userId
      ]);
      const otherPersonal = (
        await app.inject({
          url: '/api/v1/highlights?includeDismissed=true',
          headers: other.headers
        })
      ).json() as { highlights: { id: string }[] };
      await expect(highlights.dismiss(other.actor, viewerMark.json().id)).rejects.toThrow();
      expect(otherPersonal.highlights.some((row) => row.id === wholeId)).toBe(false);
      expect(otherPersonal.highlights.some((row) => row.id === viewerMark.json().id)).toBe(false);
      expect(
        (
          await app.inject({
            url: '/api/v1/highlights?q=可用性测试',
            headers: other.headers
          })
        ).json().total
      ).toBe(0);
      // Artifact marks bind an authorized delivered version; retries preserve identity.
      const fileItem = newEntityId();
      const resourceId = newEntityId();
      await pool.query(
        `INSERT INTO session_items(id,session_id,tenant_id,kind,audience,through_seq,payload)
         VALUES($1,$2,$3,'artifact_version','owner',9999,$4)`,
        [
          fileItem,
          sessionId,
          owner.actor.tenantId,
          JSON.stringify({ resourceId, versionRef: 'v2' })
        ]
      );
      const fileInput = {
        scope: { kind: 'session' as const, sessionId },
        type: 'file' as const,
        source: { kind: 'artifact_version' as const, sessionId, resourceId, versionRef: 'v2' },
        title: '发布计划.md'
      };
      const fileMark = await highlights.create(owner.actor, fileInput);
      expect((await highlights.create(owner.actor, fileInput)).id).toBe(fileMark.id);
      await expect(highlights.create(other.actor, fileInput)).rejects.toThrow();
      await expect(
        highlights.create(owner.actor, {
          ...fileInput,
          source: { ...fileInput.source, versionRef: 'v1' }
        })
      ).rejects.toThrow();
      await approval('tool:call:5', 'read_file', 'approved', new Date(Date.now() + 3600_000));
      await restarted.tick();
      expect(
        (
          await highlights.listSession(owner.actor, sessionId, { type: 'authorization' })
        ).highlights.some((h) => h.source.id === `${runId}:tool:call:5`)
      ).toBe(true);
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120000
);
