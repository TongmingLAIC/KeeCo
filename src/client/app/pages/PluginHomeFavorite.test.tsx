import { Context } from '@keeco/cordis';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeWelcome } from '../desktop/HomeWelcome';
import { UISurfaceProvider, UISurfaceRegistry } from '../../shared/pluginUI/index';
import { readHomeFavorites } from '../../shared/systemAppearance/homeFavorites';
import { PluginHomeFavoriteButton } from './PluginHomeFavorite';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner', id: 'local-user' } })
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function setup(registry?: UISurfaceRegistry) {
  const content = (
    <>
      <PluginHomeFavoriteButton
        packageKey="@keeco/plugins/example"
        name="示例插件"
        hostKey="example"
        installationIds={['install-1']}
      />
      <PluginHomeFavoriteButton
        packageKey="@keeco/plugins/whiteboard"
        name="白板"
        hostKey="whiteboard"
      />
      <HomeWelcome />
    </>
  );
  return render(
    <MemoryRouter>
      {registry ? <UISurfaceProvider value={registry}>{content}</UISurfaceProvider> : content}
    </MemoryRouter>
  );
}

it('pins a plugin onto the home and removes it from the same card control', () => {
  setup();
  expect(screen.queryByRole('navigation', { name: '首页应用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  expect(readHomeFavorites('owner')).toEqual([
    {
      packageKey: '@keeco/plugins/example',
      name: '示例插件',
      href: '/market/plugins?plugin=%40keeco%2Fplugins%2Fexample',
      hostKey: 'example',
      installationIds: ['install-1']
    }
  ]);
  const link = within(screen.getByRole('navigation', { name: '首页应用' })).getByRole('link', {
    name: '示例插件'
  });
  expect(link.getAttribute('href')).toBe('/market/plugins?plugin=%40keeco%2Fplugins%2Fexample');
  expect(
    screen.getByRole('button', { name: '取消收藏示例插件' }).getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '取消收藏示例插件' }));
  expect(readHomeFavorites('owner')).toEqual([]);
  expect(screen.queryByRole('navigation', { name: '首页应用' })).toBeNull();
  expect(screen.getByRole('heading', { name: '今天，想做点什么？' })).toBeTruthy();
});

it('opens a favorited host application at its own page', () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: '收藏白板' }));
  expect(
    within(screen.getByRole('navigation', { name: '首页应用' }))
      .getByRole('link', { name: '白板' })
      .getAttribute('href')
  ).toBe('/whiteboards');
});

it('keeps the previous favorite when saving fails', () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  fireEvent.click(screen.getByRole('button', { name: '收藏白板' }));
  expect(screen.getByRole('alert').textContent).toBe('收藏保存失败，请重试。');
  expect(readHomeFavorites('owner').map((item) => item.packageKey)).toEqual([
    '@keeco/plugins/example'
  ]);
  expect(screen.queryByRole('link', { name: '白板' })).toBeNull();
});

it('shows the favorited plugin panel instead of a second shortcut', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = registry
    .scope(root, {
      bundledPluginKey: 'keeco.example',
      moduleId: 'example',
      version: '1.0.0',
      generation: 'first'
    })
    .plugin({
      apply(ctx) {
        ctx.slots.register(
          { name: 'home.panel', id: 'example.tasks', presentation: { title: '示例任务' } },
          async () => () => <p>示例任务内容</p>
        );
      }
    });
  await fiber;
  try {
    setup(registry);
    fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
    expect(screen.queryByRole('link', { name: '示例插件' })).toBeNull();
    const panel = await screen.findByRole('region', { name: '示例任务' });
    expect(panel.querySelector('h2')?.textContent).toBe('示例任务');
    expect(await within(panel).findByText('示例任务内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消收藏示例插件' }));
    expect(screen.queryByRole('region', { name: '示例任务' })).toBeNull();
  } finally {
    await fiber.dispose();
  }
});
