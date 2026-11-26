import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { DesktopExternalAgentLibrary } from '../packages/plugins/src/modules/external-agents/library.js';
import { registerExternalAgentRoutes } from '../apps/api/src/external-agents.js';
import type { DesktopExternalAgentDiscovery } from '@keeco/plugins/external-agents';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import type { ExternalAgentLibrary } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function home() {
  const path = await mkdtemp(join(tmpdir(), 'keeco-library-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function database(root: string, relative: string, sql: string) {
  const path = join(root, relative);
  await mkdir(join(path, '..'), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
  return path;
}
it('reads real WorkBuddy metadata without exposing settings, deleted sessions or changing its database', async () => {
  const root = await home();
  const path = await database(
    root,
    '.workbuddy/workbuddy.db',
    `CREATE TABLE sessions(id TEXT, custom_title TEXT, title TEXT, cwd TEXT, updated_at INTEGER, deleted_at INTEGER, session_settings TEXT);
     CREATE TABLE workspaces(path TEXT,last_opened_at INTEGER);
     INSERT INTO workspaces VALUES('/project/empty', 2);
     INSERT INTO sessions VALUES('native-session', 'Native title', 'Old title', '/project/a', 1792500000000, NULL, 'private-settings-sentinel');
     INSERT INTO sessions VALUES('deleted', '', 'Deleted', '/project/a', 1, 1, '');
     INSERT INTO sessions VALUES('no-project', '', 'Loose conversation', '', 3, NULL, '');`
  );
  const before = await stat(path);
  const result = await new DesktopExternalAgentLibrary(root, {}, [
    'codex',
    'zcode',
    'workbuddy',
    'claude-code'
  ]).read('workbuddy');
  expect(result).toMatchObject({ state: 'ready', canResume: false, readOnly: true });
  expect(result.sessions.map((row) => row.externalRef)).toEqual(['native-session', 'no-project']);
  expect(result.sessions[0]).toMatchObject({ title: 'Native title', projectPath: '/project/a' });
  expect(result.projects).toContainEqual({ path: '/project/empty', name: 'empty' });
  expect(JSON.stringify(result)).not.toContain('private-settings-sentinel');
  expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
});
it('supports Codex with has_user_event unset and excludes archived and subordinate tasks', async () => {
  const root = await home();
  await database(
    root,
    '.codex/state_5.sqlite',
    `CREATE TABLE threads(id TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, source TEXT);
     CREATE TABLE projects(id TEXT,name TEXT,updated_at_ms INTEGER);
     CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER);
     INSERT INTO threads VALUES('user-session','Saved title','/repo',1792500000,0,'vscode');
     INSERT INTO threads VALUES('old','Archived','/repo',2,1,'cli');
     INSERT INTO threads VALUES('child','Child','/repo',3,0,'{"subagent":{}}');
     INSERT INTO projects VALUES('external-project','Project name',1);
     INSERT INTO project_roots VALUES('external-project','/repo',0);`
  );
  const result = await new DesktopExternalAgentLibrary(root, {}, [
    'codex',
    'zcode',
    'workbuddy',
    'claude-code'
  ]).read('codex');
  expect(result.sessions).toHaveLength(1);
  expect(result.sessions[0]?.updatedAt).toBe(new Date(1792500000000).toISOString());
  expect(result.projects).toEqual([{ path: '/repo', name: 'Project name' }]);
});
it('filters archived/deleted ZCode records and reports a bounded partial result', async () => {
  const root = await home();
  await database(
    root,
    '.zcode/v2/tasks-index.sqlite',
    `CREATE TABLE tasks(task_id TEXT,title TEXT,workspace_path TEXT,updated_at INTEGER,deleted INTEGER,archived INTEGER);
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<503)
     INSERT INTO tasks SELECT 'native-' || i, 'Task', '/repo', i, 0, 0 FROM n;
     INSERT INTO tasks VALUES('deleted','Deleted','/repo',9999,1,0);
     INSERT INTO tasks VALUES('archived','Archived','/repo',9999,0,1);`
  );
  const result = await new DesktopExternalAgentLibrary(root, {}, [
    'codex',
    'zcode',
    'workbuddy',
    'claude-code'
  ]).read('zcode');
  expect(result.sessions).toHaveLength(500);
  expect(result.truncated).toBe(true);
  expect(result.sessions[0]?.externalRef).toBe('native-503');
});
it('reads Claude metadata edges without returning transcript messages or traversing subagents', async () => {
  const root = await home();
  const project = join(root, '.claude/projects/local-project');
  await mkdir(join(project, 'subagents'), { recursive: true });
  await writeFile(
    join(project, 'native-session.jsonl'),
    [
      { type: 'user', sessionId: 'native-session', cwd: '/repo', message: 'private-body-sentinel' },
      { type: 'custom-title', sessionId: 'native-session', customTitle: 'Existing title' },
      { type: 'relocated', sessionId: 'native-session', relocatedCwd: '/new-repo' }
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n'
  );
  await writeFile(join(project, 'subagents/child.jsonl'), '{}');
  const result = await new DesktopExternalAgentLibrary(root, {}, [
    'codex',
    'zcode',
    'workbuddy',
    'claude-code'
  ]).read('claude-code');
  expect(result.sessions).toHaveLength(1);
  expect(result.sessions[0]).toMatchObject({ title: 'Existing title', projectPath: '/new-repo' });
  expect(JSON.stringify(result)).not.toContain('private-body-sentinel');
});
it('does not follow native database symlinks and fails closed on unknown schemas', async () => {
  const root = await home(),
    outside = await home();
  const path = await database(outside, 'history.db', 'CREATE TABLE secret(value TEXT)');
  await mkdir(join(root, '.workbuddy'));
  await symlink(path, join(root, '.workbuddy/workbuddy.db'));
  expect(
    (
      await new DesktopExternalAgentLibrary(root, {}, [
        'codex',
        'zcode',
        'workbuddy',
        'claude-code'
      ]).read('workbuddy')
    ).state
  ).toBe('unavailable');
  await database(root, '.zcode/v2/tasks-index.sqlite', 'CREATE VIEW tasks AS SELECT 1');
  expect(
    (
      await new DesktopExternalAgentLibrary(root, {}, [
        'codex',
        'zcode',
        'workbuddy',
        'claude-code'
      ]).read('zcode')
    ).state
  ).toBe('unavailable');
  expect(
    (
      await new DesktopExternalAgentLibrary(root, {}, [
        'codex',
        'zcode',
        'workbuddy',
        'claude-code'
      ]).read('codex')
    ).state
  ).toBe('not-found');
  expect(
    (
      await new DesktopExternalAgentLibrary(root, {}, [
        'codex',
        'zcode',
        'workbuddy',
        'claude-code'
      ]).read('opencode')
    ).state
  ).toBe('unsupported');
});
it('exposes metadata only to authenticated desktop users without running login or permission probes', async () => {
  const app = Fastify();
  cleanups.push(() => app.close());
  const accountId = newEntityId();
  app.addHook('onRequest', async (request) => {
    if (request.headers.authorization === 'Bearer local')
      request.localActor = {
        ownerId: accountId,
        userId: accountId,
        tenantId: newEntityId()
      } as NonNullable<typeof request.localActor>;
  });
  const root = await home();
  const library = new DesktopExternalAgentLibrary(root, {}, [
    'codex',
    'zcode',
    'workbuddy',
    'claude-code'
  ]);
  const read = vi.spyOn(library, 'read');
  const discovery = {
    scan: async () => [{ provider: 'workbuddy', installed: true, state: 'available' }]
  } as unknown as DesktopExternalAgentDiscovery;
  registerExternalAgentRoutes(app, discovery, {} as CapabilityPermissions, undefined, library);
  expect((await app.inject('/api/v1/external-agents/workbuddy/library')).statusCode).toBe(401);
  expect(read).not.toHaveBeenCalled();
  const headers = { authorization: 'Bearer local' };
  expect(
    (await app.inject({ url: '/api/v1/external-agents/unknown/library', headers })).statusCode
  ).toBe(400);
  expect(
    (await app.inject({ url: '/api/v1/external-agents/codex/library', headers })).statusCode
  ).toBe(409);
  const response = await app.inject({ url: '/api/v1/external-agents/workbuddy/library', headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json().state).toBe('not-found');
});

it('opens only one verified original-app session through the continuation route', async () => {
  const app = Fastify();
  cleanups.push(() => app.close());
  const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
  app.addHook('onRequest', async (request) => {
    if (request.headers.authorization === 'Bearer local')
      request.localActor = actor as NonNullable<typeof request.localActor>;
  });
  const selected = {
    externalRef: 'selected',
    title: 'Continue me',
    projectPath: '/one',
    updatedAt: null
  };
  const listing = {
    provider: 'codex',
    state: 'ready',
    source: 'native-protocol',
    readOnly: true,
    canResume: false,
    truncated: false,
    projects: [
      { path: '/one', name: 'One' },
      { path: '/two', name: 'Two' }
    ],
    sessions: [
      selected,
      { externalRef: 'untouched', title: 'Other session', projectPath: '/two', updatedAt: null },
      { externalRef: 'no-directory', title: 'No cwd', projectPath: null, updatedAt: null }
    ]
  } satisfies ExternalAgentLibrary;
  const sessionId = newEntityId();
  const linkObservedSession = vi.fn(async () => sessionId);
  const discovery = {
    scan: async () => [{ provider: 'codex', installed: true, state: 'available' }]
  } as unknown as DesktopExternalAgentDiscovery;
  registerExternalAgentRoutes(
    app,
    discovery,
    {} as CapabilityPermissions,
    undefined,
    { read: async () => listing },
    { linkObservedSession }
  );
  const headers = { authorization: 'Bearer local', host: 'localhost', origin: 'http://localhost' };
  const url = '/api/v1/external-agents/codex/library';
  const open = (payload: Record<string, unknown>, origin = headers.origin) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/external-agents/codex/library/continue',
      headers: { ...headers, origin },
      payload
    });
  expect((await app.inject({ url, headers })).json()).toMatchObject(listing);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/external-agents/codex/catalog/sync',
        headers,
        payload: {}
      })
    ).statusCode
  ).toBe(404);
  expect((await open({ nativeRef: 'selected' }, 'http://foreign.invalid')).statusCode).toBe(403);
  expect((await open({ nativeRef: 'selected', projectPath: '/caller-path' })).statusCode).toBe(400);
  expect((await open({ nativeRef: 'unknown' })).statusCode).toBe(409);
  expect((await open({ nativeRef: 'no-directory' })).statusCode).toBe(409);
  expect(linkObservedSession).not.toHaveBeenCalled();
  const response = await open({ nativeRef: 'selected' });
  if (process.platform !== 'darwin') {
    expect(response.statusCode).toBe(409);
    expect(linkObservedSession).not.toHaveBeenCalled();
  } else {
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sessionId });
    expect(linkObservedSession).toHaveBeenCalledExactlyOnceWith(
      { tenantId: actor.tenantId, userId: actor.userId },
      'codex',
      selected
    );
  }
});

