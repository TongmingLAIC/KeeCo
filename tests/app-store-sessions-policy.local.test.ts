import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

it('applies the installed sessions switch to existing sessions, aliases and project views', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-sessions-policy-')),
    key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_sessions_policy'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    hostProfile: 'desktop' as const,
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, { ...options, admissionRuns: false });
    const trigger =
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name='kee_bind_conversation_run'";
    expect((await host.runtime.context.sqliteDatabase.query(trigger)).rows).toHaveLength(0);
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await host.runtime.context.sqliteDatabase.query(trigger)).rows).toHaveLength(0);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_sessions_policy=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const patch = (url: string, payload: object) =>
      host!.app.inject({ method: 'PATCH', url, headers, payload });

    // ---- application policy handle -------------------------------------------------
    const sessions = await hostPluginBinding(host, 'sessions');
    const setEnabled = (enabled: boolean) =>
      setHostPluginEnabled(host!, sessions.installationId, enabled);
    const expectDisabled = async (response: { statusCode: number; body: string }) => {
      expect(response.statusCode, response.body).toBe(503);
      expect(['session_application_unavailable', 'project_application_unavailable']).toContain(
        JSON.parse(response.body).error.code
      );
    };
    // ---- baseline: one real session through the management create path -------------
    // (The isolated host has no model configured, so first-input submission is
    // honestly refused by model admission — the permission matrix below asserts
    // the application guard, which fires before that admission.)
    const project = await post('/api/v1/projects', {
      name: '会话权限验收项目',
      commandKey: 'session-policy-project'
    });
    expect(project.statusCode, project.body).toBe(200);
    const projectId = project.json().project.id as string;
    const created = await post('/api/v1/sessions', {
      commandKey: 'policy-matrix-baseline',
      projectId,
      title: '权限验收基线会话'
    });
    expect(created.statusCode, created.body).toBe(201);
    const sessionId = created.json().sessionId as string;
    expect(sessionId).toBeTruthy();
    const projectSessions = await get(`/api/v1/projects/${projectId}/sessions`);
    expect(projectSessions.statusCode).toBe(200);
    expect(projectSessions.json().sessions.map((entry: { id: string }) => entry.id)).toEqual([
      sessionId
    ]);
    const projectQuery = { queries: [{ projectIds: [projectId] }] };
    const projectPages = await post('/api/v1/projects/session-pages', projectQuery);
    expect(projectPages.statusCode).toBe(200);
    expect(projectPages.json().pages[0].sessions.map((entry: { id: string }) => entry.id)).toEqual([
      sessionId
    ]);
    const database = () => host!.runtime.context.sqliteDatabase;
    const count = async (table: string) =>
      ((await database().query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0] as { n: number }).n;

    // ---- sessions.read gates every content-bearing read surface --------------------
    await setEnabled(false);
    await expectDisabled(await get('/api/v1/sessions'));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}`));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}/events`));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}/events?stream=1`));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}/items`));
    await expectDisabled(await get('/api/v1/session-attention'));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}/plan-review`));
    await expectDisabled(await get(`/api/v1/sessions/${sessionId}/fork-origin`));
    await expectDisabled(await get('/api/v1/session-aliases/collaboration/not-an-id'));
    await expectDisabled(
      await post(`/api/v1/sessions/${sessionId}/recovery`, {
        inputSeq: 1,
        expectedRevision: 0,
        expectedControlRevision: 0,
        expectedPolicyRevision: 0,
        expectedEventHead: 0
      })
    );
    await setEnabled(true);
    expect((await get('/api/v1/sessions')).statusCode).toBe(200);
    expect((await get(`/api/v1/sessions/${sessionId}`)).statusCode).toBe(200);

    // ---- alias family keeps its ORIGINAL authority (resolver recovery) ------
    // The legacy alias route family is covered by the same original
    // authority-facts resolver as the other Session routes; with the
    // permission allowed its answers are the original ones again.
    const tenantId = (
      (await database().query('SELECT tenant_id AS t FROM sessions LIMIT 1')).rows[0] as {
        t: string;
      }
    ).t;
    // A migration-shaped owned alias resolves to the current session.
    await database().query(
      'INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id, created_at) VALUES (?,?,?,?,?)',
      [tenantId, 'collaboration', 'legacy-owned-1', sessionId, new Date().toISOString()]
    );
    const resolved = await get('/api/v1/session-aliases/collaboration/legacy-owned-1');
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(resolved.json()).toEqual({ sessionId });
    // Unknown alias is the original not-found, not an authority failure.
    const unknown = await get('/api/v1/session-aliases/collaboration/never-seen');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error?.code).toBe('session_not_found');
    // Invalid source kind keeps the original validation refusal.
    const invalid = await get('/api/v1/session-aliases/bogus/legacy-owned-1');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error?.code).toBe('invalid_alias');
    // Another tenant's alias never resolves (original isolation).
    await database().query(
      'INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id, created_at) VALUES (?,?,?,?,?)',
      [
        '00000000-0000-0000-0000-000000000000',
        'collaboration',
        'foreign-1',
        sessionId,
        new Date().toISOString()
      ]
    );
    const foreign = await get('/api/v1/session-aliases/collaboration/foreign-1');
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error?.code).toBe('session_not_found');
    // Deny still fences the alias disclosure, and allow restores it.
    await setEnabled(false);
    await expectDisabled(await get(`/api/v1/projects/${projectId}/sessions`));
    await expectDisabled(await post('/api/v1/projects/session-pages', projectQuery));
    expect((await get(`/api/v1/projects/${projectId}`)).statusCode).toBe(200);
    await expectDisabled(await get('/api/v1/session-aliases/collaboration/legacy-owned-1'));
    await setEnabled(true);
    expect((await get('/api/v1/session-aliases/collaboration/legacy-owned-1')).statusCode).toBe(
      200
    );
    const restoredProjectPages = await post('/api/v1/projects/session-pages', projectQuery);
    expect(restoredProjectPages.statusCode).toBe(200);
    expect(
      restoredProjectPages.json().pages[0].sessions.map((entry: { id: string }) => entry.id)
    ).toEqual([sessionId]);

    const detail = (await get(`/api/v1/sessions/${sessionId}`)).json();
    await setEnabled(false);
    await expectDisabled(
      await post('/api/v1/sessions', {
        commandKey: 'disabled-create',
        projectId,
        title: '停用期间'
      })
    );
    await expectDisabled(
      await patch(`/api/v1/sessions/${sessionId}`, {
        title: '停用期间',
        expectedRevision: detail.session.revision
      })
    );
    await setEnabled(true);
    const renamed = await patch(`/api/v1/sessions/${sessionId}`, {
      title: '恢复后的会话',
      expectedRevision: detail.session.revision
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    // Deny never manufactured sessions: exactly the one created while allowed.
    expect(await count('sessions')).toBe(1);
  } finally {
    // Root removal must happen even when close() itself fails; original errors propagate.
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
