import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  openSqliteMcpIntentStore,
  openSqliteInstalledMcpStore,
  type NewIntent
} from '@keeco/protocol-mcp';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it('reads a live binding with only its current tenant-scoped approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-binding-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  const store = await openSqliteInstalledMcpStore(db);
  const binding = {
    id: 'b',
    tenantId: 'a',
    approvalId: 'grant',
    approvalRevision: 1,
    ownerLeaseUntil: null
  };
  await db.query('INSERT INTO mcp_installed_bindings VALUES(?,?,?,?,?)', [
    'b',
    'a',
    JSON.stringify(binding),
    'ready',
    null
  ]);
  const grant = { id: 'grant', tenantId: 'a', revision: 1, status: 'approved' };
  await db.query('INSERT INTO mcp_installed_approvals VALUES(?,?,?)', [
    'grant',
    'a',
    JSON.stringify(grant)
  ]);
  expect(await store.readBinding('a', 'b')).toEqual({ binding, approval: grant });
  expect(await store.readBinding('other', 'b')).toBeNull();
  const revoked = { ...grant, revision: 2, status: 'revoked' };
  await db.query('UPDATE mcp_installed_approvals SET facts=? WHERE id=?', [
    JSON.stringify(revoked),
    'grant'
  ]);
  expect(await store.readBinding('a', 'b')).toEqual({ binding, approval: revoked });
  await db.query('UPDATE mcp_installed_approvals SET tenant_id=? WHERE id=?', ['other', 'grant']);
  expect(await store.readBinding('a', 'b')).toEqual({ binding, approval: null });
});
it('persists unique send and input claims across reopen, with tenant rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-store-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  let intents = await openSqliteMcpIntentStore(db);
  const input: NewIntent = {
    identity: 'protocol-request',
    scope: [newEntityId()],
    connectionId: newEntityId(),
    connectionRevision: 'revision',
    runId: newEntityId(),
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 1,
    requestDigest: 'digest',
    createdAt: new Date().toISOString()
  };
  const admitted = await Promise.all([intents.admit(input), intents.admit(input)]);
  expect(admitted.map((r) => r.outcome).sort()).toEqual(['created', 'duplicate']);
  const id = admitted[0]!.record.id;
  expect((await Promise.all([intents.claim(id), intents.claim(id)])).filter(Boolean)).toHaveLength(
    1
  );
  await intents.noteRequest(id, 'wire-1');
  await intents.update(id, {
    state: 'input-required',
    result: { message: 'need input' },
    failure: null
  });
  expect(
    (await Promise.all([intents.claimRound(id, 0), intents.claimRound(id, 0)])).filter(Boolean)
  ).toHaveLength(1);
  const approvals = await openSqliteInstalledMcpStore(db);
  await expect(
    approvals.transact(input.scope[0]!, (state) => {
      state.approvals.push({ id: newEntityId(), tenantId: newEntityId() } as never);
    })
  ).rejects.toThrow('tenant');
  await db.close();
  db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  intents = await openSqliteMcpIntentStore(db);
  expect(await intents.get(input.identity)).toMatchObject({
    id,
    state: 'sent',
    sendAttempts: 2,
    round: 1,
    wireRequestIds: ['wire-1'],
    failure: null
  });
  expect(await intents.claim(id)).toBe(false);
  expect(await intents.admit({ ...input, requestDigest: 'different' })).toMatchObject({
    outcome: 'conflict'
  });
  expect(
    await (
      await openSqliteInstalledMcpStore(db)
    ).transact(input.scope[0]!, (state) => state.approvals)
  ).toEqual([]);
});
it('persists a refused call with its field-level failure detail across reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-store-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  let intents = await openSqliteMcpIntentStore(db);
  const input: NewIntent = {
    identity: 'protocol-request',
    scope: [newEntityId()],
    connectionId: newEntityId(),
    connectionRevision: 'revision',
    runId: newEntityId(),
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 1,
    requestDigest: 'digest',
    createdAt: new Date().toISOString()
  };
  const { record } = await intents.admit(input);
  expect(record.failureDetail).toBeNull();
  const refused = await intents.update(record.id, {
    state: 'refused',
    failure: 'invalid_arguments',
    failureDetail: 'data/value must be string',
    result: null
  });
  expect(refused.failureDetail).toBe('data/value must be string');
  await db.close();
  db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  intents = await openSqliteMcpIntentStore(db);
  expect(await intents.get(input.identity)).toMatchObject({
    state: 'refused',
    failure: 'invalid_arguments',
    failureDetail: 'data/value must be string'
  });
});
it('carries intents and bindings written before the claim and recovery columns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-store-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  await db.migrate('installed-mcp', 1, [
    {
      sql: 'CREATE TABLE mcp_installed_approvals(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    },
    { sql: 'CREATE INDEX mcp_approvals_tenant ON mcp_installed_approvals(tenant_id)' },
    {
      sql: 'CREATE TABLE mcp_installed_bindings(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    },
    { sql: 'CREATE INDEX mcp_bindings_tenant ON mcp_installed_bindings(tenant_id)' },
    {
      sql: 'CREATE TABLE mcp_intents(id TEXT PRIMARY KEY,identity TEXT NOT NULL UNIQUE,request_digest TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    }
  ]);
  const intent = {
    id: newEntityId(),
    identity: 'legacy',
    scope: ['tenant', 'workspace', 'user', 'subject'],
    connectionId: 'connection',
    toolName: 'echo',
    connectionRevision: 'revision',
    runId: 'run',
    callId: 'call',
    attemptId: 'attempt',
    generation: 1,
    requestDigest: 'digest',
    createdAt: '2026-01-01T00:00:00.000Z',
    state: 'input-required',
    sendAttempts: 1,
    wireRequestIds: ['wire-1', 2],
    round: 0,
    cancelRequested: true,
    result: 'need input',
    failure: null,
    updatedAt: '2026-01-02T00:00:00.000Z'
  };
  await db.query('INSERT INTO mcp_intents VALUES(?,?,?,?)', [
    intent.id,
    intent.identity,
    intent.requestDigest,
    JSON.stringify(intent)
  ]);
  const binding = (id: string, state: string, ownerLeaseUntil: string | null) => ({
    id,
    tenantId: 'tenant',
    state,
    ownerLeaseUntil
  });
  const bindings = [
    binding('expired', 'ready', '2026-01-01T00:00:00.000Z'),
    binding('live', 'ready', '2999-01-01T00:00:00.000Z'),
    binding('pre-lease', 'ready', null),
    binding('suspended', 'suspended', null)
  ];
  for (const row of bindings)
    await db.query('INSERT INTO mcp_installed_bindings VALUES(?,?,?)', [
      row.id,
      row.tenantId,
      JSON.stringify(row)
    ]);
  for (let opened = 0; opened < 2; opened += 1) {
    const intents = await openSqliteMcpIntentStore(db);
    const installed = await openSqliteInstalledMcpStore(db);
    expect(await intents.get('legacy')).toEqual({ ...intent, failureDetail: null });
    expect(await intents.recent(intent.scope)).toMatchObject([
      { id: intent.id, tool: 'echo', state: 'input-required', sessionId: null }
    ]);
    expect(await installed.listRecoverable('2026-06-01T00:00:00.000Z')).toEqual([
      { tenantId: 'tenant', id: 'expired' },
      { tenantId: 'tenant', id: 'suspended' }
    ]);
    expect(await installed.transact('tenant', (state) => state.bindings)).toEqual(bindings);
    await db.close();
    db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  }
  const intents = await openSqliteMcpIntentStore(db);
  expect(await intents.claimRound(intent.id, 0)).toBe(true);
  expect(await intents.claimRound(intent.id, 0)).toBe(false);
  const installed = await openSqliteInstalledMcpStore(db);
  await installed.transact('tenant', (state) => {
    state.bindings.find((row) => row.id === 'live')!.state = 'suspended';
  });
  expect(
    (await installed.listRecoverable('2026-06-01T00:00:00.000Z')).map((row) => row.id)
  ).toEqual(['expired', 'live', 'suspended']);
});
