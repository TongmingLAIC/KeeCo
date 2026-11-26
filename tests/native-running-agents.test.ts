import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  claudeRunningSessions,
  NativeRunningAgents,
  readCodexRunning
} from '../packages/plugins/src/modules/external-agents/native-running.js';
import { LocalNativeRunningAgents } from '../apps/api/src/native-running-agents.js';
import { RunningAgents, registerRunningAgentRoutes } from '../apps/api/src/running-agents.js';
import type { RunningAgentGroup } from '@keeco/contracts';

it('reads Claude official state, deduplicates and excludes blocked, idle, and finished sessions', () => {
  const rows = claudeRunningSessions([
    { kind: 'interactive', status: 'busy', sessionId: 'one', name: 'Active', cwd: '/tmp/project' },
    { kind: 'background', state: 'working', status: 'busy', sessionId: 'one' },
    { kind: 'background', state: 'working', sessionId: 'autonomous' },
    { kind: 'background', state: 'blocked', sessionId: 'blocked' },
    { kind: 'background', state: 'done', status: 'idle', sessionId: 'done' },
    { kind: 'interactive', status: 'waiting', sessionId: 'waiting' },
    { kind: 'interactive', status: 'idle', sessionId: 'idle' }
  ]);
  expect(rows.map((row) => row.externalRef)).toEqual(['one', 'autonomous']);
  expect(() => claudeRunningSessions({ agents: [] })).toThrow();
  expect(() => claudeRunningSessions([{ kind: 'interactive', status: 'new-state' }])).toThrow();
  expect(() => claudeRunningSessions([{ kind: 'interactive', status: 'busy' }])).toThrow();
});

