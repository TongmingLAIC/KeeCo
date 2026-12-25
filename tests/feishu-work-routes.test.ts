import { DatabaseSync } from 'node:sqlite';
import { setImmediate as settle } from 'node:timers/promises';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { OwnerItems, ownerItemTables } from '@keeco/execution-plane';
import { keePackageKey } from '@keeco/plugins/kee';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { sqliteEngine } from '@keeco/storage/driver';
import { residentAgentsTable, residentAgentStore } from '../apps/api/src/resident-agent-store.js';
import { mountFeishuWork } from '../apps/api/src/personal/feishu-work-routes.js';
import * as source from '../apps/api/src/personal/feishu-work-reader.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

it('guards the five Feishu work routes, activates a preview and detaches the owner pump on close', async () => {
  const database = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  const app = Fastify();
  const actor = { tenantId: newEntityId(), ownerId: newEntityId(), userId: newEntityId() };
  let login: typeof actor | null = null;
  app.addHook('onRequest', async (request) => {
    request.localActor = login;
  });
  const off = vi.fn();
  const registerOwnerReviewPump = vi.fn((_wake: () => void) => off);
  const text = '请确认交付日期';
  const read = vi.fn(async () => ({
    records: [
      { source: 'chat' as const, id: 'om_1', scope: 'oc_team', at: new Date().toISOString(), text }
    ],
    coverage: [
      { source: 'oc_team', checkedAt: new Date().toISOString(), read: 1, complete: true, gaps: [] }
    ],
    cursors: { userIdentity: 'bound' }
  }));
  const chats = [{ id: 'oc_team', name: '项目群' }];
  const searchChats = vi.fn(async () => chats);
  const factory = vi
    .spyOn(source, 'createFeishuWorkReader')
    .mockReturnValue({ read, verify: async () => {}, searchChats });
  try {
    const engine = sqliteEngine(database);
    for (const table of [residentAgentsTable, ...ownerItemTables])
      for (const sql of engine.createTable(table)) await engine.query(sql);
    const installationId = newEntityId(),
      workspaceId = newEntityId();
    await engine.query(
      `INSERT INTO resident_agents
      (id,tenant_id,owner_id,owner_user_id,package_key,package_version,agent_id,installation_id,home_session_id,status)
      VALUES (?,?,?,?,?,'1',?,?,?,'active')`,
      [
        newEntityId(),
        actor.tenantId,
        actor.ownerId,
        actor.userId,
        keePackageKey,
        newEntityId(),
        installationId,
        newEntityId()
      ]
    );
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const resolveActor = vi.fn(async () => actor);
    const host = {
      app,
      database,
      resolveActor,
      options: {},
      secrets: { box: async () => box },
      localAutomation: { service: { registerOwnerReviewPump } },
      residentAgentStore: residentAgentStore(engine),
      ownerItems: new OwnerItems(engine),
      config: { runtime: { workspaceId } },
      localAgents: {
        lifecycle: {
          resolveInstalledConfig: async () => ({ installation: { id: installationId } })
        }
      },
      sessions: {
        store: {
          getSession: async () => ({
            lifecycle: 'open',
            ownerType: 'human',
            ownerId: actor.userId,
            workspaceId
          }),
          listMemberships: async () => [
            { principalType: 'human', principalId: actor.userId, role: 'owner', status: 'active' }
          ]
        }
      },
      projects: { sessionProjects: async () => ({}) },
      generateOwnerText: async () =>
        JSON.stringify({ notes: [{ ref: 'e1', kind: 'request', quote: text }] })
    };
    await mountFeishuWork(host as unknown as Parameters<typeof mountFeishuWork>[0]);
    const wake = registerOwnerReviewPump.mock.calls[0]![0];
    wake();
    await settle();
    expect(resolveActor).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const routes = {
      '': '/api/v1/feishu/work',
      '/preview': '/api/v1/feishu/work/preview',
      '/respond': '/api/v1/feishu/work/respond',
      '/chats': '/api/v1/feishu/work/chats'
    };
    const paths = Object.keys(routes) as (keyof typeof routes)[];
    const call = (path: keyof typeof routes = '', payload?: Record<string, unknown>) =>
      app.inject({
        url: routes[path],
        ...(payload ? { method: 'POST' as const, payload } : { method: 'GET' as const })
      });
    for (const account of [
      null,
      ...Object.keys(actor).map((k) => ({ ...actor, [k]: newEntityId() }))
    ]) {
      login = account;
      for (const result of await Promise.all([call(), ...paths.map((p) => call(p, {}))])) {
        expect(result.statusCode).toBe(401);
        expect(result.headers['cache-control']).toBe('no-store');
      }
    }
    login = actor;
    const selection = { installationId: newEntityId(), connectionId: newEntityId() };
    const settings = {
      ...selection,
      chatIds: ['oc_team'],
      mail: 'off',
      approvals: false,
      timezone: 'Asia/Shanghai',
      briefTime: '08:30',
      leadMinutes: 30,
      notify: false,
      modelId: 'model'
    };
    const body = [
      { action: 'pause', revision: 0 },
      settings,
      { id: newEntityId(), revision: 1, action: 'track' },
      { ...selection, query: '项目' }
    ];
    for (const [i, path] of paths.entries())
      expect((await call(path, { ...body[i], ownerId: actor.ownerId })).statusCode).toBe(422);
    expect(searchChats).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect((await call()).json()).toMatchObject({ enabled: false, revision: 0 });
    expect((await call('/chats', body[3]!)).json()).toEqual({ chats });
    const { previewId } = (await call('/preview', settings)).json();
    expect(previewId).toBeTruthy();
    expect((await call('', { action: 'enable', revision: 0, previewId })).statusCode).toBe(200);
    await settle();
    const {
      findings: [{ id, revision }]
    } = (await call()).json();
    const response = await call('/respond', { id, revision, action: 'track' });
    expect(response.json()).toMatchObject({ findings: [{ id, state: 'open' }] });
    expect((await call('/respond', { id, revision, action: 'track' })).statusCode).toBe(409);
  } finally {
    factory.mockRestore();
    await app.close();
    await database.close();
  }
  expect(off).toHaveBeenCalledTimes(1);
});
