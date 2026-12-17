import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { SqlIdentityStore } from '@keeco/identity';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import { PgRunStore, createReferenceAssembly } from '@keeco/agent-runtime';
import { sealModelDispatchInput } from '@keeco/harness';
import { scopedMemoryLineageGuard, PgCoreMemoryProvider } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'uses one record authority for four scopes, account isolation, CAS, Session notes and runtime erasure',
  async () => {
    const config = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    const schema = `scoped_memory_${randomBytes(8).toString('hex')}`;
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-current-memory-'));
    const database = boundedTestDatabase(config.database!, schema);
    const pool = createPool(database, () => {}, 'keeco-local');
    let app: Awaited<ReturnType<typeof buildApp>>['app'] | undefined;
    try {
      await migrateTestSchema(pool, schema);
      app = (
        await buildApp(
          configSchema.parse({
            database,
            artifacts: { directory },
            identity: { cookieName: 'keeco_' + schema },
            logging: { level: 'error' },
            secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
          })
        )
      ).app;
      const register = async (email: string) => {
        const result = await app!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'memory-password-123' }
        });
        expect(result.statusCode, result.body).toBe(201);
        const raw = result.headers['set-cookie'];
        return { cookie: (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]! };
      };
      const alice = await register('alice-scope@example.test');
      const bob = await register('bob-scope@example.test');
      const historyOwner = await register('history-owner@example.test');
      const getScopes = async (headers: typeof alice) => {
        const r = await app!.inject({ url: '/api/v1/memory/scopes', headers });
        expect(r.statusCode, r.body).toBe(200);
        return r.json().scopes as { kind: string; id: string; writable: boolean }[];
      };
      const scope = (await getScopes(alice)).find((s) => s.kind === 'personal')!;
      const historyScope = (await getScopes(historyOwner)).find((s) => s.kind === 'personal')!;
      const historyUrl = `/api/v1/memory/document/history`;
      const historyQuery = `kind=personal&id=${historyScope.id}`;
      for (let revision = 1; revision <= 3; revision++) {
        const saved = await app.inject({
          method: 'POST',
          url: '/api/v1/memory/document',
          headers: historyOwner,
          payload: {
            scope: { kind: 'personal', id: historyScope.id },
            commandId: `history-${revision}`,
            expectedRevision: revision - 1,
            memory: { text: String(revision) + '忆'.repeat(999999) },
            private: true,
            enabled: true
          }
        });
        expect(saved.statusCode, saved.body).toBe(200);
      }
      const firstIndex = await app.inject({
        url: `${historyUrl}/index?${historyQuery}&limit=2`,
        headers: historyOwner
      });
      expect(firstIndex.statusCode, firstIndex.body).toBe(200);
      expect(firstIndex.json()).toMatchObject({
        items: [{ revision: 3 }, { revision: 2 }],
        nextBeforeRevision: 2
      });
      expect(Buffer.byteLength(firstIndex.body)).toBeLessThan(2048);
      expect(firstIndex.body).not.toContain('忆');
      const crossAccountWrite = await app.inject({
        method: 'POST',
        url: '/api/v1/memory/document',
        headers: bob,
        payload: {
          scope: { kind: 'personal', id: historyScope.id },
          commandId: 'forbidden-cross-account',
          expectedRevision: 3,
          memory: { text: 'must not replace another account' }
        }
      });
      expect(crossAccountWrite.statusCode).toBe(403);
      const lastIndex = await app.inject({
        url: `${historyUrl}/index?${historyQuery}&limit=2&beforeRevision=2`,
        headers: historyOwner
      });
      expect(lastIndex.statusCode, lastIndex.body).toBe(200);
      expect(lastIndex.json()).toMatchObject({
        items: [{ revision: 1 }],
        nextBeforeRevision: null
      });
      const highCursor = await app.inject({
        url: `${historyUrl}/index?${historyQuery}&beforeRevision=${Number.MAX_SAFE_INTEGER}&limit=2`,
        headers: historyOwner
      });
      expect(highCursor.statusCode, highCursor.body).toBe(200);
      expect(highCursor.json().items.map((item: { revision: number }) => item.revision)).toEqual([
        3, 2
      ]);
      for (const revision of [1, 2, 3]) {
        const version = await app.inject({
          url: `${historyUrl}/version?${historyQuery}&revision=${revision}`,
          headers: historyOwner
        });
        expect(version.statusCode).toBe(200);
        expect(version.json().version).toMatchObject({
          revision,
          erased: false,
          memory: { text: String(revision) + '忆'.repeat(999999) }
        });
      }
      for (const suffix of ['/index', '/version']) {
        const url = `${historyUrl}${suffix}?${historyQuery}${suffix === '/version' ? '&revision=1' : ''}`;
        expect((await app.inject({ url, headers: bob })).statusCode).toBe(403);
        expect((await app.inject({ url })).statusCode).toBe(401);
      }
      const missingVersion = await app.inject({
        url: `${historyUrl}/version?${historyQuery}&revision=100`,
        headers: historyOwner
      });
      expect(missingVersion.statusCode).toBe(404);
      expect(missingVersion.json().error.code).toBe('memory_history_version_missing');
      expect(
        (
          await app.inject({
            url: `${historyUrl}/version?${historyQuery}&revision=${Number.MAX_SAFE_INTEGER}`,
            headers: historyOwner
          })
        ).statusCode
      ).toBe(404);
      const erasedHistory = await app.inject({
        method: 'POST',
        url: '/api/v1/memory/records/forget',
        headers: historyOwner,
        payload: {
          scope: { kind: 'personal', id: historyScope.id },
          commandId: 'forget-history',
          expectedRevision: 3
        }
      });
      expect(erasedHistory.statusCode, erasedHistory.body).toBe(200);
      for (const revision of [1, 2, 3]) {
        const erased = await app.inject({
          url: `${historyUrl}/version?${historyQuery}&revision=${revision}`,
          headers: historyOwner
        });
        expect(erased.statusCode).toBe(200);
        expect(erased.json().version).toMatchObject({
          revision,
          erased: true,
          memory: { text: '' }
        });
      }
      expect(scope).toBeDefined();
      expect((await getScopes(alice)).some((s) => s.kind === 'team')).toBe(false);
      const root = '/api/v1/memory/records';
      const listUrl = `${root}?kind=personal&id=${scope.id}`;
      expect((await app.inject({ url: listUrl, headers: bob })).statusCode).toBe(403);
      const save = {
        commandId: 'create',
        expectedRevision: 0,
        scope: { kind: scope.kind, id: scope.id },
        title: '沟通偏好',
        body: '先写结论。\n完整原文。',
        enabled: true,
        private: false
      };
      const first = await app.inject({ method: 'POST', url: root, headers: alice, payload: save });
      expect(first.statusCode, first.body).toBe(200);
      const record = first.json();
      expect(
        (await app.inject({ method: 'POST', url: root, headers: alice, payload: save })).json()
      ).toMatchObject({ ...record, replayed: true });
      const changes = await Promise.all(
        ['A', 'B'].map((body) =>
          app!.inject({
            method: 'POST',
            url: root,
            headers: alice,
            payload: { ...save, commandId: body, id: record.id, expectedRevision: 1, body }
          })
        )
      );
      expect(changes.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const current = (await app.inject({ url: listUrl, headers: alice })).json().records[0];
      expect(current.revision).toBe(2);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: root,
            headers: alice,
            payload: { ...save, commandId: 'public', scope: { kind: 'global', id: 'public' } }
          })
        ).statusCode
      ).toBe(403);
      const own = (
        await pool.query<{ user_id: string; tenant_id: string }>(
          "SELECT m.user_id,m.tenant_id FROM identity_account_memberships m JOIN identity_tenants t ON t.id=m.tenant_id AND t.kind='personal' WHERE m.account_id=$1",
          [scope.id]
        )
      ).rows[0]!;
      const sessionId = newEntityId();
      await pgSessionStore(pool).createSession({
        sessionId,
        tenantId: own.tenant_id,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: own.user_id,
        title: 'task',
        now: new Date()
      });
      const provider = new PgCoreMemoryProvider(pool);
      const request = { tenantId: own.tenant_id, userId: own.user_id, sessionId };
      expect((await provider.readMaterials(request)).materials).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: current.body,
            source: expect.objectContaining({ id: record.id, revision: '2' })
          })
        ])
      );
      const historical = await provider.readMaterials(request);
      const sessionStore = pgSessionStore(pool);
      const liveSession = (await sessionStore.getSession({ tenantId: own.tenant_id }, sessionId))!;
      await sessionStore.setLifecycle(
        { tenantId: own.tenant_id },
        sessionId,
        'archived',
        liveSession.revision,
        new Date()
      );
      expect(await provider.authorizeInspection(request, historical)).toBe(true);
      await expect(provider.readMaterials(request)).rejects.toThrow('memory_destination_denied');
      expect(
        await provider.authorizeInspection({ ...request, runId: newEntityId() }, historical)
      ).toBe(false);
      const archivedSession = (await sessionStore.getSession(
        { tenantId: own.tenant_id },
        sessionId
      ))!;
      await sessionStore.setLifecycle(
        { tenantId: own.tenant_id },
        sessionId,
        'open',
        archivedSession.revision,
        new Date()
      );
      // Ordinary/native conversation logs remain readable; only current memory is adopted.
      const principal = {
        tenantId: own.tenant_id,
        workspaceId: 'default',
        subject: { kind: 'user' as const, id: own.user_id },
        source: 'http-session' as const,
        delegatedBy: null
      };
      const runs = new PgRunStore(pool);
      const guard = scopedMemoryLineageGuard(pool, runs, provider);
      const dispatches = [];
      for (const execution of ['legacy', 'harness'] as const) {
        const runId = newEntityId();
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,run_role,execution_kind)
        VALUES($1,$2,'default','test',$1,$1,'running',$3,$4,'{}','{}',1,'null','null',now(),now(),'root',$5)`,
          [runId, own.tenant_id, { principal, context: null }, { principal }, execution]
        );
        const destination = { ...request, sessionId: null, runId };
        const materials = await provider.readMaterials(destination);
        expect(materials.materials.some((m) => m.source.id === record.id)).toBe(true);
        const dispatch = {
          runId,
          iteration: 1,
          transcript: [],
          principal,
          scope: { tenantId: own.tenant_id, workspaceId: 'default' }
        };
        const assembly = createReferenceAssembly(dispatch, [
          { id: 'keeco.core-memory', version: '2', content: JSON.stringify(materials) }
        ]);
        if (execution === 'legacy')
          await pool.query(
            `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
        VALUES($1,$1,'task','model','succeeded','model.generate','1',$2,$1,1,'none','{}',now(),now())`,
            [runId, { context: { pack: { references: assembly } } }]
          );
        else
          await pool.query(
            `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent_recorded_at,receipt_recorded_at,intent,receipt)
        VALUES($1,'model','model','model','model','completed',now(),now(),$2,$3)`,
            [
              runId,
              sealModelDispatchInput({
                contextEvidence: [{ kind: 'keeco.references', value: assembly }]
              }),
              { outcome: 'succeeded', result: { text: 'derived reply' } }
            ]
          );
        await expect(guard.validate(dispatch)).resolves.toBeUndefined();
        dispatches.push(dispatch);
      }
      const privateRecord = await app.inject({
        method: 'POST',
        url: root,
        headers: alice,
        payload: {
          ...save,
          expectedRevision: undefined,
          commandId: 'private-tool',
          private: true,
          enabled: false
        }
      });
      expect(privateRecord.statusCode, privateRecord.body).toBe(200);
      const toolInput = {
        scope: 'personal' as const,
        text: '工具纠正',
        forget: false
      };
      const toolRequest = { ...request, sessionId: null, runId: dispatches[0]!.runId };
      await expect(provider.command(toolRequest, toolInput, 'disabled-tool')).rejects.toThrow(
        'memory_document_disabled'
      );
      // Disabled memory is absent from model context and must be enabled by the human editor.
      const enabled = await app.inject({
        method: 'POST',
        url: root,
        headers: alice,
        payload: {
          ...save,
          expectedRevision: undefined,
          commandId: 'enable-private-tool',
          private: true,
          enabled: true
        }
      });
      expect(enabled.statusCode, enabled.body).toBe(200);
      const written = await provider.command(toolRequest, toolInput, 'tool-retry');
      expect((await provider.command(toolRequest, toolInput, 'tool-retry')).replayed).toBe(true);
      expect(
        (await app.inject({ url: listUrl, headers: alice }))
          .json()
          .records.find((r: { id: string }) => r.id === written.id)
      ).toMatchObject({ private: true, enabled: true, body: '工具纠正' });
      await expect(
        provider.command({ ...toolRequest, delegated: true }, toolInput, 'delegated')
      ).rejects.toThrow('memory_write_destination_denied');
      const search = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        headers: { ...alice, 'x-keeco-context': own.user_id },
        payload: { query: '工具纠正', category: 'memory' }
      });
      expect(search.statusCode, search.body).toBe(200);
      expect(search.json().unavailable).toEqual([]);
      expect(search.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: written.id,
            kind: 'memory',
            href: '/memory/personal'
          })
        ])
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/search/query',
            headers: {
              ...bob,
              'x-keeco-context': (
                await app.inject({ url: '/api/v1/account/contexts', headers: bob })
              ).json().contexts[0].id
            },
            payload: { query: '工具纠正', category: 'memory' }
          })
        ).json().items
      ).toEqual([]);
      const deleted = await app.inject({
        method: 'POST',
        url: `${root}/forget`,
        headers: alice,
        payload: { commandId: 'forget', id: record.id, scope: save.scope }
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await provider.readMaterials(request)).materials).toHaveLength(0);
      for (const dispatch of dispatches)
        await expect(guard.validate(dispatch)).resolves.toBeUndefined();
      expect(
        (
          await pool.query('SELECT data FROM memory_versions WHERE record_id=$1', [record.id])
        ).rows.every((r) => r.data.body === null)
      ).toBe(true);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: root,
            headers: alice,
            payload: { ...save, commandId: 'revive', id: record.id, expectedRevision: 3 }
          })
        ).statusCode
      ).toBe(409);
      for (const retired of [
        '/api/self/v1/core-memory',
        '/api/self/v1/collaboration-memory',
        '/api/v1/memory-workbench/plugin/health'
      ]) {
        expect((await app.inject({ url: retired, headers: alice })).statusCode).toBe(404);
      }
      const note = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${sessionId}/memory`,
        headers: alice,
        payload: { text: '任务自己的记录', expectedRevision: 1 }
      });
      expect(note.statusCode, note.body).toBe(200);
      expect(
        (await app.inject({ url: `/api/v1/sessions/${sessionId}/memory`, headers: alice })).json()
          .text
      ).toBe('任务自己的记录');
      expect(
        (await app.inject({ url: `/api/v1/sessions/${sessionId}/memory`, headers: bob })).statusCode
      ).toBe(403);
      // A real team is separately authorized; creation does not transfer personal records.
      const team = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces',
        headers: alice,
        payload: { name: '测试团队' }
      });
      expect(team.statusCode, team.body).toBe(201);
      const teamScope = (await getScopes(alice)).find((s) => s.kind === 'team')!;
      expect(teamScope.writable).toBe(true);
      const teamSave = await app.inject({
        method: 'POST',
        url: root,
        headers: alice,
        payload: {
          ...save,
          commandId: 'team',
          scope: { kind: 'team', id: teamScope.id },
          title: '报告约定'
        }
      });
      expect(teamSave.statusCode, teamSave.body).toBe(200);
      expect(
        (await app.inject({ url: `${root}?kind=team&id=${teamScope.id}`, headers: bob })).statusCode
      ).toBe(403);
      expect((await getScopes(alice)).find((s) => s.kind === 'personal')?.id).toBe(scope.id);
      // Global scope is deployment-wide; only a current platform role can publish.
      const platformUserId = newEntityId();
      await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
        id: platformUserId,
        tenantId: '',
        email: 'platform@example.test',
        displayName: 'Platform',
        roles: ['system_admin'],
        passwordHash: 'unusable:test-platform'
      });
      await pool.query(
        `UPDATE identity_account_memberships SET account_id=(SELECT account_id FROM identity_account_memberships WHERE user_id=$2) WHERE user_id=$1`,
        [platformUserId, own.user_id]
      );
      const globalWrite = await app.inject({
        method: 'POST',
        url: root,
        headers: alice,
        payload: {
          ...save,
          commandId: 'publish-global',
          scope: { kind: 'global', id: 'public' },
          body: '公共约定'
        }
      });
      expect(globalWrite.statusCode, globalWrite.body).toBe(200);
      expect(
        (await app.inject({ url: `${root}?kind=global&id=public`, headers: bob })).json().records
      ).toEqual(expect.arrayContaining([expect.objectContaining({ body: '公共约定' })]));
      await pool.query(
        "DELETE FROM identity_user_roles WHERE user_id=$1 AND role_id IN(SELECT id FROM identity_roles WHERE code='system_admin')",
        [platformUserId]
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: root,
            headers: alice,
            payload: {
              ...save,
              commandId: 'revoked-publish',
              scope: { kind: 'global', id: 'public' }
            }
          })
        ).statusCode
      ).toBe(403);
      const agentId = newEntityId();
      // Agent memory has no separate lifecycle and cannot be written by another account.
      await pool.query(
        'INSERT INTO agents(id,tenant_id,name,created_by,updated_by) VALUES($1,$2,$3,$4,$4)',
        [agentId, own.tenant_id, JSON.stringify('助手'), own.user_id]
      );
      const agentScope = (await getScopes(alice)).find((s) => s.kind === 'agent')!;
      expect(agentScope.id).toBe(agentId);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: root,
            headers: alice,
            payload: { ...save, commandId: 'agent', scope: { kind: 'agent', id: agentScope.id } }
          })
        ).statusCode
      ).toBe(200);
      expect(
        (await app.inject({ url: `${root}?kind=agent&id=${agentScope.id}`, headers: bob }))
          .statusCode
      ).toBe(403);
    } finally {
      await app?.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  }
);
