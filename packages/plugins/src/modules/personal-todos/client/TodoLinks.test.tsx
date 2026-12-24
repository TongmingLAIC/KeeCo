import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '@keeco/shared/api/errors';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { TodoLinkList, TodoProject } from './TodoLinks';

const apiGet = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet,
  downloadAgentAttachment: download
}));

it('opens a linked original in Files and keeps uploads separate if an older link is missing', async () => {
  apiGet.mockRejectedValueOnce(new ApiError(404, '文件不存在'));
  render(
    <MemoryRouter>
      <TodoLinkList
        links={[
          { kind: 'attachment', attachmentSource: 'catalog', target: 'a', label: '本机记录' },
          { kind: 'attachment', target: 'b', label: '旧链接' },
          { kind: 'attachment', attachmentSource: 'upload', target: 'c', label: '已上传' }
        ]}
      />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: /本机记录/ }).getAttribute('href')).toBe(
    '/files?section=self&fileKind=attachment&fileId=a'
  );
  fireEvent.click(screen.getByRole('button', { name: '旧链接' }));
  await screen.findByText(/原文件不可用/);
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '已上传' }));
  expect(download).toHaveBeenCalledWith('c', '已上传');
});

it('explains an unavailable project catalog instead of an empty picker', async () => {
  apiGet.mockResolvedValue({
    available: false,
    unavailableReason: 'identity_unavailable',
    projects: []
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TodoProject identity="owner" value="p1" onChange={() => {}} disabled={false} />
    </QueryClientProvider>
  );
  // The catalog is unavailable because the signed-in identity could not be
  // verified; an empty dropdown would hide that the user can fix it by signing
  // in again.
  expect(await screen.findByText(/暂时无法验证项目权限，请检查登录状态。/)).toBeTruthy();
});
