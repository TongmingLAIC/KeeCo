import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  embeddedKnowledgeChunksTable,
  embeddedKnowledgeDatasetsTable,
  embeddedKnowledgeDocumentsTable,
  knowledgeBasesTable,
  knowledgeDocumentsTable
} from '@keeco/plugins/knowledge';
import { SqliteDatabase, schemaMismatches, sqliteEngine } from '@keeco/storage';
import {
  DEFAULT_SESSION_TITLE,
  openSqliteSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { registerManagementSessionMonitor } from '../apps/api/src/management-session-monitor.js';
import { managementRequestContext } from '../apps/api/src/management-credentials.js';

// The personal host's own migrated database, read by the same monitor the Web host mounts.
const tenant = newEntityId(),
  elsewhere = newEntityId(),
  admin = newEntityId(),
  member = newEntityId(),
  account = newEntityId();
const own = newEntityId(),
  other = newEntityId(),
  foreign = newEntityId(),
  run = newEntityId(),
  ledgerCall = newEntityId();
const cleanup: (() => Promise<unknown>)[] = [];
let database: SqliteDatabase, store: SqlSessionStore, app: FastifyInstance;
let permitted = true;
const get = (url: string) =>
  app.inject({ method: 'GET', url: '/api/v1/observability/sessions' + url });

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-monitor-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_monitor'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'isolated-monitor',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated-monitor', key }),
        historical: async () => null,
        close: async () => {}
      },
      admissionRuns: true
    }
  );
  expect(host.app.hasRoute({ method: 'GET', url: '/api/v1/observability/sessions' })).toBe(true);
  const file = host.layout.databaseFile;
  await host.close();
  database = await SqliteDatabase.open(file);
  cleanup.push(() => database.close());
  store = await openSqliteSessionStore(database);
  const now = new Date().toISOString();
  for (const id of [tenant, elsewhere])
    await database.query(
      "INSERT INTO identity_tenants(id,name,created_at) VALUES(?,'企业',?) ON CONFLICT DO NOTHING",
      [id, now]
    );
  for (const [id, name] of [
    [admin, '管理员甲'],
    [member, '成员乙']
  ] as const)
    await database.query(
      'INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [id, tenant, id + '@example.test', name, now, now]
    );
  await database.query('INSERT INTO identity_accounts(id,created_at) VALUES(?,?)', [account, now]);
  await database.query(
    'INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,created_at) VALUES(?,?,?,?,?)',
    [newEntityId(), member, account, tenant, now]
  );
  for (const [sessionId, tenantId, ownerId, title] of [
    [own, tenant, admin, '管理员会话'],
    [other, tenant, account, '研发评审'],
    [foreign, elsewhere, member, '其他范围私密会话']
  ] as const)
    await store.createSession({
      sessionId,
      tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId,
      title,
      titleSource: 'manual',
      now: new Date('2026-11-04T00:00:00Z')
    });
  await database.query(
    `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,
       input,budget,usage,lease_generation,barrier,driver_state,driver_version,created_at,updated_at,session_id)
     VALUES(?,?,'default','test',?,?,'running','{}','{}','{}',0,'{}','{}',0,?,?,?)`,
    [run, tenant, run, run, now, now, other]
  );
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const earlier = new Date(Date.now() - 1000).toISOString();
  const approvals: [string, string, string, string, string, string | null][] = [
    ['read', 'files.read', '读取授权', 'approved', later, member],
    ['write', 'files.write', '保存确认', 'pending', earlier, null],
    ...Array.from({ length: 20 }, (_, i): [string, string, string, string, string, null] => [
      'page-' + i,
      'files.read',
      '分页记录',
      'pending',
      later,
      null
    ])
  ];
  for (const [callId, tool, reason, status, expiresAt, decidedBy] of approvals)
    await database.query(
      `INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,
         arguments_json,reason,status,writer_fence,requested_at,expires_at,decided_at,decided_by)
       VALUES(?,?,?,?,'digest','{"secret":"must-not-leak"}',?,?,'test',?,?,?,?)`,
      [run, run, callId, tool, reason, status, now, expiresAt, decidedBy ? now : null, decidedBy]
    );
  await database.query(
    `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,
       idempotency_key,generation,attempt_count,side_effect,created_at,updated_at,approval)
     VALUES(?,?,?,'tool','intended','document.write','1','{}',?,0,0,'idempotent',?,?,?)`,
    [
      ledgerCall,
      run,
      ledgerCall,
      ledgerCall,
      now,
      now,
      JSON.stringify({
        status: 'rejected',
        reason: 'mandatory-confirmation',
        requestedAt: now,
        decidedAt: now,
        decidedBy: member,
        mode: 'always_ask'
      })
    ]
  );
  for (const [type, payload, audience] of [
    ['run.started', { runId: run }, 'members'],
    [
      'input.accepted',
      { runId: run, kind: 'steer', excerpt: 'PRIVATE_BODY', inputSeq: 1 },
      'owner'
    ],
    [
      'call.updated',
      {
        runId: run,
        kind: 'tool',
        tool: 'files.read',
        callId: 'read',
        approval: { status: 'approved' }
      },
      'owner'
    ]
  ] as const) {
    const eventId = newEntityId();
    await store.appendEvents({ tenantId: tenant }, other, [
      {
        eventId,
        type,
        source: { kind: 'run', id: run, eventId },
        actor: { type: 'human', id: account },
        audience,
        payload,
        occurredAt: new Date('2026-11-04T00:01:00Z')
      }
    ]);
  }
  app = Fastify();
  app.addHook('onRequest', (_req, _reply, done) =>
    managementRequestContext.run(
      { scope: { tenantId: tenant, userId: admin, name: '测试企业', roles: [] } },
      done
    )
  );
  registerManagementSessionMonitor(app, {
    engine: sqliteEngine(database),
    workspaceId: 'default',
    store,
    permits: async () => permitted
  });
  await app.ready();
  cleanup.push(() => app.close());
}, 120_000);
afterAll(async () => {
  for (const close of cleanup.reverse()) await close();
});

