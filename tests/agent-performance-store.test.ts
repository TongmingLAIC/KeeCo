import { DatabaseSync } from 'node:sqlite';
import {
  harnessDomains,
  harnessObservationSchema,
  type MonitorStep,
  type SessionItemView
} from '@keeco/contracts';
import { SessionEventReader, SqlSessionStore } from '@keeco/session';
import { applyMonitorTimingSchema, applyRunLedgerSchema } from '@keeco/local-schema';
import { createMonitorTimingStore } from '@keeco/monitor/timings';
import { readAgentTimeline } from '../apps/api/src/storage/agent-timeline.js';
import { afterEach, expect, it, vi } from 'vitest';
import { sqliteEngine } from '@keeco/storage/driver';
import { readAgentPerformance } from '../apps/api/src/storage/agent-performance.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import {
  RUN_STORE_SCHEMA_SQL,
  RUN_EVIDENCE_COLUMNS_SQL,
  RUN_PRINCIPAL_COLUMNS_SQL
} from '../packages/agent-runtime/src/store/sqlite-schema.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

const actor = { tenantId: 'tenant', userId: 'user', ownerId: 'owner' };
const since = '2026-01-01T00:00:00.000Z';
const end = '2026-01-01T00:00:02.000Z';
const window = { limit: 50, since, includeUsage: true };
const usageEvents =
  'usage_events(id,tenant_id,subject_user_id,account_id,created_at,logical_request_id,request_id,total_tokens,error_code,cost_decimal,cost_micros,currency)';
const questions =
  'session_questions(tenant_id,session_id,question_id,asked_by_run,source_input_seq,blocking,status,created_at,answered_at,question)';
const close: MobileSqliteDriver[] = [];
afterEach(async () => {
  for (const db of close.splice(0)) await db.close();
});

it.each([false, true])(
  'preserves timing rows across upgrades (strategy column: %s)',
  async (withStrategy) => {
    const db = new DatabaseSync(':memory:');
    const driver = MobileSqliteDriver.open(new NodeSqliteBinding(':memory:', db));
    close.push(driver);
    db.exec("CREATE TABLE agent_runs (id TEXT PRIMARY KEY); INSERT INTO agent_runs VALUES ('r')");
    await driver.migrate('monitor-run-timings', 1, [
      {
        sql: `CREATE TABLE monitor_run_timings (id TEXT PRIMARY KEY, run_id TEXT REFERENCES agent_runs(id) ON DELETE CASCADE NOT NULL, phase TEXT NOT NULL, started_at TEXT NOT NULL, elapsed_ms INTEGER NOT NULL, error_code TEXT${withStrategy ? ', strategy_version TEXT' : ''})`
      },
      {
        sql: 'CREATE INDEX monitor_run_timings_lookup ON monitor_run_timings (run_id, started_at, id)'
      }
    ]);
    db.exec(
      `INSERT INTO monitor_run_timings VALUES ('t','r','context','${since}',12,NULL${withStrategy ? ",'original'" : ''})`
    );
    await applyMonitorTimingSchema(driver);
    await applyMonitorTimingSchema(driver);
    expect(
      db.prepare('SELECT elapsed_ms, strategy_version FROM monitor_run_timings').all()
    ).toEqual([{ elapsed_ms: 12, strategy_version: withStrategy ? 'original' : null }]);
  }
);

async function fixture() {
  const db = new DatabaseSync(':memory:');
  const driver = MobileSqliteDriver.open(new NodeSqliteBinding(':memory:', db));
  close.push(driver);
  const engine = sqliteEngine(driver);
  db.exec(RUN_STORE_SCHEMA_SQL + RUN_EVIDENCE_COLUMNS_SQL + RUN_PRINCIPAL_COLUMNS_SQL);
  db.exec(`
    CREATE TABLE sessions(id TEXT,tenant_id TEXT,workspace_id TEXT,lifecycle TEXT,next_input_seq INTEGER,title TEXT,title_source TEXT);
    INSERT INTO sessions VALUES('session','tenant','work','open',8,'private-title','automatic');
    CREATE TABLE session_memberships(session_id TEXT,tenant_id TEXT,principal_type TEXT,principal_id TEXT,status TEXT,history_grant INTEGER, history_from_input_seq INTEGER,role TEXT);
    CREATE TABLE session_questions(tenant_id TEXT,session_id TEXT,question_id TEXT,asked_by_run TEXT,source_input_seq INTEGER,blocking TEXT,status TEXT,created_at TEXT,answered_at TEXT,question TEXT,answered_by_type TEXT);
    CREATE TABLE session_inputs(id TEXT,tenant_id TEXT,session_id TEXT,input_seq INTEGER,kind TEXT,status TEXT,claimed_by_run TEXT,adopted_by_run TEXT,created_at TEXT,actor_type TEXT);
    INSERT INTO session_memberships VALUES('session','tenant','human','user','active',0,5,'owner');
    CREATE TABLE session_events(session_id TEXT,seq INTEGER,source_id TEXT,source_kind TEXT,type TEXT,audience TEXT,payload TEXT,occurred_at TEXT,
      event_id TEXT,schema_version INTEGER DEFAULT 1,source_event_id TEXT,actor_type TEXT,actor_id TEXT,
      cause TEXT,item_id TEXT,item_revision INTEGER,PRIMARY KEY(session_id,seq));
    CREATE TABLE usage_events(id TEXT,tenant_id TEXT,subject_user_id TEXT,account_id TEXT,created_at TEXT,logical_request_id TEXT,request_id TEXT,total_tokens INTEGER,error_code TEXT,cost_decimal TEXT,cost_micros INTEGER,currency TEXT,
      protocol TEXT DEFAULT 'anthropic.messages',prompt_tokens INTEGER DEFAULT 0,completion_tokens INTEGER DEFAULT 0,usage_detail TEXT DEFAULT '{}');
    CREATE INDEX usage_events_tenant_time_idx ON usage_events(tenant_id, created_at, id);`);
  await applyMonitorTimingSchema(driver);
  await applyRunLedgerSchema(driver);
  const submit = db.prepare(`INSERT INTO agent_runs
    (id,tenant_id,workspace_id,session_id,run_role,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
    VALUES(?, 'tenant','work','session',?,'local',?,'digest','succeeded',?,?,'{}','{}',1,'{}','{}',?,?)`);
  const run = (id: string, seq = 5, role = 'root', ownerId = 'owner') =>
    submit.run(
      id,
      role,
      id,
      JSON.stringify({
        prompt: 'private-input',
        principal: { subject: { kind: 'user', id: 'user' }, localOwnerAuthentication: { ownerId } },
        sessionContext: { sourceInputSeq: seq }
      }),
      JSON.stringify({ model: { identifier: 'a-model' } }),
      since,
      end
    );
  run('run');
  const insert = db.prepare(`INSERT INTO agent_call_correlations
    (run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent,intent_recorded_at,receipt,receipt_recorded_at)
    VALUES('run',?,?,?,?,'completed',?,?,?,?)`);
  const call = (id: string, kind: string, override = {}, error = false, name = kind) =>
    insert.run(
      id,
      id,
      name,
      kind,
      JSON.stringify(
        kind === 'tool'
          ? {
              activity: 'webRead',
              sideEffect: 'none',
              executionPin: { capability: 'web.fetch' },
              arguments: { url: 'private-url' },
              ...override
            }
          : { request: { messages: ['private-message'] }, ...override }
      ),
      since,
      JSON.stringify({
        outcome: 'succeeded',
        result: { isError: error, content: 'private-result' },
        ...(kind === 'model' ? { usage: { totalTokens: 99 } } : {})
      }),
      end
    );
  return { db, engine, call, run, driver };
}

