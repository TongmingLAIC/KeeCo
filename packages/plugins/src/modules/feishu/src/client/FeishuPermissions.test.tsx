import type { AppStoreInstallation } from '@keeco/contracts';
import { feishuResourcesApi } from '@keeco/plugins/feishu/client/resourceApi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FeishuPermissions } from './FeishuPermissions';

vi.mock('@keeco/plugins/feishu/client/resourceApi', () => ({
  feishuResourcesApi: { feishuPlatform: vi.fn() }
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const installation = {
  id: 'installed-feishu',
  controlRevision: 1,
  effectiveRevisionId: 'revision-one',
  realizationState: 'ready',
  desiredState: 'enabled'
} as AppStoreInstallation;
function mount() {
  const client = new QueryClient();
  const onConfigure = vi.fn();
  const view = (selected = installation) => (
    <QueryClientProvider client={client}>
      <FeishuPermissions installation={selected} queryScope={['owner']} onConfigure={onConfigure} />
    </QueryClientProvider>
  );
  const result = render(view());
  return {
    onConfigure,
    change: (selected: AppStoreInstallation) => result.rerender(view(selected))
  };
}
it('queries only on request and sends missing app authorization to the current installation settings', async () => {
  vi.mocked(feishuResourcesApi.feishuPlatform).mockResolvedValue({
    status: 'application-authorization-required'
  });
  const { onConfigure } = mount();
  expect(feishuResourcesApi.feishuPlatform).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '检查平台权限' }));
  fireEvent.click(await screen.findByRole('button', { name: '安装设置' }));
  expect(onConfigure).toHaveBeenCalledOnce();
  expect(screen.queryByText('已开通')).toBeNull();
});
it('discards prior facts on failed recheck and keeps search bounded to the verified observation', async () => {
  vi.mocked(feishuResourcesApi.feishuPlatform)
    .mockResolvedValueOnce({
      status: 'verified',
      clientId: 'cli_first',
      checkedAt: '2026-11-03T00:00:00.000Z',
      scopes: Array.from({ length: 30 }, (_, i) => ({
        scopeName: `test:read:${i}`,
        grantStatus: i % 2 ? 2 : 1
      })),
      publication: { status: 'not-queried' }
    })
    .mockRejectedValueOnce(new Error('revoked'));
  mount();
  fireEvent.click(screen.getByRole('button', { name: '检查平台权限' }));
  await screen.findByText('cli_first');
  expect(screen.getAllByText(/身份未注明 · 已开通/)).toHaveLength(10);
  fireEvent.change(screen.getByRole('textbox', { name: '搜索飞书权限' }), {
    target: { value: 'test:read:29' }
  });
  await screen.findByText('test:read:29');
  expect(screen.getAllByText(/身份未注明 · 未开通/)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('cli_first')).toBeNull();
});
it('never shows a late response for a different installation', async () => {
  let complete!: (value: Awaited<ReturnType<typeof feishuResourcesApi.feishuPlatform>>) => void;
  vi.mocked(feishuResourcesApi.feishuPlatform).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const { change } = mount();
  fireEvent.click(screen.getByRole('button', { name: '检查平台权限' }));
  await waitFor(() => expect(feishuResourcesApi.feishuPlatform).toHaveBeenCalledOnce());
  change({ ...installation, id: 'other-installation' });
  complete({
    status: 'verified',
    clientId: 'cli_old',
    checkedAt: '2026-11-03T00:00:00.000Z',
    scopes: [],
    publication: { status: 'not-queried' }
  });
  await waitFor(() => expect(screen.queryByText('cli_old')).toBeNull());
  expect(feishuResourcesApi.feishuPlatform).toHaveBeenCalledOnce();
});
