import { withSessionProcess } from '@keeco/session/process-projection';
import { externalAgentProviderSchema } from '@keeco/contracts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  appendProcessCheckpoint,
  SessionError,
  SessionEventReader,
  SessionItemProjection,
  type RunBindingInput,
  openSqliteSessionStore,
  migrateSqliteSessions,
  type SqlSessionStore
} from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { projectExternalActivity } from '../packages/plugins/src/modules/external-agents/presentation.js';

/**
 * Unified Session store (A03, US01–US11 persistence): the durable facts every
 * other Session surface assumes. Asserted here, against a real SQLite file:
 *
 *  - identity: create is idempotent per id, an alias maps to exactly ONE
 *    session (concurrent callers converge), old product kinds cannot mint
 *    identities, and every read is tenant-scoped;
 *  - product edits: rename/lifecycle are revision CAS — a stale caller gets
 *    the current row back instead of overwriting, and the title source is
 *    durable even when it equals the default;
 *  - control: stop epoch bumps the fence and freezes dispatch, with a stale
 *    epoch refused rather than silently re-based;
 *  - membership: duplicate adds are reported, the last owner cannot be
 *    removed, and a removed member can be re-added;
 *  - events: seq is gap-free per session, a replayed source event returns the
 *    stored row (never a second append), and listEvents cursors are exclusive;
 *  - run binding: without a run ledger the store refuses to bind;
 *  - listings: ordinary listing requires an active HUMAN membership, excludes
 *    debug sessions and tombstones, and pages by (updated_at, id) cursor.
 */

