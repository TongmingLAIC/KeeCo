import { existsSync } from 'node:fs';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  DEFAULT_SESSION_TITLE,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/plugins/sessions';
import { registerManagementSessionMonitor } from '../apps/api/dist/management-session-monitor.js';
import { managementRequestContext } from '../apps/api/dist/management-credentials.js';
import { gatewaySessionRequests } from '../apps/api/dist/management-session-traces.js';
import { postgresEngine } from '@keeco/storage';
import { openMigratedTestPool, testDatabaseConfigPath } from './helpers/bounded-test-database.js';

// Stored execution facts only. This suite never replaces or invokes a model.
const suite = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
suite('enterprise session monitoring', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  let pool: Pool, store: SqlSessionStore, app: FastifyInstance;
  const tenant = newEntityId(),
    elsewhere = newEntityId(),
    admin = newEntityId(),
    owner = newEntityId();
  const own = newEntityId(),
    other = newEntityId(),
    foreign = newEntityId(),
    run = newEntityId();
  let permitted = true;
  const get = (url: string) =>
    app.inject({ method: 'GET', url: '/api/v1/observability/sessions' + url });
  beforeAll(async () => {
    pool = await openMigratedTestPool(
      (await loadConfig(testDatabaseConfigPath)).database!,
      cleanup
    );
    store = pgSessionStore(pool);
    for (const [id, name] of [
      [admin, '管理员甲'],
      [owner, '成员乙']
    ])
      await pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$1||'@example.test',$3,'active','[]','!',now(),now())",
        [id, tenant, name]
      );
    for (const [sessionId, tenantId, ownerId, title] of [
      [own, tenant, admin, '管理员会话'],
      [other, tenant, owner, '研发评审'],
      [foreign, elsewhere, owner, '其他范围私密会话']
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
    await pool.query(
      "INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id) VALUES($1,$2,'default','test',$1,$1,'running','{}','{}','{}',0,'{}','{}',now(),now(),$3)",
      [run, tenant, other]
    );
    await pool.query(
      "INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,arguments_json,reason,status,writer_fence,expires_at,decided_at,decided_by) VALUES($1,$1,'read','files.read','digest','{\"secret\":\"must-not-leak\"}','读取授权','approved','test',now()+interval '1 hour',now(),$2),($1,$1,'write','files.write','digest',NULL,'保存确认','pending','test',now()-interval '1 second',NULL,NULL)",
      [run, owner]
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
          approval: { status: 'approved', reason: '读取授权' }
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
          actor: { type: 'human', id: owner },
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
      engine: postgresEngine(pool, { detached: true }),
      requests: gatewaySessionRequests(pool),
      workspaceId: 'default',
      store,
      permits: async () => permitted
    });
    await app.ready();
  }, 60000);
  afterAll(async () => {
    await app?.close();
    for (const close of cleanup.reverse()) await close();
  }, 30000);

  it('lists other members in the enterprise without exposing another scope', async () => {
    const r = await get('');
    expect(r.statusCode).toBe(200);
    expect(r.json().total).toBe(2);
    expect(r.json().sessions.map((s: { id: string }) => s.id)).toEqual(
      expect.arrayContaining([own, other])
    );
    expect(r.body).not.toContain(foreign);
    expect(r.json().sessions.find((s: { id: string }) => s.id === other).ownerName).toBe('成员乙');
  });
  it('combines owner, title, runtime state, time and consistent pagination', async () => {
    const { rows } = await pool.query<{ updated_at: Date }>(
      'SELECT updated_at FROM sessions WHERE id=$1',
      [other]
    );
    const t = rows[0]!.updated_at.getTime();
    const q =
      '?owner=' +
      encodeURIComponent('成员乙') +
      '&q=' +
      encodeURIComponent('研发') +
      '&status=running&from=' +
      new Date(t - 1000).toISOString() +
      '&to=' +
      new Date(t + 1000).toISOString() +
      '&pageSize=1';
    const r = (await get(q)).json();
    expect(r.total).toBe(1);
    expect(r.sessions[0]).toMatchObject({ id: other, title: '研发评审' });
    expect((await get(q + '&page=2')).json()).toMatchObject({ total: 1, sessions: [] });
    expect((await get('?owner=' + encodeURIComponent('%'))).json().total).toBe(0);
  });
  it.each(['auto', null])(
    'hides %s input-derived titles without hiding runtime metadata',
    async (source) => {
      const title = 'PRIVATE_FIRST_INPUT';
      try {
        await pool.query('UPDATE sessions SET title=$1,title_source=$2 WHERE id=$3', [
          title,
          source,
          other
        ]);
        expect((await get('?q=' + title)).json()).toMatchObject({ total: 0, sessions: [] });
        expect((await get('?q=' + other)).json()).toMatchObject({
          total: 1,
          sessions: [{ id: other, title: DEFAULT_SESSION_TITLE, status: 'running', runId: run }]
        });
        expect((await get('/run-history?runId=' + run)).json()).toMatchObject({
          items: [{ id: run, title: DEFAULT_SESSION_TITLE }]
        });
        expect((await get('/' + other + '/events')).json()).toMatchObject({
          title: DEFAULT_SESSION_TITLE,
          session: { title: DEFAULT_SESSION_TITLE },
          contentAccess: false
        });
      } finally {
        await pool.query("UPDATE sessions SET title='研发评审',title_source='manual' WHERE id=$1", [
          other
        ]);
      }
    }
  );
  it('rejects invalid query ranges and cursor reuse', async () => {
    expect((await get('?page=-1')).statusCode).toBe(400);
    expect((await get('?from=2026-11-05T00:00:00Z&to=2026-11-03T00:00:00Z')).statusCode).toBe(400);
    const r = (await get('/' + other + '/events')).json();
    expect(
      (await get('/' + own + '/events?cursor=' + encodeURIComponent(r.cursor))).statusCode
    ).toBe(400);
  });
  it('reads enterprise execution facts while enforcing private text visibility', async () => {
    const r = await get('/' + other + '/events');
    expect(r.statusCode).toBe(200);
    expect(r.json().events).toHaveLength(3);
    expect(r.json().session.ownerName).toBe('成员乙');
    expect(r.json().contentAccess).toBe(false);
    expect(r.body).not.toContain('PRIVATE_BODY');
    expect(r.json().events.at(-1)).toMatchObject({
      approval: 'approved',
      name: 'files.read',
      callId: 'read'
    });
    expect(
      (await get('/' + other + '/events?cursor=' + encodeURIComponent(r.json().cursor))).json()
        .events
    ).toHaveLength(0);
  });
  it('reads tool decisions, expiry and names without exposing tool arguments', async () => {
    const r = await get('/' + other + '/authorizations');
    expect(r.statusCode).toBe(200);
    expect(r.json().total).toBe(2);
    expect(
      r.json().authorizations.find((a: { callId: string }) => a.callId === 'read')
    ).toMatchObject({ status: 'approved', decidedByName: '成员乙', tool: 'files.read' });
    expect(
      r.json().authorizations.find((a: { callId: string }) => a.callId === 'write').status
    ).toBe('expired');
    expect(r.body).not.toContain('must-not-leak');
  });
  it('rejects cross-enterprise details and authorization reads', async () => {
    expect((await get('/' + foreign + '/events')).statusCode).toBe(404);
    expect((await get('/' + foreign + '/authorizations')).statusCode).toBe(404);
  });
  it('invalidates previous event results when policy changes', async () => {
    const r = (await get('/' + other + '/events')).json();
    await pool.query('UPDATE sessions SET policy_revision=policy_revision+1 WHERE id=$1', [other]);
    expect(
      (await get('/' + other + '/events?cursor=' + encodeURIComponent(r.cursor))).json()
    ).toMatchObject({ reset: true, events: [] });
  });
  it('resolves a current account owner through the enterprise membership', async () => {
    const account = newEntityId(),
      session = newEntityId();
    await pool.query("INSERT INTO identity_accounts(id,status) VALUES($1,'active')", [account]);
    await pool.query('DELETE FROM identity_account_memberships WHERE user_id=$1', [owner]);
    await pool.query(
      "INSERT INTO identity_account_memberships(user_id,account_id,tenant_id,status) VALUES($1,$2,$3,'linked')",
      [owner, account, tenant]
    );
    await store.createSession({
      sessionId: session,
      tenantId: tenant,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: account,
      title: '账号所属会话',
      now: new Date()
    });
    expect(
      (await get('?q=' + session + '&owner=' + encodeURIComponent('成员乙'))).json()
    ).toMatchObject({ total: 1, sessions: [{ ownerId: account, ownerName: '成员乙' }] });
  });
  it('includes ledger authorizations and pages all authorization sources consistently', async () => {
    const call = newEntityId();
    await pool.query(
      "INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,attempt_count,side_effect,created_at,updated_at,approval) VALUES($1,$2,$1,'tool','intended','document.write','1','{}',$1,0,0,'idempotent',now(),now(),$3)",
      [
        call,
        run,
        {
          requestDigest: 'a'.repeat(64),
          status: 'rejected',
          reason: 'mandatory-confirmation',
          requestedAt: new Date().toISOString(),
          decidedAt: new Date().toISOString(),
          decidedBy: owner,
          mode: 'always_ask'
        }
      ]
    );
    for (let i = 0; i < 20; i++)
      await pool.query(
        "INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,reason,status,writer_fence,expires_at) VALUES($1,$1,$2,'files.read','digest','分页记录','pending','test',now()+interval '1 hour')",
        [run, 'page-' + i]
      );
    const first = (await get('/' + other + '/authorizations')).json(),
      second = (await get('/' + other + '/authorizations?page=2')).json();
    expect(first.total).toBe(23);
    expect(first.authorizations).toHaveLength(20);
    expect(second.authorizations).toHaveLength(3);
    const all = [...first.authorizations, ...second.authorizations];
    expect(new Set(all.map((a: { callId: string }) => a.callId)).size).toBe(23);
    expect(all.find((a: { callId: string }) => a.callId === call)).toMatchObject({
      source: 'ledger',
      status: 'rejected',
      mode: 'always_ask',
      sideEffect: 'idempotent',
      decidedByName: '成员乙'
    });
  });
  it('matches exact model requests through their run and counts recovery attempts only once', async () => {
    const attempt = newEntityId();
    const requestId = 'attempt:' + attempt;
    const recovery = requestId + ':recovery:1';
    await pool.query(
      "INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state) VALUES($1,'monitor-model',$2,'provider','model','completed')",
      [run, attempt]
    );
    for (const id of [requestId, recovery, recovery + ':other']) {
      await pool.query(
        'INSERT INTO request_traces(request_id,tenant_id,user_id) VALUES($1,$2,$3)',
        [id, tenant, owner]
      );
    }
    await pool.query(
      "INSERT INTO trace_archive_ledger(tenant_id,request_id,archive_key,sha256,bytes,user_id,status,created_at) VALUES($1,$2,'key','digest',1,$3,'failed',now())",
      [tenant, recovery, owner]
    );
    expect((await get('?q=' + encodeURIComponent(recovery))).json()).toMatchObject({
      total: 1,
      sessions: [{ id: other, requestCount: 2 }]
    });
    expect((await get('?q=' + encodeURIComponent(recovery + ':other'))).json().total).toBe(0);
    const eventId = newEntityId();
    await store.appendEvents({ tenantId: tenant }, other, [
      {
        eventId,
        type: 'call.updated',
        source: { kind: 'run', id: run, eventId },
        actor: { type: 'agent', id: run },
        payload: { kind: 'model', callId: 'monitor-model' },
        occurredAt: new Date()
      }
    ]);
    const event = (await get('/' + other + '/events'))
      .json()
      .events.find((e: { callId?: string }) => e.callId === 'monitor-model');
    expect(event.requests).toEqual([requestId, recovery]);
    expect(event.requestFacts[0]).toMatchObject({ input: null, output: null });
    await pool.query(
      "UPDATE request_traces SET response_snapshot=jsonb_build_object('usageReported',true),completion_tokens=12 WHERE request_id=$1",
      [requestId]
    );
    const reported = (await get('/' + other + '/events'))
      .json()
      .events.find((e: { callId?: string }) => e.callId === 'monitor-model');
    expect(reported.requestFacts[0]).toMatchObject({ input: 0, output: 12 });
  });
  it('returns enterprise session runs and validates the cursor as a pair', async () => {
    const r = await get('/run-history');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      items: [{ id: run, sessionId: other, runtimeRevisionId: null, status: 'running' }],
      next: null
    });
    expect((await get('/run-history?beforeId=' + run)).statusCode).toBe(400);
    expect(
      (
        await get(
          '/run-history?beforeId=' +
            run +
            '&before=' +
            encodeURIComponent(r.json().items[0].createdAt)
        )
      ).json().items
    ).toEqual([]);
  });
  it('shows terminal-run pending approvals as cancelled', async () => {
    await pool.query("UPDATE agent_runs SET status='canceled' WHERE id=$1", [run]);
    const result = (await get('/' + other + '/authorizations')).json();
    expect(result.authorizations.some((a: { status: string }) => a.status === 'pending')).toBe(
      false
    );
    expect(result.authorizations.some((a: { status: string }) => a.status === 'cancelled')).toBe(
      true
    );
  });
  it('stops all enterprise reads after management permission revocation', async () => {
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
  it('associates native request UUIDs with their logical attempt in hot and archived traces', async () => {
    const attempt = newEntityId(),
      hot = newEntityId(),
      cold = newEntityId();
    const logical = 'attempt:' + attempt;
    await pool.query(
      "INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state) VALUES($1,'native-monitor',$2,'provider','model','completed')",
      [run, attempt]
    );
    await pool.query(
      "INSERT INTO request_traces(request_id,tenant_id,user_id,request_snapshot) VALUES($1,$2,$3,jsonb_build_object('logicalRequestId',$4::text))",
      [hot, tenant, owner, logical]
    );
    await pool.query(
      "INSERT INTO trace_archive_ledger(tenant_id,request_id,archive_key,sha256,bytes,user_id,status,created_at,logical_request_id) VALUES($1,$2,'native-key','digest',1,$3,'succeeded',now(),$4)",
      [tenant, cold, owner, logical]
    );
    for (const id of [hot, cold])
      expect((await get('?q=' + id)).json()).toMatchObject({ total: 1, sessions: [{ id: other }] });
    const eventId = newEntityId();
    await store.appendEvents({ tenantId: tenant }, other, [
      {
        eventId,
        type: 'call.updated',
        source: { kind: 'run', id: run, eventId },
        actor: { type: 'agent', id: run },
        payload: { kind: 'model', callId: 'native-monitor' },
        occurredAt: new Date()
      }
    ]);
    const event = (await get('/' + other + '/events'))
      .json()
      .events.find((e: { callId?: string }) => e.callId === 'native-monitor');
    expect(new Set(event.requests)).toEqual(new Set([hot, cold]));
  });
});