it('projects only admitted calls for the current owner, history range and workspace', async () => {
  const { db, engine, call, run } = await fixture();
  run('earlier', 4);
  run('foreign', 6, 'root', 'other');
  run('child', 6, 'child');
  call('a', 'model');
  call('b', 'model', { entry: { phase: 'prepared' } });
  call('c', 'model', {}, false, 'bridge-settlement');
  call('d', 'tool', { notDispatched: true });
  call('e', 'tool', {}, true);
  call('f', 'tool');
  call('g', 'tool', { arguments: { url: 'different' } });
  call('h', 'tool', { sideEffect: 'idempotent' });
  call('i', 'tool', { executionPin: undefined });
  call('j', 'tool', { executionPin: undefined });
  db.exec(`INSERT INTO ${usageEvents} VALUES
    ('1','tenant','user',NULL,'${end}','attempt:a','u',99,NULL,'0.123456789012',NULL,'CNY'),
    ('2','tenant','user',NULL,'${end}','attempt:a:recovery:1','v',99,NULL,NULL,3,'CNY'),
    ('3','tenant','other',NULL,'${end}','attempt:a','w',99,NULL,'99',NULL,'CNY'),
    ('4','tenant','user',NULL,'${end}','attempt:a:recovery:1:more','z',99,NULL,'99',NULL,'CNY')`);
  const read = vi.spyOn(engine, 'query');
  const result = await readAgentPerformance(engine, actor, 'work', window);
  expect(result.runs).toHaveLength(1);
  expect(result.runs[0]).toMatchObject({
    runId: 'run',
    title: '新的会话',
    model: 'a-model',
    status: 'succeeded',
    calls: [
      { kind: 'model', tokens: 99 },
      { kind: 'tool', outcome: 'failed', read: true, repeatedRead: false },
      { kind: 'tool', outcome: 'succeeded', read: true, repeatedRead: true },
      { kind: 'tool', read: true, repeatedRead: false },
      { kind: 'tool', outcome: 'succeeded' },
      { kind: 'tool', read: true },
      { kind: 'tool', read: true }
    ],
    costs: [
      { currency: 'CNY', costDecimal: '0.000003000000' },
      { currency: 'CNY', costDecimal: '0.123456789012' }
    ]
  });
  expect(result.runs[0]?.calls.filter((call) => call.repeatedRead)).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('private-');
  expect(
    JSON.stringify(await Promise.all(read.mock.results.map((row) => row.value)))
  ).not.toContain('private-url');
  expect((await readAgentPerformance(engine, actor, 'wrong', window)).runs).toEqual([]);
  expect(
    (await readAgentPerformance(engine, { ...actor, userId: 'someone' }, 'work', window)).runs
  ).toEqual([]);
  db.exec("UPDATE session_memberships SET status='removed'");
  expect((await readAgentPerformance(engine, actor, 'work', window)).runs).toEqual([]);
});

it('limits each run, skips usage when unauthorized, and rechecks session visibility before returning', async () => {
  const { db, engine, call, run } = await fixture();
  db.exec('UPDATE session_memberships SET history_grant=1; DROP TABLE usage_events');
  run('another', 1, 'continuation');
  call('000', 'model');
  for (let i = 1; i <= 128; i++) call(String(i), 'tool');
  const options = { ...window, includeUsage: false, limit: 1 };
  const result = await readAgentPerformance(engine, actor, 'work', options);
  expect(result.usageVisible).toBe(false);
  expect(result.truncated).toBe(true);
  expect(result.runs[0]).toMatchObject({ title: 'private-title', partial: true });
  expect(result.runs[0]?.calls).toHaveLength(128);
  expect(result.runs[0]?.calls[0]).not.toHaveProperty('tokens');
  const query = engine.query;
  vi.spyOn(engine, 'query').mockImplementation(async (sql, params) => {
    const rows = await query(sql, params);
    if (sql.includes('agent_call_correlations'))
      db.exec("UPDATE sessions SET lifecycle='tombstoned'");
    return rows;
  });
  expect((await readAgentPerformance(engine, actor, 'work', options)).runs).toEqual([]);
});

it('adds exact currency costs across children, retries and linked continuations without crossing grants or turns', async () => {
  const { db, engine, run, call } = await fixture();
  run('answer', 6, 'continuation');
  run('later', 7, 'continuation');
  run('assisted');
  run('child', 6, 'child');
  run('other', 6, 'continuation', 'different');
  run('old', 4, 'continuation');
  db.exec(`
    UPDATE agent_runs SET input=json_set(input,'$.sessionContext.continuationRunId','run')
      WHERE id IN ('answer','other','old');
    UPDATE agent_runs SET parent_run_id='answer' WHERE id='child';
    CREATE TABLE data_model_traces(id TEXT,request_id TEXT,record TEXT);
    INSERT INTO data_model_traces VALUES ('aux','aux','{"tenantId":"tenant","userId":"user","startedAt":"${end}","requestSummary":{"invocation":{"runId":"child"}}}');
    INSERT INTO data_model_traces VALUES ('single','single','{"tenantId":"tenant","userId":"user","startedAt":"${end}","requestSummary":{"invocation":{"runId":"assisted"}}}');
  `);
  for (const id of ['run', 'answer', 'child', 'later', 'old', 'other']) {
    call(id, 'model');
    db.prepare('UPDATE agent_call_correlations SET run_id=? WHERE call_id=?').run(id, id);
  }
  db.exec(`
    INSERT INTO ${usageEvents} VALUES
      ('1','tenant','user',NULL,'${end}','attempt:run','a',1,NULL,'0.000000000001',NULL,'USD'),
      ('2','tenant','user',NULL,'${end}','attempt:run:recovery:1','b',1,NULL,'0.000000000001',NULL,'USD'),
      ('3','tenant','user',NULL,'${end}','attempt:answer','c',1,NULL,'1.000000000001',NULL,'USD'),
      ('4','tenant','user',NULL,'${end}','attempt:child','d',1,NULL,NULL,17,'CNY'),
      ('5','tenant','user',NULL,'${end}',NULL,'aux',1,NULL,'0.02',NULL,'CNY'),
      ('6','tenant','user',NULL,'${end}','attempt:later','e',1,NULL,'99',NULL,'USD'),
      ('7','tenant','user',NULL,'${end}','attempt:other','f',1,NULL,'999',NULL,'USD'),
      ('8','tenant','user',NULL,'${end}','attempt:old','g',1,NULL,'1000',NULL,'USD'),
      ('9','tenant','user','foreign','${end}','attempt:run','h',1,NULL,'10000',NULL,'USD'),
      ('10','tenant','user',NULL,'${end}',NULL,'single',1,NULL,'0.001',NULL,'USD');
    UPDATE usage_events SET prompt_tokens=1;
  `);
  const { runs } = await readAgentPerformance(engine, actor, 'work', window);
  expect(runs.find((row) => row.runId === 'run')?.effort).toMatchObject({
    requests: 3,
    assistRequests: 1,
    resends: 1,
    unpricedRequests: 0,
    inputTokens: 5,
    costs: [
      { currency: 'CNY', costDecimal: '0.020017000000' },
      { currency: 'USD', costDecimal: '1.000000000003' }
    ]
  });
  expect(runs.find((row) => row.runId === 'later')?.effort?.costs).toEqual([
    { currency: 'USD', costDecimal: '99.000000000000' }
  ]);
  expect(runs.find((row) => row.runId === 'assisted')?.effort).toMatchObject({
    requests: 0,
    assistRequests: 1,
    inputTokens: 1,
    costs: [{ currency: 'USD', costDecimal: '0.001000000000' }]
  });
});

