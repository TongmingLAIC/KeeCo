import { randomBytes } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { automationSignals, sqliteAutomationSignalReader } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { expect, it } from 'vitest';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { createPersonalLocalRoot } from './helpers/personal-local.js';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';
import { hostPluginBinding } from './helpers/host-plugin.js';
import { residentDocumentRead } from '../apps/api/src/personal/resident-document-read.js';
import { sqliteEngine } from '@keeco/storage';
import { residentAgentStore } from '../apps/api/src/resident-agent-store.js';

it('adopts a private Session, protects it and exposes the same installed Agent after pausing', async () => {
  const root = await createPersonalLocalRoot('keeco-resident-test-');
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((done, reject) =>
    socket.close((error) => (error ? reject(error) : done()))
  );
  const origin = `http://127.0.0.1:${port}`;
  const cookieName = 'resident_' + randomBytes(6).toString('hex');
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        server: { port },
        personal: { dataRoot: root.data },
        artifacts: { directory: root.artifacts },
        identity: { mode: 'local-default', localOrigin: origin, cookieName },
        logging: { level: 'error' }
      }),
      {
        admissionRuns: true,
        localPathSearchHome: root.work,
        hostKey: {
          id: 'isolated-resident-test',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-resident-test', key }),
          historical: async () => null,
          close: async () => {},
          chooseProjectDirectory: async () => null
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'resident-test' });
    const { userId, tenantId, ownerId } = boot.owner;
    const headers = { host: `127.0.0.1:${port}`, origin, cookie: `${cookieName}=${boot.token}` };
    const residents = residentAgentStore(sqliteEngine(host.runtime.context.sqliteDatabase));
    for (const url of ['/api/v1/auth/local-host', '/api/v1/auth/local-default']) {
      const login = await host.app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'x-keeco-local-bootstrap': '1' }
      });
      expect(login.statusCode, login.body).toBe(200);
    }
    expect(await residents.get(boot.owner, 'keeco.kee')).toBeNull();
    const inventory = await host.app.inject({
      url: '/api/v1/standard-plugins/installations',
      headers
    });
    expect(inventory.statusCode, inventory.body).toBe(200);
    expect(inventory.json()).not.toContainEqual(
      expect.objectContaining({
        revision: expect.objectContaining({ packageKey: '@keeco/plugins/documents' })
      })
    );
    const sessionId = newEntityId();
    const store = host.runtime.context.personalLocalSessions.store;
    const now = new Date();
    await store.createSession({
      sessionId,
      tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: userId,
      title: 'Existing conversation',
      now
    });
    await host.runtime.context.sqliteDatabase.query(
      "INSERT INTO session_aliases(tenant_id,source_kind,source_id,session_id,created_at) VALUES(?,'personal-companion',?,?,?)",
      [tenantId, ownerId, sessionId, now.toISOString()]
    );
    const url = '/api/v1/resident-agents/keeco.kee';
    const [created, replay] = await Promise.all([
      host.app.inject({ url, headers }),
      host.app.inject({ url, headers })
    ]);
    expect(created.statusCode, created.body).toBe(200);
    expect(replay.json()).toEqual(created.json());
    const view = created.json();
    expect(view).toMatchObject({ homeSessionId: sessionId, status: 'active', version: '2.2.5' });
    const history = () => host!.app.inject({ url: '/api/v1/sessions?historyOnly=true', headers });
    expect((await history()).json().sessions).not.toContainEqual(
      expect.objectContaining({ id: sessionId })
    );
    expect(view.skills).toHaveLength(5);
    const skills = await host.app.inject({ url: '/api/v1/skill/installed', headers });
    expect(skills.statusCode, skills.body).toBe(200);
    expect(
      skills
        .json()
        .data.filter(
          (entry: { source: { packageKey?: string } }) => entry.source.packageKey === 'keeco.kee'
        )
        .map((entry: { invocationName: string }) => entry.invocationName)
        .sort()
    ).toEqual(['attention', 'daily-brief', 'follow-through', 'get-to-know', 'stand-in']);
    expect(view.attention).toHaveLength(9);
    expect(view.attention).toContainEqual(
      expect.objectContaining({
        enabled: false,
        name: '关联飞书的待办变更',
        schedule: expect.objectContaining({ source: 'todos.feishu-changes@1', resource: 'owner' })
      })
    );
    expect(view.attention.filter((item: { enabled: boolean }) => item.enabled)).toHaveLength(5);
    const reminder = view.attention.find((item: { enabled: boolean }) => item.enabled);
    expect(reminder.reviewMode).toBe('remind');
    const changed = await host.app.inject({
      method: 'POST',
      url: '/api/v1/automation-tasks/update',
      headers,
      payload: {
        id: reminder.id,
        expectedDefinitionDigest: reminder.definitionDigest,
        patchFields: ['reviewMode'],
        reviewMode: 'draft'
      }
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toMatchObject({ reviewMode: 'draft', permission: 'request_approval' });

    const activity = await host.app.inject({
      url: '/api/v1/agent-activity/' + view.installationId,
      headers
    });
    expect(activity.statusCode, activity.body).toBe(200);
    expect(activity.json()).toEqual({
      runs: [],
      items: [],
      goals: [],
      ratings: [],
      nextCursor: null
    });
    const catalog = await host.app.inject({
      url: '/api/self/v1/agent-center/agents/mine',
      headers
    });
    expect(catalog.statusCode).toBe(200);
    expect(JSON.stringify(catalog.json())).toContain(view.agentId);
    const file = join(await realpath(root.work), '交流分享会.pptx');
    await writeFile(file, 'fixture');
    let searchRunId = '';
    const found = await invokeNativePeerTool(
      {
        runtime: host,
        headers,
        sessionId,
        approvalMode: 'always_ask',
        installationId: (await hostPluginBinding(host, 'sessions')).installationId
      },
      'local.paths.search',
      { name: '交流分享会', kind: 'file' },
      (id) => {
        searchRunId = id;
      }
    );
    expect(found).toMatchObject({ matches: [{ path: file, kind: 'file' }], partial: false });
    expect((await history()).json().sessions).toContainEqual(
      expect.objectContaining({ id: sessionId })
    );
    const residentRun = (await host.runs!.store.getRun(searchRunId))!;
    expect(residentRun.binding?.agent).toMatchObject({
      agentId: view.agentId,
      installationId: view.installationId
    });
    const selection = {
      documentId: newEntityId(),
      intent: 'analyze' as const,
      version: 1,
      digest: 'a'.repeat(64),
      format: 'pptx',
      slideId: 's1'
    };
    const inspect = { operation: 'inspect', arguments: { documentId: selection.documentId } };
    const canRead = residentDocumentRead(residents, async () => [selection]);
    expect(await canRead(residentRun, inspect)).toBe(true);
    expect(await canRead(residentRun, { ...inspect, operation: 'transact' })).toBe(false);
    expect(
      await canRead(residentRun, { ...inspect, arguments: { documentId: newEntityId() } })
    ).toBe(false);
    const wrong = {
      ...residentRun,
      binding: {
        ...residentRun.binding!,
        agent: { ...residentRun.binding!.agent!, installationId: newEntityId() }
      }
    };
    expect(await canRead(wrong, inspect)).toBe(false);
    for (const scopes of [null, [], [{ ...selection, intent: 'edit' as const }]]) {
      expect(await residentDocumentRead(residents, async () => scopes)(residentRun, inspect)).toBe(
        false
      );
    }
    const approvals = await host.app.inject({
      url: `/api/v1/runs/${searchRunId}/approvals`,
      headers
    });
    expect(approvals.json().approvals).toMatchObject([
      { capabilityId: 'local.paths.search', status: 'approved' }
    ]);
    await expect(store.setLifecycle({ tenantId }, sessionId, 'archived', 0, now)).rejects.toThrow(
      'resident_session_protected'
    );
    await expect(
      store.addMembership({
        sessionId,
        tenantId,
        principalType: 'agent',
        principalId: newEntityId(),
        role: 'viewer',
        historyGrant: false,
        now
      })
    ).rejects.toThrow('resident_session_protected');
    await expect(
      host.runtime.context.sqliteDatabase.query(
        'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
        [sessionId, tenantId, newEntityId(), userId, now.valueOf()]
      )
    ).rejects.toThrow('resident_session_protected');
    const paused = await host.app.inject({
      method: 'PATCH',
      url,
      headers,
      payload: { status: 'paused' }
    });
    expect(paused.statusCode, paused.body).toBe(200);
    expect(await canRead(residentRun, inspect)).toBe(false);
    expect(paused.json()).toMatchObject({
      id: view.id,
      installationId: view.installationId,
      status: 'paused'
    });
    await expect(
      host.runtime.context.sqliteDatabase.query(
        `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status,created_at,updated_at)
       VALUES(?,?,?,1,'service','execution-entry',?,'advance','{}','accepted',?,?)`,
        [
          newEntityId(),
          sessionId,
          tenantId,
          JSON.stringify({ onBehalfOf: { userId, source: 'automation' } }),
          now.toISOString(),
          now.toISOString()
        ]
      )
    ).rejects.toThrow('resident_agent_paused');
    const quietHours = { start: '22:00', end: '08:00', timeZone: 'Asia/Shanghai' };
    const retainedSettings = await host.app.inject({
      method: 'PATCH',
      url,
      headers,
      payload: { quietHours }
    });
    expect(retainedSettings.statusCode, retainedSettings.body).toBe(200);
    expect(retainedSettings.json()).toMatchObject({ quietHours, status: 'paused' });
    const database = host.runtime.context.sqliteDatabase;
    await database.query("UPDATE resident_agents SET package_version='1.0.0' WHERE id=?", [
      view.id
    ]);
    await database.query('UPDATE agents SET name=? WHERE id=?', ['"Kee"', view.agentId]);
    await database.query("UPDATE sessions SET title='Kee' WHERE id=?", [sessionId]);
    const upgraded = await host.app.inject({ url, headers });
    expect(upgraded.json()).toMatchObject({ id: view.id, version: view.version, status: 'paused' });
    expect(
      (await database.query('SELECT name FROM agents WHERE id=?', [view.agentId])).rows
    ).toEqual([{ name: '"KeeBot"' }]);
    expect((await store.getSession({ tenantId }, sessionId))?.title).toBe('KeeBot');
    const uninstall = await host.app.inject({
      method: 'POST',
      url: '/api/v1/agent-installations/uninstall?agentId=' + view.agentId,
      headers
    });
    expect(uninstall.statusCode).toBe(403);
    const privateRead = await host.app.inject({ url, headers: { host: headers.host, origin } });
    expect(privateRead.statusCode).toBe(401);

    const db = host.runtime.context.sqliteDatabase;
    const local = { provider: 'keeco', connection: 'manual', enabled: true };
    const startsAt = new Date(Date.now() + 60_000).toISOString();
    const endsAt = new Date(Date.now() + 180_000).toISOString();
    const agendaIds = [];
    for (const source of [
      local,
      local,
      { ...local, enabled: false },
      { ...local, provider: 'feishu', connection: 'connected' }
    ]) {
      const sourceId = newEntityId();
      const id = newEntityId();
      agendaIds.push(id);
      await db.query('INSERT INTO meeting_agenda_sources(id,owner_id,body) VALUES(?,?,?)', [
        sourceId,
        ownerId,
        JSON.stringify(source)
      ]);
      await db.query(
        'INSERT INTO meeting_agenda_events(id,owner_id,source_id,external_id,body) VALUES(?,?,?,?,?)',
        [
          id,
          ownerId,
          sourceId,
          id,
          JSON.stringify({ startsAt, endsAt, status: 'scheduled', title: id })
        ]
      );
    }
    const signals = automationSignals(sqliteAutomationSignalReader(db), 'sqlite', async (actor) =>
      actor.tenantId === tenantId && actor.userId === userId ? { tenantId, userId, ownerId } : null
    );
    const agenda = await signals.snapshot({ tenantId, userId }, 'calendar.changes@1', 'owner');
    expect(agenda).toHaveLength(2);
    expect(agenda).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: agendaIds[0],
          conflicts: [agendaIds[1]],
          link: '/session/agenda?event=' + agendaIds[0]
        }),
        expect.objectContaining({
          id: agendaIds[1],
          conflicts: [agendaIds[0]],
          link: '/session/agenda?event=' + agendaIds[1]
        })
      ])
    );
    await expect(
      signals.snapshot({ tenantId, userId: newEntityId() }, 'calendar.changes@1', 'owner')
    ).rejects.toThrow('automation_source_scope_unavailable');
  } finally {
    await host?.close();
    await root.cleanup();
  }
}, 60_000);
