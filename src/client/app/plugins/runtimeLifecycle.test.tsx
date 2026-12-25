import { expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  UIAvailabilityContext,
  UISurfaceProvider,
  UISurfaceRegistry
} from '@keeco/shared/pluginUI/index';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import {
  MeetingUIContext,
  MeetingUIRegistry,
  useMeetingComposerContribution
} from '@keeco/plugins/meeting/client';
import { createApplicationUI, type UIPluginSnapshot } from './runtime';
import type { ClientModuleDescriptor } from './clientModules';
import { Context } from '@keeco/cordis';
import { pluginMemberViewKey } from '@keeco/shared/pluginUI/members';
import permissionPages from '../../../../packages/plugins/src/modules/permission-control/client/contributions/route.pages';
import { useSessionExtensions } from '../session/useSessionExtensions';
import type { SessionItemView } from '../session/types';
import * as api from '@keeco/shared/api/client';

const permissionActivity = vi.hoisted(() => ({ loaded: false }));
vi.mock(import('@keeco/plugins/permission-control/client/activity'), async (original) => {
  permissionActivity.loaded = true;
  return original();
});

it('resolves a nested system plugin by its declared binding and retires it on revocation', async () => {
  const binding = {
    pluginKey: 'keeco.system-calendar',
    version: '2.0.0',
    active: true,
    generation: 'one'
  };
  const runtime = createApplicationUI({ bindings: [{ ...binding, generation: null }] });
  try {
    await runtime.ready;
    expect(runtime.registry.snapshot()).toHaveLength(0);
    await runtime.reconcile({ bindings: [binding] });
    const [launch] = runtime.registry.snapshot();
    expect(launch).toMatchObject({ id: 'keeco.system-calendar.access', slot: 'plugin.launch' });
    await runtime.reconcile({ bindings: [{ ...binding, active: false }] });
    expect(launch!.signal.aborted).toBe(true);
    expect(runtime.registry.snapshot()).toHaveLength(0);
  } finally {
    await runtime.dispose();
  }
});

it('loads Office writes only for a matching tool call or a restored writing tab', async () => {
  const runtime = createApplicationUI({
    bindings: [{ pluginKey: 'keeco.office', version: '0.1.0', active: true, generation: 'one' }]
  });
  await runtime.ready;
  const read = vi.spyOn(api, 'apiRequest').mockResolvedValue({ writes: [] });
  const call = (tool: string, identity: string, status = 'running'): SessionItemView => ({
    sessionId: 'alpha',
    itemId: 'call',
    kind: 'call',
    parentItemId: null,
    revision: 1,
    throughCursor: '1',
    audience: 'members',
    payload: { kind: 'tool', tool, status, activity: { source: 'call', identity } }
  });
  function Host({
    sessionId,
    item,
    restore
  }: {
    sessionId: string;
    item?: SessionItemView;
    restore: boolean;
  }) {
    const ui = useSessionExtensions({
      scopeKey: sessionId,
      sessionId,
      items: item ? { call: item } : {},
      workspace: {
        active: null,
        tabs: restore
          ? [{ key: 'old', kind: 'plugin', pluginKey: 'keeco.office', view: 'write:run:doc' }]
          : [],
        open() {},
        hideIfActive() {},
        closeMany() {}
      }
    });
    return ui.surface;
  }
  const tree = (item?: SessionItemView, sessionId = 'alpha', restore = false) => (
    <UISurfaceProvider value={runtime.registry}>
      <Host sessionId={sessionId} item={item} restore={restore} />
    </UISurfaceProvider>
  );
  const view = render(tree());
  try {
    expect(
      runtime.registry.core.snapshot().some((entry) => entry.name === 'application.runtime')
    ).toBe(false);
    view.rerender(tree(call('files.write', 'create')));
    view.rerender(tree(call('office.use', 'inspect')));
    view.rerender(tree(call('office.use', 'create', 'waiting')));
    view.rerender(tree(call('office.create', 'office.create', 'succeeded')));
    expect(read).not.toHaveBeenCalled();
    const writing = call('office.use', 'compose');
    view.rerender(tree(writing));
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(read).toHaveBeenCalledWith('/api/v1/office/writes/alpha', expect.anything());
    view.rerender(tree(writing, 'beta'));
    expect(read).toHaveBeenCalledOnce();
    view.rerender(tree(undefined, 'beta', true));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(read).toHaveBeenLastCalledWith('/api/v1/office/writes/beta', expect.anything());
  } finally {
    view.unmount();
    read.mockRestore();
    await runtime.dispose();
  }
});

