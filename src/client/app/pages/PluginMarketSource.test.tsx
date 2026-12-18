import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand } from '@keeco/shared/api/client';
import { PluginMarketSource } from './PluginMarketSource';

vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('searches the chosen DSH index and imports only the explicitly selected plugin', async () => {
  const indexUrl = 'https://example.com/index.json';
  const revision = { packageId: 'plugin-revision' };
  vi.mocked(apiCommand)
    .mockResolvedValueOnce({
      title: 'Example',
      plugins: [
        { name: 'notes', versions: [{ version: '1.0' }] },
        {
          name: 'calendar',
          title: { 'zh-CN': '日历' },
          versions: [{ version: '2.1' }, { version: '2.0' }]
        }
      ]
    })
    .mockResolvedValueOnce({ status: 'imported', revision });
  const install = vi.fn();
  render(
    <PluginMarketSource busy={false} operate={(run) => run()} install={install} onBack={vi.fn()} />
  );
  fireEvent.change(screen.getByLabelText('市场索引地址'), { target: { value: indexUrl } });
  fireEvent.click(screen.getByRole('button', { name: '读取市场' }));
  await screen.findByText('notes', { selector: 'strong' });
  fireEvent.change(screen.getByLabelText('搜索插件'), { target: { value: '日历' } });
  expect(screen.queryByText('notes')).toBeNull();
  expect(screen.getByText('日历')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看插件' }));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '安装版本' }));
  fireEvent.click(await screen.findByTitle('2.0'));
  expect(apiCommand).toHaveBeenCalledTimes(1);
  expect(apiCommand).toHaveBeenCalledWith('/api/v1/plugins/markets/dsh/index', { indexUrl });
  fireEvent.click(screen.getByRole('button', { name: '安装插件' }));
  await waitFor(() => expect(install).toHaveBeenCalledWith(revision));
  expect(apiCommand).toHaveBeenLastCalledWith('/api/v1/plugins/markets/dsh/imports', {
    indexUrl,
    name: 'calendar',
    version: '2.0',
    idempotencyKey: expect.any(String)
  });
});
