import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorizationAuditStore } from '@keeco/identity';
import { digest } from '@keeco/protocol-mcp';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import type { MemoryConsoleGraphAccess } from '@keeco/plugins/memory/public';
import { registerMemoryLibraryContent } from '../apps/api/src/memory-library-content.js';
import { fetchConsoleGraph } from '../apps/api/src/memory-library-console-graph.js';
import { MemoryConsoleStore } from '../apps/api/src/memory-library-console-store.js';
import type { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

vi.mock('../apps/api/src/memory-library-console-graph.js', async (original) => ({
  ...(await original<typeof import('../apps/api/src/memory-library-console-graph.js')>()),
  fetchConsoleGraph: vi.fn()
}));

it('binds explicit console consent to the live MCP graph, fences concurrent use, and revokes offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-console-routes-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const app = Fastify();
  try {
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const memoryConsole = new MemoryConsoleStore(
      await openSqliteCredentialStore(db, box),
      async () => box,
      await openSqliteAuthorizationAuditStore(db)
    );
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const account = newEntityId(),
      id = newEntityId(),
      workspaceId = newEntityId();
    const approval = {
      id: newEntityId(),
      revision: 1,
      status: 'approved',
      tenantId: actor.tenantId,
      principal: { ...actor, workspaceId, source: 'http-session' },
      installationId: id,
      componentId: 'mcp:linkeemem',
      packageDigest: 'fixture',
      addresses: ['127.0.0.1'],
      url: 'http://isolated.test/proxy/mcp',
      allowPrivateNetwork: true
    };
    const operations = [
      'operation_begin',
      'graph_neighbors',
      'graph_search_entities',
      'graph_schema',
      'operation_close'
    ];
    let profile = 'test-library',
      live = true,
      ownerId = actor.subjectId;
    const session = {
      workspaceId,
      memoryConsole,
      store: {
        transact: async (_id: string, fn: (state: unknown) => unknown) =>
          fn({ approvals: [approval] })
      },
      service: {
        inspect: async () => ({
          installation: { scopeKind: 'user', scopeId: ownerId, controlVersion: 1 },
          revision: {
            packageKey: 'linkeemem',
            digest: 'fixture',
            components: [{ id: approval.componentId, kind: 'mcp-server' }]
          }
        })
      },
      compose: async () => [
        {
          operations,
          plugin: {
            provider: {
              providerRevisionId: approval.id,
              providerRevisionDigest: 'sha256:' + digest([approval.id, approval.revision])
            }
          }
        }
      ],
      owner: {
        createCallScope() {
          return { call: session.owner.call.bind(session.owner), close: async () => {} };
        },
        availableComponents: async () => [],
        call: async (_ctx: unknown, _component: unknown, name: string) => {
          if (!live && name === 'graph_schema') throw Error('upstream graph grant unavailable');
          const structuredContent =
            name === 'operation_begin'
              ? { operation_id: newEntityId(), profile }
              : name === 'graph_schema'
                ? { nodes: 1, edges: 0, node_types: {}, relations: {} }
                : {};
          return { record: { state: 'succeeded', result: { structuredContent } } };
        }
      }
    } as unknown as StandardMcpSession;
    registerMemoryLibraryContent(
      app,
      session,
      () => actor,
      'http-session',
      async () => newEntityId(),
      async () => account
    );
    const base = '/api/v1/standard-plugins/mcp-registrations/' + id;
    const status = async () =>
      (
        await app.inject({ method: 'GET', url: base + '/console-graph' })
      ).json<MemoryConsoleGraphAccess>();
    const update = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: base + '/console-graph', payload });
    const read = () =>
      app.inject({ method: 'POST', url: base + '/library-content', payload: { view: 'graph' } });
    const expectedToken = 'test-only-graph-credential';
    let duringFetch: (() => Promise<void>) | undefined;
    const fetch = vi.mocked(fetchConsoleGraph).mockImplementation(async (target, token) => {
      expect(target.endpoint).toBe(
        'http://isolated.test/proxy/admin/graph?full=1&workspace=test-library'
      );
      expect(await token()).toBe(expectedToken);
      await duringFetch?.();
      return {
        view: 'graph',
        nodes: 1,
        edges: 0,
        node_types: {},
        relations: {},
        graph: {
          nodes: [{ id: 'isolated', label: 'Isolated', type: '' }],
          edges: [],
          truncated: false
        }
      };
    });
    const initial = await status();
    expect(initial.grant).toBeNull();
    expect((await read()).json()).toMatchObject({ consoleAuthorization: 'available' });
    expect(fetch).not.toHaveBeenCalled();
    const authorize = {
      action: 'authorize',
      ...initial.target!,
      expectedId: null,
      token: expectedToken
    };
    expect(
      (await update({ ...authorize, endpoint: 'https://other.test/admin/graph' })).statusCode
    ).toBe(409);
    expect((await update({ ...authorize, profile: 'other' })).statusCode).toBe(409);
    ownerId = newEntityId();
    expect((await update(authorize)).statusCode).toBe(404);
    ownerId = actor.subjectId;
    expect(fetch).not.toHaveBeenCalled();
    expect((await update(authorize)).statusCode).toBe(200);
    const grant = (await status()).grant!;
    expect(grant.active).toBe(true);
    expect(JSON.stringify(grant)).not.toContain(expectedToken);
    expect((await update(authorize)).json()).toEqual({ error: { code: 'console_grant_changed' } });
    expect((await read()).json()).toMatchObject({
      graph: { nodes: [{ id: 'isolated' }], truncated: false }
    });
    profile = 'other';
    expect((await status()).grant?.active).toBe(false);
    expect((await read()).json()).toMatchObject({ consoleAuthorization: 'available' });
    profile = 'test-library';
    const beforeRevoke = fetch.mock.calls.length;
    duringFetch = async () => {
      expect((await update({ action: 'revoke', expectedId: grant.id })).statusCode).toBe(200);
    };
    expect((await read()).json()).toEqual({ error: { code: 'console_grant_changed' } });
    expect(fetch).toHaveBeenCalledTimes(beforeRevoke + 1);
    duringFetch = undefined;
    expect((await read()).json()).toMatchObject({ consoleAuthorization: 'available' });
    expect(fetch).toHaveBeenCalledTimes(beforeRevoke + 1);
    const latest = await status();
    expect((await update({ ...authorize, ...latest.target! })).statusCode).toBe(200);
    approval.revision++;
    const count = fetch.mock.calls.length;
    expect((await read()).json()).toMatchObject({ consoleAuthorization: 'available' });
    expect(fetch).toHaveBeenCalledTimes(count);
    live = false;
    const offline = await status();
    expect(offline).toMatchObject({ target: null, grant: { active: false } });
    expect((await update({ action: 'revoke', expectedId: offline.grant!.id })).json()).toEqual({
      ok: true
    });
    expect(await status()).toEqual({ target: null, grant: null });
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
