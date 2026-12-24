import { ConfigProvider } from 'antd';
import { cleanup, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskPermissionAction } from '../../../../packages/plugins/src/modules/permission-control/client/TaskPermissionAction';
const render = (ui: React.ReactNode) =>
  renderBase(ui, {
    wrapper: ({ children }) => (
      <ConfigProvider theme={{ token: { motion: false } }}>{children}</ConfigProvider>
    )
  });
const { get, command } = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: get, apiCommand: command }));
afterEach(cleanup);
beforeEach(() => {
  get.mockReset();
  command.mockReset();
});
it('ignores standing authorization offers returned by an older host', async () => {
  get.mockResolvedValue({
    offer: {
      title: '检索知识',
      scopeLabel: '个人资料',
      canRemember: true,
      executorKey: 'builtin:assistant'
    },
    offerDigest: 'offer-v1'
  });
  const allowTask = vi.fn();
  render(
    <TaskPermissionAction
      runId="run"
      callId="call"
      digest="args"
      busy={false}
      onAllowTask={allowTask}
    />
  );
  await waitFor(() => expect(screen.queryByText('正在读取授权选项…')).toBeNull());
  expect(screen.queryByText('授权范围')).toBeNull();
  expect(screen.queryByRole('button', { name: '允许并记住此能力' })).toBeNull();
  expect(allowTask).not.toHaveBeenCalled();
});
it('binds bounded PPT task permission to the exact server offer', async () => {
  get.mockResolvedValue({
    offer: {
      title: '创建文档',
      capability: 'office.create',
      executorName: 'KeeCo',
      scopeLabel: '本任务新建的 1 份 PPT：创建、编辑、预览、生成下载文件；保存到当前会话。',
      taskScope: { title: '季度汇报', expiresAt: '2099-01-01T12:00:00.000Z' }
    },
    offerDigest: 'ppt-scope'
  });
  const allowTask = vi.fn();
  render(
    <TaskPermissionAction
      runId="run"
      callId="create"
      digest="args"
      busy={false}
      onAllowTask={allowTask}
    >
      <button type="button">拒绝</button>
    </TaskPermissionAction>
  );
  expect(screen.getByRole('button', { name: '拒绝' })).toBeTruthy();
  const allow = await screen.findByRole('button', { name: '允许本任务' });
  expect(allow.closest('footer')).toBe(
    screen.getByRole('button', { name: '拒绝' }).closest('footer')
  );
  fireEvent.click(allow);
  expect(allowTask).toHaveBeenCalledWith('ppt-scope');
  expect(screen.getByText(/本任务新建的 1 份 PPT/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '允许并记住此能力' })).toBeNull();
  expect(screen.queryByText(/后续操作仍按执行权限确认/)).toBeNull();
});
