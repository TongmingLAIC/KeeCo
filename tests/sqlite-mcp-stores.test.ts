import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqliteMcpIntentStore, SqliteInstalledMcpStore, type NewIntent } from '@keeco/protocol-mcp';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it('persists unique send and input claims across reopen, with tenant rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-store-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  let intents = await SqliteMcpIntentStore.open(db);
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
  const approvals = await SqliteInstalledMcpStore.open(db);
  await expect(
    approvals.transact(input.scope[0]!, (state) => {
      state.approvals.push({ id: newEntityId(), tenantId: newEntityId() } as never);
    })
  ).rejects.toThrow('tenant');
  await db.close();
  db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  intents = await SqliteMcpIntentStore.open(db);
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
      await SqliteInstalledMcpStore.open(db)
    ).transact(input.scope[0]!, (state) => state.approvals)
  ).toEqual([]);
});
it('persists a refused call with its field-level failure detail across reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-store-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  let db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  let intents = await SqliteMcpIntentStore.open(db);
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
  intents = await SqliteMcpIntentStore.open(db);
  expect(await intents.get(input.identity)).toMatchObject({
    state: 'refused',
    failure: 'invalid_arguments',
    failureDetail: 'data/value must be string'
  });
});
