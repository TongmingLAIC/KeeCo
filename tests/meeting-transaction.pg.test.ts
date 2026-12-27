import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction, postgresEngine } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore } from '@keeco/session';
import { emptyMeetingDraft, type SessionMeeting } from '@keeco/contracts';
import { createMeetingStore } from '@keeco/plugins/meeting';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(maxConnections: number) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `meeting_transaction_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase({ ...config.database, maxConnections }, schema);
  const pool = createPool(database, () => {});
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
  });
  cleanup.push(async () => {
    accounts.close();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const registered = await accounts.register({
    email: 'meeting-transaction@example.test',
    password: 'Meeting-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const accountId = registered.login.principal.authentication.accountId;
  const owner = (
    await pool.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
      [accountId]
    )
  ).rows[0]!.owner_user_id;
  const actor = { tenantId: registered.tenantId, userId: owner, accountId };
  const session = await pgSessionStore(pool).createSession({
    sessionId: newEntityId(),
    tenantId: actor.tenantId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: owner,
    title: 'Retained meeting',
    now: new Date()
  });
  const store = createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true });
  // Supplied transcript only exercises persistence; no model/ASR is invoked.
  const record: SessionMeeting = {
    ...emptyMeetingDraft(),
    id: newEntityId(),
    sessionId: session.id,
    status: 'ended',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    analysis: 'idle',
    error: '',
    audioIds: [],
    feedback: [],
    durationMs: 1,
    sources: [{ position: 1, elapsedMs: 1, text: 'Retained transcript' }]
  };
  await store.save(accountId, record);
  return { pool, database, actor, accountId, store, record };
}

it('keeps meeting reads and delivery writes on the original single PostgreSQL connection', async () => {
  const w = await world(1);
  await pgTransaction(w.pool, async () => {
    await w.store.save(w.accountId, { ...w.record, durationMs: 2 });
    expect((await w.store.read(w.record.sessionId))?.meeting.durationMs).toBe(2);
    expect((await w.store.list(w.accountId, undefined, 20, true))[0]?.durationMs).toBe(2);
    await w.store.saveDelivery(w.record.sessionId, {
      actor: w.actor,
      attempts: 1,
      nextAttemptAt: w.record.updatedAt
    });
    expect((await w.store.delivery(w.record.sessionId))?.attempts).toBe(1);
    expect(await w.store.pendingResearch(w.record.updatedAt, 20)).toEqual([]);
    expect(
      await w.store.revisionForCall(w.record.sessionId, 'absent-run', 'absent-call')
    ).toBeNull();
  });
  const reopened = createPool(w.database, () => {});
  try {
    const store = createMeetingStore(postgresEngine(reopened), { failAbandonedAnalysis: true });
    expect((await store.read(w.record.sessionId))?.meeting.durationMs).toBe(2);
    expect((await store.delivery(w.record.sessionId))?.attempts).toBe(1);
  } finally {
    await reopened.end();
  }
}, 30000);

it('reads the original transaction snapshot and leaves it unchanged after rejection', async () => {
  const w = await world(2);
  await expect(
    pgTransaction(w.pool, async (client) => {
      await client.query(
        "UPDATE session_meetings SET body=jsonb_set(body,'{durationMs}','999') WHERE session_id=$1",
        [w.record.sessionId]
      );
      expect((await w.store.read(w.record.sessionId))?.meeting.durationMs).toBe(999);
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  expect((await w.store.read(w.record.sessionId))?.meeting.durationMs).toBe(1);
}, 30000);

it('rolls back original research delivery metadata with its rejecting transaction', async () => {
  const w = await world(2);
  await expect(
    pgTransaction(w.pool, async () => {
      await w.store.saveDelivery(w.record.sessionId, {
        actor: w.actor,
        attempts: 1,
        nextAttemptAt: w.record.updatedAt
      });
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  expect(await w.store.delivery(w.record.sessionId)).toBeNull();
  expect((await w.store.read(w.record.sessionId))?.meeting.sources).toEqual(w.record.sources);
}, 30000);

it.each([
  'read',
  'list',
  'delivery',
  'pendingResearch',
  'revisionForCall',
  'saveDelivery',
  'save'
] as const)(
  'refuses late meeting %s after the original PostgreSQL transaction closes',
  async (operation) => {
    const w = await world(1);
    const read = async () => {
      switch (operation) {
        case 'read':
          return w.store.read(w.record.sessionId);
        case 'list':
          return w.store.list(w.accountId, undefined, 20, true);
        case 'delivery':
          return w.store.delivery(w.record.sessionId);
        case 'pendingResearch':
          return w.store.pendingResearch(w.record.updatedAt, 20);
        case 'revisionForCall':
          return w.store.revisionForCall(w.record.sessionId, 'absent-run', 'absent-call');
        case 'saveDelivery':
          return w.store.saveDelivery(w.record.sessionId, {
            actor: w.actor,
            attempts: 1,
            nextAttemptAt: w.record.updatedAt
          });
        case 'save':
          return w.store.save(w.accountId, { ...w.record, durationMs: 999 });
      }
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let outcome: Promise<unknown> | undefined;
    try {
      await pgTransaction(w.pool, async () => {
        outcome = gate.then(read).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
      });
      release();
      expect(await outcome).toMatchObject({ error: { message: 'pg_transaction_closed' } });
      expect((await w.store.read(w.record.sessionId))?.meeting.durationMs).toBe(1);
      expect(await w.store.delivery(w.record.sessionId)).toBeNull();
    } finally {
      release();
      await outcome;
    }
  },
  30000
);

it('serializes 24 concurrent nested pool reads inside MeetingStore.coordinate without exhausting a tight pool', async () => {
  const w = await world(2);
  const nestedReads = await Promise.all(
    Array.from({ length: 24 }, () =>
      w.store.coordinate(
        w.record.sessionId,
        async () => (await w.pool.query('SELECT 1 AS value')).rows[0].value
      )
    )
  );
  expect(nestedReads).toEqual(Array(24).fill(1));
}, 30000);