it('loads root contributions without blocking the layout on WebViews without AbortSignal.any', async ({
  onTestFinished
}) => {
  class WebViewSignal extends AbortSignal {}
  Object.defineProperty(WebViewSignal, 'any', { value: undefined });
  vi.stubGlobal('AbortSignal', WebViewSignal);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  let finish!: () => void;
  const load = vi.fn(
    () =>
      new Promise<() => React.ReactNode>((resolve) => {
        finish = () => resolve(() => <output aria-label="运行模块就绪" />);
      })
  );
  const fiber = registry
    .scope(root, {
      bundledPluginKey: 'keeco.test',
      moduleId: 'test',
      version: '1.0.0',
      generation: 'test'
    })
    .plugin({
      apply(ctx) {
        ctx.slots.register({ name: 'application.runtime', id: 'test-runtime' }, load);
      }
    });
  await fiber;
  const view = render(
    <UISurfaceProvider value={registry}>
      <SlotOutlet name="application.runtime" owner={{ scopeKey: 'application' }} />
      <nav aria-label="主导航" />
    </UISurfaceProvider>
  );
  try {
    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    const navigation = screen.getByRole('navigation', { name: '主导航' });
    expect(screen.queryByText('加载中…')).toBeNull();
    finish();
    expect(await screen.findByLabelText('运行模块就绪')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: '主导航' })).toBe(navigation);
  } finally {
    view.unmount();
    await fiber.dispose();
  }
});

it('disposes only changed bindings, restores stopped plugins, and rejects unknown UI versions', async () => {
  const runtime = createApplicationUI();
  const state = (routing: boolean, generation = 'one'): UIPluginSnapshot => ({
    bindings: [
      { pluginKey: 'keeco.memory', version: '0.1.0', active: true, generation: 'memory' },
      { pluginKey: 'keeco.automation', version: '0.1.0', active: true, generation: 'automation' },
      {
        pluginKey: 'keeco.model-routing',
        version: '0.1.0',
        active: routing,
        generation: routing ? generation : null
      },
      {
        pluginKey: 'keeco.permission-control',
        version: '0.1.0',
        active: routing,
        generation: routing ? generation : null
      }
    ]
  });
  const permissionEntries = () =>
    runtime.registry.core.snapshot().filter((entry) => entry.name === 'permission.records');
  const routing = () =>
    runtime.registry.core
      .snapshot()
      .find((entry) => entry.name === 'plugin.settings' && entry.key === 'model-routing')?.value;
  try {
    await runtime.ready;
    await runtime.reconcile(state(true));
    const memory = runtime.registry.snapshot().find((b) => b.id === 'memory.calls');
    const route = routing()!;
    expect(permissionEntries().map((entry) => entry.id)).toEqual(['link', 'activity']);
    expect(permissionActivity.loaded).toBe(false);
    await runtime.reconcile(state(false));
    expect(route.signal.aborted).toBe(true);
    expect(permissionEntries()).toEqual([]);
    const { default: PermissionActivityRoute } = await permissionPages.value[0]!.load();
    const disabled = render(
      <MemoryRouter initialEntries={['/permission-control']}>
        <UISurfaceProvider value={runtime.registry}>
          <PermissionActivityRoute />
        </UISurfaceProvider>
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: '插件设置' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fpermission-control'
    );
    expect(permissionActivity.loaded).toBe(false);
    disabled.unmount();
    expect(routing()).toBeUndefined();
    expect(runtime.registry.snapshot().find((b) => b.id === 'memory.calls')).toBe(memory);
    expect(memory?.signal.aborted).toBe(false);
    await runtime.reconcile(state(true, 'two'));
    expect(permissionEntries()).toHaveLength(2);
    const activity = permissionEntries().find((entry) => entry.id === 'activity')!;
    expect(await activity.value.load()).toEqual(expect.any(Function));
    expect(permissionActivity.loaded).toBe(true);
    expect(routing()?.signal.aborted).toBe(false);
    const unsupported = state(true, 'three');
    unsupported.bindings[2]!.version = '99.0.0';
    await runtime.reconcile(unsupported);
    expect(routing()).toBeUndefined();
    await runtime.reconcile({ bindings: [] });
    expect(runtime.registry.snapshot()).toHaveLength(0);
  } finally {
    await runtime.dispose();
  }
});

