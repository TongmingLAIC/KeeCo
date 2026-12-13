import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteSessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { RunningAgents, registerRunningAgentRoutes } from '../apps/api/src/running-agents.js';

it('counts all active tasks by actual executor, deduplicates sessions, and preserves access and uncertainty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-running-agents-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const app = Fastify();
  try {
    const store = await openSqliteSessionStore(db);
    await db.query(
      'CREATE TABLE agent_runs(id TEXT,session_id TEXT,tenant_id TEXT,workspace_id TEXT,status TEXT,lease_generation INTEGER)'
    );
    await db.query(
      'CREATE TABLE agent_calls(id TEXT,run_id TEXT,kind TEXT,status TEXT,generation INTEGER,capability_id TEXT)'
    );
    const tenantId = newEntityId(),
      workspaceId = newEntityId(),
      userId = newEntityId(),
      accountId = newEntityId();
    let authenticated = true;
    const actor = { tenantId, userId, accountId };
    const session = async (owner = userId) => {
      const id = newEntityId();
      await store.createSession({
        tenantId,
        workspaceId,
        sessionId: id,
        ownerId: owner,
        ownerType: 'human',
        title: '任务会话',
        now: new Date()
      });
      return id;
    };
    const run = async (id: string, status = 'running') => {
      const runId = newEntityId();
      await db.query('INSERT INTO agent_runs VALUES(?,?,?,?,?,?)', [
        runId,
        id,
        tenantId,
        workspaceId,
        status,
        2
      ]);
      return runId;
    };
    // More than the old first-page ceiling: count tasks, not a 50-session sample.
    for (let n = 0; n < 51; n++) await run(await session());
    const shared = await session();
    await run(shared);
    await run(shared);
    await run(await session(newEntityId()));
    await run(await session(), 'succeeded');
    await run(await session(), 'pending');
    const delegated = await run(await session());
    const known = newEntityId(),
      unknown = newEntityId();
    await db.query('INSERT INTO agent_calls VALUES(?,?,?,?,?,?)', [
      known,
      delegated,
      'tool',
      'dispatched',
      2,
      'external.codex.run'
    ]);
    await db.query('INSERT INTO agent_calls VALUES(?,?,?,?,?,?)', [
      unknown,
      delegated,
      'tool',
      'dispatched',
      2,
      'external.claude-code.run'
    ]);
    await db.query('INSERT INTO agent_calls VALUES(?,?,?,?,?,?)', [
      newEntityId(),
      delegated,
      'tool',
      'dispatched',
      1,
      'external.codex.run'
    ]);
    const service = RunningAgents.sqlite(
      db,
      async (who, provider, runId, callId) =>
        who.accountId === accountId &&
        provider === 'codex' &&
        runId === delegated &&
        callId === known
    );
    registerRunningAgentRoutes(app, {
      service,
      workspaceId,
      actor: () => (authenticated ? actor : null),
      installed: async () => ['codex', 'claude-code']
    });
    const response = await app.inject('/api/v1/running-agents');
    expect(response.statusCode).toBe(200);
    const snapshot = response.json();
    expect(
      snapshot.agents.map((a: { key: string; taskCount: number }) => [a.key, a.taskCount])
    ).toEqual([
      ['keeco', 53],
      ['codex', 1]
    ]);
    expect(
      snapshot.agents[0].sessions.find((s: { sessionId: string }) => s.sessionId === shared)
        .taskCount
    ).toBe(2);
    expect(snapshot.originalApps).toEqual([
      { provider: 'codex', state: 'unsupported' },
      { provider: 'claude-code', state: 'unsupported' }
    ]);
    expect(await service.read(newEntityId(), actor)).toEqual([]);
    expect(await service.read(workspaceId, { ...actor, userId: newEntityId() })).toEqual([]);
    await db.query("UPDATE agent_runs SET status='succeeded'");
    expect((await app.inject('/api/v1/running-agents')).json().agents).toEqual([]);
    authenticated = false;
    expect((await app.inject('/api/v1/running-agents')).statusCode).toBe(401);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('returns authorized managed state without waiting for native application observation', async () => {
  const app = Fastify();
  let scans = 0;
  let authenticated = true;
  try {
    registerRunningAgentRoutes(app, {
      service: new RunningAgents(async () => [], 'sqlite'),
      workspaceId: newEntityId(),
      actor: () => (authenticated ? { tenantId: newEntityId(), userId: newEntityId() } : null),
      original: {
        read: async () => {
          scans++;
          throw new Error('native_scan_unavailable');
        },
        open: async () => undefined
      }
    });
    const response = await app.inject('/api/v1/running-agents?includeNative=0');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ agents: [], originalApps: [] });
    expect(scans).toBe(0);
    expect((await app.inject('/api/v1/running-agents')).statusCode).toBe(500);
    expect(scans).toBe(1);
    authenticated = false;
    expect((await app.inject('/api/v1/running-agents?includeNative=0')).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});
