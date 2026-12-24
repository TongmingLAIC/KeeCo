import { Context } from '@keeco/cordis';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import {
  UISurfaceProvider,
  UISurfaceRegistry,
  useSurfaceSignal,
  type UIContribution
} from '@keeco/shared/pluginUI/index';
const disposers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) await dispose();
});
function fixture() {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const install = async (entry: Partial<UIContribution> = {}) => {
    const fiber = root.plugin({
      name: 'test-ui',
      apply(ctx) {
        registry.register(ctx, {
          id: 'test.view',
          slot: 'session.turn.actions',
          pluginKey: 'test',
          version: '1.0.0',
          contractVersion: 1,
          load: async () => () => <button>插件操作</button>,
          ...entry
        });
      }
    });
    disposers.push(() => fiber.dispose());
    await act(async () => {
      await fiber;
    });
    return fiber;
  };
  return { registry, install };
}
it('renders registered contributions, aborts and removes them on Cordis disposal', async () => {
  const { registry, install } = fixture();
  let signal: AbortSignal | undefined;
  const fiber = await install({
    load: async () => () => {
      signal = useSurfaceSignal();
      return <button>插件操作</button>;
    }
  });
  render(
    <UISurfaceProvider value={registry}>
      <PluginSurface slot="session.turn.actions" />
    </UISurfaceProvider>
  );
  await screen.findByRole('button', { name: '插件操作' });
  expect(signal?.aborted).toBe(false);
  await act(async () => {
    await fiber.dispose();
  });
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole('button')).toBeNull();
  expect(registry.snapshot()).toHaveLength(0);
});
it('cannot mount a late module after unloading and supports reinstalling the same version', async () => {
  const { registry, install } = fixture();
  let finish!: (value: () => React.ReactNode) => void;
  const pending = new Promise<() => React.ReactNode>((resolve) => {
    finish = resolve;
  });
  const first = await install({ load: () => pending });
  render(
    <UISurfaceProvider value={registry}>
      <PluginSurface slot="session.turn.actions" />
    </UISurfaceProvider>
  );
  await act(async () => {
    await first.dispose();
  });
  await install();
  await act(async () => {
    finish(() => <span>旧模块</span>);
  });
  await screen.findByRole('button', { name: '插件操作' });
  expect(screen.queryByText('旧模块')).toBeNull();
});
it('retries a failed lazy load and isolates it from other contributions', async () => {
  const { registry, install } = fixture();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(() => <button>恢复</button>);
  await install({ load });
  await install({ id: 'other' });
  render(
    <UISurfaceProvider value={registry}>
      <PluginSurface slot="session.turn.actions" />
    </UISurfaceProvider>
  );
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: '插件操作' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '恢复' });
  expect(load).toHaveBeenCalledTimes(2);
  error.mockRestore();
});
it('does not reserve a turn action when no contribution matches', async () => {
  const { registry, install } = fixture();
  await install({ matches: (props) => !!props.turn?.calls.length });
  const { container } = render(
    <UISurfaceProvider value={registry}>
      <PluginSurface slot="session.turn.actions" turn={{ calls: [] }} />
    </UISurfaceProvider>
  );
  expect(container.textContent).toBe('');
});
it('rejects unsupported contracts and duplicate ownership without replacing a binding', async () => {
  const { registry, install } = fixture();
  await install();
  const owner = new Context();
  const base = registry.snapshot()[0]!;
  expect(() => registry.register(owner, { ...base, contractVersion: 2 as 1 })).toThrow('Invalid');
  expect(() => registry.register(owner, { ...base, pluginKey: 'other' })).toThrow(
    'already registered'
  );
  expect(registry.snapshot()[0]).toBe(base);
});

it('binds legacy entries to the host receipt and rejects a different installation or module', async () => {
  const { registry, install } = fixture();
  await install();
  const base = registry.snapshot()[0]!;
  const prepared = registry.prepare(new Context(), {
    moduleId: base.pluginKey,
    version: base.version,
    installationId: 'one',
    generation: 'current'
  });
  const entry = { ...base, id: 'new' };
  for (const forged of [{ pluginKey: 'other' }, { installationId: 'two' }, { version: '9.9.9' }])
    expect(() => registry.register(prepared.context, { ...entry, ...forged })).toThrow(
      'does not match'
    );
  registry.register(prepared.context, entry);
  prepared.publish();
  expect(registry.snapshot().find((item) => item.id === entry.id)?.installationId).toBe('one');
  prepared.dispose();
});