it('does not activate bundled modules before a host snapshot and drains meeting leases before replacement', async () => {
  const captureRegistrations = vi.spyOn(MeetingUIRegistry.prototype, 'register');
  const runtime = createApplicationUI();
  const snapshot = (generation: string | null): UIPluginSnapshot => ({
    bindings: [
      {
        pluginKey: 'keeco.meeting',
        version: '0.1.0',
        active: generation !== null,
        generation
      }
    ]
  });
  try {
    await runtime.ready;
    expect(runtime.registry.snapshot()).toEqual([]);
    expect(captureRegistrations).not.toHaveBeenCalled();
    await runtime.reconcile(snapshot('first'));
    const first = (captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).resolve();
    let drained!: () => void;
    const close = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          drained = resolve;
        })
    );
    const release = first.acquire(close);
    // React may unsubscribe a released binding while observing its removal.
    const unsubscribe = (captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).subscribe(
      () => {
        if (!(captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).snapshot())
          release();
      }
    );
    let replaced = false;
    const replacement = runtime.reconcile(snapshot('second')).then(() => {
      replaced = true;
    });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(() => first.assertActive()).toThrow();
    expect(() => first.acquire(async () => {})).toThrow();
    expect(
      (captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).snapshot()
    ).toBeUndefined();
    expect(replaced).toBe(false);
    drained();
    await replacement;
    unsubscribe();
    const second = (captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).resolve();
    expect(second).not.toBe(first);
    expect(second.generation).toBeGreaterThan(0);
    await runtime.reconcile(snapshot('second'));
    expect((captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).resolve()).toBe(
      second
    );
    await runtime.reconcile(snapshot(null));
    expect(
      (captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry).snapshot()
    ).toBeUndefined();
  } finally {
    await runtime.dispose();
    captureRegistrations.mockRestore();
  }
});

it('keeps the meeting action unavailable until the authenticated account projection is applied', async () => {
  const captureRegistrations = vi.spyOn(MeetingUIRegistry.prototype, 'register');
  const runtime = createApplicationUI({
    bindings: [
      {
        pluginKey: 'keeco.meeting',
        version: '0.1.0',
        active: true,
        generation: 'host'
      }
    ]
  });
  await runtime.ready;
  expect(
    runtime.registry.core
      .snapshot()
      .map((entry) => entry.name)
      .sort()
  ).toEqual([
    'application.runtime',
    'composer.actions',
    'plugin.model',
    'plugin.settings',
    'recording.companion',
    'recording.controls',
    'recording.transcript',
    'recording.workspace',
    'session.extensions'
  ]);
  let ready = false;
  const view = renderHook(() => useMeetingComposerContribution(), {
    wrapper: ({ children }) => (
      <MeetingUIContext.Provider
        value={captureRegistrations.mock.contexts.at(-1)! as MeetingUIRegistry}
      >
        <UIAvailabilityContext.Provider value={{ ready }}>
          {children}
        </UIAvailabilityContext.Provider>
      </MeetingUIContext.Provider>
    )
  });
  try {
    expect(view.result.current.action?.disabledReason).toBeTruthy();
    ready = true;
    view.rerender();
    expect(view.result.current.action?.disabledReason).toBeUndefined();
    ready = false;
    view.rerender();
    expect(view.result.current.action?.disabledReason).toBeTruthy();
    ready = true;
    await act(async () => {
      await runtime.reconcile({ bindings: [] });
    });
    expect(view.result.current.action?.disabledReason).toBeTruthy();
    expect(runtime.registry.core.snapshot()).toEqual([]);
  } finally {
    view.unmount();
    await runtime.dispose();
    captureRegistrations.mockRestore();
  }
});