const T0 = new Date('2026-10-18T00:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);

let directory: string;
let database: SqliteDatabase;
let store: SqlSessionStore;

const create = async (
  id: string,
  overrides: Partial<Parameters<SqlSessionStore['createSession']>[0]> = {}
) => {
  return store.createSession({
    sessionId: id,
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    ownerType: 'human',
    ownerId: 'user-1',
    title: `session ${id}`,
    now: T0,
    ...overrides
  });
};

const append = async (sessionId: string, sourceEventId: string, type = 'session.message') =>
  store.appendEvents({ tenantId: 'tenant-a' }, sessionId, [
    {
      eventId: `evt-${sourceEventId}`,
      type,
      source: { kind: 'test', id: 'src-1', eventId: sourceEventId },
      actor: { type: 'human', id: 'user-1' },
      payload: { sourceEventId },
      occurredAt: T0
    }
  ]);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-session-sqlite-'));
  database = await SqliteDatabase.open(join(directory, 'owner.db'));
  store = await openSqliteSessionStore(database);
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

it.each(externalAgentProviderSchema.options)(
  '%s rebuilds snapshots without duplication or stale regression',
  async (provider) => {
    const sessionId = newEntityId();
    await create(sessionId);
    const scope = { tenantId: 'tenant-a' };
    const activity = {
      provider,
      id: newEntityId(),
      sessionId,
      externalCallId: null,
      revision: 2,
      createdAt: T0.toISOString(),
      value: {
        threadId: 'thread',
        turnId: 'turn',
        itemRef: 'message',
        kind: 'message' as const,
        status: 'succeeded' as const,
        phase: 'final_answer' as const,
        text: 'Finished'
      }
    };
    await projectExternalActivity(store, scope, activity);
    await projectExternalActivity(store, scope, activity);
    await projectExternalActivity(store, scope, {
      ...activity,
      revision: 1,
      value: { ...activity.value, status: 'running', text: 'Partial' }
    });
    const projection = new SessionItemProjection({ store });
    await projection.advance(scope, sessionId);
    const first = await store.listItems(scope, sessionId);
    expect(first).toHaveLength(1);
    expect(first[0]?.payload).toMatchObject({
      text: 'Finished',
      status: 'succeeded',
      externalRevision: 2,
      externalActivity: { provider }
    });
    await projection.rebuild(scope, sessionId);
    expect((await store.listItems(scope, sessionId)).map((x) => [x.itemId, x.payload])).toEqual(
      first.map((x) => [x.itemId, x.payload])
    );
  }
);

it('reads the retried answer and settlement after restoring the first input', async () => {
  const sessionId = newEntityId();
  const scope = { tenantId: 'tenant-a' };
  await create(sessionId);
  const events = [
    { type: 'agent.message.committed', itemId: 'old', payload: { answeringInputSeq: 1 } },
    {
      type: 'session.conversation_restored',
      payload: {
        recovery: {
          version: 1,
          ranges: [{ fromInputSeq: 1, throughInputSeq: 1, afterEventSeq: -1, throughEventSeq: 0 }]
        }
      }
    },
    { type: 'agent.message.committed', itemId: 'reply', payload: { answeringInputSeq: 2 } },
    {
      type: 'run.settled',
      itemId: 'run:retry',
      payload: {
        answeringInputSeq: 2,
        status: 'succeeded',
        modelMessageProjection: true,
        resultItemId: 'reply'
      }
    },
    { type: 'agent.message.committed', itemId: 'late-old', payload: { answeringInputSeq: 1 } },
    { type: 'agent.message.committed', itemId: 'late-legacy', payload: {} }
  ];
  await store.appendEvents(
    scope,
    sessionId,
    events.map((event) => {
      const eventId = newEntityId();
      return {
        ...event,
        eventId,
        actor: { type: 'service' as const, id: 'test' },
        source: { kind: 'test', id: sessionId, eventId },
        payload: { sourceInputSeq: 1, ...event.payload },
        occurredAt: T0
      };
    })
  );
  const projection = new SessionItemProjection({ store });
  await projection.advance(scope, sessionId);
  const reader = new SessionEventReader({ store });
  const page = await reader.items(
    scope,
    sessionId,
    { audience: 'owner', historyFromInputSeq: 0 },
    store
  );
  expect(page.items).toMatchObject([
    { itemId: 'reply', kind: 'agent_message' },
    { itemId: 'run:retry', kind: 'notice', payload: { status: 'succeeded', resultItemId: 'reply' } }
  ]);
  const restricted = await reader.items(
    scope,
    sessionId,
    { audience: 'members', historyFromInputSeq: 2 },
    store
  );
  expect(restricted.items).toEqual([]);
});

describe('session identity', () => {
  it('creates an open session with an owner membership and its aliases', async () => {
    const session = await create('s1', {
      aliases: [{ sourceKind: 'channel', sourceId: 'chan-9' }]
    });
    expect(session).toMatchObject({
      id: 's1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      lifecycle: 'open',
      title: 'session s1',
      revision: 0,
      stopEpoch: 0,
      nextInputSeq: 1,
      nextEventSeq: 0
    });
    expect(session.createdAt).toEqual(T0);
    const members = await store.listMemberships({ tenantId: 'tenant-a' }, 's1');
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      principalType: 'human',
      principalId: 'user-1',
      role: 'owner',
      historyGrant: true,
      status: 'active'
    });
    expect(await store.resolveAlias('tenant-a', 'channel', 'chan-9')).toMatchObject({
      sessionId: 's1',
      sourceKind: 'channel'
    });
  });

  it('is idempotent per session id and never re-mints an owner', async () => {
    await create('s1');
    const again = await create('s1', { title: 'ignored', now: after(1000) });
    expect(again.title).toBe('session s1');
    const members = await store.listMemberships({ tenantId: 'tenant-a' }, 's1');
    expect(members).toHaveLength(1);
  });

  it('refuses to mint a retired product alias kind', async () => {
    const failure = await create('s1', {
      // The type excludes 'assistant'; an untyped persisted writer must still
      // be stopped, which is why the store re-checks at runtime.
      aliases: [{ sourceKind: 'assistant' as never, sourceId: 'old-1' }]
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionError);
    expect((failure as SessionError).code).toBe('retired_alias_source');
    expect(await store.getSession({ tenantId: 'tenant-a' }, 's1')).toBeNull();
  });

  it('converges concurrent alias creation on exactly one session', async () => {
    const input = {
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      sourceKind: 'channel' as const,
      sourceId: 'chan-race',
      ownerType: 'human' as const,
      ownerId: 'user-1',
      title: 'channel turn',
      now: T0
    };
    const [first, second] = await Promise.all([
      store.ensureSessionByAlias(input),
      store.ensureSessionByAlias({ ...input, now: after(10) })
    ]);
    expect(first.session.id).toBe(second.session.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    const sessions = await database.query("SELECT id FROM sessions WHERE tenant_id='tenant-a'");
    expect(sessions.rows).toHaveLength(1);
    expect(await store.resolveAlias('tenant-a', 'channel', 'chan-race')).toMatchObject({
      sessionId: first.session.id
    });
  });

  it('scopes every read by tenant', async () => {
    await create('s1');
    expect(await store.getSession({ tenantId: 'tenant-b' }, 's1')).toBeNull();
    await expect(
      store.renameSession({ tenantId: 'tenant-b' }, 's1', 'x', 0, T0)
    ).rejects.toMatchObject({ code: 'session_not_found' });
  });
});

describe('product edits (revision CAS)', () => {
  it('renames at the expected revision and records the source', async () => {
    await create('s1');
    const renamed = await store.renameSession(
      { tenantId: 'tenant-a' },
      's1',
      'Renamed',
      0,
      after(1000),
      'manual'
    );
    expect(renamed.outcome).toBe('renamed');
    expect(renamed.session).toMatchObject({ title: 'Renamed', revision: 1 });
    // Equal to a plausible default title: provenance is still durable.
    expect(renamed.session.titleSource).toBe('manual');
  });

  it('returns the current row on a stale revision instead of overwriting', async () => {
    await create('s1');
    await store.renameSession({ tenantId: 'tenant-a' }, 's1', 'First', 0, after(1000));
    const stale = await store.renameSession(
      { tenantId: 'tenant-a' },
      's1',
      'Second',
      0,
      after(2000)
    );
    expect(stale.outcome).toBe('revision_conflict');
    expect(stale.session).toMatchObject({ title: 'First', revision: 1 });
  });

  it('archives with the same CAS and keeps the row readable', async () => {
    await create('s1');
    const archived = await store.setLifecycle(
      { tenantId: 'tenant-a' },
      's1',
      'archived',
      0,
      after(1000)
    );
    expect(archived.outcome).toBe('updated');
    expect(archived.session).toMatchObject({ lifecycle: 'archived', revision: 1 });
    expect((await store.getSession({ tenantId: 'tenant-a' }, 's1'))?.lifecycle).toBe('archived');
  });
});

describe('stop epoch', () => {
  it('bumps the fence and freezes dispatch when asked', async () => {
    await create('s1');
    const stopped = await store.bumpStopEpoch({ tenantId: 'tenant-a' }, 's1', 0, after(1000), true);
    expect(stopped.outcome).toBe('bumped');
    expect(stopped.session).toMatchObject({
      stopEpoch: 1,
      controlRevision: 1,
      dispatchPaused: true
    });
  });

  it('refuses a stale epoch rather than re-basing a later turn', async () => {
    await create('s1');
    await store.bumpStopEpoch({ tenantId: 'tenant-a' }, 's1', 0, after(1000));
    const stale = await store.bumpStopEpoch({ tenantId: 'tenant-a' }, 's1', 0, after(2000));
    expect(stale.outcome).toBe('stop_epoch_conflict');
    expect(stale.session.stopEpoch).toBe(1);
  });
});

describe('membership', () => {
  it('reports a duplicate add without touching policy revision', async () => {
    await create('s1');
    const add = () =>
      store.addMembership({
        sessionId: 's1',
        tenantId: 'tenant-a',
        principalType: 'agent',
        principalId: 'agent-1',
        role: 'editor',
        historyGrant: false,
        now: after(1000)
      });
    const first = await add();
    expect(first.outcome).toBe('added');
    const second = await add();
    expect(second.outcome).toBe('duplicate');
    expect(second.membership.id).toBe(first.membership.id);
  });

  it('protects the last owner and allows a removed member to return', async () => {
    await create('s1');
    const removed = await store.removeMembership(
      { tenantId: 'tenant-a' },
      's1',
      'human',
      'user-1',
      after(1000)
    );
    expect(removed.outcome).toBe('last_owner');
    expect((await store.listMemberships({ tenantId: 'tenant-a' }, 's1'))[0]?.status).toBe('active');

    const guest = await store.addMembership({
      sessionId: 's1',
      tenantId: 'tenant-a',
      principalType: 'human',
      principalId: 'user-2',
      role: 'viewer',
      historyGrant: false,
      now: after(2000)
    });
    expect(guest.outcome).toBe('added');
    expect(
      await store.removeMembership({ tenantId: 'tenant-a' }, 's1', 'human', 'user-2', after(3000))
    ).toEqual({ outcome: 'removed' });
    expect(
      await store.removeMembership({ tenantId: 'tenant-a' }, 's1', 'human', 'user-2', after(4000))
    ).toEqual({ outcome: 'member_not_found' });

    const readded = await store.addMembership({
      sessionId: 's1',
      tenantId: 'tenant-a',
      principalType: 'human',
      principalId: 'user-2',
      role: 'reviewer',
      historyGrant: true,
      historyFromInputSeq: 3,
      now: after(5000)
    });
    expect(readded.outcome).toBe('added');
    expect(readded.membership).toMatchObject({
      role: 'reviewer',
      status: 'active',
      historyGrant: true,
      historyFromInputSeq: 3
    });
  });
});

describe('event stream', () => {
  it('allocates gap-free seq and replays a stored source event', async () => {
    await create('s1');
    const first = await append('s1', 'e1');
    const batch = await store.appendEvents({ tenantId: 'tenant-a' }, 's1', [
      {
        eventId: 'evt-e2',
        type: 'session.message',
        source: { kind: 'test', id: 'src-1', eventId: 'e2' },
        actor: { type: 'human', id: 'user-1' },
        payload: 2,
        occurredAt: T0
      },
      {
        eventId: 'evt-e3',
        type: 'session.message',
        source: { kind: 'test', id: 'src-1', eventId: 'e3' },
        actor: { type: 'human', id: 'user-1' },
        payload: 3,
        occurredAt: T0
      }
    ]);
    expect([first[0]!.seq, ...batch.map((event) => event.seq)]).toEqual([0, 1, 2]);

    // Projection redelivery: same source event id returns the stored row.
    const replay = await append('s1', 'e2', 'different.type');
    expect(replay).toHaveLength(1);
    expect(replay[0]).toMatchObject({ seq: 1, type: 'session.message', payload: 2 });
    expect(await store.eventHead({ tenantId: 'tenant-a' }, 's1')).toBe(2);

    const page = await store.listEvents({ tenantId: 'tenant-a' }, 's1', {
      afterSeq: 0,
      limit: 1
    });
    expect(page.events.map((event) => event.seq)).toEqual([1]);
    expect(page.lastSeq).toBe(1);
  });

  it('refuses to append into a session that does not exist in the tenant', async () => {
    await create('s1');
    await expect(append('ghost', 'e1')).rejects.toMatchObject({ code: 'session_not_found' });
  });
});

describe('run binding', () => {
  it('refuses to bind a run when this owner has no run ledger', async () => {
    await create('s1');
    const input: RunBindingInput = { sessionId: 's1', runId: 'r_1', runRole: 'root' };
    await expect(store.bindRun({ tenantId: 'tenant-a' }, input, after(1000))).rejects.toMatchObject(
      { code: 'run_not_bound' }
    );
  });

  it('points the session at its main run', async () => {
    await create('s1');
    await store.setMainRun({ tenantId: 'tenant-a' }, 's1', 'r_1');
    expect((await store.getSession({ tenantId: 'tenant-a' }, 's1'))?.mainRunId).toBe('r_1');
    await store.setMainRun({ tenantId: 'tenant-a' }, 's1', null);
    expect((await store.getSession({ tenantId: 'tenant-a' }, 's1'))?.mainRunId).toBeNull();
  });
});

describe('listings', () => {
  it('requires an active human membership in the same workspace', async () => {
    await create('s_mine', { ownerId: 'user-1' });
    await create('s_theirs', { ownerId: 'user-2' });
    await create('s_other_ws', { workspaceId: 'ws-2' });
    const listed = await store.listSessions(
      { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      'user-1'
    );
    expect(listed.sessions.map((session) => session.id)).toEqual(['s_mine']);
    expect(listed.nextCursor).toBeNull();
  });

  it('pages by (updated_at, id) and excludes tombstones and debug sessions', async () => {
    await create('s1');
    await create('s2');
    await create('s3');
    await create('s_debug');
    await create('s_dead');
    await store.renameSession({ tenantId: 'tenant-a' }, 's1', 'a', 0, after(1000));
    await store.renameSession({ tenantId: 'tenant-a' }, 's2', 'b', 0, after(2000));
    await store.renameSession({ tenantId: 'tenant-a' }, 's3', 'c', 0, after(3000));
    await store.setLifecycle({ tenantId: 'tenant-a' }, 's_dead', 'tombstoned', 0, after(4000));
    // Debug sessions are identified by the admission-shaped first input.
    await database.transaction([
      {
        sql: `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status,created_at,updated_at)
          VALUES (?,?,?,1,'human','user-1',?,'advance','{}','accepted',?,?)`,
        params: [
          'input-debug',
          's_debug',
          'tenant-a',
          JSON.stringify({ executionBinding: { agentDebug: { agentId: 'agent-1' } } }),
          T0.toISOString(),
          T0.toISOString()
        ]
      }
    ]);

    const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
    const firstPage = await store.listSessions(scope, 'user-1', { limit: 2 });
    expect(firstPage.sessions.map((session) => session.id)).toEqual(['s3', 's2']);
    expect(firstPage.nextCursor).not.toBeNull();

    const secondPage = await store.listSessions(scope, 'user-1', {
      limit: 2,
      cursor: firstPage.nextCursor!
    });
    expect(secondPage.sessions.map((session) => session.id)).toEqual(['s1']);
    expect(secondPage.nextCursor).toBeNull();
  });

  it('lists debug sessions only for the recorded owner and agent', async () => {
    await create('s_debug');
    await database.transaction([
      {
        sql: `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status,created_at,updated_at)
          VALUES (?,?,?,1,'human','user-1',?,'advance','{}','accepted',?,?)`,
        params: [
          'input-debug',
          's_debug',
          'tenant-a',
          JSON.stringify({
            executionBinding: {
              agentDebug: { agentId: 'agent-1' },
              principal: { subject: { kind: 'user', id: 'user-1' } }
            }
          }),
          T0.toISOString(),
          T0.toISOString()
        ]
      }
    ]);
    const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
    expect(
      (await store.listDebugSessions(scope, { agentId: 'agent-1', ownerId: 'user-1' })).map(
        (session) => session.id
      )
    ).toEqual(['s_debug']);
    expect(await store.listDebugSessions(scope, { agentId: 'agent-1', ownerId: 'user-2' })).toEqual(
      []
    );
    expect(await store.listDebugSessions(scope, { agentId: 'agent-2', ownerId: 'user-1' })).toEqual(
      []
    );
  });
});

describe('restart re-entrancy', () => {
  it('re-opens a v2 database without re-issuing the applied v1 step', async () => {
    // A05 restart report: an unconditional v1 `migrate()` throws
    // `sqlite_domain_schema_newer_than_runtime` the moment v2 is recorded, so
    // every second boot of the desktop owner failed. `initialize()` is
    // idempotent: a new store over the same file applies nothing and reads
    // the durable facts back.
    await create('kept');
    await openSqliteSessionStore(database);
    const restarted = await openSqliteSessionStore(database);
    expect((await restarted.getSession({ tenantId: 'tenant-a' }, 'kept'))?.id).toBe('kept');
  });

  it('refuses to reopen a v15 sessions database with the v14 runtime', async () => {
    await database.migrate('sessions', 15, [
      { sql: 'CREATE TABLE future_session_data(id TEXT PRIMARY KEY)' }
    ]);
    await database.close();
    database = await SqliteDatabase.open(join(directory, 'owner.db'));
    await expect(openSqliteSessionStore(database)).rejects.toMatchObject({
      code: 'sqlite_domain_schema_newer_than_runtime'
    });
  });

  it('derives the v13 columns from rows written before the upgrade', async () => {
    const path = join(directory, 'v12.db');
    await database.close();
    database = await SqliteDatabase.open(path);
    const migrate = database.migrate.bind(database);
    const legacy = vi
      .spyOn(database, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'sessions' || version <= 12) await migrate(domain, version, steps);
      });
    await migrateSqliteSessions(database);
    legacy.mockRestore();
    const at = T0.toISOString();
    await database.transaction([
      {
        sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,fork_origin,created_at,updated_at)
          VALUES ('fork','tenant-a','ws-1','user-1',?,?,?)`,
        params: [JSON.stringify({ sourceSessionId: 'source', throughSeq: 0 }), at, at]
      },
      {
        sql: `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,claim,created_at,updated_at)
          VALUES ('input-1','fork','tenant-a',1,'human','user-1',?,'advance','{}',?,?,?)`,
        params: [
          JSON.stringify({
            executionBinding: {
              agentDebug: { agentId: 'agent-1' },
              principal: { subject: { kind: 'user', id: 'user-1' } }
            },
            continuationRunId: 'run-0',
            discussionReview: { inputId: 'input-0' }
          }),
          JSON.stringify({ claimedByRun: 'run-1', adoptedByRun: 'run-2' }),
          at,
          at
        ]
      },
      {
        sql: `INSERT INTO session_events
          (session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
          VALUES ('fork',1,'event-1','test','src','e-1','human','user-1','approval.requested',?,?)`,
        params: [
          JSON.stringify({
            decision: { point: 'x' },
            processSource: { generation: 2, revision: 3 }
          }),
          at
        ]
      },
      {
        sql: `INSERT INTO session_items (id,session_id,tenant_id,kind,payload,updated_at)
          VALUES ('item-1','fork','tenant-a','call',?,?)`,
        params: [
          JSON.stringify({
            firstSeq: 1,
            inputSeq: 2,
            compacted: true,
            status: 'running',
            approval: { status: 'pending' },
            pluginLifecycle: { state: 'installing' }
          }),
          at
        ]
      }
    ]);

    await openSqliteSessionStore(database);
    store = await openSqliteSessionStore(database);
    const row = async (sql: string) => (await database.query(sql)).rows[0];
    expect(await row('SELECT fork_source_session_id FROM sessions')).toEqual({
      fork_source_session_id: 'source'
    });
    expect(
      await row(
        `SELECT debug_agent_id,debug_user_id,claimed_by_run,adopted_by_run,continuation_run_id,
          discussion_review_input_id FROM session_inputs`
      )
    ).toEqual({
      debug_agent_id: 'agent-1',
      debug_user_id: 'user-1',
      claimed_by_run: 'run-1',
      adopted_by_run: 'run-2',
      continuation_run_id: 'run-0',
      discussion_review_input_id: 'input-0'
    });
    expect(
      await row(
        'SELECT process_sourced,process_generation,process_revision,has_decision FROM session_events'
      )
    ).toEqual({ process_sourced: 1, process_generation: 2, process_revision: 3, has_decision: 1 });
    expect(
      await row(
        `SELECT first_seq,input_seq,answering_input_seq,compacted,item_status,approval_status,
          plugin_state,needs_attention FROM session_items`
      )
    ).toEqual({
      first_seq: 1,
      input_seq: 2,
      answering_input_seq: null,
      compacted: 1,
      item_status: 'running',
      approval_status: 'pending',
      plugin_state: 'installing',
      needs_attention: 1
    });
    expect(
      (await store.listForks({ tenantId: 'tenant-a' }, 'source')).map((fork) => fork.sessionId)
    ).toEqual(['fork']);
  });

  it('indexes run-raised pending questions when upgrading an existing v4 database', async () => {
    const path = join(directory, 'v4.db');
    await database.close();
    database = await SqliteDatabase.open(path);
    // Build the old schema with the original migration statements and checksums.
    const migrate = database.migrate.bind(database);
    const legacy = vi
      .spyOn(database, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'sessions' || version <= 4) await migrate(domain, version, steps);
      });
    await migrateSqliteSessions(database);
    legacy.mockRestore();
    await database.query(
      `INSERT INTO sessions (id,tenant_id,workspace_id,owner_id,title,created_at,updated_at)
       VALUES ('history','tenant-a','ws-1','user-1','History',0,0)`
    );
    const questionId = newEntityId();
    await database.query(
      `INSERT INTO session_questions
       (tenant_id,session_id,question_id,question,blocking,status,asked_by_run,created_at)
       VALUES ('tenant-a','history',?,'Pending','none','asked','run-1','1970-01-01T00:00:00.000Z')`,
      [questionId]
    );
    const pendingIndex = () =>
      database.query(
        "SELECT sql FROM sqlite_schema WHERE name='session_questions_companion_pending_idx'"
      );
    expect((await pendingIndex()).rows).toHaveLength(0);

    await database.close();
    database = await SqliteDatabase.open(path);
    store = await openSqliteSessionStore(database);
    expect((await pendingIndex()).rows[0]?.['sql']).toMatch(
      /WHERE\s+status\s*=\s*'asked'\s+AND\s+asked_by_run IS NOT NULL/i
    );
    expect(
      (await database.query('PRAGMA index_info(session_questions_companion_pending_idx)')).rows.map(
        (row) => row['name']
      )
    ).toEqual(['tenant_id', 'session_id', 'question_id']);
    expect(
      (await database.query("SELECT 1 FROM sqlite_schema WHERE name='session_questions_open_idx'"))
        .rows
    ).toHaveLength(1);
    expect((await database.query('SELECT question_id,status FROM session_questions')).rows).toEqual(
      [{ question_id: questionId, status: 'asked' }]
    );
    expect(await store.getSession({ tenantId: 'tenant-a' }, 'history')).toMatchObject({
      title: 'History',
      createdAt: new Date(0)
    });
  });
});

it('rebuilds a terminal extension checkpoint from SQLite after its definition is unloaded', async () => {
  const sessionId = newEntityId();
  const itemId = newEntityId();
  const scope = { tenantId: 'tenant-a' };
  await create(sessionId);
  const checkpoint = {
    generation: 0,
    revision: 1,
    eventId: newEntityId(),
    itemId,
    actor: { type: 'service' as const, id: 'assembly' },
    audience: 'owner' as const,
    now: T0,
    process: {
      version: 1 as const,
      kind: 'application.assembly',
      role: 'progress' as const,
      status: 'succeeded' as const,
      title: '能力已装配',
      outcome: 'restart-required' as const,
      nextStep: '重启应用后生效。',
      endedAt: T0.toISOString()
    }
  };
  await appendProcessCheckpoint(store, scope, sessionId, checkpoint);
  await appendProcessCheckpoint(store, scope, sessionId, checkpoint);
  const projection = new SessionItemProjection({ store });
  await projection.advance(scope, sessionId);
  const first = (await store.listItems(scope, sessionId)).map(withSessionProcess);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ itemId, audience: 'owner', process: checkpoint.process });
  await projection.rebuild(scope, sessionId);
  expect(
    (await store.listItems(scope, sessionId)).map(withSessionProcess).map((item) => item.process)
  ).toEqual(first.map((item) => item.process));
});
