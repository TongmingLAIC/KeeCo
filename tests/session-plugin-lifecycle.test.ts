import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { Context, Service, mountServiceScope, type Plugin } from '@keeco/cordis';
import type { BoundSessionPlugin, BoundTool, ExecutionBinding } from '@keeco/agent-runtime';
import type { SessionPluginLifecycle } from '@keeco/contracts';
import { createCompositionPlugin, createCompositionRevision } from '@keeco/plugins';
import { recordSessionPluginAdoption, sessionPluginComposition } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  PluginLifecycleWriter,
  SessionItemProjection,
  pluginLifecycleEvent
} from '@keeco/session';
import { projectSessionProcess } from '@keeco/session/process-projection';
import { pluginLifecycleObserver } from '../packages/execution-plane/src/harness/session-plugin-lifecycle.js';

const digest = 'a'.repeat(64);

/** A Cordis module of an installed plugin, as a run binds it with one of its tools. */
function composedPlugin(name: string) {
  const installationId = newEntityId();
  const tool = {
    capability: `${name}.query`,
    capabilityVersion: '1',
    operations: ['query'],
    plugin: null,
    component: {
      installationId,
      packageId: `package-${name}`,
      packageKey: name,
      packageDigest: digest,
      controlVersion: 2,
      componentId: `${name}-main`,
      resourceId: `resource-${name}`
    },
    cordis: {
      sourceNamespace: 'ns',
      packageKey: name,
      version: '1.2.0',
      selectionOperations: ['query']
    },
    sessionPlugin: {
      installationId,
      controlVersion: 2,
      versionPolicy: 'pinned' as const,
      operations: ['query']
    },
    sessionPluginProduct: {
      sourceNamespace: 'ns',
      packageKey: name,
      name: '知识订阅',
      icon: '/icons/knowledge.svg'
    }
  } as unknown as BoundTool;
  const row = {
    selection: tool.sessionPlugin,
    version: '1.2.0',
    entry: { id: name, name },
    provide: [name],
    inject: [],
    native: { installationId, generationId: 'generation', entryId: 'entry' }
  } as unknown as BoundSessionPlugin;
  const binding = {
    bindingId: 'test-session-plugin',
    tools: [tool],
    pluginComposition: [row]
  } as unknown as ExecutionBinding;
  return { installationId, tool, row, binding };
}

/** An installed plugin that supplies tools without a Cordis module. */
function adaptedPlugin(name: string, automatic = false) {
  const installationId = newEntityId();
  const tool = {
    capability: `${name}.query`,
    capabilityVersion: '1',
    operations: ['query'],
    plugin: {
      installationId,
      installationControlVersion: 3,
      resolutionDigest: digest,
      packageKey: name,
      packageVersion: '3.0.0',
      packageDigest: digest
    },
    ...(automatic ? { automaticSessionPlugin: true as const } : {})
  } as unknown as BoundTool;
  return {
    installationId,
    tool,
    binding: { tools: [tool], pluginComposition: [] } as unknown as ExecutionBinding
  };
}