it('still publishes healthy bindings when a bundled plugin fails during registration', async () => {
  const runtime = createApplicationUI();
  await runtime.ready;
  const registration = vi.spyOn(runtime.registry, 'prepare').mockImplementationOnce(() => {
    throw new Error('unavailable');
  });
  try {
    await runtime.reconcile({
      bindings: ['keeco.office', 'keeco.model-routing'].map((pluginKey) => ({
        pluginKey,
        version: '0.1.0',
        generation: 'active',
        active: true
      }))
    });
    expect(runtime.clientFailures().get('keeco.office')).toBe('client_load_failed');
    expect(runtime.registry.core.snapshot().some((entry) => entry.key === 'model-routing')).toBe(
      true
    );
  } finally {
    registration.mockRestore();
    await runtime.dispose();
  }
});

it('isolates failed external clients, drains replaced modules, and fences a late generation', async () => {
  const id = '01960d4d-6400-7000-8000-000000000003';
  const module = (generation: string): ClientModuleDescriptor => ({
    installationId: id,
    moduleId: '@test/external',
    version: '1.0.0',
    generation,
    format: 'dsh-client-v1',
    entry: 'client.js',
    assets: [],
    dependencies: [],
    external: []
  });
  const dispose = vi.fn();
  let resolveLate!: (value: { exports: unknown; dispose(): void }) => void;
  const loader = {
    dispose: vi.fn(),
    load: vi.fn(async (descriptor: ClientModuleDescriptor) => {
      if (descriptor.generation === 'failed') throw new Error('unavailable');
      if (descriptor.generation === 'late')
        return new Promise<{ exports: unknown; dispose(): void }>((resolve) => {
          resolveLate = resolve;
        });
      return { exports: { apply() {} }, dispose };
    })
  };
  const runtime = createApplicationUI(undefined, { loader });
  const state = (generation: string): UIPluginSnapshot => ({
    bindings: [
      { pluginKey: 'keeco.model-routing', version: '0.1.0', active: true, generation: 'host' }
    ],
    modules: [module(generation)]
  });
  try {
    await runtime.reconcile(state('failed'));
    expect(runtime.clientFailures().get(id)).toBe('client_load_failed');
    expect(
      runtime.registry.core
        .snapshot()
        .some((entry) => entry.name === 'plugin.settings' && entry.key === 'model-routing')
    ).toBe(true);
    await runtime.reconcile(state('one'));
    await runtime.reconcile(state('one'));
    expect(loader.load).toHaveBeenCalledTimes(2);
    const late = runtime.reconcile(state('late'));
    await vi.waitFor(() => expect(resolveLate).toBeTypeOf('function'));
    expect(dispose).toHaveBeenCalledTimes(1);
    const cleared = runtime.reconcile({ bindings: [] });
    const staleDispose = vi.fn();
    resolveLate({
      exports: {
        apply() {
          throw new Error('stale factory must not mount');
        }
      },
      dispose: staleDispose
    });
    await Promise.all([late, cleared]);
    expect(staleDispose).toHaveBeenCalledOnce();
    expect(runtime.registry.snapshot()).toEqual([]);
  } finally {
    await runtime.dispose();
  }
  expect(loader.dispose).toHaveBeenCalledOnce();
});

