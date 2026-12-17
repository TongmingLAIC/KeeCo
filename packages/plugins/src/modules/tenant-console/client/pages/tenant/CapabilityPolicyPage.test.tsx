import { ConfigProvider } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import CapabilityPolicyPage from './CapabilityPolicyPage';

const render = (ui: React.ReactNode) =>
  renderBase(ui, {
    wrapper: ({ children }) => (
      <MemoryRouter>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <ManagementToolbarContext.Provider
            value={{
              name: '星河科技',
              busy: false,
              chooseScope: vi.fn(async () => undefined)
            }}
          >
            {children}
          </ManagementToolbarContext.Provider>
        </ConfigProvider>
      </MemoryRouter>
    )
  });
const { get, command, scope } = vi.hoisted(() => ({
  get: vi.fn(),
  command: vi.fn(),
  scope: { id: 'enterprise' }
}));
vi.mock('@keeco/shared/api', () => ({
  apiGet: get,
  apiCommand: command,
  useActiveTenantScope: () => scope.id
}));
vi.mock('@keeco/components/advanced', () => ({
  ProPageContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));
const knowledge = {
  id: 'knowledge.search',
  title: '知识库检索',
  description: '查找有权访问的资料',
  domain: '知识',
  registered: true
};
const data = {
  tenantId: 'enterprise',
  capabilities: [knowledge],
  policies: [
    {
      capability: 'knowledge.search',
      allowUse: true,
      allowDelegation: true,
      allowPersistent: true,
      requireConfirmation: false,
      revision: 4
    }
  ]
};
it('opens a switch change as a draft and does not apply it on cancel', async () => {
  render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('switch', { name: '知识库检索 · 允许使用' }));
  expect(screen.getByText('保存后的影响')).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(
    (await screen.findByRole('switch', { name: '知识库检索 · 允许使用' })).getAttribute(
      'aria-checked'
    )
  ).toBe('true');
  expect(command).not.toHaveBeenCalled();
});

async function choose(name: string, label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name }));
  fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }));
}
beforeEach(() => {
  get.mockReset();
  command.mockReset();
  scope.id = 'enterprise';
  get.mockResolvedValue(data);
  command.mockResolvedValue({ revision: 5 });
});
afterEach(cleanup);

it('edits the enterprise rule and reports the constrained resource and operations', async () => {
  render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('button', { name: '知识库检索' }));
  await choose('允许保留企业资源授权', '禁止');
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '保存策略' }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith('/api/v1/capability-permission-policies', {
      ...data.policies[0],
      tenantId: 'enterprise',
      allowPersistent: false
    })
  );
  expect(await screen.findByText('企业策略已保存')).toBeTruthy();
  expect(screen.getByText('星河科技提供的知识库')).toBeTruthy();
  expect(screen.getByText('允许保留企业资源授权').parentElement?.textContent).toContain('禁止');
  expect(screen.getByText('后续使用按新策略检查；此回执不表示已有运行已经停止。')).toBeTruthy();
});

it('cancels edits without changing the displayed policy', async () => {
  render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('button', { name: '知识库检索' }));
  await choose('允许使用这项企业能力', '禁止');
  expect(
    (screen.getByRole('combobox', { name: '允许成员委托执行' }) as HTMLInputElement).disabled
  ).toBe(true);
  expect(screen.getAllByText('不适用').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '保存策略' })).toBeNull());
  expect(command).not.toHaveBeenCalled();
  expect(screen.getByText('允许成员授权')).toBeTruthy();
});

it('discards the previous enterprise editor when its resource scope changes', async () => {
  const view = render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('button', { name: '知识库检索' }));
  scope.id = 'another';
  get.mockResolvedValue({ tenantId: 'another', capabilities: [], policies: [] });
  view.rerender(<CapabilityPolicyPage />);
  await waitFor(() => expect(screen.queryByRole('button', { name: '保存策略' })).toBeNull());
  expect(command).not.toHaveBeenCalled();
});

it('keeps the draft after a conflict until the latest rule is reread', async () => {
  command.mockRejectedValueOnce({ status: 409 });
  get.mockResolvedValueOnce(data).mockResolvedValueOnce({
    ...data,
    policies: [{ ...data.policies[0], allowUse: false, revision: 6 }]
  });
  render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('button', { name: '知识库检索' }));
  await choose('允许保留企业资源授权', '禁止');
  fireEvent.click(screen.getByRole('button', { name: '保存策略' }));
  expect(await screen.findByText('最新规则')).toBeTruthy();
  expect(screen.getByText('当前编辑')).toBeTruthy();
  const reload = await screen.findByRole('button', { name: '重新读取' });
  expect(screen.queryByRole('button', { name: '保存策略' })).toBeNull();
  expect(screen.getByText('策略已被他人修改。当前草稿保留，请重新读取后核对。')).toBeTruthy();
  get.mockResolvedValue({
    ...data,
    policies: [{ ...data.policies[0], allowUse: false, revision: 7 }]
  });
  fireEvent.click(reload);
  await waitFor(() => expect(screen.getByRole('button', { name: '保存策略' })).toBeTruthy());
  expect(screen.getByText('已读取的规则')).toBeTruthy();
  expect(screen.getAllByText('禁止').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: '保存策略' }));
  await waitFor(() =>
    expect(command).toHaveBeenLastCalledWith(
      '/api/v1/capability-permission-policies',
      expect.objectContaining({ revision: 7, allowPersistent: false, allowUse: true })
    )
  );
});

it('shows the effect of forbidding enterprise use before saving', async () => {
  render(<CapabilityPolicyPage />);
  fireEvent.click(await screen.findByRole('button', { name: '知识库检索' }));
  await choose('允许使用这项企业能力', '禁止');
  expect(screen.getByText('保存后的影响')).toBeTruthy();
  expect(
    screen.getByText('后续使用本企业知识库检索能力时将被新策略限制。个人资源和个人授权保留。')
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存策略' }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      '/api/v1/capability-permission-policies',
      expect.objectContaining({
        allowUse: false,
        allowDelegation: false,
        allowPersistent: false,
        requireConfirmation: false
      })
    )
  );
  expect(screen.getByText('允许使用').parentElement?.textContent).toContain('禁止');
  expect(screen.queryByText('允许成员委托执行')).toBeNull();
});

it('keeps an unavailable capability from being enabled by the policy', async () => {
  get.mockResolvedValue({
    ...data,
    capabilities: [
      {
        ...knowledge,
        id: 'workspace.files.read',
        title: '读取项目文件',
        domain: '项目',
        registered: false
      }
    ],
    policies: [{ ...data.policies[0], capability: 'workspace.files.read', allowUse: false }]
  });
  render(<CapabilityPolicyPage />);
  expect(await screen.findByText('尚未启用')).toBeTruthy();
  expect(screen.getByText('禁止使用')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '读取项目文件' }));
  expect(screen.getByText('能力尚未启用')).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: '允许成员委托执行' })).toBeNull();
  await choose('允许使用这项企业能力', '允许');
  expect((screen.getByRole('button', { name: '保存策略' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(command).not.toHaveBeenCalled();
});

it('does not present a default allow rule when the policy cannot be read', async () => {
  get.mockRejectedValue(new Error('offline'));
  render(<CapabilityPolicyPage />);
  expect(await screen.findByText('无法读取企业授权策略。')).toBeTruthy();
  expect(screen.queryByText('允许成员授权')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存策略' })).toBeNull();
});
