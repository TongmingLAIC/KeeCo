import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { createNativeAgentCatalogPlugin } from '../packages/plugins/src/modules/external-agents/catalog-plugin.js';
import { DesktopExternalAgentLibrary } from '../packages/plugins/src/modules/external-agents/library.js';
import { CodexNativeLibrary } from '../packages/plugins/src/modules/external-agents/codex-library.js';
import { NativeAgentCatalogLinks } from '../packages/plugins/src/modules/external-agents/catalog-links.js';
import { SqliteProjects } from '../packages/plugins/src/modules/sessions/service/src/projects-sqlite.js';
import { projectExternalActivity } from '../packages/plugins/src/modules/external-agents/presentation.js';
import { openExternalAgentStore } from '../packages/plugins/src/modules/external-agents/store.js';
import { SqliteSessionAdmission, SqliteSessionStore, SessionItemProjection } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage/local';
import { SqliteAccountIdentityStore } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteWorkspaceSearch } from '../apps/api/src/workspace-search-sqlite.js';

it('Cordis disposal closes protocol clients, drains pending reads and rejects retained ports', async () => {
  const root = new Context();
  let rejectRead!: (error: Error) => void;
  const rpc = {
    request: vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectRead = reject;
        })
    ),
    notify: vi.fn(),
    close: vi.fn(async () => rejectRead?.(new Error('closed')))
  };
  const library = new DesktopExternalAgentLibrary(
    '/unused',
    { codex: new CodexNativeLibrary(async () => rpc) },
    []
  );
  const fiber = root.plugin(
    createNativeAgentCatalogPlugin({
      db: { migrate: async () => {}, query: async () => ({ rows: [] }) } as unknown as Parameters<
        typeof createNativeAgentCatalogPlugin
      >[0]['db'],
      projects: {} as Parameters<typeof createNativeAgentCatalogPlugin>[0]['projects'],
      sessions: {} as Parameters<typeof createNativeAgentCatalogPlugin>[0]['sessions'],
      workspaceId: 'test',
      library
    })
  );
  await fiber;
  const retained = root.nativeAgentCatalog;
  const read = retained.library.read('codex');
  const rejected = expect(read).rejects.toThrow('closed');
  await vi.waitFor(() => expect(rpc.request).toHaveBeenCalled());
  await fiber.dispose();
  await rejected;
  expect(rpc.close).toHaveBeenCalled();
  await expect(retained.library.read('codex')).rejects.toThrow('plugin_closed');
  await expect(
    retained.links.sources({ tenantId: 't', userId: 'u' }, 'session', [])
  ).rejects.toThrow('plugin_closed');
  await root.fiber.dispose();
});

it('only explicitly enabled metadata compatibility readers are available', async () => {
  const library = new DesktopExternalAgentLibrary('/unused', {}, ['workbuddy']);
  expect((await library.read('codex')).state).toBe('unsupported');
  expect((await library.read('workbuddy')).source).toBe('local-metadata');
  await library.close();
});

