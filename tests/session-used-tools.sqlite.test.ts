import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteRunStore, workingRunIdentity } from '@keeco/agent-runtime';
import { SqliteDatabase } from '@keeco/storage';

const scope = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
  userId: 'owner',
  historyFromInputSeq: 4
};
let root: string;
let db: SqliteDatabase;
let store: SqliteRunStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-used-tools-'));
  db = await SqliteDatabase.open(join(root, 'ledger.sqlite'));
  store = await SqliteRunStore.open(db);
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const run = (
  id: string,
  {
    second = 9,
    tenant = scope.tenantId,
    workspace = scope.workspaceId,
    session = scope.sessionId,
    user = scope.userId,
    kind = 'user',
    seq = 4,
    role = 'root',
    status = 'succeeded',
    execution = 'harness',
    remote = false
  } = {}
) => {
  const at = new Date(second * 1000).toISOString();
  const input = {
    principal: { subject: { kind, id: user } },
    sessionContext: { sessionId: session, sourceInputSeq: seq }
  };
  return db.query(
    `INSERT INTO agent_runs(id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
       status, input, budget, usage, lease_generation, barrier, driver_state, session_id, run_role,
       execution_kind, execution_scope, created_at, updated_at)
     VALUES (?, ?, ?, 'test', ?, 'digest', ?, ?, '{}', '{}', 1, '{}', '{}', ?, ?, ?, ?, ?, ?)`,
    [
      id,
      tenant,
      workspace,
      id,
      status,
      JSON.stringify(input),
      session,
      role,
      execution,
      remote ? 'remote' : null,
      at,
      at
    ]
  );
};

it('limits the authorized mainline window before inspecting outcomes or calls', async () => {
  await run('oldest', { second: 1 });
  await run('previous', { second: 2 });
  await run('a', { second: 3, role: 'continuation', status: 'failed' });
  await run('b', { second: 3 });
  await run('child', { role: 'child' });
  await run('tenant', { tenant: 'other' });
  await run('workspace', { workspace: 'other' });
  await run('session', { session: 'other' });
  await run('user', { user: 'other' });
  await run('actor', { kind: 'service' });
  await run('olderHistory', { seq: 3 });
  await run('legacy', { execution: 'legacy' });
  await run('remote', { remote: true });
  expect(await store.listRecentSessionRunIds(scope)).toEqual(['b', 'a', 'previous']);
  expect(await store.listRecentSessionRunIds({ ...scope, historyFromInputSeq: 5 })).toEqual([]);
  expect(await store.listRecentSessionRunIds({ ...scope, historyFromInputSeq: -1 })).toEqual([]);
  expect(await store.listRecentSessionRunIds({ ...scope, userId: '' })).toEqual([]);
});

it('preserves the exact working identity without transferring the conversation', async () => {
  await run('identity');
  const large = '秘密'.repeat(64 * 1024);
  const principal = { subject: { kind: 'user', id: 'test' } };
  const sessionContext = {
    sessionId: 'session',
    sourceInputSeq: 0,
    policyRevision: 1,
    digest: 'quoted "值"',
    answeringInputSeq: null,
    continuationRunId: 'prior',
    parentRunId: null,
    sections: [{ text: large }]
  };
  for (const fields of [
    { principal, context: { reference: ['value', null] }, sessionContext },
    { principal: null, context: null, sessionContext: null },
    { sessionContext: { sessionId: 'session' } },
    {}
  ]) {
    await db.query('UPDATE agent_runs SET input=?, binding=? WHERE id=?', [
      JSON.stringify({ ...fields, prompt: large }),
      JSON.stringify({ principal, tools: [large] }),
      'identity'
    ]);
    const expected = workingRunIdentity((await store.getRun('identity'))!);
    let bytes = 0;
    const stop = db.observeOperations((metric) => {
      bytes += metric.readBytes;
    });
    expect(await store.getWorkingIdentity('identity')).toStrictEqual(expected);
    stop();
    expect(bytes).toBeLessThan(1024);
  }
});

