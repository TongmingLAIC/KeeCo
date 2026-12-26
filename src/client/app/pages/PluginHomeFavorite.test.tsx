import { Context } from '@keeco/cordis';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeWelcome } from '../desktop/HomeWelcome';
import { UISurfaceProvider, UISurfaceRegistry } from '../../shared/pluginUI/index';
import { readHomeFavorites } from '../../shared/systemAppearance/homeFavorites';
import { PluginHomeFavoriteButton } from './PluginHomeFavorite';

const owner = {
  kind: 'local-owner' as const,
  ownerId: 'owner',
  id: 'local-user',
  name: '',
  email: '',
  roles: []
};
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: owner
  })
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      {registry ? <UISurfaceProvider value={registry}>{content}</UISurfaceProvider> : content}
    </QueryClientProvider>
  );
}

it('toggles a favorite for the current owner and keeps its installation reference', () => {
  setup();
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
  expect(screen.queryByRole('link', { name: '示例插件' })).toBeNull();
  expect(
    screen.getByRole('button', { name: '取消收藏示例插件' }).getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '取消收藏示例插件' }));
  expect(readHomeFavorites('owner')).toEqual([]);
  expect(screen.getByRole('heading', { name: '一念起尘埃，众念筑经纬' })).toBeTruthy();
});

it('keeps the saved favorite unchanged when the displayed name switches languages', () => {
  const labels = { packageKey: 'user/localized', nameZh: '示例插件', nameEn: 'Example plugin' };
  const view = render(<PluginHomeFavoriteButton {...labels} name={labels.nameZh} />);
  fireEvent.click(screen.getByRole('button', { name: '收藏示例插件' }));
  const saved = readHomeFavorites('owner');
  expect(saved[0]?.i18n?.translations.en?.name).toBe(labels.nameEn);
  view.rerender(<PluginHomeFavoriteButton {...labels} name={labels.nameEn} />);
  expect(readHomeFavorites('owner')).toEqual(saved);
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

it('shows a plugin panel only while its plugin is favorited', async () => {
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
    expect(screen.queryByRole('region', { name: '示例任务' })).toBeNull();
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
