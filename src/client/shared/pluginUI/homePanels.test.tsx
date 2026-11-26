import { Context, type Plugin } from '@keeco/cordis';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceRegistry, UISurfaceProvider, UIAvailabilityContext } from './index';
import { homePanelScope, listHomePanels, useHomePanels } from './homePanels';

afterEach(cleanup);

const owner = { scopeKey: homePanelScope('owner'), active: true };
const source = (bundledPluginKey: string) => ({
  bundledPluginKey,
  moduleId: bundledPluginKey,
  version: '1.0.0',
  generation: 'first'
});

it('lists matching home panels with their current titles in registration order, then withdraws them', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  let language = 'zh-CN';
  const fiber = registry.scope(root, source('keeco.example')).plugin({
    apply(ctx) {
      ctx.slots.register(
        {
          name: 'home.panel',
          id: 'example.tasks',
          presentation: { title: () => (language === 'zh-CN' ? '任务' : 'Tasks') }
        },
        async () => () => null
      );
      ctx.slots.register(
        {
          name: 'home.panel',
          id: 'example.desktop',
          presentation: { title: '桌面', description: '仅桌面' },
          matches: () => false
        },
        async () => () => null
      );
      ctx.slots.register(
        { name: 'home.panel', id: 'example.notes', presentation: { title: '笔记' } },
        async () => () => null
      );
    }
  });
  await fiber;
  expect(listHomePanels(registry, owner)).toEqual([
    {
      id: 'example.tasks',
      title: '任务',
      conflict: false,
      pluginKey: 'keeco.example',
      moduleId: 'keeco.example'
    },
    {
      id: 'example.notes',
      title: '笔记',
      conflict: false,
      pluginKey: 'keeco.example',
      moduleId: 'keeco.example'
    }
  ]);
  language = 'en-US';
  expect(listHomePanels(registry, owner)[0]?.title).toBe('Tasks');
  await act(async () => {
    await fiber.dispose();
  });
  expect(listHomePanels(registry, owner)).toEqual([]);
});

it('keeps the other panels listed when two providers claim one ID, and reports the conflict where it is chosen', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const panel = (id: string, title: string): Plugin.Object => ({
    apply(ctx) {
      ctx.slots.register(
        { name: 'home.panel', id, presentation: { title } },
        async () => () => null
      );
    }
  });
  const first = registry
    .scope(root, source('keeco.one'))
    .plugin(panel('shared.tasks', '共享（一）'));
  const second = registry
    .scope(root, source('keeco.two'))
    .plugin(panel('shared.tasks', '共享（二）'));
  const notes = registry.scope(root, source('keeco.one')).plugin(panel('one.notes', '笔记'));
  await Promise.all([first, second, notes]);
  try {
    expect(listHomePanels(registry, owner)).toEqual([
      {
        id: 'shared.tasks',
        title: '共享（一）',
        conflict: true,
        pluginKey: 'keeco.one',
        moduleId: 'keeco.one'
      },
      {
        id: 'one.notes',
        title: '笔记',
        conflict: false,
        pluginKey: 'keeco.one',
        moduleId: 'keeco.one'
      }
    ]);
    render(
      <UISurfaceProvider value={registry}>
        <SlotOutlet name="home.panel" owner={owner} entryId="shared.tasks" />
      </UISurfaceProvider>
    );
    expect(screen.getByRole('alert').textContent).toContain('插件视图配置冲突');
  } finally {
    await Promise.all([first, second, notes].map((fiber) => fiber.dispose()));
  }
});

it('renders only the chosen list contribution inside a slot that offers several', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = registry.scope(root, source('keeco.example')).plugin({
    apply(ctx) {
      ctx.slots.register(
        { name: 'home.panel', id: 'example.tasks', presentation: { title: '任务' } },
        async () =>
          ({ active }) => <p>任务内容 {String(active)}</p>
      );
      ctx.slots.register(
        { name: 'home.panel', id: 'example.notes', presentation: { title: '笔记' } },
        async () => () => <p>笔记内容</p>
      );
    }
  });
  await fiber;
  try {
    const view = (entryId: string) => (
      <UISurfaceProvider value={registry}>
        <SlotOutlet name="home.panel" owner={owner} entryId={entryId} />
      </UISurfaceProvider>
    );
    const mounted = render(view('example.notes'));
    await screen.findByText('笔记内容');
    expect(screen.queryByText('任务内容 true')).toBeNull();
    mounted.rerender(view('example.tasks'));
    await screen.findByText('任务内容 true');
    expect(screen.queryByText('笔记内容')).toBeNull();
  } finally {
    await fiber.dispose();
  }
});

it('offers nothing until the host has applied plugin state', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = registry.scope(root, source('keeco.example')).plugin({
    apply(ctx) {
      ctx.slots.register(
        { name: 'home.panel', id: 'example.tasks', presentation: { title: '任务' } },
        async () => () => null
      );
    }
  });
  await fiber;
  try {
    function Offered() {
      return (
        <output>
          {useHomePanels(owner)
            .map((panel) => panel.title)
            .join(',')}
        </output>
      );
    }
    const view = (ready: boolean) => (
      <UISurfaceProvider value={registry}>
        <UIAvailabilityContext.Provider value={{ ready }}>
          <Offered />
        </UIAvailabilityContext.Provider>
      </UISurfaceProvider>
    );
    const mounted = render(view(false));
    expect(screen.getByRole('status').textContent).toBe('');
    mounted.rerender(view(true));
    expect(screen.getByRole('status').textContent).toBe('任务');
    mounted.rerender(<Offered />);
    expect(screen.getByRole('status').textContent).toBe('');
  } finally {
    await fiber.dispose();
  }
});
