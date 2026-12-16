import { Context } from '@keeco/cordis';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceRegistry, UISurfaceProvider } from './index';
import { SessionInstallationsContext } from './sessionExtensions';
import type { ProjectPanelOwner, SlotRegistration } from '@keeco/client-ui';
import type { ComponentType } from 'react';
import { useSlotSignal } from '@keeco/client-ui';

afterEach(cleanup);
const owner = { project: { id: 'project-a', active: true } };

it.each(['session.composer.permission-level', 'session.approval-card'] as const)(
  'keeps %s out of both installable plugin registration APIs',
  (name) => {
    const root = new Context();
    const registry = new UISurfaceRegistry(root);
    const load = vi.fn(async () => () => null);
    const source = {
      installationId: 'fake',
      moduleId: 'permission-control',
      version: '0.1.0',
      generation: 'first'
    };
    expect(() => registry.registerSlot(root, source, { name }, load)).toThrow(
      'Reserved permission slot'
    );
    expect(() =>
      registry.register(root, { slot: name } as Parameters<typeof registry.register>[1])
    ).toThrow('Reserved permission slot');
    expect(load).not.toHaveBeenCalled();
    expect(registry.core.snapshot()).toEqual([]);
  }
);
it('validates native candidate identities even when a JavaScript plugin bypasses TypeScript', () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const source = {
    installationId: 'one',
    moduleId: 'example',
    version: '1.0.0',
    generation: 'first'
  };
  expect(() =>
    registry.registerSlot(
      root,
      source,
      { name: 'project.panel' } as SlotRegistration<'project.panel'>,
      async () => () => null
    )
  ).toThrow('contract');
  expect(() =>
    registry.registerSlot(
      root,
      source,
      { name: 'resource.viewer', id: 'wrong' } as unknown as SlotRegistration<'resource.viewer'>,
      async () => () => null
    )
  ).toThrow('contract');
  expect(registry.core.snapshot()).toEqual([]);
});

it('validates presentation without running plugin code: home panels need it, other positions refuse it', () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const source = {
    bundledPluginKey: 'keeco.example',
    moduleId: 'example',
    version: '1.0.0',
    generation: 'first'
  };
  for (const presentation of [
    { title: 7 },
    { title: '  ' },
    {},
    { title: '面板', icon: 'x' },
    null
  ]) {
    expect(() =>
      registry.registerSlot(
        root,
        source,
        {
          name: 'home.panel',
          id: 'example.panel',
          presentation
        } as unknown as SlotRegistration<'home.panel'>,
        async () => () => null
      )
    ).toThrow('contract');
  }
  expect(() =>
    registry.registerSlot(
      root,
      source,
      { name: 'home.panel', id: 'example.panel' } as SlotRegistration<'home.panel'>,
      async () => () => null
    )
  ).toThrow('requires presentation');
  expect(() =>
    registry.registerSlot(
      root,
      source,
      {
        name: 'project.panel',
        id: 'example.panel',
        presentation: { title: '面板' }
      } as unknown as SlotRegistration<'project.panel'>,
      async () => () => null
    )
  ).toThrow('does not accept presentation');
  expect(registry.core.snapshot()).toEqual([]);
});

it('renders every eligible project contribution without a product ID and restores the shadowed candidate', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const scope = registry.scope(root, {
    installationId: 'one',
    moduleId: 'example',
    version: '1.0.0',
    generation: 'first'
  });
  const baseline = scope.plugin({
    apply(ctx) {
      ctx.slots.register(
        { name: 'project.panel', id: 'example.panel', priority: 5 },
        async () =>
          ({ project }) => <span>默认 {project.id}</span>
      );
      ctx.slots.register(
        { name: 'project.panel', id: 'example.extra', order: 1 },
        async () => () => <span>第二面板</span>
      );
    }
  });
  const replacement = scope.plugin({
    apply(ctx) {
      ctx.slots.register(
        { name: 'project.panel', id: 'example.panel' },
        async () =>
          ({ project }) => <span>替换 {project.id}</span>
      );
    }
  });
  await baseline;
  await replacement;
  try {
    render(
      <UISurfaceProvider value={registry}>
        <SlotOutlet name="project.panel" owner={owner} />
      </UISurfaceProvider>
    );
    await screen.findByText('替换 project-a');
    await screen.findByText('第二面板');
    expect(screen.queryByText('默认 project-a')).toBeNull();
    await act(async () => {
      await replacement.dispose();
    });
    await screen.findByText('默认 project-a');
    await act(async () => {
      await baseline.dispose();
    });
    expect(registry.core.snapshot()).toEqual([]);
    expect(screen.queryByText('第二面板')).toBeNull();
  } finally {
    await baseline.dispose();
    await replacement.dispose();
  }
});