it('returns only committed native call names by last use without reading arguments or result bodies', async () => {
  await run('active');
  await run('other');
  await run('legacy', { execution: 'legacy' });
  await run('remote', { remote: true });
  const call = (
    id: string,
    {
      tool = id,
      runId = 'active',
      second = 5,
      kind = 'tool',
      state = 'completed',
      outcome = 'succeeded',
      pin = { capability: tool } as object | null,
      intent = {},
      result = {},
      version = 'native-tool-result-v1',
      fence = 'writer'
    } = {}
  ) => {
    const at = new Date(second * 1000).toISOString();
    return db.query(
      `INSERT INTO agent_call_correlations(run_id, call_id, attempt_id, provider_or_tool, kind,
         dispatch_state, writer_fence, intent, intent_recorded_at, receipt, receipt_recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        id,
        id,
        tool,
        kind,
        state,
        fence,
        JSON.stringify({ executionPin: pin, ...intent }),
        at,
        JSON.stringify({
          outcome,
          toolResultVersion: version,
          result: { isError: false, ...result }
        }),
        at
      ]
    );
  };
  await call('first', { second: 1, tool: 'read' });
  await call('tools.load', {
    second: 2,
    result: { value: { toolDiscovery: 'catalog-v2', loadedTools: ['unused'] } }
  });
  await call('alias', {
    second: 3,
    tool: 'office.inspect',
    pin: { capability: 'plugin.office', operation: 'inspect' }
  });
  const large = 'x'.repeat(65536);
  await call('again', {
    second: 3,
    tool: 'read',
    intent: { arguments: { large } },
    result: { value: large }
  });
  await call('failed', { outcome: 'failed' });
  await call('cancelled', { outcome: 'cancelled' });
  await call('refused', { state: 'refused' });
  await call('unknown', { state: 'external-unknown' });
  await call('model', { kind: 'model' });
  await call('unstarted', { intent: { notDispatched: true } });
  await call('unpinned', { pin: null });
  await call('unfenced', { fence: '' });
  await call('error', { result: { isError: true } });
  await call('malformed', { result: { isError: 'false' } });
  await call('future', { version: 'future' });
  for (const runId of ['other', 'legacy', 'remote']) await call('foreign', { runId });
  const bytes: number[] = [];
  const stop = db.observeOperations((metric) => {
    bytes.push(metric.readBytes);
  });
  expect(await store.listNativeUsedTools('active')).toEqual([
    'read',
    'office.inspect',
    'tools.load'
  ]);
  stop();
  expect(bytes).toHaveLength(1);
  expect(bytes[0]).toBeLessThan(128);
  for (const id of ['legacy', 'remote', 'missing'])
    expect(await store.listNativeUsedTools(id)).toEqual([]);
  expect(await store.listNativeDiscoveredTools('active')).toEqual(['unused']);
  await call('full', {
    second: 4,
    tool: 'tools.load',
    result: {
      value: { toolDiscovery: 'catalog-v2', loadedTools: ['wide'], releasedTools: ['unused'] }
    }
  });
  expect(await store.listNativeDiscoveredTools('active')).toEqual(['wide']);

  expect(await store.readNativeHistoryBoundary('active')).toBeNull();
  const withheld = { fromSeq: 4, throughSeq: 9 };
  const request = (contextEvidence?: unknown) => ({
    kind: 'model',
    intent: { request: { contextEvidence } }
  });
  await call('dsh:native:boundary:3', request());
  expect(await store.readNativeHistoryBoundary('active')).toEqual({});
  await call('dsh:native:boundary:8', {
    ...request([{ kind: 'keeco.references' }, { kind: 'keeco.history', value: { withheld } }]),
    second: 6
  });
  expect(await store.readNativeHistoryBoundary('active')).toEqual({ withheld });
});
