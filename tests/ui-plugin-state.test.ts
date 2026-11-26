import Fastify from 'fastify';
import { Context, Service } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';
import { openComposition } from '@keeco/plugins/composition';
import { expect, it, vi } from 'vitest';
import type { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import { memoryLibraryUIBindings } from '../apps/api/src/memory-library-content.js';
import { registerUIPluginState } from '../apps/api/src/ui-plugin-state.js';
import { registerAutomationRoutes } from '../apps/api/src/automations.js';
import type { AutomationHost } from '@keeco/automation';
declare module '@keeco/cordis' {
  interface Context {
    uiProjectionProbe: ProjectionProbe;
  }
}
class ProjectionProbe extends Service {
  available = true;
  constructor(ctx: Context) {
    super(ctx, 'uiProjectionProbe');
  }
}
it('projects authenticated Loader services, stable identities, closed admission and owner disposal', async () => {
  const app = Fastify();
  const context = new Context();
  const composition = openComposition(context, [{ id: 'ui-probe', name: '@test/ui-probe' }]);
  let owner!: ProjectionProbe;
  const plugin: PluginObject = {
    session: { capabilities: ['probe.read'], plugin: { apply() {} } },
    apply(ctx) {
      owner = new ProjectionProbe(ctx);
    }
  };
  let reads = 0;
  registerUIPluginState(app, {
    authenticated: (r) => r.headers['x-test-auth'] === 'yes',
    snapshot: () => {
      reads++;
      return composition.snapshot();
    }
  });
  try {
    expect((await app.inject('/api/v1/ui-plugins')).statusCode).toBe(401);
    expect(reads).toBe(0);
    const read = () => app.inject({ url: '/api/v1/ui-plugins', headers: { 'x-test-auth': 'yes' } });
    expect((await read()).json().bindings).toEqual([]);
    const fiber = await composition.mount({
      name: '@test/ui-probe',
      plugin,
      projection: { key: 'test.plugin', version: '0.1.0', uiService: 'uiProjectionProbe' }
    });
    const first = await read();
    expect(first.headers['cache-control']).toContain('no-store');
    const generation = first.json().bindings[0].generation;
    expect(generation).toEqual(expect.any(String));
    expect((await read()).json().bindings[0].generation).toBe(generation);
    expect(composition.sessionRegistration('ui-probe')).toBeDefined();
    owner.available = false;
    expect(composition.sessionRegistration('ui-probe')).toBeUndefined();
    expect((await read()).json().bindings[0]).toMatchObject({ active: false, generation: null });
    owner.available = true;
    expect(composition.sessionRegistration('ui-probe')).toBeDefined();
    expect((await read()).json().bindings[0].generation).toBe(generation);
    await fiber.dispose();
    expect((await read()).json().bindings[0]).toMatchObject({ active: false, generation: null });
  } finally {
    await composition.dispose();
    await app.close();
  }
});
it('automation routes resolve the current owner on each request and refuse closing/absent owners', async () => {
  const app = Fastify();
  let calls = 0;
  const owner = () =>
    ({
      available: true,
      list: async () => {
        calls++;
        return [];
      }
    }) as unknown as AutomationHost;
  let current: AutomationHost | null = owner();
  registerAutomationRoutes(app, {
    currentService: () => current,
    resolveActor: (r) =>
      r.headers['x-test-auth'] === 'yes' ? { tenantId: 'test', userId: 'owner' } : null
  });
  const read = () =>
    app.inject({ url: '/api/v1/automation-tasks', headers: { 'x-test-auth': 'yes' } });
  try {
    expect((await app.inject('/api/v1/automation-tasks')).statusCode).toBe(401);
    expect(calls).toBe(0);
    expect((await read()).statusCode).toBe(200);
    current = null;
    expect((await read()).statusCode).toBe(503);
    expect(calls).toBe(1);
    current = { available: false } as AutomationHost;
    expect((await read()).statusCode).toBe(503);
    current = owner();
    expect((await read()).statusCode).toBe(200);
    expect(calls).toBe(2);
  } finally {
    await app.close();
  }
});

it('projects the library workspace only for an owned, current LinkeeMem grant while the engine is offline', async () => {
  const app = Fastify();
  const actor = { tenantId: 'tenant', subjectKind: 'user' as const, subjectId: 'owner' };
  const row = {
    installation: {
      id: 'library',
      scopeKind: 'user',
      scopeId: 'owner',
      observedState: 'active',
      controlVersion: 5
    },
    revision: {
      digest: 'library-revision',
      packageKey: 'linkeemem',
      components: [{ kind: 'mcp-server', id: 'mcp:linkeemem' }]
    }
  };
  const component = {
    packageKey: 'linkeemem',
    componentId: 'mcp:linkeemem',
    installationId: 'library',
    packageDigest: row.revision.digest,
    controlVersion: 5,
    tools: [{ name: 'memory_recall' }]
  };
  const availableComponents = vi.fn(async () => [component]);
  const session = {
    workspaceId: 'workspace',
    service: { installationContext: async () => [row] },
    owner: { availableComponents }
  } as unknown as StandardMcpSession;
  const resolveActor = vi.fn(() => actor);
  registerUIPluginState(app, {
    snapshot: () => [],
    authenticated: (request) => request.headers['x-test-auth'] === 'yes',
    clientBindings: (_request, host) =>
      memoryLibraryUIBindings(host, session, resolveActor, 'trusted-local')
  });
  const read = async () =>
    (await app.inject({ url: '/api/v1/ui-plugins', headers: { 'x-test-auth': 'yes' } })).json()
      .bindings;
  try {
    expect((await app.inject('/api/v1/ui-plugins')).statusCode).toBe(401);
    expect(
      await memoryLibraryUIBindings(
        [{ pluginKey: 'keeco.memory', active: true }],
        session,
        resolveActor,
        'trusted-local'
      )
    ).toEqual([]);
    expect(resolveActor).not.toHaveBeenCalled();
    const bindings = await read();
    expect(bindings).toEqual([
      { pluginKey: 'linkeemem', version: '0.1.0', active: true, generation: expect.any(String) }
    ]);
    expect(await read()).toEqual(bindings);
    row.installation.scopeId = 'another-owner';
    expect(await read()).toEqual([]);
    row.installation.scopeId = actor.subjectId;
    row.installation.controlVersion++;
    expect(await read()).toEqual([]);
    component.controlVersion++;
    expect((await read())[0].generation).not.toBe(bindings[0].generation);
    // Write-only libraries still have a connection view. Their read tabs stay gated by libraryAccess.
    component.tools = [{ name: 'memory_write' }];
    expect(await read()).toMatchObject([{ pluginKey: 'linkeemem', active: true }]);
    availableComponents.mockResolvedValue([]);
    expect(await read()).toEqual([]);
  } finally {
    await app.close();
  }
});