it('counts a whole task past the call list, keeps missing usage unknown and ignores working files', async () => {
  const { db, engine, call, run } = await fixture();
  run('child', 5, 'child');
  run('hidden', 5, 'child', 'someone');
  db.exec("UPDATE agent_runs SET parent_run_id='run' WHERE run_role='child'");
  const file = (id: string, capability: string, path: string) =>
    call(id, 'tool', {
      activity: 'fileWrite',
      sideEffect: 'external-unknown',
      executionPin: { capability },
      arguments: { path }
    });
  call('001', 'model');
  file('002', 'workspace.files.write', 'tmp/extract.js');
  call('003', 'model');
  file('004', 'workspace.files.write', 'draft.md');
  call('005', 'model', { request: { purpose: 'tool-review' } });
  file('006', 'workspace.files.remove_node', 'draft.md');
  call('007', 'model');
  file('008', 'workspace.files.write', 'report.md');
  for (let i = 10; i < 140; i++) call(String(i).padStart(3, '0'), 'tool');
  call('200', 'model');
  call('201', 'model');
  call('202', 'model', { entry: { phase: 'prepared' } });
  db.exec(`
    UPDATE agent_call_correlations SET run_id='child' WHERE call_id='007';
    UPDATE agent_call_correlations SET run_id='hidden' WHERE call_id='201';
    UPDATE agent_call_correlations SET receipt='{"outcome":"cancelled"}' WHERE call_id='202';
    UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.result.contextStatistics',
      json('{"categories":{"systemTools":1000,"mcpTools":24}}')) WHERE call_id='001';
    UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.result.contextStatistics',
      json('{"categories":{"systemTools":4000,"mcpTools":96}}')) WHERE call_id='200';
    CREATE TABLE data_model_traces(id TEXT,request_id TEXT,record TEXT);
    INSERT INTO usage_events(id,tenant_id,subject_user_id,created_at,logical_request_id,request_id,total_tokens,error_code,prompt_tokens,completion_tokens,usage_detail) VALUES
      ('1','tenant','user','${end}','attempt:001','a',11,NULL,10,1,'{"cacheReadTokens":4}'),
      ('2','tenant','user','${end}','attempt:001:recovery:1','b',11,NULL,10,1,'{"cacheReadTokens":4}'),
      ('3','tenant','user','${end}','attempt:003','c',0,'usage_unavailable',0,0,'{}'),
      ('4','tenant','user','${end}','attempt:005','d',6,NULL,5,1,'{"cacheReadTokens":0}'),
      ('5','tenant','user','${end}','attempt:007','e',11,NULL,10,1,'{"cacheReadTokens":4}'),
      ('6','tenant','user','${end}',NULL,'compaction',8,NULL,7,1,'{"cacheReadTokens":0}'),
      ('7','tenant','user','${end}',NULL,'elsewhere',99,NULL,99,99,'{}'),
      ('8','tenant','other','${end}','attempt:200','f',99,NULL,99,99,'{}');
    INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,status,writer_fence,requested_at,expires_at,decided_by) VALUES
      ('run','s','1','t','d','approved','f','${since}','${end}','user'),
      ('run','s','2','t','d','approved','f','${since}','${end}','policy:auto');
    INSERT INTO session_questions(tenant_id,session_id,question_id,asked_by_run,status,answered_by_type) VALUES
      ('tenant','session','q1','run','answered','human'),('tenant','session','q2','child','answered','agent');
    INSERT INTO session_inputs(tenant_id,session_id,kind,adopted_by_run,actor_type) VALUES
      ('tenant','session','steer','run','human'),('tenant','session','steer','run','agent');
    INSERT INTO session_events(session_id,seq,type,payload) VALUES
      ('session',1,'session.conversation_restored','{"recovery":{"latest":{"inputSeq":5,"throughInputSeq":6}}}');`);
  const trace = db.prepare('INSERT INTO data_model_traces VALUES (?,?,?)');
  for (const [requestId, runId] of [
    ['compaction', 'run'],
    ['elsewhere', 'other']
  ] as const)
    trace.run(
      requestId,
      requestId,
      JSON.stringify({
        tenantId: 'tenant',
        userId: 'user',
        startedAt: end,
        requestSummary: { runId }
      })
    );
  const effort = async (includeUsage: boolean) => {
    const { runs } = await readAgentPerformance(engine, actor, 'work', { ...window, includeUsage });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: 'run', partial: true });
    return runs[0]!.effort;
  };
  const known = {
    requests: 4,
    toolBytes: { first: 1024, peak: 4096 },
    result: { kind: 'change', name: 'workspace.files.write' },
    requestsToResult: 3,
    verified: false,
    closingRequests: 1,
    confirmations: 1,
    answers: 1,
    followUps: 1,
    redone: true
  };
  expect(await effort(true)).toEqual({
    ...known,
    assistRequests: 2,
    resends: 1,
    unmetered: 2,
    inputTokens: 42,
    outputTokens: 5,
    cachedTokens: 12,
    costs: [],
    unpricedRequests: 5
  });
  expect(await effort(false)).toEqual({
    ...known,
    assistRequests: 1,
    resends: null,
    unmetered: null,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null
  });
  db.exec(`UPDATE agent_call_correlations SET receipt='{"outcome":"failed"}' WHERE call_id='008';
    DELETE FROM usage_events`);
  expect(await effort(true)).toMatchObject({
    result: { kind: 'reply' },
    requestsToResult: 4,
    verified: null,
    closingRequests: null,
    unmetered: 5,
    inputTokens: null
  });
});

it('counts reading again after a verified write as closing', async () => {
  const { db, engine, call } = await fixture();
  const tool = (id: string, capability: string, sideEffect: string) =>
    call(id, 'tool', { sideEffect, executionPin: { capability } });
  call('1', 'model');
  tool('2', 'agenda.events.update', 'external-unknown');
  call('3', 'model');
  tool('4', 'agenda.events.read', 'none');
  call('5', 'model');
  const effort = async () =>
    (await readAgentPerformance(engine, actor, 'work', { ...window, includeUsage: false })).runs[0]!
      .effort;
  expect(await effort()).toMatchObject({ closingRequests: 1, verified: false });
  db.exec(`UPDATE agent_call_correlations
    SET receipt=json_set(receipt,'$.result.verification.outcome','verified') WHERE call_id='2'`);
  expect(await effort()).toMatchObject({ closingRequests: 2, verified: true });
  tool('6', 'agenda.events.create', 'external-unknown');
  expect(await effort()).toMatchObject({ verified: false });
});