it('mounts only declared member exports from the exact approved client and drains them on replacement', async () => {
  const installationId = '01960d4d-6400-7000-8000-000000000005';
  const module = (generation: string): ClientModuleDescriptor => ({
    installationId,
    moduleId: '@test/month-end',
    version: '1.0.0',
    generation,
    format: 'keeco-client-v1',
    entry: 'client.js',
    assets: [],
    dependencies: [],
    external: [],
    members: [
      { id: 'review', kind: 'agent' },
      { id: 'close', kind: 'workflow' }
    ]
  });
  const review = () => null,
    close = () => null;
  const runtime = createApplicationUI(undefined, {
    loader: {
      load: async () => ({
        exports: { default: { apply() {} }, members: { review, close, extra: review } },
        dispose() {}
      }),
      dispose() {}
    }
  });
  const key = (generation: string, kind: 'agent' | 'workflow', id: string) =>
    pluginMemberViewKey(installationId, generation, '@test/month-end', kind, id);
  try {
    await runtime.reconcile({ bindings: [], modules: [module('first')] });
    const first = runtime.memberViews();
    expect(first.size).toBe(2);
    expect(first.get(key('first', 'agent', 'review'))?.View).toBe(review);
    const owned = first.get(key('first', 'workflow', 'close'))!;
    expect(owned.View).toBe(close);
    await runtime.reconcile({ bindings: [], modules: [module('next')] });
    expect(owned.signal.aborted).toBe(true);
    expect(runtime.memberViews().has(key('first', 'workflow', 'close'))).toBe(false);
    await runtime.reconcile({ bindings: [] });
    expect(runtime.memberViews().size).toBe(0);
  } finally {
    await runtime.dispose();
  }
});

it('loads two active receipts of one Bundle independently and drains both across account changes', async () => {
  const makeModule = (installationId: string): ClientModuleDescriptor => ({
    installationId,
    moduleId: '@test/review',
    version: '1.0.0',
    generation: 'same-release:1',
    format: 'keeco-client-v1',
    entry: 'client.js',
    assets: [
      {
        path: 'client.js',
        url: '/api/v1/plugins/client-assets/' + installationId + '/client.js',
        integrity: 'sha256-' + 'A'.repeat(43) + '=',
        kind: 'script'
      }
    ],
    dependencies: [],
    external: [],
    members: [{ id: 'review', kind: 'agent' }]
  });
  const first = makeModule('01960d4d-6400-7000-8000-000000000005');
  const second = makeModule('01960d4d-6400-7000-8000-000000000006');
  const runtime = createApplicationUI();
  async function register(module: ClientModuleDescriptor) {
    const script = await vi.waitFor(() => {
      const element = [...document.scripts].find(
        (script) => script.src === new URL(module.assets[0]!.url, document.baseURI).href
      );
      expect(element).toBeDefined();
      return element!;
    });
    const current = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
    try {
      (
        window as unknown as { __ModuleLoader__: { load(value: unknown): void } }
      ).__ModuleLoader__.load({
        id: module.moduleId,
        factory: () => ({
          apply(ctx: Context) {
            ctx.uiSurfaces.register(ctx, {
              id: 'review-home',
              slot: 'review',
              title: module.installationId,
              pluginKey: module.moduleId,
              version: module.version,
              contractVersion: 1,
              load: async () => () => null
            });
          },
          members: { review: () => module.installationId }
        })
      });
    } finally {
      current.mockRestore();
    }
    script.dispatchEvent(new Event('load'));
  }
  const member = (module: ClientModuleDescriptor) =>
    runtime
      .memberViews()
      .get(
        pluginMemberViewKey(
          module.installationId,
          module.generation,
          module.moduleId,
          'agent',
          'review'
        )
      )!;
  try {
    await runtime.ready;
    const both = runtime.reconcile({ bindings: [], modules: [first, second] }, 'owner-a');
    await register(first);
    await register(second);
    await both;
    expect(runtime.clientFailures().size).toBe(0);
    expect(runtime.memberViews().size).toBe(2);
    expect(runtime.registry.snapshot().map((row) => row.title)).toEqual([first.installationId]);
    expect(member(first).View).not.toBe(member(second).View);
    const originalFirst = member(first),
      originalSecond = member(second);
    const promote = runtime.reconcile({ bindings: [], modules: [second] }, 'owner-a');
    await register(second);
    await promote;
    expect(originalFirst.signal.aborted && originalSecond.signal.aborted).toBe(true);
    expect(runtime.registry.snapshot().map((row) => row.title)).toEqual([second.installationId]);
    const previous = member(second);
    const switchOwner = runtime.reconcile({ bindings: [], modules: [second] }, 'owner-b');
    await register(second);
    await switchOwner;
    expect(previous.signal.aborted).toBe(true);
    expect(member(second).View).not.toBe(previous.View);
  } finally {
    await runtime.dispose();
  }
});