it('aborts a typed lazy contribution on disposal and never mounts its late result', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  let finish!: (view: ComponentType<ProjectPanelOwner>) => void;
  const pending = new Promise<ComponentType<ProjectPanelOwner>>((resolve) => {
    finish = resolve;
  });
  const fiber = registry
    .scope(root, {
      installationId: 'one',
      moduleId: 'example',
      version: '1.0.0',
      generation: 'first'
    })
    .plugin({
      apply(ctx) {
        ctx.slots.register({ name: 'project.panel', id: 'late' }, () => pending);
      }
    });
  await fiber;
  const binding = registry.core.snapshot()[0]!.value;
  render(
    <UISurfaceProvider value={registry}>
      <SlotOutlet name="project.panel" owner={owner} fallback={<span>无面板</span>} />
    </UISurfaceProvider>
  );
  await act(async () => {
    await fiber.dispose();
    finish(() => <span>迟到视图</span>);
  });
  expect(binding.signal.aborted).toBe(true);
  expect(screen.queryByText('迟到视图')).toBeNull();
  expect(screen.getByText('无面板')).toBeTruthy();
});

it('publishes an activation as one change and exposes nothing after a conflicting preparation', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const prepared = registry.prepare(root, {
    installationId: 'one',
    moduleId: 'example',
    version: '1.0.0',
    generation: 'first'
  });
  const listener = vi.fn();
  registry.core.subscribe(listener);
  const fiber = prepared.context.plugin({
    apply(ctx) {
      ctx.slots.register({ name: 'project.panel', id: 'one' }, async () => () => null);
      ctx.slots.register({ name: 'project.panel', id: 'two' }, async () => () => null);
    }
  });
  await fiber;
  expect(registry.core.snapshot()).toEqual([]);
  expect(listener).not.toHaveBeenCalled();
  prepared.publish();
  expect(registry.core.snapshot()).toHaveLength(2);
  expect(listener).toHaveBeenCalledTimes(1);
  const bad = registry.prepare(root, {
    installationId: 'one',
    moduleId: 'example',
    version: '1.0.0',
    generation: 'second'
  });
  const conflicting = bad.context.plugin({
    apply(ctx) {
      ctx.slots.register({ name: 'project.panel', id: 'new' }, async () => () => null);
      ctx.slots.register({ name: 'project.panel', id: 'one' }, async () => () => null);
    }
  });
  await conflicting;
  const seen: string[][] = [];
  registry.core.subscribe(() => {
    seen.push(registry.core.snapshot().map((entry) => entry.id));
  });
  expect(() => bad.publish()).toThrow('priority');
  expect(seen).toEqual([['one', 'two']]);
  await conflicting.dispose();
  await fiber.dispose();
});

it('aborts the old occurrence and resets component state when the host changes project identity', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const signals: AbortSignal[] = [];
  const fiber = registry
    .scope(root, {
      installationId: 'one',
      moduleId: 'example',
      version: '1.0.0',
      generation: 'first'
    })
    .plugin({
      apply(ctx) {
        ctx.slots.register({ name: 'project.panel', id: 'signal' }, async () => ({ project }) => {
          const signal = useSlotSignal()!;
          if (!signals.includes(signal)) signals.push(signal);
          return <span>{project.id}</span>;
        });
      }
    });
  await fiber;
  const view = (id: string) => (
    <UISurfaceProvider value={registry}>
      <SlotOutlet name="project.panel" owner={{ project: { id, active: true } }} />
    </UISurfaceProvider>
  );
  const mounted = render(view('first'));
  await screen.findByText('first');
  mounted.rerender(view('second'));
  await screen.findByText('second');
  expect(signals[0]!.aborted).toBe(true);
  expect(signals.at(-1)!.aborted).toBe(false);
  mounted.unmount();
  expect(signals.at(-1)!.aborted).toBe(true);
  await fiber.dispose();
});