it('requires the live account and sealed membership and meters only matching attempts', async () => {
  const { db, engine, call } = await fixture();
  const web = {
    tenantId: actor.tenantId,
    userId: actor.userId,
    accountId: 'acct',
    accountAuthentication: {
      kind: 'account-session' as const,
      accountId: 'acct',
      sessionId: 'login'
    }
  };
  db.exec(`
    CREATE TABLE identity_account_memberships (tenant_id TEXT,user_id TEXT,account_id TEXT,status TEXT,linked_at TEXT,linked_at_epoch TEXT);
    CREATE TABLE identity_accounts (id TEXT,status TEXT);
    CREATE TABLE identity_users (id TEXT,tenant_id TEXT,status TEXT);
    CREATE TABLE identity_tenants (id TEXT,status TEXT);
    CREATE TABLE request_traces (request_id TEXT,tenant_id TEXT,user_id TEXT,created_at TEXT,request_snapshot TEXT);
    INSERT INTO identity_account_memberships VALUES('tenant','user','acct','linked','2025-12-31T00:00:00.000Z','1767139200.000000');
    INSERT INTO identity_accounts VALUES ('acct','active');
    INSERT INTO identity_users VALUES ('user','tenant','active');
    INSERT INTO identity_tenants VALUES ('tenant','active');
    INSERT INTO ${usageEvents} VALUES
      ('1','tenant','user','acct','${end}',NULL,'attempt:a',42,NULL,'0.1',NULL,'USD'),
      ('2','tenant','user','other','${end}','attempt:a','v',100,NULL,'10',NULL,'USD'),
      ('3','tenant','user','acct','${end}','attempt:another','w',100,NULL,'10',NULL,'USD'),
      ('4','tenant','user','acct','${end}','attempt:another:recovery:1','x',100,NULL,'10',NULL,'USD');`);
  db.prepare('UPDATE agent_runs SET input=?').run(
    JSON.stringify({
      principal: {
        subject: { kind: 'user', id: 'user' },
        accountAuthentication: web.accountAuthentication
      },
      sessionContext: { sourceInputSeq: 5 },
      enterpriseMembership: { accountId: 'acct', linkedAt: '1767139200.000000' }
    })
  );
  call('a', 'model');
  db.exec(`UPDATE agent_call_correlations SET receipt='{"outcome":"succeeded"}'`);
  const query = vi.spyOn(engine, 'query');
  const read = () => readAgentPerformance(engine, web, 'work', window);
  expect((await read()).runs).toMatchObject([
    {
      createdAt: since,
      updatedAt: end,
      calls: [{ kind: 'model', startedAt: since, endedAt: end, tokens: 42 }],
      costs: [{ currency: 'USD', costDecimal: '0.1' }]
    }
  ]);
  expect(
    JSON.stringify(await Promise.all(query.mock.results.map((row) => row.value)))
  ).not.toContain('attempt:another');
  expect((await readAgentPerformance(engine, actor, 'work', window)).runs).toEqual([]);
  expect(
    (await readAgentPerformance(engine, { ...web, accountId: 'other' }, 'work', window)).runs
  ).toEqual([]);
  db.exec("UPDATE identity_accounts SET status='disabled'");
  expect((await read()).runs).toEqual([]);
  db.exec(
    "UPDATE identity_accounts SET status='active'; UPDATE identity_account_memberships SET linked_at_epoch='1767139200.000001'"
  );
  expect((await read()).runs).toEqual([]);
});

it('pages authorized history deterministically by creation time and identifier', async () => {
  const { db, engine, run } = await fixture();
  run('older', 5, 'continuation');
  run('z-foreign', 5, 'root', 'other');
  db.exec(`UPDATE agent_runs SET execution_kind='harness',sealed_strategy='agent',
    binding='{"schemaVersion":"execution-binding/v1"}';
    INSERT INTO monitor_run_timings VALUES('m','run','context','${since}',5,NULL,'native-complete-v2')`);
  const page = (cursor?: string) =>
    readAgentPerformance(engine, actor, 'work', {
      ...window,
      limit: 1,
      ...(cursor ? { cursor } : {})
    });
  const first = await page();
  expect(first.runs).toMatchObject([
    { runId: 'run', strategy: 'harness/agent', version: 'native-complete-v2' }
  ]);
  expect(first.nextCursor).toBeTruthy();
  run('z-newer');
  const next = await page(first.nextCursor);
  expect(next.runs).toMatchObject([{ runId: 'older' }]);
  expect(next.runs[0]).not.toHaveProperty('version');
  expect(next.truncated).toBe(false);
  await expect(page('forged')).rejects.toThrow('invalid_monitor_cursor');
});

async function timelineFixture() {
  const base = await fixture();
  base.db.exec(`
    ALTER TABLE sessions ADD COLUMN next_event_seq INTEGER DEFAULT 22;`);
  const read = (
    options: { cursor?: string; limit?: number; runId?: string; includeUsage?: boolean } = {}
  ) =>
    readAgentTimeline(base.engine, actor, 'work', {
      runId: 'run',
      limit: 200,
      includeUsage: false,
      ...options
    });
  return { ...base, read };
}

it('attributes each task and child step to its sealed Agent revision or owned debug snapshot', async () => {
  const { db, read, run, engine } = await timelineFixture();
  run('child', 5, 'child');
  run('ordinary');
  run('unknown');
  run('graph');
  db.exec(`
    CREATE TABLE agent_revisions(id TEXT,tenant_id TEXT,agent_id TEXT,revision_digest TEXT,canonical_spec TEXT);
    INSERT INTO agent_revisions VALUES
      ('revision','tenant','writer','digest','{"metadata":{"name":{"zh":"撰稿人","en":"Writer"}},"instructions":"private-prompt"}'),
      ('new-revision','tenant','writer','later','{"metadata":{"name":"private-rename"}}');
    CREATE TABLE agent_authoring_snapshots(id TEXT,tenant_id TEXT,agent_id TEXT,behavior_digest TEXT,purpose TEXT,created_by TEXT,canonical_spec TEXT);
    INSERT INTO agent_authoring_snapshots VALUES
      ('snapshot','tenant','reviewer','behavior','debug','user','{"metadata":{"name":"审校员"}}');
    UPDATE agent_runs SET binding='{"agent":{"agentId":"writer","revisionId":"revision","revisionDigest":"digest"}}' WHERE id='run';
    UPDATE agent_runs SET parent_run_id='run',binding='{"agent":null,"agentDebug":{"agentId":"reviewer","snapshotId":"snapshot","behaviorDigest":"behavior"}}' WHERE id='child';
    UPDATE agent_runs SET binding='{"agent":null}' WHERE id='ordinary';
    UPDATE agent_runs SET binding='{"agent":null,"graph":{}}' WHERE id='graph';
  `);
  const installed = {
    kind: 'installed',
    agentId: 'writer',
    revisionId: 'revision',
    name: '撰稿人'
  };
  const report = await readAgentPerformance(engine, actor, 'work', window);
  expect(Object.fromEntries(report.runs.map((r) => [r.runId, r.agentProfile]))).toStrictEqual({
    run: installed,
    ordinary: { kind: 'default' },
    unknown: undefined,
    graph: undefined
  });
  const detail = await read();
  expect(detail?.run?.agentProfile).toEqual(installed);
  expect(detail?.steps.find((step) => step.runId === 'run')).not.toHaveProperty('agentProfile');
  expect(detail?.steps.find((step) => step.parentRunId === 'run')?.agentProfile).toEqual({
    kind: 'debug',
    agentId: 'reviewer',
    name: '审校员'
  });
  expect(JSON.stringify(detail)).not.toContain('private-');
  db.exec(
    "UPDATE agent_revisions SET revision_digest='other'; UPDATE agent_authoring_snapshots SET created_by='other'"
  );
  const stale = await read();
  expect(stale?.run?.agentProfile).not.toHaveProperty('name');
  expect(stale?.steps.find((step) => step.parentRunId === 'run')?.agentProfile).not.toHaveProperty(
    'name'
  );
});