it('imports structured history once into shared items and keeps the source fenced to its owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-native-presentation-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  const sessions = new SqliteSessionStore(db, {
    bindSessionRun: async () => ({ outcome: 'run_not_found' })
  });
  const rpc = {
    request: vi.fn(async (method: string) => {
      if (method === 'thread/list') return { data: [{ id: 'native-thread', name: '历史会话' }] };
      if (method === 'project/list') return { data: [] };
      if (method === 'thread/turns/list')
        return { data: [{ id: 'native-turn', status: 'completed' }] };
      if (method === 'thread/items/list')
        return {
          data: [
            {
              turnId: 'native-turn',
              item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '历史结果' }
            },
            {
              turnId: 'native-turn',
              item: {
                id: 'tool',
                type: 'commandExecution',
                command: 'pwd',
                aggregatedOutput: '/isolated',
                exitCode: 0
              }
            },
            {
              turnId: 'native-turn',
              item: {
                id: 'input',
                type: 'userMessage',
                content: [{ type: 'text', text: '历史提问' }]
              }
            }
          ]
        };
      return {};
    }),
    notify: vi.fn(),
    close: vi.fn(async () => {})
  };
  const native = new CodexNativeLibrary(async () => rpc);
  try {
    const actor = await ensureTestLocalOwner(db);
    await sessions.initialize();
    const projects = await SqliteProjects.open(db);
    const owner = await openExternalAgentStore(db);
    let available = true;
    const makeLinks = () =>
      new NativeAgentCatalogLinks(
        db,
        projects,
        sessions,
        'test',
        {
          history: async (_provider, ref, omitted) =>
            available
              ? native.history(ref, omitted)
              : { state: 'unavailable', messages: [], truncated: false }
        },
        async () => [],
        async (scope, sessionId, history) => {
          for (const value of history.activities ?? [])
            await projectExternalActivity(
              sessions,
              scope,
              await owner.saveActivity(sessionId, null, value)
            );
          return true;
        }
      );
    const links = makeLinks();
    await links.initialize();
    const sessionId = await links.linkObservedSession(actor, 'codex', {
      externalRef: 'native-thread',
      title: '历史会话',
      projectPath: null
    });
    expect(
      await links.linkObservedSession(actor, 'codex', {
        externalRef: 'native-thread',
        title: '更新标题',
        projectPath: null
      })
    ).toBe(sessionId);
    const [opened, retried] = await Promise.all([
      links.linkObservedSession(actor, 'codex', {
        externalRef: 'live-new',
        title: '原应用任务',
        projectPath: null
      }),
      links.linkObservedSession(actor, 'codex', {
        externalRef: 'live-new',
        title: '原应用任务',
        projectPath: null
      })
    ]);
    expect(opened).toBe(retried);
    expect(opened).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect((await links.sources(actor, 'session', [opened]))[opened]?.sessionRef).toBe('live-new');
    expect(await links.sources({ ...actor, userId: newEntityId() }, 'session', [opened])).toEqual(
      {}
    );
    expect((await links.history(actor, sessionId))?.projected).toBe(true);
    const readsBefore = rpc.request.mock.calls.filter((x) => x[0] === 'thread/items/list').length;
    await Promise.all([
      links.history(actor, sessionId, true),
      links.history(actor, sessionId, true)
    ]);
    expect(rpc.request.mock.calls.filter((x) => x[0] === 'thread/items/list')).toHaveLength(
      readsBefore + 1
    );
    const projection = new SessionItemProjection({ store: sessions });
    await projection.advance(actor, sessionId);
    const first = await sessions.listItems(actor, sessionId);
    expect(first.map((x) => x.kind)).toEqual(['user_message', 'call', 'agent_message', 'notice']);
    expect(await links.history({ ...actor, userId: newEntityId() }, sessionId)).toBeUndefined();
    expect((await makeLinks().history(actor, sessionId))?.projected).toBe(true);
    await projection.rebuild(actor, sessionId);
    expect((await sessions.listItems(actor, sessionId)).map((x) => x.itemId)).toEqual(
      first.map((x) => x.itemId)
    );
    available = false;
    const unavailable = await links.history(actor, sessionId, true);
    expect(unavailable?.messages.some((item) => item.text === '历史结果')).toBe(true);
    expect(unavailable?.observation).toMatchObject({ state: 'unavailable', refreshAfterMs: 10000 });
    expect(unavailable?.activities?.find((item) => item.kind === 'turn')).toMatchObject({
      status: 'succeeded',
      observation: 'unavailable'
    });
    const restarted = makeLinks();
    await restarted.initialize();
    const restoredWhileOffline = await restarted.history(actor, sessionId);
    expect(restoredWhileOffline?.messages.some((item) => item.text === '历史结果')).toBe(true);
    expect(restoredWhileOffline?.activities?.find((item) => item.kind === 'turn')).toMatchObject({
      status: 'succeeded',
      observation: 'unavailable'
    });
    available = true;
    expect((await links.history(actor, sessionId, true))?.observation?.state).toBe('current');
    expect(rpc.request.mock.calls.map((x) => x[0])).not.toContain('thread/resume');
    const terminal = await owner.saveActivity(sessionId, null, {
      threadId: 'native-thread',
      turnId: 'contract-turn',
      itemRef: 'contract-item',
      kind: 'tool',
      status: 'succeeded'
    });
    const late = await owner.saveActivity(sessionId, null, {
      ...terminal.value,
      status: 'running'
    });
    expect(late.revision).toBe(terminal.revision);
    expect(late.value.status).toBe('succeeded');
  } finally {
    await native.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('freezes the native prefix before continuation and keeps it stable after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-native-presentation-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  const sessions = new SqliteSessionStore(db, {
    bindSessionRun: async () => ({ outcome: 'run_not_found' })
  });
  const nativeHistory = {
    state: 'ready' as const,
    truncated: false,
    messages: [
      { role: 'input' as const, text: 'original question', index: 0 },
      { role: 'agent' as const, text: 'original answer', index: 1 }
    ]
  };
  const native = {
    read: async () => ({
      provider: 'hermes-agent' as const,
      state: 'ready' as const,
      source: 'native-protocol' as const,
      readOnly: true as const,
      canResume: false as const,
      truncated: false,
      projects: [{ path: '/native', name: 'Native' }],
      sessions: [
        {
          externalRef: 'native-session',
          title: 'Original',
          projectPath: '/native',
          updatedAt: null
        }
      ]
    }),
    history: vi.fn(async () => structuredClone(nativeHistory)),
    close: async () => {}
  };
  try {
    const accounts = await SqliteAccountIdentityStore.open(db, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000
    });
    const boot = await accounts.localDefault({
      ip: '127.0.0.1',
      userAgent: 'isolated-history-test'
    });
    const user = (
      await db.query(
        'SELECT user_id FROM identity_account_memberships WHERE tenant_id=? AND account_id=?',
        [boot.tenantId, boot.login.principal.authentication.accountId]
      )
    ).rows[0];
    const actor = { tenantId: boot.tenantId, userId: String(user?.user_id) };
    await sessions.initialize();
    const projects = await SqliteProjects.open(db);
    const makeLinks = () =>
      new NativeAgentCatalogLinks(db, projects, sessions, 'test', {
        history: () => native.history()
      });
    const links = makeLinks();
    await links.initialize();
    const sessionId = await links.linkObservedSession(
      actor,
      'hermes-agent',
      (await native.read()).sessions[0]!
    );
    const initial = await links.history(actor, sessionId);
    expect(initial?.messages).toHaveLength(2);
    nativeHistory.messages.push({ role: 'input', text: 'external addition', index: 2 });
    await links.freezeHistory(actor, sessionId);
    expect((await links.history(actor, sessionId))?.messages).toHaveLength(3);
    nativeHistory.messages.push({ role: 'agent', text: 'KeeCo continuation', index: 3 });
    const restored = makeLinks();
    await restored.initialize();
    expect((await restored.history(actor, sessionId))?.messages).toHaveLength(3);
    expect(await restored.history({ ...actor, userId: newEntityId() }, sessionId)).toBeUndefined();
    expect(native.history).toHaveBeenCalledTimes(2);
  } finally {
    await native.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('hides legacy native-only rows before pagination and keeps KeeCo continuations under their original IDs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-native-listing-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  try {
    const actor = await ensureTestLocalOwner(db);
    const scope = { tenantId: actor.tenantId, workspaceId: 'test' };
    const sessions = new SqliteSessionStore(db, {
      bindSessionRun: async () => ({ outcome: 'run_not_found' })
    });
    await sessions.initialize();
    const projects = await SqliteProjects.open(db);
    const admission = new SqliteSessionAdmission(
      db,
      {
        ownsExecution: async () => true,
        liveRootExists: async () => false,
        targetRun: async () => null,
        liveRunIds: async () => [],
        latestMainlineStatus: async () => null,
        liveRootRun: async () => null,
        mainlineRun: async () => null,
        liveRuns: async () => [],
        inputRun: async () => null,
        sessionHasLiveRuns: async () => false
      },
      projects
    );
    const search = new SqliteWorkspaceSearch(db, scope.workspaceId);
    const links = new NativeAgentCatalogLinks(db, projects, sessions, scope.workspaceId, {
      history: async () => ({ state: 'ready', messages: [], truncated: false })
    });
    const migrate = db.migrate.bind(db);
    const previousVersion = vi
      .spyOn(db, 'migrate')
      .mockImplementation((domain, version, steps) =>
        domain === 'native_agent_catalog_links' && version === 2
          ? Promise.resolve()
          : migrate(domain, version, steps)
      );
    try {
      await links.initialize();
    } finally {
      previousVersion.mockRestore();
    }
    const newProject = (name: string) =>
      projects.create(actor, { name, description: '', commandKey: newEntityId() });
    const create = (title: string, updatedAt: number, projectId?: string) =>
      sessions.createSession({
        ...scope,
        sessionId: newEntityId(),
        ownerType: 'human',
        ownerId: actor.userId,
        title,
        now: new Date(updatedAt),
        management: { commandKey: newEntityId(), ...(projectId ? { projectId } : {}) }
      });
    const nativeProject = await newProject('Original project');
    const emptyProject = await newProject('Original project with no KeeCo activity');
    const keepProject = await newProject('KeeCo project');
    const now = Date.now();
    const own = await create('KeeCo delegation', now - 3_000, keepProject.id);
    const continued = await create('Original continued', now - 2_000, nativeProject.id);
    const nativeOnly = await create('Original untouched', now - 1_000, nativeProject.id);
    const addLink = (
      kind: 'project' | 'session',
      ref: string,
      id: string,
      title: string,
      path: string
    ) =>
      db.query(
        'INSERT INTO native_agent_catalog_links (tenant_id,owner_user_id,provider,kind,external_ref,entity_id,title,project_path) VALUES(?,?,?,?,?,?,?,?)',
        [actor.tenantId, actor.userId, 'codex', kind, ref, id, title, path]
      );
    await addLink('project', '/native', nativeProject.id, nativeProject.name, '/native');
    await addLink('project', '/other', emptyProject.id, emptyProject.name, '/other');
    await addLink('session', 'continued', continued.id, continued.title, '/native');
    await addLink('session', 'untouched', nativeOnly.id, nativeOnly.title, '/native');
    async function send(sessionId: string) {
      const now = new Date();
      const draft = await admission.createDraft(actor.tenantId, actor.userId, 60_000, now);
      expect(
        await admission.accept({
          ...scope,
          sessionId,
          actor: { type: 'human', id: actor.userId },
          submissionToken: draft.submissionToken,
          payloadDigest: newEntityId(),
          kind: 'advance',
          content: { text: '继续这个任务' },
          now
        })
      ).toMatchObject({ outcome: 'accepted', sessionId });
    }
    await send(continued.id);
    await links.initialize();

    expect(
      (await projects.list(actor)).projects.map(({ id, sessionCount }) => [id, sessionCount])
    ).toEqual(
      expect.arrayContaining([
        [keepProject.id, 1],
        [nativeProject.id, 1]
      ])
    );
    expect((await projects.search(actor, 'original', 10)).map(({ id }) => id)).toEqual([
      nativeProject.id
    ]);
    expect((await projects.sessions(actor, nativeProject.id)).map(({ id }) => id)).toEqual([
      continued.id
    ]);
    expect(await projects.sessionPages(actor, [{ projectIds: [nativeProject.id] }])).toMatchObject([
      { ok: true, sessions: [{ id: continued.id }] }
    ]);
    const page = await sessions.listSessions(scope, actor.userId, { limit: 1 });
    expect(page.sessions.map(({ id }) => id)).toEqual([continued.id]);
    expect(page.nextCursor).toBeTruthy();
    expect(
      (await sessions.listSessions(scope, actor.userId, { cursor: page.nextCursor! })).sessions.map(
        ({ id }) => id
      )
    ).toEqual([own.id]);
    expect(await search.sessions(actor, 'untouched', 10)).toEqual([]);
    expect(await sessions.getSession(scope, nativeOnly.id)).toMatchObject({ id: nativeOnly.id });
    expect(
      await links.linkObservedSession(actor, 'codex', {
        externalRef: 'untouched',
        title: 'Provider changed the title',
        projectPath: '/native'
      })
    ).toBe(nativeOnly.id);

    const observed = await links.linkObservedSession(actor, 'codex', {
      externalRef: 'observed',
      title: 'New observation',
      projectPath: '/new-native-project'
    });
    expect(await search.sessions(actor, 'new observation', 10)).toEqual([]);
    expect((await projects.list(actor)).projects.map(({ id }) => id).sort()).toEqual(
      [keepProject.id, nativeProject.id].sort()
    );
    await send(observed);
    expect(await search.sessions(actor, 'new observation', 10)).toMatchObject([{ id: observed }]);
    expect((await sessions.listSessions(scope, actor.userId)).sessions.map(({ id }) => id)).toEqual(
      expect.arrayContaining([observed, continued.id, own.id])
    );
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