it('opens only the selected Claude transcript and excludes tools, reasoning, metadata and other sessions', async () => {
  const root = await home();
  const project = join(root, '.claude/projects/example');
  await mkdir(project, { recursive: true });
  const ref = 'native-live-session';
  const entry = (type: string, content: unknown, extra = {}) => ({
    sessionId: ref,
    uuid: newEntityId(),
    type,
    message: { content },
    ...extra
  });
  await writeFile(
    join(project, ref + '.jsonl'),
    [
      entry('user', '查看计划'),
      entry('assistant', [
        { type: 'thinking', thinking: 'private-reasoning' },
        { type: 'text', text: '计划正文' },
        { type: 'tool_use', input: { secret: 'tool-secret' } }
      ]),
      entry('user', [{ type: 'tool_result', content: 'tool-secret' }]),
      entry('user', 'internal-metadata', { isMeta: true }),
      entry('user', 'different-session', { sessionId: 'foreign' }),
      entry('assistant', 'child-text', { isSidechain: true })
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')
  );
  const library = new DesktopExternalAgentLibrary(root, {}, ['claude-code']);
  const history = await library.history('claude-code', ref);
  expect(history.state).toBe('ready');
  expect(history.messages.map((row) => row.text)).toEqual(['查看计划', '计划正文']);
  expect((await library.history('claude-code', '../escape')).state).toBe('unavailable');
  await symlink(join(project, ref + '.jsonl'), join(project, 'alias.jsonl'));
  expect((await library.history('claude-code', 'alias')).state).toBe('unavailable');
  const other = join(root, '.claude/projects/other');
  await mkdir(other);
  await writeFile(join(other, ref + '.jsonl'), '');
  expect((await library.history('claude-code', ref)).state).toBe('unavailable');
  await library.close();
});