it('only admits scheduled tasks carrying the current local owner seal', async () => {
  const { db, read, engine, run } = await timelineFixture();
  run('unsealed');
  run('foreign', 5, 'root', 'other');
  db.exec(`
    UPDATE agent_runs SET input=json_set(input,'$.principal.source','automation');
    UPDATE agent_runs SET input=json_remove(input,'$.principal.localOwnerAuthentication') WHERE id='unsealed';
    UPDATE agent_runs SET binding=json_set(binding,'$.principal',input->'principal');
  `);
  expect(
    (await readAgentPerformance(engine, actor, 'work', window)).runs.map((r) => r.runId)
  ).toEqual(['run']);
  expect((await read())?.run?.runId).toBe('run');
  expect(await read({ runId: 'unsealed' })).toBeNull();
  expect(await read({ runId: 'foreign' })).toBeNull();
});

it('shows the sealed model name in the overview and timeline without exposing a device resource ID', async () => {
  const { db, engine, read, call } = await timelineFixture();
  call('a', 'model');
  const bind = db.prepare("UPDATE agent_runs SET binding=? WHERE id='run'");
  bind.run(JSON.stringify({ model: { identifier: 'catalog-id', upstreamModelId: 'example-v1' } }));
  const report = await readAgentPerformance(engine, actor, 'work', window);
  expect(report.runs[0]?.model).toBe('example-v1');
  const detail = await read();
  expect(detail?.run?.model).toBe('example-v1');
  expect(detail?.steps.find((step) => step.phase === 'model')?.name).toBe('example-v1');
  bind.run(
    JSON.stringify({
      model: {
        identifier: 'connection/private%2Fresource',
        upstreamModelId: 'private/resource',
        routeProtocol: 'keeco.device-model'
      }
    })
  );
  const device = await read();
  expect(device?.run?.model).toBe('企业模型');
  expect(JSON.stringify(device)).not.toContain('private');
});

it('returns one authorized run outside the overview window and only measured wait intervals', async () => {
  const { db, call, read, run, engine } = await timelineFixture();
  run('other');
  call('a', 'model');
  db.exec(`
    INSERT INTO agent_run_events VALUES ('run',1,'start','run.started','2026-01-01T00:00:00.120Z','{}');
    INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,status,writer_fence,requested_at,expires_at,decided_at)
      VALUES ('run','s','call','web.fetch','digest','approved','f','2026-01-01T00:00:00.500Z','${end}','2026-01-01T00:00:00.750Z');
    INSERT INTO ${questions} VALUES
      ('tenant','session','q','run',5,'run','answered','2026-01-01T00:00:01.000Z','${end}','private-body'),
      ('tenant','session','old','run',4,'run','answered','${since}','${end}','private-body'),
      ('tenant','session','async','run',5,'none','answered','${since}','${end}','private-body');
    INSERT INTO ${usageEvents} VALUES ('1','tenant','user',NULL,'${end}','attempt:a','u',99,NULL,'0',NULL,'CNY');`);
  expect(
    (
      await readAgentPerformance(engine, actor, 'work', {
        ...window,
        since: '2030-01-01T00:00:00.000Z'
      })
    ).runs
  ).toEqual([]);
  const page = (await read({ limit: 1, includeUsage: true }))!;
  expect(page.usageVisible).toBe(true);
  expect(page.run).toMatchObject({
    runId: 'run',
    title: '新的会话',
    tokens: 99,
    costs: [{ currency: 'CNY', costDecimal: '0.000000000000' }]
  });
  expect(page.run!.segments?.filter((s) => s.phase === 'wait')).toEqual([
    { phase: 'wait', startMs: 0, elapsedMs: 120 },
    { phase: 'wait', startMs: 500, elapsedMs: 250 },
    { phase: 'wait', startMs: 1000, elapsedMs: 1000 }
  ]);
  const spy = vi.spyOn(engine, 'query');
  expect(await read({ limit: 1, cursor: page.nextCursor! })).not.toHaveProperty('run');
  expect(spy.mock.calls.some(([sql]) => sql.includes('AS argument_group'))).toBe(false);
  db.exec('DROP TABLE usage_events');
  expect(await read()).toMatchObject({ usageVisible: false, run: { tokens: null, costs: [] } });
});

it('distinguishes measured zero token use from an unavailable report and a missing price', async () => {
  const { db, call, read } = await timelineFixture();
  call('a', 'model');
  db.exec(`UPDATE agent_call_correlations SET receipt='{"outcome":"succeeded"}';
    INSERT INTO ${usageEvents} VALUES ('1','tenant','user',NULL,'${end}','attempt:a','u',0,NULL,NULL,NULL,NULL);`);
  expect((await read({ includeUsage: true }))?.run).toMatchObject({ tokens: 0, costs: [] });
  db.exec("UPDATE usage_events SET error_code='usage_unavailable', cost_micros=0, currency='USD'");
  expect((await read({ includeUsage: true }))?.run).toMatchObject({ tokens: null, costs: [] });
});

it('keeps failures in telemetry isolated from valid observations and redacts unknown codes', async () => {
  const { db, engine, read } = await timelineFixture();
  const report = vi.fn(() => {
    throw new Error('telemetry offline');
  });
  const store = createMonitorTimingStore(engine, report);
  const point = {
    runId: 'run',
    phase: 'context' as const,
    startedAt: Date.parse(since),
    elapsedMs: 3
  };
  store.timing({ ...point, startedAt: NaN });
  store.timing({ ...point, elapsedMs: Infinity });
  store.timing(point);
  point.runId = 'mutated';
  store.timing({ ...point, runId: 'run', errorCode: 'private_code' });
  await store.close();
  expect(report).toHaveBeenCalledExactlyOnceWith('Failed to retain 2 execution timing(s)');
  expect(JSON.stringify(db.prepare('SELECT * FROM monitor_run_timings').all())).not.toContain(
    'private_code'
  );
  db.exec(
    `INSERT INTO monitor_run_timings VALUES ('older','run','memory','${since}',3,'private_legacy',NULL)`
  );
  const steps = (await read())!.steps.filter((step) => ['context', 'memory'].includes(step.phase));
  expect(steps).toHaveLength(3);
  expect(steps.filter((s) => s.harness?.outcome === 'failed')).toHaveLength(2);
  expect(JSON.stringify(steps)).not.toContain('private');
});

