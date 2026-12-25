import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import type { Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { createRunPrincipalReader, NativeAgentTools } from '@keeco/execution-plane';
import { PortableSessionTools } from '@keeco/execution-plane/portable';
import { NotificationService } from '@keeco/notification-service';
import { SqliteDatabase } from '@keeco/storage';
import { KernelHost } from '@keeco/plugin-platform/kernel';
import { openComposition, serveKernelRoutes } from '@keeco/plugin-platform/composition';
import { serveKernelEntries } from '../apps/mobile/host/trusted-kernel.js';
import { openSqliteNotificationStore } from './helpers/local-stores.js';
import {
  kept,
  noteContract,
  noteEntries,
  notePlugin,
  noteRoutes,
  noteTitle,
  saveNote
} from './fixtures/kernel-plugin.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const owner = { tenantId: newEntityId(), userId: newEntityId() };
const ownerId = newEntityId();
const deviceId = newEntityId();
const loopback = {
  kind: 'loopback' as const,
  channel: 'trusted-host' as const,
  verifiedAt: new Date().toISOString()
};
const account = {
  kind: 'account' as const,
  accountId: newEntityId(),
  scope: owner,
  proof: { kind: 'session' as const, sessionId: newEntityId() }
} satisfies Principal;

async function openHost(name: 'desktop' | 'web' | 'worker' | 'mobile') {
  const local = name === 'desktop' || name === 'mobile';
  const principal = {
    tenantId: owner.tenantId,
    workspaceId: 'default',
    subject: { kind: 'user', id: owner.userId },
    source: local ? 'trusted-local' : 'http-session',
    delegatedBy: null,
    ...(local
      ? {
          localOwnerAuthentication: { kind: 'local-owner', ownerId, deviceId, proof: loopback }
        }
      : {
          accountAuthentication: {
            kind: 'account-session',
            accountId: account.accountId,
            sessionId: account.proof.sessionId
          }
        })
  } as ExecutionPrincipal;
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
    tools: [saveNote, noteTitle].map((capability) => ({
      capability,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    })),
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const run = {
    id: newEntityId(),
    status: 'running',
    tenantId: owner.tenantId,
    workspaceId: 'default',
    leaseGeneration: 1,
    barrier: { active: false },
    budget: binding.budget,
    createdAt: new Date(),
    startedAt: new Date(),
    input: { prompt: '', tools: [], principal },
    binding
  } as unknown as RunRecord;
  const store = {
    getRun: async (id: string) => (id === run.id ? run : null)
  } as unknown as RunStore;
  let active = true;
  const principalOf = createRunPrincipalReader({
    store,
    hostAuthority: local ? 'device' : 'account',
    proofActive: async () => active
  });

  const root = await mkdtemp(join(tmpdir(), 'keeco-kernel-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'host.sqlite'));
  cleanups.push(() => db.close());
  await db.query(
    'CREATE TABLE identity_users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL)'
  );
  await db.query('INSERT INTO identity_users (id, tenant_id, status) VALUES (?, ?, ?)', [
    owner.userId,
    owner.tenantId,
    'active'
  ]);
  const notifications = new NotificationService(await openSqliteNotificationStore(db));

  const kernel = new KernelHost(
    name === 'worker' ? ['tools', 'notifications'] : ['tools', 'routes', 'notifications']
  );
  kernel.notifications.connect(notifications);
  const context = new Context();
  const composition = openComposition(context, noteEntries, [noteContract], kernel.ports);
  cleanups.push(() => composition.dispose());
  return {
    name,
    run,
    store,
    principalOf,
    kernel,
    composition,
    notifications,
    revoke: () => (active = false)
  };
}

function connectTools(host: Awaited<ReturnType<typeof openHost>>) {
  const { store, kernel, principalOf } = host;
  if (host.name === 'mobile') {
    const tools = new PortableSessionTools(store, [], async () => {});
    kernel.tools.connect({
      registerOwnedContributions: (added) => tools.registerOwnedContributions(added),
      principalOf
    });
    return tools;
  }
  const tools = new NativeAgentTools({ store, contributions: [] });
  kernel.tools.connect({
    registerOwnedContributions: (added) => tools.registerOwnedContributions(added),
    principalOf
  });
  cleanups.push(() => tools.close());
  return tools;
}

it.each(['desktop', 'web', 'worker', 'mobile'] as const)(
  'runs one plugin unchanged on the %s host',
  async (name) => {
    const host = await openHost(name);
    // One tool is bound before the registry exists, as built-in plugins are.
    await host.composition.mount({ name: 'conformance-note', plugin: notePlugin });
    const tools = connectTools(host);
    const invoke = (id: string, text: string) =>
      tools.invokeTool(id, { text }, host.run, undefined, { callId: newEntityId() });

    expect(tools.capabilities).toEqual(expect.arrayContaining([saveNote, noteTitle]));
    expect(await invoke(saveNote, 'hello')).toEqual({
      text: 'hello',
      owner: 'agent-run',
      origin: 'agent'
    });
    expect(await invoke(noteTitle, 'a longer title')).toEqual({ value: 'a lo' });
    expect(await host.notifications.list(owner.tenantId, owner.userId, 10)).toMatchObject({
      data: [{ title: '已保存笔记', body: 'hello', actionRoute: '/notes' }]
    });

    await expect(kept.send!()).rejects.toMatchObject({ code: 'withdrawn' });
    host.revoke();
    await expect(invoke(saveNote, 'after sign-out')).rejects.toMatchObject({ code: 'denied' });

    await host.composition.setEnabled('note', false);
    expect(tools.canExecute(saveNote)).toBe(false);
    await host.composition.setEnabled('note', true);
    expect(tools.canExecute(saveNote)).toBe(true);
  }
);

it('refuses a capability the host does not offer before the plugin starts', async () => {
  const host = await openHost('worker');
  await expect(
    host.composition.mount({ name: 'conformance-routes', plugin: noteRoutes })
  ).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('routes') });
});

it('serves plugin routes over HTTP only while the plugin runs', async () => {
  const host = await openHost('web');
  const app = Fastify();
  cleanups.push(() => app.close());
  let principal: Principal | null = account;
  app.addHook('onRequest', async (request) => {
    (request as { keecoPrincipal?: Principal | null }).keecoPrincipal = principal;
  });
  serveKernelRoutes(app, host.kernel.routes);
  app.get('/api/v1/conformance/notes/fixed', async () => ({ id: 'host' }));
  await app.ready();
  const read = (id: string) => app.inject({ url: `/api/v1/conformance/notes/${id}` });
  const write = (headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/conformance/notes',
      headers: { host: 'keeco.test', ...headers },
      payload: { text: 'x' }
    });

  expect((await read('1')).statusCode).toBe(404);
  await host.composition.mount({ name: 'conformance-routes', plugin: noteRoutes });
  expect((await read('a%20b')).json()).toEqual({ id: 'a b', reader: 'account' });
  expect((await read('fixed')).json()).toEqual({ id: 'host' });
  expect((await write({ origin: 'http://keeco.test' })).json()).toEqual({
    body: { text: 'x' },
    writer: 'account'
  });
  expect((await write({ origin: 'https://elsewhere.test' })).statusCode).toBe(403);
  principal = null;
  expect((await read('1')).statusCode).toBe(401);
  principal = account;
  await host.composition.setEnabled('note-routes', false);
  expect((await read('1')).statusCode).toBe(404);
});

it('serves the same routes over the mobile bridge', async () => {
  const host = await openHost('mobile');
  type Entry = (payload: unknown) => Promise<unknown>;
  const entries = new Map<string, Entry>();
  serveKernelEntries(
    host.kernel.routes,
    entries,
    async () => ({
      kind: 'local-owner',
      ownerId,
      deviceId,
      deviceName: 'phone',
      scope: { ...owner, status: 'active' }
    }),
    Date.now
  );
  await host.composition.mount({ name: 'conformance-routes', plugin: noteRoutes });
  expect(await entries.get('conformance.note.read')!({ id: '7' })).toEqual({
    id: '7',
    reader: 'local-owner'
  });
  expect(await entries.get('conformance.note.write')!({ text: 1 })).toMatchObject({
    ok: false,
    status: 400
  });
  await host.composition.setEnabled('note-routes', false);
  expect(entries.size).toBe(0);
});
