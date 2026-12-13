import { App } from '@keeco/components/basic';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import EnterpriseAccessSettings from './EnterpriseAccessSettings';

const mock = vi.hoisted(() => ({ create: vi.fn(), remove: vi.fn(), failed: false }));
vi.mock('@keeco/shared/hooks', () => {
  const result = (data: unknown) => ({
    data,
    isPending: false,
    isError: mock.failed,
    refetch: vi.fn()
  });
  return {
    useCatalog: () =>
      result([{ id: 'model', tenantId: 'enterprise', displayName: '企业模型', status: 'enabled' }]),
    useGrants: () =>
      result([
        {
          id: 'grant',
          tenantId: 'enterprise',
          modelCatalogId: 'model',
          scope: 'user',
          subjectId: 'member',
          status: 'enabled'
        }
      ]),
    useUsers: () =>
      result([
        {
          id: 'member',
          tenantId: 'enterprise',
          displayName: '张三',
          email: 'member@example.test',
          status: 'active'
        }
      ]),
    useTeams: () => result([]),
    useCreateGrant: () => ({ isPending: false, mutateAsync: mock.create }),
    useDeleteGrant: () => ({ isPending: false, mutateAsync: mock.remove })
  };
});
beforeEach(() => {
  mock.create.mockReset();
  mock.remove.mockReset();
  mock.failed = false;
});
const mount = () =>
  render(
    <App>
      <MemoryRouter>
        <EnterpriseAccessSettings tenantId="enterprise" canManage />
      </MemoryRouter>
    </App>
  );

it('requires explicit revoke confirmation and preserves the grant on failure for retry', async () => {
  mock.remove
    .mockRejectedValueOnce(Error('企业服务暂不可用'))
    .mockResolvedValueOnce({ id: 'grant' });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '张三' }));
  fireEvent.click(screen.getByRole('button', { name: '撤销此项授权' }));
  expect(mock.remove).not.toHaveBeenCalled();
  expect(screen.getByText(/如仍有成员、团队或全企业授权/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
  expect(await screen.findByText('企业服务暂不可用')).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认撤销' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
  await waitFor(() => expect(mock.remove).toHaveBeenCalledTimes(2));
  expect(mock.remove).toHaveBeenLastCalledWith('grant');
});
it('does not create permissions when the assignment form is canceled', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: '分配权限' }));
  expect(screen.getByRole('button', { name: '保存授权' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(mock.create).not.toHaveBeenCalled();
  expect(mock.remove).not.toHaveBeenCalled();
});
it('does not present a failed permission read as an empty list or allow blind writes', () => {
  mock.failed = true;
  mount();
  expect(screen.getByText('权限信息读取失败')).toBeTruthy();
  expect(screen.queryByText('还未分配模型权限')).toBeNull();
  expect(screen.getByRole('button', { name: '分配权限' }).hasAttribute('disabled')).toBe(true);
});

it('applies search as it is typed and restores the grant list when cleared', () => {
  mount();
  const search = screen.getByRole('textbox', { name: '授权对象或模型' });
  fireEvent.change(search, { target: { value: '不存在' } });
  expect(screen.getByText('没有匹配的授权')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查询' })).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: '清除筛选' })[0]);
  expect(screen.getByRole('button', { name: '张三' })).toBeTruthy();
});