it('projects one bounded, versioned observation per visible step across all eight domains', async () => {
  const { db, call, read } = await timelineFixture();
  call('m', 'model');
  db.exec(`INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,input,generation,attempt_count,created_at,updated_at)
    VALUES ('unknown-write','run','task','tool','unknown','workspace.files.edit','{}',1,1,'${since}','${end}')`);
  for (const [capability, code] of [
    ['memory.write', 'memory_conflict'],
    ['agent.finish', 'goal_attachment_coverage_incomplete'],
    ['workspace.files.write', 'EXTERNAL_UNKNOWN'],
    ['web.fetch', 'TOOL_INPUT_CHANGED'],
    ['session.delegate', 'private_plugin_error'],
    ['another.plugin', 'goal_review_limit']
  ] as const) {
    call(capability, 'tool', { executionPin: { capability } }, true, capability);
    db.prepare('UPDATE agent_call_correlations SET receipt=? WHERE call_id=?').run(
      JSON.stringify({
        outcome: 'failed',
        result: { isError: true, error: { info: { code, message: 'private-message' } } }
      }),
      capability
    );
  }
  db.exec(
    `INSERT INTO monitor_run_timings VALUES ('context','run','context','${since}',3,NULL,NULL)`
  );
  const steps = (await read())!.steps;
  expect(new Set(steps.map((s) => harnessObservationSchema.parse(s.harness).domain))).toEqual(
    new Set(harnessDomains)
  );
  const observation = (name: string) => steps.find((s) => s.name === name)?.harness;
  expect(observation('workspace.files.edit')).toMatchObject({
    outcome: 'uncertain',
    guidance: 'reconcile-effect'
  });
  expect(observation('workspace.files.write')).toMatchObject({
    outcome: 'uncertain',
    guidance: 'reconcile-effect'
  });
  expect(observation('memory.write')).toMatchObject({
    domain: 'memory',
    guidance: 'reread-memory'
  });
  expect(observation('web.fetch')).toMatchObject({
    domain: 'permission',
    guidance: 'refresh-input'
  });
  expect(observation('agent.finish')).toMatchObject({
    domain: 'verification',
    guidance: 'supply-evidence'
  });
  expect(observation('session.delegate')).toMatchObject({
    domain: 'orchestration',
    guidance: 'check-dependency'
  });
  expect(observation('another.plugin')).toEqual({ version: 1, domain: 'tools', outcome: 'failed' });
  expect(JSON.stringify(steps)).not.toContain('private');
  db.exec("UPDATE session_memberships SET status='removed'");
  expect(await read()).toBeNull();
});

it('drains worker timing batches before shutdown and isolates deleted runs', async () => {
  const { db, engine, read } = await timelineFixture();
  db.exec('PRAGMA foreign_keys=ON');
  const report = vi.fn();
  const store = createMonitorTimingStore(engine, report);
  const point = {
    runId: 'run',
    phase: 'context' as const,
    startedAt: Date.parse(since),
    elapsedMs: 2
  };
  store.timing({ ...point, runId: 'deleted' });
  for (let i = 0; i < 65; i++) store.timing({ ...point, strategyVersion: 'native-complete-v2' });
  await store.close();
  expect(report).toHaveBeenCalledExactlyOnceWith('Failed to retain 1 execution timing(s)');
  const steps = (await read())!.steps.filter((step) => step.phase === 'context');
  expect(steps).toHaveLength(65);
  expect(steps[64]).toMatchObject({ elapsedMs: 2, name: 'native-complete-v2' });
  db.exec("DELETE FROM agent_runs WHERE id='run'");
  expect(db.prepare('SELECT COUNT(*) AS n FROM monitor_run_timings').get()).toMatchObject({ n: 0 });
});

it('joins only visible family, session and wait evidence and never returns private fields', async () => {
  const { db, run, read, call } = await timelineFixture();
  run('child', 5, 'child');
  run('hidden', 5, 'child', 'someone');
  run('hidden-grandchild', 5, 'child');
  run('before-grant', 4, 'child');
  call('private-call', 'tool');
  call('private-model', 'model');
  call('private-timeout', 'tool', {}, true);
  call('private-arbitrary', 'tool', {}, true);
  db.exec(`
    UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.result.error.info.code',
      CASE WHEN call_id='private-timeout' THEN 'deadline_exceeded' ELSE 'private-details' END)
      WHERE call_id IN ('private-timeout','private-arbitrary');
    UPDATE agent_runs SET parent_run_id='run' WHERE run_role='child';
    UPDATE agent_runs SET parent_run_id='hidden' WHERE id='hidden-grandchild';
    UPDATE session_memberships SET role='editor';
    INSERT INTO agent_run_events VALUES('run',1,'private-event','run.started','2026-01-01T00:00:00.120Z','{"prompt":"private-context"}');
    INSERT INTO session_inputs VALUES ('private-input','tenant','session',5,'queue','applied','run',NULL,'${since}','human');
    INSERT INTO agent_run_inputs(run_id,input_id,input_seq,content,accepted_at,processed_at,created_at)
      VALUES('run','private-input',1,'private-message','${since}','${end}','${since}');
    INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,arguments_json,status,writer_fence,requested_at,expires_at,decided_at)
      VALUES('run','s','private-call','web.fetch','digest','{"url":"private-url"}','approved','f','${since}','${end}','${end}');
    INSERT INTO ${questions} VALUES
      ('tenant','session','private-question','run',5,'run','answered','${since}','${end}','private-body'),
      ('tenant','session','earlier','run',4,'run','answered','${since}','${end}','private-body');
    INSERT INTO session_events(session_id,seq,source_id,source_kind,type,audience,payload,occurred_at) VALUES
      ('session',1,'run','run','context.compaction','editors','{"sourceInputSeq":5,"compaction":{"phase":"finished","outcome":"compacted","sourceBytes":300,"resultBytes":100,"reason":"private-reason"}}','${end}'),
      ('session',2,'run','run','plan.updated','owner','{}','${end}'),
      ('session',3,'run','run','run.settled','members','{"sourceInputSeq":5,"answer":"private-result"}','${end}'),
      ('session',4,'another','run','plan.updated','members','{}','${end}');
    INSERT INTO monitor_run_timings VALUES('timing1','run','routing','${since}',55,NULL,NULL);
    INSERT INTO monitor_run_timings VALUES('timing2','child','browser','${since}',98,'network_timeout',NULL);`);
  const result = await read();
  const steps = result!.steps;
  expect(JSON.stringify(result)).not.toContain('private-');
  expect(
    steps.some(
      (step) =>
        step.runId.startsWith('hidden') ||
        step.runId === 'before-grant' ||
        step.name === 'plan.updated'
    )
  ).toBe(false);
  expect(steps.filter((step) => step.phase === 'question')).toMatchObject([
    { elapsedMs: 2000, status: 'answered' }
  ]);
  expect(steps.find((step) => step.phase === 'tool' && step.status === 'succeeded')?.callId).toBe(
    steps.find((step) => step.phase === 'approval')?.callId
  );
  expect(steps.find((step) => step.phase === 'model')).not.toHaveProperty('tokens');
  expect(
    (await read({ includeUsage: true }))!.steps.find((step) => step.phase === 'model')?.tokens
  ).toBe(99);
  for (const evidence of [
    { phase: 'tool', status: 'failed', errorCode: 'deadline_exceeded' },
    { phase: 'input', name: 'input.accepted' },
    { phase: 'queue', elapsedMs: 120 },
    { phase: 'run', name: 'run.started' },
    { phase: 'approval', elapsedMs: 2000, status: 'approved' },
    { phase: 'compaction', inputBytes: 300, outputBytes: 100, status: 'compacted' },
    { phase: 'persist', name: 'run.settled' },
    { phase: 'routing', elapsedMs: 55 },
    { phase: 'child', runId: 'child', parentRunId: 'run' },
    {
      phase: 'browser',
      runId: 'child',
      parentRunId: 'run',
      elapsedMs: 98,
      errorCode: 'network_timeout'
    }
  ])
    expect(steps).toContainEqual(expect.objectContaining(evidence));
  expect(await read({ runId: 'child' })).toBeNull();
  db.exec("UPDATE session_memberships SET status='removed'");
  expect(await read()).toBeNull();
});