it('attaches to an existing Codex socket, paginates loaded threads, and reads live transitions without starting or resuming', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-codex-observe-'));
  const path = join(root, 'control.sock');
  const server = createServer();
  const ws = new WebSocketServer({ server });
  let status = 'active';
  const methods: string[] = [];
  ws.on('connection', (socket) =>
    socket.on('message', (buffer) => {
      const request = JSON.parse(buffer.toString());
      methods.push(request.method);
      let result: unknown = {};
      if (request.method === 'thread/loaded/list')
        result = request.params.cursor
          ? { data: ['waiting', 'idle'], nextCursor: null }
          : { data: ['one'], nextCursor: 'page2' };
      if (request.method === 'thread/read')
        result = {
          thread: {
            id: request.params.threadId,
            name: 'Original task',
            cwd: '/tmp/project',
            status: {
              type: request.params.threadId === 'idle' ? 'idle' : status,
              activeFlags: request.params.threadId === 'waiting' ? ['waitingOnApproval'] : []
            }
          }
        };
      if (request.id) socket.send(JSON.stringify({ id: request.id, result }));
    })
  );
  await new Promise<void>((resolve) => server.listen(path, resolve));
  await chmod(path, 0o600);
  try {
    const read = () => readCodexRunning(path, AbortSignal.timeout(2000));
    expect((await read()).map((row) => row.externalRef)).toEqual(['one']);
    status = 'idle';
    expect(await read()).toEqual([]);
    expect(new Set(methods)).toEqual(
      new Set(['initialize', 'initialized', 'thread/loaded/list', 'thread/read'])
    );
    await chmod(root, 0o755);
    await chmod(path, 0o666);
    await expect(read()).rejects.toThrow('socket_denied');
  } finally {
    for (const client of ws.clients) client.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

it('runs only the structured Claude status command and distinguishes disconnected from zero', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-cli-'));
  const command = join(root, 'claude-test');
  await writeFile(
    command,
    `#!${process.execPath}\nif (process.argv.slice(2).join(' ') !== 'agents --json') process.exit(1); console.log(JSON.stringify([{kind:'interactive',status:'busy',sessionId:'active'}]));`
  );
  await chmod(command, 0o700);
  const observer = new NativeRunningAgents({
    homeDirectory: root,
    claudeExecutable: async () => command
  });
  try {
    const [a, b] = await Promise.all([observer.read('claude-code'), observer.read('claude-code')]);
    expect(a).toBe(b);
    expect(a.state).toBe('ready');
    expect(a.sessions).toHaveLength(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10_000);
    try {
      await writeFile(command, `#!${process.execPath}\nconsole.log('invalid status payload');`);
      const disconnected = await observer.read('claude-code');
      expect(disconnected.state).toBe('unavailable');
      expect(disconnected.sessions).toEqual([]);
      clock.mockReturnValue(now + 20_000);
      await writeFile(command, `#!${process.execPath}\nconsole.log('[]');`);
      const empty = await observer.read('claude-code');
      expect(empty.state).toBe('ready');
      expect(empty.sessions).toEqual([]);
    } finally {
      clock.mockRestore();
    }

    expect((await observer.read('codex')).state).toBe('unavailable');
    expect((await observer.read('zcode')).state).toBe('unavailable');
    expect((await observer.read('deepseek-harness')).state).toBe('connection-required');
  } finally {
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps observations read-only, avoids managed/foreign duplicates and validates owner, origin and observed reference on open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-count-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const app = Fastify();
  const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
  let authenticated = true;
  let active = true;
  let linked = 0;
  let actorValue = actor;
  const sessionId = newEntityId();
  try {
    await db.query(
      'CREATE TABLE external_agent_calls(provider TEXT,thread_id TEXT,owner_id TEXT,state TEXT)'
    );
    await db.query('INSERT INTO external_agent_calls VALUES(?,?,?,?),(?,?,?,?)', [
      'claude-code',
      'managed',
      actor.ownerId,
      'dispatched',
      'claude-code',
      'foreign',
      newEntityId(),
      'completed'
    ]);
    const original = new LocalNativeRunningAgents({
      db,
      installed: async () => ['claude-code'],
      observer: {
        read: async (provider) => ({
          provider,
          state: 'ready',
          coverage: 'local-sessions',
          sessions: active
            ? ['native', 'managed', 'foreign'].map((externalRef) => ({
                externalRef,
                title: 'Original',
                projectPath: null
              }))
            : []
        })
      },
      links: {
        linkObservedSession: async (subject, provider, session) => {
          expect(subject).toEqual(actor);
          expect(provider).toBe('claude-code');
          expect(session.externalRef).toBe('native');
          linked++;
          return sessionId;
        }
      }
    });
    const service = new RunningAgents(async () => [], 'sqlite');
    registerRunningAgentRoutes(app, {
      service,
      workspaceId: newEntityId(),
      actor: () => (authenticated ? actorValue : null),
      original
    });
    const snapshot = (await app.inject('/api/v1/running-agents')).json();
    expect(snapshot.agents[0].taskCount).toBe(1);
    expect(linked).toBe(0);
    const groups: RunningAgentGroup[] = [
      {
        key: 'claude-code',
        name: 'Claude Code',
        scope: 'keeco',
        taskCount: 1,
        sessions: [{ sessionId, title: 'Managed', taskCount: 1 }]
      }
    ];
    await original.read(actor, groups);
    expect(groups[0]!.taskCount).toBe(2);
    const open = (nativeRef = 'native', origin = 'http://localhost:80') =>
      app.inject({
        method: 'POST',
        url: '/api/v1/running-agents/open',
        headers: { origin },
        payload: { provider: 'claude-code', nativeRef }
      });
    expect((await open('native', 'http://foreign')).statusCode).toBe(403);
    expect((await open('invented')).statusCode).toBe(409);
    actorValue = { ...actor, userId: newEntityId() };
    expect((await open()).statusCode).toBe(409);
    actorValue = actor;
    expect((await open()).json()).toEqual({ sessionId });
    active = false;
    expect((await app.inject('/api/v1/running-agents')).json().agents).toEqual([]);
    expect((await open()).statusCode).toBe(200); // click remains valid just after completion
    authenticated = false;
    expect((await open()).statusCode).toBe(401);
    expect((await app.inject('/api/v1/running-agents')).statusCode).toBe(401);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('coalesces concurrent installed() scans across LocalNativeRunningAgents.read() callers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-coalesce-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
  try {
    await db.query(
      'CREATE TABLE external_agent_calls(provider TEXT,thread_id TEXT,owner_id TEXT,state TEXT)'
    );
    let releaseScan!: (providers: Array<'claude-code'>) => void;
    const installed = vi.fn(
      () =>
        new Promise<Array<'claude-code'>>((resolve) => {
          releaseScan = resolve;
        })
    );
    const original = new LocalNativeRunningAgents({
      db,
      installed,
      observer: {
        read: async (provider) => ({
          provider,
          state: 'ready',
          coverage: 'local-sessions',
          sessions: []
        })
      },
      links: { linkObservedSession: async () => newEntityId() }
    });

    const first = original.read(actor, []);
    const second = original.read(actor, []);
    await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(1));
    releaseScan(['claude-code']);
    const [firstApps, secondApps] = await Promise.all([first, second]);
    expect(firstApps).toEqual([
      { provider: 'claude-code', state: 'ready', coverage: 'local-sessions' }
    ]);
    expect(secondApps).toEqual(firstApps);

    const third = original.read(actor, []);
    await vi.waitFor(() => expect(installed).toHaveBeenCalledTimes(2));
    releaseScan(['claude-code']);
    await third;
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