it('does not pass another session draft to an installed composer action, even while unloading', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const matches = vi.fn(() => true);
  const dispose = registry.registerSlot(
    root,
    { installationId: 'one', moduleId: 'client', version: '1.0.0', generation: 'first' },
    { name: 'composer.actions', id: 'action', matches },
    async () =>
      ({ value }) => <span>{value}</span>
  );
  const tree = (installation: string) => (
    <UISurfaceProvider value={registry}>
      <SessionInstallationsContext.Provider value={[installation]}>
        <SlotOutlet
          name="composer.actions"
          owner={{
            scopeKey: installation,
            disabled: false,
            value: installation,
            onValueChange: vi.fn(),
            actions: []
          }}
        />
      </SessionInstallationsContext.Provider>
    </UISurfaceProvider>
  );
  const view = render(tree('one'));
  await screen.findByText('one');
  matches.mockClear();
  view.rerender(tree('two'));
  expect(matches).not.toHaveBeenCalled();
  expect(screen.queryByText('one')).toBeNull();
  view.unmount();
  dispose();
});

it('keeps session activity private during installed extension matching and rendering', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const matches = vi.fn(() => true);
  registry.registerSlot(
    root,
    { installationId: 'one', moduleId: 'example', version: '1.0.0', generation: 'first' },
    { name: 'session.extensions', id: 'extension', matches },
    async () =>
      ({ sessionId, toolActivity, hasWorkspaceView, installationIds }) => (
        <span>
          {toolActivity || hasWorkspaceView || installationIds ? 'unexpected activity' : sessionId}
        </span>
      )
  );
  const tree = (installationIds: string[]) => (
    <UISurfaceProvider value={registry}>
      <SlotOutlet
        name="session.extensions"
        owner={{
          scopeKey: 'owner',
          sessionId: 'session',
          installationIds,
          toolActivity: () => 'call',
          hasWorkspaceView: () => true
        }}
      />
    </UISurfaceProvider>
  );
  const view = render(tree(['two']));
  expect(matches).not.toHaveBeenCalled();
  view.rerender(tree(['one']));
  await screen.findByText('session');
  expect(matches).toHaveBeenCalledWith({ scopeKey: 'owner', sessionId: 'session' });
});

it.each(['session.call', 'session.call.status'] as const)(
  'passes a %s receipt only to its installation before invoking match predicates',
  async (name) => {
    const root = new Context();
    const registry = new UISurfaceRegistry(root);
    const matches = vi.fn(() => true);
    const fiber = registry
      .scope(root, {
        installationId: 'one',
        moduleId: 'example',
        version: '1.0.0',
        generation: 'first'
      })
      .plugin({
        apply(ctx) {
          ctx.slots.register({ name, id: 'call', matches }, async () => () => <span>详情</span>);
        }
      });
    const row = (installationId: string) => (
      <UISurfaceProvider value={registry}>
        <SlotOutlet
          name={name}
          owner={{
            sessionId: 'session',
            itemId: 'call',
            installationId,
            tool: 'plugin.native-one',
            identity: 'read',
            status: 'succeeded',
            result: { title: 'receipt' }
          }}
        />
      </UISurfaceProvider>
    );
    try {
      await fiber;
      const view = render(row('other'));
      expect(matches).not.toHaveBeenCalled();
      view.rerender(row('one'));
      await screen.findByText('详情');
      expect(matches).toHaveBeenCalled();
    } finally {
      await act(() => fiber.dispose());
    }
  }
);