it('pages past 128 calls with stable same-instant anchors and run-wide repeated reads', async () => {
  const { read, call } = await timelineFixture();
  call('private-000', 'tool', { notDispatched: true });
  for (let i = 1; i <= 152; i++) call('private-' + String(i).padStart(3, '0'), 'tool', {}, i === 1);
  const first = (await read({ limit: 17 }))!;
  const steps: MonitorStep[] = [...first.steps];
  let cursor = first.nextCursor;
  expect(cursor).toBeTruthy();
  expect(Buffer.from(cursor!, 'base64url').toString()).not.toContain('private-');
  await expect(read({ cursor: 'forged' })).rejects.toThrow('invalid_monitor_cursor');
  await expect(read({ cursor: cursor!, runId: 'other' })).rejects.toThrow('invalid_monitor_cursor');
  call('aa', 'tool', { sideEffect: 'idempotent' });
  while (cursor) {
    const page = (await read({ cursor, limit: 17 }))!;
    steps.push(...page.steps);
    cursor = page.nextCursor;
  }
  expect(steps).toHaveLength(154);
  expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length);
  expect(steps[1]).toMatchObject({ status: 'refused' });
  expect(steps[1]).not.toHaveProperty('read');
  expect(steps[2]).toMatchObject({ read: true, repeatedRead: false, status: 'failed' });
  expect(steps.filter((step) => step.repeatedRead)).toHaveLength(151);
});

it('links legacy transmissions to their own attempts and fences a role change in flight', async () => {
  const { db, engine, read } = await timelineFixture();
  db.exec(`
    INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,input,generation,attempt_count,created_at,updated_at)
      VALUES ('private-call','run','t','model','succeeded','model','{"content":"private-context"}',1,2,'${since}','${end}');
    INSERT INTO agent_attempts(id,call_id,run_id,generation,target_id,status,lease_expires_at,dispatched_at,settled_at)
      VALUES ('a1','private-call','run',1,'t','failed','${end}','${since}','${since}'),
             ('a2','private-call','run',1,'t','succeeded','${end}','${since}','${end}');
    INSERT INTO monitor_run_timings VALUES ('t1','run','retry','${since}',20,'provider_rate_limited',NULL);
    CREATE TABLE data_model_traces(request_id TEXT PRIMARY KEY, record TEXT);
    INSERT INTO data_model_traces VALUES ('gateway','{"tenantId":"tenant","userId":"user","requestId":"gateway","requestSummary":{"logicalRequestId":"attempt:a2","runId":"run","prompt":"private-question"},"status":"succeeded","startedAt":"${since}","latencyMs":300,"promptTokens":22}');
  `);
  const result = await read();
  expect(JSON.stringify(result)).not.toContain('private-');
  const model = result!.steps.find((step) => step.phase === 'model');
  const retry = result!.steps.find(
    (step) => step.phase === 'retry' && step.name === 'attempt.dispatched'
  );
  expect(retry).toMatchObject({
    callId: model!.callId,
    requests: [{ requestId: 'gateway', status: 'succeeded', elapsedMs: 300 }]
  });
  expect(retry!.requests![0]).not.toHaveProperty('inputTokens');
  expect(
    result!.steps.find((step) => step.errorCode === 'provider_rate_limited')
  ).not.toHaveProperty('status');
  const query = engine.query;
  vi.spyOn(engine, 'query').mockImplementation(async (sql, params) => {
    const rows = await query(sql, params);
    if (sql.includes('monitor_run_timings'))
      db.exec("UPDATE session_memberships SET role='viewer'");
    return rows;
  });
  expect(await read()).toBeNull();
});

it('shares Chat event identities across pages and attaches evidence once to each matching operation', async () => {
  const { db, engine, call, read } = await timelineFixture();
  const store = new SqlSessionStore(engine);
  const session = new SessionEventReader({ store });
  call('tool:read', 'tool');
  call('model-1', 'model');
  call('model-2', 'model');
  const insert = db.prepare(`INSERT INTO session_events
    (session_id,seq,event_id,source_id,source_kind,type,audience,payload,occurred_at,source_event_id,
    actor_type,actor_id,cause,item_id) VALUES ('session',?,?,?,?,?,?,?,?,?,'service','run-projection',?,?)`);
  const items = new Map<string, SessionItemView>();
  function add(
    seq: number,
    type: string,
    itemId: string,
    payload: object,
    viaSession = false,
    audience = 'members'
  ) {
    const eventId = 'event-' + seq;
    insert.run(
      seq,
      eventId,
      viaSession ? 'session' : 'run',
      viaSession ? 'session' : 'run',
      type,
      audience,
      JSON.stringify({ sourceInputSeq: 5, status: 'succeeded', ...payload }),
      end,
      eventId,
      viaSession ? '{"runId":"run"}' : null,
      itemId
    );
    items.set(itemId, {
      itemId,
      sessionId: 'session',
      throughCursor: String(seq),
      kind: 'agent_message',
      revision: 1,
      audience: 'members',
      parentItemId: null,
      payload: {}
    });
  }
  add(
    1,
    'knowledge.retrieved',
    'knowledge:source',
    {
      baseId: 'manual',
      detail: JSON.stringify({
        baseId: 'manual',
        hits: [
          { engineDocumentId: 'doc', text: 'private-chunk' },
          { engineDocumentId: 'doc', sourceRef: 'private-url' }
        ]
      })
    },
    true
  );
  add(2, 'call.updated', 'native-call:run:tool:read', { callId: 'tool:read', status: 'running' });
  add(3, 'call.updated', 'native-call:run:tool:read', {
    callId: 'tool:read',
    detail: 'private-args'
  });
  add(4, 'agent.message.committed', 'reply:one', { callId: 'model-1', outputLength: 12 });
  add(5, 'agent.message.committed', 'reply:two', { callId: 'model-2', outputLength: 12 });
  add(6, 'agent.message.committed', 'private-owner', { callId: 'model-2' }, false, 'owner');
  add(7, 'agent.message.committed', 'private-old', { sourceInputSeq: 4 });
  add(8, 'agent.message.committed', 'private-unscoped', { sourceInputSeq: null });
  add(9, 'run.settled', 'run:run', { resultItemId: 'reply:two', modelMessageProjection: true });
  add(10, 'agent.message.committed', 'reasoning-only', {
    outputLength: 0,
    reasoningSummaryLength: 30
  });
  db.exec(`
    UPDATE session_memberships SET role='editor';
    INSERT INTO agent_run_tool_approvals(run_id,runtime_session_id,call_id,tool_name,arguments_digest,status,writer_fence,requested_at,expires_at,decided_at)
      VALUES('run','s','read','web.fetch','digest','approved','f','${since}','${end}','${end}');
    INSERT INTO agent_checkpoints VALUES('checkpoint-1','run',1,'{"state":"private-checkpoint"}','internal','${since}');
    INSERT INTO agent_run_events VALUES
      ('run',1,'a','run.rewound','${end}','{"checkpointId":"checkpoint-1"}'),
      ('run',2,'b','run.failed','${end}','{"code":"budget_exhausted","message":"private-failure"}');
  `);
  const chat = await session.conversationWindow(
    { tenantId: 'tenant' },
    'session',
    { audience: 'editors', historyFromInputSeq: 5 },
    [...items.values()],
    10
  );
  const steps: MonitorStep[] = [];
  let cursor: string | undefined;
  do {
    const page = (await read({ limit: 2, ...(cursor ? { cursor } : {}) }))!;
    steps.push(...page.steps);
    cursor = page.nextCursor;
  } while (cursor);
  expect(JSON.stringify(steps)).not.toContain('private-');
  expect(steps.find((s) => s.event?.itemId === 'reasoning-only')).toMatchObject({ reply: false });
  const replies = steps.filter((step) => step.reply);
  expect(replies.map((step) => step.event)).toEqual(
    chat.filter((e) => e.type === 'agent.message.committed' && e.itemId !== 'reasoning-only')
  );
  expect(replies.map((step) => step.event?.itemId)).toEqual(['reply:one', 'reply:two']);
  const overview = await readAgentPerformance(engine, actor, 'work', window);
  expect(overview.runs[0]!.result).toEqual(replies[1]!.event);
  expect(replies.map((step) => step.callId)).toEqual(
    steps.filter((s) => s.phase === 'model').map((s) => s.callId)
  );
  expect(steps.filter((step) => step.event?.type === 'call.updated')).toMatchObject([
    {
      phase: 'tool',
      event: chat.find((e) => e.seq === '3'),
      callId: steps.find((s) => s.phase === 'approval')?.callId
    }
  ]);
  expect(steps.find((s) => s.event?.type === 'knowledge.retrieved')).toMatchObject({
    event: chat[0],
    evidence: ['knowledge:manual/document:doc']
  });
  expect(steps.find((s) => s.name === 'run.failed')?.errorCode).toBe('budget_exhausted');
  expect(steps.find((s) => s.name === 'run.rewound')?.recoveryPoint).toBe('checkpoint-1');
  expect(steps.find((s) => s.name === 'checkpoint.saved')?.recoveryPoint).toBe('checkpoint-1');
  db.exec("UPDATE session_events SET audience='owner' WHERE item_id='reply:two'");
  expect(
    (await readAgentPerformance(engine, actor, 'work', window)).runs[0]!.result
  ).toBeUndefined();
  expect((await read())?.steps.some((step) => step.event?.itemId === 'reply:two')).toBe(false);
});