async function until(condition: () => boolean) {
  for (let tries = 0; tries < 400 && !condition(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

const states = (updates: { state: string }[]) => updates.map((update) => update.state);

async function openSession() {
  const store = new InMemorySessionStore(createMemorySessionCore());
  const tenantId = newEntityId();
  const sessionId = newEntityId();
  await store.createSession({
    tenantId,
    sessionId,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: newEntityId(),
    title: '插件装配',
    now: new Date()
  });
  const writer = new PluginLifecycleWriter(store);
  const project = async () => {
    await new SessionItemProjection({ store }).advance({ tenantId }, sessionId);
    return store.listItems({ tenantId }, sessionId);
  };
  return { store, tenantId, sessionId, writer, project };
}

describe('a plugin lifecycle in the session', () => {
  it('numbers each checkpoint from the row and projects the plugin row by its latest one', async () => {
    const { store, tenantId, sessionId, writer, project } = await openSession();
    const runId = newEntityId();
    const { installationId, tool } = composedPlugin('knowledge');
    const installation = { installationId, controlVersion: 2, title: '载入插件 知识订阅' };
    const draft = (state: SessionPluginLifecycle['state']): SessionPluginLifecycle => ({
      revision: 0,
      state,
      at: '',
      pluginId: 'knowledge',
      installationId,
      controlVersion: 2,
      packageVersion: '1.2.0',
      dependencies: [],
      effects: { provided: ['knowledge'], capabilities: 1 }
    });
    await recordSessionPluginAdoption(store, { tenantId, sessionId, runId, tools: [tool] });
    await writer.write({ tenantId }, sessionId, runId, installation, draft('mounting'), new Date());
    await writer.write({ tenantId }, sessionId, runId, installation, draft('mounted'), new Date());
    await writer.write(
      { tenantId },
      sessionId,
      runId,
      installation,
      draft('releasing'),
      new Date()
    );
    const [item] = await project();
    expect(item!.kind).toBe('call');
    expect(item!.itemId).toBe(`plugin:${runId}:${installationId}:2:bound`);
    expect(
      (item!.payload as { pluginLifecycle: SessionPluginLifecycle }).pluginLifecycle
    ).toMatchObject({ revision: 3, state: 'releasing' });
    // A resumed run mounts its plugins again: the next checkpoint follows the last one written.
    await writer.write({ tenantId }, sessionId, runId, installation, draft('mounted'), new Date());
    const [again] = await project();
    expect(
      (again!.payload as { pluginLifecycle: SessionPluginLifecycle }).pluginLifecycle
    ).toMatchObject({ revision: 4, state: 'mounted' });
    expect(projectSessionProcess(again!)).toMatchObject({ kind: 'plugin', status: 'succeeded' });
  });

  it.each(['adoption first', 'lifecycle first'] as const)(
    'meets the adoption fact on one row, %s',
    async (order) => {
      const { store, tenantId, sessionId, writer, project } = await openSession();
      const runId = newEntityId();
      const { installationId, tool } = composedPlugin('knowledge');
      const installation = { installationId, controlVersion: 2, title: '载入插件 知识订阅' };
      const draft = {
        state: 'pending' as const,
        pluginId: 'knowledge',
        installationId,
        controlVersion: 2,
        packageVersion: '1.2.0',
        dependencies: [{ name: 'database', satisfied: false }],
        effects: { provided: ['knowledge'], capabilities: 1 }
      };
      const adopt = () =>
        recordSessionPluginAdoption(store, { tenantId, sessionId, runId, tools: [tool] });
      const write = () =>
        writer.write({ tenantId }, sessionId, runId, installation, draft, new Date());
      if (order === 'adoption first') await adopt();
      await write();
      if (order === 'lifecycle first') await adopt();
      const items = await project();
      expect(items).toHaveLength(1);
      expect(items[0]!.payload).toMatchObject({
        title: '载入插件 知识订阅',
        pluginProduct: tool.sessionPluginProduct,
        pluginLifecycle: { revision: 1, state: 'pending', dependencies: draft.dependencies }
      });
      expect(projectSessionProcess(items[0]!)).toMatchObject({
        kind: 'plugin',
        title: '载入插件 知识订阅',
        status: 'waiting'
      });
    }
  );

  it('records the MCP connection kind from the bound provider through release', async () => {
    const { store, tenantId, sessionId, writer, project } = await openSession();
    const runId = newEntityId();
    const { installationId, tool, binding } = adaptedPlugin('external-ledger');
    const mcp: BoundTool = {
      ...tool,
      plugin: {
        ...tool.plugin!,
        provider: {
          kind: 'package',
          protocol: 'mcp',
          sourceId: installationId,
          sourceRevisionId: 'mcp:ledger',
          sourceRevisionDigest: digest,
          providerRevisionId: 'grant',
          providerRevisionDigest: digest,
          definitionRevisionDigest: digest,
          interfaceSchemaDigest: digest,
          policyDigest: digest
        }
      }
    };
    const root = new Context();
    const updates: Parameters<Parameters<typeof pluginLifecycleObserver>[1]>[0][] = [];
    try {
      const observer = pluginLifecycleObserver({ ...binding, tools: [mcp] }, (update) =>
        updates.push(update)
      );
      const fiber = root.plugin(() => {});
      observer.adapter(fiber, 'session-adapter:' + installationId, false);
      await fiber;
      await until(() => updates.some((update) => update.state === 'mounted'));
      await recordSessionPluginAdoption(store, { tenantId, sessionId, runId, tools: [mcp] });
      const [adoption] = await project();
      const payload = adoption!.payload as { detail: string };
      expect(JSON.parse(payload.detail)).toMatchObject({ catalogKind: 'mcp' });

      const mounted = updates.find((update) => update.state === 'mounted')!;
      const { title, ...checkpoint } = mounted;
      const installation = { installationId, pluginId: mounted.pluginId, controlVersion: 3, title };
      await writer.write({ tenantId }, sessionId, runId, installation, checkpoint, new Date());
      await writer.releaseInterrupted({ tenantId }, sessionId, {
        runId,
        installations: [installation],
        at: new Date()
      });
      const [released] = await project();
      expect(released!.payload).toMatchObject({
        pluginLifecycle: { catalogKind: 'mcp', state: 'released' }
      });
    } finally {
      await root.fiber.dispose();
    }
  });

  it('uses the saved product when only a different component of an automatic plugin loads', async () => {
    const { store, tenantId, sessionId, project } = await openSession();
    const runId = newEntityId();
    const { tool } = adaptedPlugin('notes', true);
    const product = {
      sourceNamespace: 'example',
      packageKey: 'notes',
      name: '便签',
      icon: '/icons/notes.svg'
    };
    const at = new Date();
    await recordSessionPluginAdoption(store, {
      tenantId,
      sessionId,
      runId,
      tools: [
        { ...tool, sessionPluginProduct: product },
        { ...tool, capability: 'notes.list' }
      ],
      calls: [
        {
          id: newEntityId(),
          runId,
          taskId: newEntityId(),
          kind: 'tool',
          status: 'succeeded',
          capabilityId: 'tools.load',
          capabilityVersion: '1',
          input: { names: ['notes.list'] },
          idempotencyKey: 'notes-load',
          generation: 1,
          attemptCount: 1,
          sideEffect: 'none',
          deadlineAt: null,
          result: { toolDiscovery: 'catalog-v2', loadedTools: ['notes.list'] },
          error: null,
          createdAt: at,
          updatedAt: at
        }
      ]
    });
    const [item] = await project();
    expect(item!.payload).toMatchObject({ title: '载入插件 便签', pluginProduct: product });
  });

  it('keeps a later checkpoint when an older one arrives after it', async () => {
    const { store, tenantId, sessionId, project } = await openSession();
    const runId = newEntityId();
    const { installationId } = composedPlugin('knowledge');
    const checkpoint = (revision: number, state: SessionPluginLifecycle['state']) =>
      pluginLifecycleEvent(
        runId,
        {
          revision,
          state,
          at: new Date().toISOString(),
          pluginId: 'knowledge',
          installationId,
          controlVersion: 2,
          dependencies: [],
          effects: { provided: [], capabilities: 1 }
        },
        '载入插件 知识订阅'
      );
    await store.appendEvents({ tenantId }, sessionId, [checkpoint(1, 'mounted')]);
    await store.appendEvents({ tenantId }, sessionId, [checkpoint(2, 'releasing')]);
    await store.appendEvents({ tenantId }, sessionId, [checkpoint(1, 'mounted')]);
    const [item] = await project();
    expect(
      (item!.payload as { pluginLifecycle: SessionPluginLifecycle }).pluginLifecycle.state
    ).toBe('releasing');
  });

  it('closes the plugins of an interrupted run once, and leaves settled or unrecorded rows alone', async () => {
    const open = await openSession();
    const settled = await openSession();
    const legacy = await openSession();
    const runId = newEntityId();
    const { installationId, tool, row } = composedPlugin('knowledge');
    const installation = {
      installationId,
      controlVersion: 2,
      pluginId: 'knowledge',
      title: '载入插件 知识订阅'
    };
    const mounted = {
      state: 'mounted' as const,
      pluginId: 'knowledge',
      installationId,
      controlVersion: 2,
      packageVersion: '1.2.0',
      dependencies: [],
      effects: { provided: ['knowledge'], capabilities: 1 }
    };
    const installations = [installation];
    const close = (target: typeof open) =>
      target.writer.releaseInterrupted({ tenantId: target.tenantId }, target.sessionId, {
        runId,
        installations,
        at: new Date()
      });
    await open.writer.write(
      { tenantId: open.tenantId },
      open.sessionId,
      runId,
      installation,
      mounted,
      new Date()
    );
    await settled.writer.write(
      { tenantId: settled.tenantId },
      settled.sessionId,
      runId,
      installation,
      mounted,
      new Date()
    );
    await settled.writer.write(
      { tenantId: settled.tenantId },
      settled.sessionId,
      runId,
      installation,
      { ...mounted, state: 'released' },
      new Date()
    );
    await recordSessionPluginAdoption(legacy.store, {
      tenantId: legacy.tenantId,
      sessionId: legacy.sessionId,
      runId,
      tools: [tool],
      pluginComposition: [row]
    });
    expect(await close(open)).toBe(1);
    expect(await close(open)).toBe(0);
    expect(await close(settled)).toBe(0);
    expect(await close(legacy)).toBe(0);
    const lifecycle = (item: { payload: unknown }) =>
      (item.payload as { pluginLifecycle?: unknown }).pluginLifecycle;
    const [closed] = await open.project();
    expect(lifecycle(closed!)).toMatchObject({
      revision: 2,
      state: 'released',
      reason: 'host_restart'
    });
    const [untouched] = await legacy.project();
    expect(lifecycle(untouched!)).toBeUndefined();
  });

  it.each([
    { state: 'failed', phase: 'release', error: 'cleanup refused' },
    { state: 'released' }
  ] as const)(
    'preserves a concurrent $state checkpoint during interrupted release',
    async (terminal) => {
      const { tenantId, sessionId, writer, project } = await openSession();
      const scope = { tenantId };
      const runId = newEntityId();
      const row = {
        installationId: newEntityId(),
        controlVersion: 2,
        pluginId: 'knowledge'
      };
      const installation = { ...row, title: '载入插件 知识订阅' };
      const draft = {
        ...row,
        dependencies: [],
        effects: { provided: ['knowledge'], capabilities: 1 }
      };
      await writer.write(
        scope,
        sessionId,
        runId,
        installation,
        { ...draft, state: 'mounted' },
        new Date()
      );

      const [wrote, recovered] = await Promise.all([
        writer.write(scope, sessionId, runId, installation, { ...draft, ...terminal }, new Date()),
        writer.releaseInterrupted(scope, sessionId, {
          runId,
          installations: [installation],
          at: new Date()
        })
      ]);

      expect(wrote).toBe(true);
      expect(recovered).toBe(0);
      const expected = { revision: 2, ...terminal };
      expect(await writer.last(scope, sessionId, runId, installation)).toMatchObject(expected);
      const [item] = await project();
      expect(item!.payload).toMatchObject({ pluginLifecycle: expected });
      expect(projectSessionProcess(item!)).toMatchObject({
        kind: 'plugin',
        status: terminal.state === 'failed' ? 'failed' : 'succeeded'
      });
    }
  );
});

describe('the plugin lifecycle observer', () => {
  const knowledge: Plugin = {
    name: 'knowledge',
    apply(ctx) {
      new (class extends Service {
        constructor(context: Context) {
          super(context, 'knowledge');
        }
      })(ctx);
    }
  };
  const mount = (binding: ExecutionBinding) => {
    const updates: Array<Record<string, unknown> & { state: string }> = [];
    const observer = pluginLifecycleObserver(binding, (update) => {
      updates.push(update);
    });
    const owner = new Context();
    const scope = mountServiceScope(owner, `session plugins ${newEntityId()}`).context;
    return { updates, observer, owner, scope };
  };

  it('follows a composed module from its mount to its release', async () => {
    const { installationId, binding } = composedPlugin('knowledge');
    const { tenantId, sessionId, writer, project } = await openSession();
    const runId = newEntityId();
    const writes: Promise<boolean>[] = [];
    const updates: { state: string }[] = [];
    const observer = pluginLifecycleObserver(binding, ({ title, ...checkpoint }) => {
      updates.push(checkpoint);
      writes.push(
        writer.write(
          { tenantId },
          sessionId,
          runId,
          { installationId, controlVersion: 2, title },
          checkpoint,
          new Date()
        )
      );
    });
    const owner = new Context();
    const [plugin] = await sessionPluginComposition(
      binding,
      [],
      async () => {
        throw new Error('unexpected tool dispatch');
      },
      async ({ entry }) => ({ id: entry.id, name: entry.name, plugin: knowledge }),
      undefined,
      observer
    );
    const fiber = owner.plugin(plugin!);
    await fiber;
    await Promise.all(writes);
    expect(states(updates)).toEqual(['mounting', 'mounted']);
    expect(updates[1]).toMatchObject({
      pluginId: 'knowledge',
      installationId,
      controlVersion: 2,
      packageVersion: '1.2.0',
      dependencies: [],
      effects: { provided: ['knowledge'], capabilities: 1 }
    });
    expect((await project())[0]?.payload).toMatchObject({
      title: '载入插件 知识订阅',
      pluginLifecycle: { state: 'mounted' }
    });
    await owner.fiber.dispose();
    await until(() => updates.at(-1)?.state === 'released');
    await Promise.all(writes);
    expect(states(updates)).toEqual(['mounting', 'mounted', 'releasing', 'released']);
    expect((await project())[0]?.payload).toMatchObject({
      pluginLifecycle: { state: 'released' },
      pluginLifecycleHistory: [
        { revision: 1, state: 'mounting' },
        { revision: 2, state: 'mounted' },
        { revision: 3, state: 'releasing' },
        { revision: 4, state: 'released' }
      ]
    });
  });

  it('reports a module whose dependency is missing, then its failed mount', async () => {
    const { tool, row, binding } = composedPlugin('knowledge');
    const waiting: Plugin = {
      name: 'knowledge',
      inject: ['nowhere'],
      apply() {}
    };
    const { updates, observer, scope } = mount(binding);
    const observed = observer.scope(
      scope,
      [{ row: { ...row, inject: ['nowhere'] }, plugin: waiting }],
      [tool]
    );
    const fiber = scope.plugin(
      createCompositionPlugin(
        createCompositionRevision('run-2', [{ id: 'knowledge', name: 'knowledge' }]),
        [{ name: 'knowledge', plugin: waiting }]
      )
    );
    await expect(fiber).rejects.toThrow(/未处于激活状态/);
    observed.failed(new Error('Plugin knowledge is not active'));
    await until(() => updates.at(-1)?.state === 'failed');
    // The fibers left behind by the failed mount do not turn it into a release.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(states(updates)).toEqual(['pending', 'failed']);
    expect(updates[0]).toMatchObject({
      dependencies: [{ name: 'nowhere', satisfied: false }]
    });
    expect(updates[1]).toMatchObject({ phase: 'mount', error: 'Plugin knowledge is not active' });
  });

  it('reports a cleanup that could not be confirmed as a failed release', async () => {
    const { tool, row, binding } = composedPlugin('knowledge');
    const stubborn: Plugin = {
      name: 'knowledge',
      apply(ctx) {
        ctx.effect(
          () => () => {
            throw new Error('cleanup refused\nby the port');
          },
          'port'
        );
      }
    };
    const { updates, observer, scope } = mount(binding);
    observer.scope(scope, [{ row, plugin: stubborn }], [tool]);
    const fiber = scope.plugin(
      createCompositionPlugin(
        createCompositionRevision('run-3', [{ id: 'knowledge', name: 'knowledge' }]),
        [{ name: 'knowledge', plugin: stubborn }]
      )
    );
    await fiber;
    await scope.fiber.dispose().catch(() => undefined);
    await until(() => updates.at(-1)?.state === 'failed');
    expect(states(updates)).toEqual(['mounting', 'mounted', 'releasing', 'failed']);
    // The first line of the failure, and only that line.
    expect(updates.at(-1)).toMatchObject({ phase: 'release', error: 'cleanup refused' });
  });

  it('reports an adapter that supplies tools without a module', async () => {
    const { installationId, binding } = adaptedPlugin('notes');
    const { updates, observer, owner } = mount(binding);
    const fiber = owner.plugin({ name: `session-adapter:${installationId}`, apply() {} });
    observer.adapter(fiber, `session-adapter:${installationId}`, false);
    await fiber;
    expect(states(updates)).toEqual(['mounting', 'mounted']);
    expect(updates[1]).toMatchObject({
      title: '载入插件 notes',
      pluginId: 'notes',
      installationId,
      controlVersion: 3,
      packageVersion: '3.0.0',
      effects: { provided: [], capabilities: 1 }
    });
    await fiber.dispose();
    await until(() => updates.at(-1)?.state === 'released');
    expect(states(updates)).toEqual(['mounting', 'mounted', 'releasing', 'released']);
  });

  it('keeps an automatic plugin invisible until a tools.load request mounts it', async () => {
    const { installationId, binding, tool } = adaptedPlugin('notes', true);
    const product = {
      sourceNamespace: 'example',
      packageKey: 'notes',
      name: '便签',
      icon: '/icons/notes.svg'
    };
    const { updates, observer, owner } = mount({
      ...binding,
      tools: [{ ...tool, sessionPluginProduct: product }]
    });
    const automatic = owner.plugin({ name: `session-adapter:${installationId}`, apply() {} });
    observer.adapter(automatic, `session-adapter:${installationId}`, false);
    await automatic;
    await automatic.dispose();
    expect(updates).toEqual([]);
    const requested = owner.plugin({ name: `session-adapter:${installationId}`, apply() {} });
    observer.adapter(requested, `session-adapter:${installationId}`, true);
    await requested;
    expect(states(updates)).toEqual(['mounting', 'mounted']);
    expect(updates.at(-1)).toMatchObject({ title: '载入插件 便签', product });
    await requested.dispose();
    await until(() => updates.at(-1)?.state === 'released');
  });

  it('gives no row to a connection that has no plugin installation', () => {
    const { binding } = adaptedPlugin('notes');
    const connection = {
      capability: 'connector.calendar.events',
      capabilityVersion: '1',
      operations: [],
      plugin: null,
      connector: { connectorId: 'calendar', operationId: 'events' }
    } as unknown as BoundTool;
    const updates: unknown[] = [];
    const observer = pluginLifecycleObserver(
      { ...binding, tools: [binding.tools[0], connection] } as ExecutionBinding,
      (update) => updates.push(update)
    );
    const owner = new Context();
    const fiber = owner.plugin({ name: 'session-adapter:connector:calendar', apply() {} });
    observer.adapter(fiber, 'session-adapter:connector:calendar', false);
    expect(updates).toEqual([]);
  });
});