it('creates the knowledge tables the shared declarations describe', async () => {
  for (const table of [
    knowledgeBasesTable,
    knowledgeDocumentsTable,
    embeddedKnowledgeDatasetsTable,
    embeddedKnowledgeDocumentsTable,
    embeddedKnowledgeChunksTable
  ])
    expect(await schemaMismatches(sqliteEngine(database), table)).toEqual([]);
});

it('lists enterprise sessions with owners resolved through the membership and filters them', async () => {
  const all = (await get('')).json();
  expect(all.total).toBe(2);
  expect(JSON.stringify(all)).not.toContain(foreign);
  expect(all.sessions.find((s: { id: string }) => s.id === other)).toMatchObject({
    ownerId: account,
    ownerName: '成员乙',
    status: 'running',
    runId: run
  });
  const q =
    '?owner=' +
    encodeURIComponent('成员乙') +
    '&q=' +
    encodeURIComponent('研发') +
    '&status=running&from=2026-01-01T00:00:00Z&pageSize=1';
  expect((await get(q)).json()).toMatchObject({
    total: 1,
    sessions: [{ id: other, title: '研发评审' }]
  });
  expect((await get(q + '&page=2')).json()).toMatchObject({ total: 1, sessions: [] });
  expect((await get('?owner=' + encodeURIComponent('%'))).json().total).toBe(0);
  expect((await get('?status=idle')).json()).toMatchObject({ total: 1, sessions: [{ id: own }] });
  expect((await get('?from=2026-11-05T00:00:00Z&to=2026-11-03T00:00:00Z')).statusCode).toBe(400);
});

it('keeps derived titles out of metadata, search and stale cursors until full history is granted', async () => {
  const title = 'PRIVATE_FIRST_INPUT';
  const events = '/' + other + '/events';
  const grant = (historyGrant: boolean) =>
    store.addMembership({
      sessionId: other,
      tenantId: tenant,
      principalType: 'human',
      principalId: admin,
      role: 'viewer',
      historyGrant,
      historyFromInputSeq: historyGrant ? null : 2,
      now: new Date()
    });
  const revoke = () =>
    store.removeMembership({ tenantId: tenant }, other, 'human', admin, new Date());
  const expectHidden = async (contentAccess: boolean) => {
    const metadata = (await get('?q=' + other)).json();
    expect(metadata).toMatchObject({
      total: 1,
      sessions: [{ id: other, title: DEFAULT_SESSION_TITLE, status: 'running', runId: run }]
    });
    expect((await get('?q=' + title)).json()).toMatchObject({ total: 0, sessions: [] });
    expect((await get('/run-history?runId=' + run)).json().items).toMatchObject([
      { id: run, title: DEFAULT_SESSION_TITLE }
    ]);
    const detail = await get(events);
    expect(detail.json()).toMatchObject({
      title: DEFAULT_SESSION_TITLE,
      session: { id: other, title: DEFAULT_SESSION_TITLE },
      contentAccess
    });
    expect(detail.body).not.toContain(title);
  };
  try {
    await database.query('UPDATE sessions SET title=?,title_source=NULL WHERE id=?', [
      title,
      other
    ]);
    await expectHidden(false);
    await database.query("UPDATE sessions SET title_source='auto' WHERE id=?", [other]);
    await grant(false);
    await expectHidden(true);
    await revoke();
    await grant(true);
    expect((await get('?q=' + title)).json()).toMatchObject({
      total: 1,
      sessions: [{ id: other, title }]
    });
    expect((await get('/run-history?runId=' + run)).json().items).toMatchObject([
      { id: run, title }
    ]);
    const detail = (await get(events)).json();
    expect(detail).toMatchObject({ title, session: { title } });
    await revoke();
    expect(
      (await get(events + '?cursor=' + encodeURIComponent(detail.cursor))).json()
    ).toMatchObject({
      title: DEFAULT_SESSION_TITLE,
      reset: true,
      events: []
    });
    await expectHidden(false);
    await database.query(
      "UPDATE sessions SET title='明确指定标题',title_source='requested' WHERE id=?",
      [other]
    );
    expect((await get('?q=' + encodeURIComponent('明确指定标题'))).json()).toMatchObject({
      total: 1,
      sessions: [{ id: other, title: '明确指定标题' }]
    });
  } finally {
    await revoke();
    await database.query("UPDATE sessions SET title='研发评审',title_source='manual' WHERE id=?", [
      other
    ]);
  }
});