it('projects only visible decision receipts and accepted graph branches, without prompts, choices or labels', async () => {
  const { db, engine, read, run } = await timelineFixture();
  run('child', 5, 'child');
  db.exec(`
    UPDATE agent_runs SET parent_run_id='run' WHERE id='child';
    INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,input,result,generation,attempt_count,created_at,updated_at)
      VALUES ('graph','run','task','model','succeeded','model.generate','{"graphRequest":{"intentDetector":true}}',
              '{"decision":{"point":"workflow.intent","selected":"private-branch"}}',1,1,'${since}','${end}')`);
  const insert = db.prepare(`INSERT INTO session_events
    (session_id,seq,event_id,source_id,source_kind,type,audience,payload,occurred_at,source_event_id,actor_type,actor_id,item_id)
    VALUES ('session',?,?,?,'run','decision.recorded','members',?,?,?,'service','run-projection',?)`);
  function decision(
    seq: number,
    point: string,
    status: string,
    metrics: object,
    runId = 'run',
    sourceInputSeq = 5
  ) {
    const id = 'd-' + seq;
    insert.run(
      seq,
      id,
      runId,
      JSON.stringify({
        runId,
        sourceInputSeq,
        decision: {
          id,
          point,
          status,
          providerKind: point === 'tool.execution.admit' ? 'llm' : 'specialized',
          choice:
            point === 'tool.execution.admit'
              ? 'ask'
              : point === 'goal.completion.review'
                ? 'revise'
                : 'private-response'
        },
        decisionMetrics: { ...metrics, request: 'private-input' }
      }),
      end,
      id,
      'decision:' + id
    );
  }
  decision(1, 'session.context', 'applied', { model: 'jev', suggested: 2, selected: 1 });
  decision(2, 'tool.execution.admit', 'applied', {});
  decision(3, 'session.delegation', 'failed', { reason: 'cooldown', model: 'jev' });
  decision(4, 'private-plugin', 'resolved', { mode: 'shadow', reason: 'private-reason' }, 'child');
  decision(5, 'session.read-sources', 'applied', { selected: 2 }, 'run', 4);
  decision(6, 'session.capabilities', 'applied', { selected: 0 });
  decision(7, 'goal.completion.review', 'applied', {});
  const overview = await readAgentPerformance(engine, actor, 'work', window);
  expect(overview.runs[0]?.decisions).toEqual([
    { point: 'session.context', disposition: 'adopted', count: 1 },
    { point: 'tool.execution.admit', disposition: 'adopted', count: 1 },
    { point: 'session.delegation', disposition: 'cooldown', count: 1 },
    { point: 'session.capabilities', disposition: 'unchanged', count: 1 },
    { point: 'goal.completion.review', disposition: 'adopted', count: 1 },
    { point: 'workflow.intent', disposition: 'adopted', count: 1 }
  ]);
  const page = await read();
  const steps = page!.steps.filter((s) => s.phase === 'decision');
  expect(steps).toHaveLength(7);
  expect(steps.find((s) => s.decision?.point === 'goal.completion.review')).toMatchObject({
    decision: { verdict: 'revise' },
    harness: { domain: 'verification', outcome: 'blocked', guidance: 'revise-report' }
  });
  expect(steps.find((s) => s.decision?.point === 'workflow.intent')?.decision?.provider).toBe(
    'other'
  );
  expect(steps.find((s) => s.parentRunId === 'run')?.decision).toMatchObject({
    point: 'other',
    disposition: 'shadow'
  });
  expect(steps.find((s) => s.decision?.point === 'session.context')?.decision).toMatchObject({
    provider: 'jev',
    suggested: 2,
    selected: 1
  });
  expect(steps.find((s) => s.decision?.point === 'tool.execution.admit')?.decision).toMatchObject({
    review: 'ask',
    provider: 'llm'
  });
  expect(JSON.stringify([page, overview])).not.toContain('private-');
  db.exec("UPDATE session_memberships SET status='removed'");
  expect(await read()).toBeNull();
});

it('pairs fallback decisions with original model calls and never counts generated output as an adoption', async () => {
  const { db, read } = await timelineFixture();
  const insert =
    db.prepare(`INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,input,result,generation,attempt_count,created_at,updated_at)
    VALUES (?,'run','task','model','succeeded','model.generate','{"graphRequest":{"intentDetector":true}}',?,1,1,'${since}','${end}')`);
  const point = 'workflow.intent';
  const generated = { content: 'private-model-output', toolCalls: [] };
  const selected = { point, provider: 'jev', selected: 'private-port' };
  insert.run('selected', JSON.stringify({ decision: selected }));
  insert.run('normal', JSON.stringify(generated));
  insert.run('untrusted', JSON.stringify({ ...generated, decision: selected }));
  const reasons = ['uncertain', 'cooldown', 'timeout', 'invalid', 'unavailable'];
  for (const fallback of reasons)
    insert.run(
      fallback,
      JSON.stringify({ ...generated, decision: { point, provider: 'jev', fallback } })
    );
  const page = (await read())!;
  expect(page.run?.decisions).toEqual(
    expect.arrayContaining([
      { point, disposition: 'fallback', count: 4 },
      { point, disposition: 'adopted', count: 1 },
      { point, disposition: 'cooldown', count: 1 }
    ])
  );
  const decisions = page.steps.filter((step) => step.decision);
  expect(decisions).toHaveLength(6);
  expect(page.steps.filter((step) => step.phase === 'model')).toHaveLength(7);
  for (const reason of reasons) {
    const decision = decisions.find((step) => step.decision?.reason === reason)!;
    expect(decision.decision?.provider).toBe('jev');
    expect(decision.elapsedMs).toBeUndefined();
    expect(
      page.steps.find((step) => step.callId === decision.callId && step.phase === 'model')
    ).toMatchObject({ elapsedMs: 2000, status: 'succeeded' });
  }
  expect(JSON.stringify(page)).not.toContain('private-');
});
