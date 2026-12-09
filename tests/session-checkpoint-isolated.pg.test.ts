import { resolve } from 'node:path';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlSessionPersistence } from '@keeco/plugin-platform';
import {
  Session,
  SessionId,
  SessionLogOffset,
  SessionOwnershipLostError
} from '@keeco/harness/runtime/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
let pool: ReturnType<typeof createPool>, peer: ReturnType<typeof createPool>, schema: string;
const contexts: Context[] = [];
beforeAll(async () => {
  const config = await loadConfig(resolve('.local/test-database.yaml'));
  if (!config.database) throw new Error('test_database_required');
  schema = 'resource_checkpoint_' + newEntityId().replaceAll('-', '');
  pool = createPool({ ...config.database, schema, maxConnections: 2 }, () => {});
  peer = createPool({ ...config.database, schema, maxConnections: 2 }, () => {});
  await migrateTestSchema(pool, schema);
});
afterAll(async () => {
  for (const ctx of contexts) await ctx.fiber.dispose();
  await peer?.end();
  if (pool) {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  }
});
function backend(connection: typeof pool) {
  const ctx = new Context();
  contexts.push(ctx);
  return new SqlSessionPersistence(ctx, {
    engine: postgresEngine(connection, { detached: true }),
    ownership: 'mapping-lease'
  });
}
it('persists full state, reads only the suffix from another owner, rejects old fences and ignores corrupt caches', async () => {
  const original = Session.create(SessionId(newEntityId()));
  for (let i = 0; i < 1024; i++) original.append('session/end-seed', {});
  const first = backend(pool),
    handle = await first.create(original.header);
  await handle.append(original.snapshotEvents());
  await handle.writeCheckpoint!({ seq: Number(original.seq), data: original.checkpoint() });
  const tail = original.append('turn/start', { turn: 1 });
  await handle.append([tail]);
  const reader = await backend(peer).open(original.id, 'read');
  const checkpoint = await reader.readCheckpoint!();
  expect(checkpoint?.seq).toBe(1024);
  const suffix = await reader.read(checkpoint!.seq, 256);
  expect(suffix.events).toEqual([tail]);
  const restored = Session.fromCheckpoint(
    original.id,
    checkpoint!.data,
    reader.header,
    reader.inheritedEventCount,
    undefined,
    suffix.events
  );
  expect(restored.firstLiveSeq).toBe(1025);
  expect(restored.workingEvents()).toHaveLength(2);
  restored.setArchiveReader(async (offset, limit) => (await reader.read(offset, limit)).events);
  expect(await restored.readHistory()).toEqual(original.snapshotEvents());
  expect(() => restored.append('turn/start', { turn: 2 })).toThrow();
  await pool.query(
    "UPDATE agent_session_logs SET lease_expires_at=now()-interval '1 second' WHERE runtime_session_id=$1",
    [String(original.id)]
  );
  const replacement = await backend(peer).open(original.id, 'write');
  await expect(
    handle.writeCheckpoint!({ seq: 1024, data: checkpoint!.data })
  ).rejects.toBeInstanceOf(SessionOwnershipLostError);
  await pool.query(
    "UPDATE agent_session_logs SET checkpoint_digest='corrupt' WHERE runtime_session_id=$1",
    [String(original.id)]
  );
  expect(await replacement.readCheckpoint!()).toBeNull();
  expect((await replacement.read(0, 256)).events.length).toBe(256);
  await replacement.close();
  await reader.close();
  await handle.close();
  expect(restored.inheritedEventCount).toBe(SessionLogOffset(0));
});

it('rotates real outbox claims between users across independent PostgreSQL workers', async () => {
  const { PgRunStore } = await import('@keeco/agent-runtime');
  const first = new PgRunStore(pool),
    second = new PgRunStore(peer);
  const tenantId = newEntityId(),
    workspaceId = newEntityId(),
    a = newEntityId(),
    b = newEntityId();
  const runs: string[] = [];
  for (const actor of [a, a, b]) {
    const runId = newEntityId(),
      now = new Date();
    runs.push(runId);
    const submitted = await first.submitRun({
      tenantId,
      workspaceId,
      runId,
      taskId: newEntityId(),
      authority: 'local-test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'fair dispatch',
      tools: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
      binding: null,
      principal: {
        tenantId,
        workspaceId,
        subject: { kind: 'user', id: actor },
        source: 'trusted-local',
        delegatedBy: null
      },
      history: null,
      now
    });
    if (submitted.outcome !== 'created') throw new Error('submission_failed');
    await first.advanceDriver(runId, submitted.run.driverVersion, { status: 'running' }, now);
    await first.createCall({
      callId: newEntityId(),
      runId,
      kind: 'model',
      capabilityId: 'model.generate',
      capabilityVersion: 'v1',
      input: {},
      idempotencyKey: newEntityId(),
      sideEffect: 'none',
      deadlineAt: null,
      now
    });
  }
  expect(
    (await first.claimDispatch({ workerId: 'first', leaseTtlMs: 1000, now: new Date() }))?.run.id
  ).toBe(runs[0]);
  expect(
    (await second.claimDispatch({ workerId: 'second', leaseTtlMs: 1000, now: new Date() }))?.run.id
  ).toBe(runs[2]);
  expect(
    (await first.claimDispatch({ workerId: 'first', leaseTtlMs: 1000, now: new Date() }))?.run.id
  ).toBe(runs[1]);
});