it('pages runtime and ledger authorizations together without tool arguments', async () => {
  const first = (await get('/' + other + '/authorizations')).json(),
    second = (await get('/' + other + '/authorizations?page=2')).json();
  expect(first.total).toBe(23);
  expect(first.authorizations).toHaveLength(20);
  expect(second.authorizations).toHaveLength(3);
  const all = [...first.authorizations, ...second.authorizations];
  expect(new Set(all.map((a: { callId: string }) => a.callId)).size).toBe(23);
  expect(all.find((a: { callId: string }) => a.callId === 'read')).toMatchObject({
    status: 'approved',
    decidedByName: '成员乙'
  });
  expect(all.find((a: { callId: string }) => a.callId === 'write').status).toBe('expired');
  expect(all.find((a: { callId: string }) => a.callId === ledgerCall)).toMatchObject({
    source: 'ledger',
    status: 'rejected',
    mode: 'always_ask',
    sideEffect: 'idempotent',
    decidedByName: '成员乙'
  });
  expect(JSON.stringify(all)).not.toContain('must-not-leak');
  expect(
    (await get(`/${other}/authorizations?runId=${run}&callId=${ledgerCall}`)).json().total
  ).toBe(1);
  expect((await get('/' + foreign + '/authorizations')).statusCode).toBe(404);
});

it('reads execution facts without private text and continues from its cursor', async () => {
  const r = (await get('/' + other + '/events')).json();
  expect(r.events).toHaveLength(3);
  expect(r.contentAccess).toBe(false);
  expect(r.session.ownerName).toBe('成员乙');
  expect(JSON.stringify(r)).not.toContain('PRIVATE_BODY');
  expect(r.events.at(-1)).toMatchObject({
    approval: 'approved',
    callId: 'read',
    at: '2026-11-04T00:01:00.000Z',
    requests: []
  });
  expect(
    (await get('/' + other + '/events?cursor=' + encodeURIComponent(r.cursor))).json().events
  ).toHaveLength(0);
});

it('lists runs with their session round and pages from the stored instant', async () => {
  const r = (await get('/run-history')).json();
  expect(r).toMatchObject({
    items: [
      {
        id: run,
        sessionId: other,
        status: 'running',
        ownerName: '成员乙',
        sessionRound: 1,
        awaitsApproval: true,
        awaitsAnswer: false,
        runtimeRevisionId: null
      }
    ],
    next: null
  });
  expect((await get('/run-history?beforeId=' + run)).statusCode).toBe(400);
  expect(
    (
      await get(`/run-history?beforeId=${run}&before=${encodeURIComponent(r.items[0].createdAt)}`)
    ).json().items
  ).toEqual([]);
});

it('cancels pending approvals of a finished run and stops after permission revocation', async () => {
  await database.query("UPDATE agent_runs SET status='canceled' WHERE id=?", [run]);
  const statuses = (await get('/' + other + '/authorizations'))
    .json()
    .authorizations.map((a: { status: string }) => a.status);
  expect(statuses).toContain('cancelled');
  expect(statuses).not.toContain('pending');
  permitted = false;
  try {
    for (const path of [
      '',
      '/run-history',
      '/' + other + '/events',
      '/' + other + '/authorizations'
    ])
      expect((await get(path)).statusCode).toBe(403);
  } finally {
    permitted = true;
  }
});
