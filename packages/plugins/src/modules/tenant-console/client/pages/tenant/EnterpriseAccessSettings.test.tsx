import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PendingResourceRequest } from '@keeco/contracts';
import { apiGet, apiCommand, ApiError } from '@keeco/shared/api';
import { App } from '@keeco/components/basic';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import EnterpriseAccessSettings from './EnterpriseAccessSettings';

const mock = vi.hoisted(() => ({
  create: vi.fn(),
  remove: vi.fn(),
  failed: false,
  modelOnly: false
}));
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
    useTeams: () => result([{ id: 'research', name: '研究组', status: 'active' }]),
    useCreateGrant: () => ({ isPending: false, mutateAsync: mock.create }),
    useDeleteGrant: () => ({ isPending: false, mutateAsync: mock.remove })
  };
});
vi.mock('@keeco/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api')>()),
  apiGet: vi.fn(),
  apiCommand: vi.fn(),
  useActiveTenantScope: () => 'enterprise'
}));
vi.mock('@keeco/shared/auth', () => ({
  useCan: (permission: string) => !mock.modelOnly || permission === 'model.grant'
}));
const endpoint = '/api/v1/enterprise-resource-grants';
const application: PendingResourceRequest = {
  id: 'request',
  kind: 'Plugin',
  resourceId: 'plugin',
  name: '文档处理',
  applicant: '张三 · member@example.test',
  subjectId: 'member',
  reason: '整理项目报告',
  createdAt: '2026-12-17T03:14:00Z'
};
let requests: PendingResourceRequest[];
const directory = {
  tenantId: 'enterprise',
  resources: [
    { kind: 'Agent', id: 'shared', name: '销售助手', description: '帮销售团队整理客户跟进记录' },
    { kind: 'Skill', id: 'shared', name: '周报汇总' },
    { kind: 'Plugin', id: 'plugin', name: '文档处理' },
    { kind: 'Mcp', id: 'mcp', name: '数据检索', binding: 'v2' },
    { kind: 'Workflow', id: 'workflow', name: '合同审批' }
  ],
  grants: [
    {
      id: 'agent-grant',
      kind: 'Agent',
      resourceId: 'shared',
      scope: 'tenant',
      subjectId: 'enterprise'
    }
  ]
};
beforeEach(() => {
  mock.create.mockReset();
  mock.remove.mockReset();
  mock.failed = false;
  mock.modelOnly = false;
  requests = [];
  vi.mocked(apiGet)
    .mockReset()
    .mockImplementation(async (path) =>
      path === endpoint + '/requests' ? { items: requests } : directory
    );
  vi.mocked(apiCommand).mockReset().mockResolvedValue({ ok: true });
});
function mount(search = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <App>
        <MemoryRouter initialEntries={['/console/resource-grants?tid=enterprise' + search]}>
          <EnterpriseAccessSettings />
        </MemoryRouter>
      </App>
    </QueryClientProvider>
  );
  return client;
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });

it('separates permissions by kind for resources sharing an ID and restores filters on return', async () => {
  mount();
  expect(await screen.findByText('销售助手')).toBeTruthy();
  expect(screen.getAllByText('管理授权')).toHaveLength(6);
  expect(button(/销售助手.*全体有效成员/)).toBeTruthy();
  expect(button(/周报汇总.*未授权/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('搜索资源'), { target: { value: '周报' } });
  expect(screen.queryByText('销售助手')).toBeNull();
  fireEvent.click(button(/周报汇总.*管理授权/));
  expect(screen.getByText('暂未授权')).toBeTruthy();
  fireEvent.click(button('返回资源授权'));
  expect(screen.queryByText('销售助手')).toBeNull();
  expect(button(/周报汇总.*管理授权/)).toBeTruthy();
});

it('keeps the resource description on its grant detail, as the resource list does', async () => {
  mount();
  expect(await screen.findByText('销售助手')).toBeTruthy();
  // The resource list shows the resource description under its name; opening
  // that resource's grant page must not drop it.
  fireEvent.click(button(/销售助手.*管理授权/));
  expect(await screen.findByText('帮销售团队整理客户跟进记录')).toBeTruthy();
});

it('binds an assignment to the selected version and tenant', async () => {
  mount('&resourceKind=Mcp&resource=mcp');
  fireEvent.click(await screen.findByRole('button', { name: '添加授权' }));
  expect(button('确认授权').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByText('全体有效成员'));
  fireEvent.click(button('确认授权'));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      endpoint,
      {
        tenantId: 'enterprise',
        kind: 'Mcp',
        resourceId: 'mcp',
        binding: 'v2',
        scope: 'tenant',
        subjectId: 'enterprise'
      },
      { query: { tenantId: 'enterprise' } }
    )
  );
  expect(mock.create).not.toHaveBeenCalled();
});

it('confirms the specific grant before revoking and leaves unrelated grants untouched', async () => {
  mount('&resourceKind=Agent&resource=shared');
  fireEvent.click(await screen.findByRole('button', { name: /撤销 全体有效成员 的授权/ }));
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(button('确认撤销'));
  await waitFor(() =>
    expect(apiCommand).toHaveBeenCalledWith(
      endpoint + '/revoke',
      {
        tenantId: 'enterprise',
        id: 'agent-grant'
      },
      { query: { tenantId: 'enterprise' } }
    )
  );
  expect(mock.remove).not.toHaveBeenCalled();
});

it('keeps model assignments on the model grant API', async () => {
  mount('&kind=Model&resource=model');
  fireEvent.click(button('添加授权'));
  fireEvent.click(screen.getByText('指定团队'));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '授权对象' }));
  fireEvent.click(
    await screen.findByText('研究组', { selector: '.ant-select-item-option-content' })
  );
  fireEvent.click(button('确认授权'));
  await waitFor(() =>
    expect(mock.create).toHaveBeenCalledWith({
      modelCatalogId: 'model',
      scope: 'team',
      subjectId: 'research'
    })
  );
  expect(apiCommand).not.toHaveBeenCalled();
});
it('preserves a model grant on failure for retry', async () => {
  mock.remove
    .mockRejectedValueOnce(Error('企业服务暂不可用'))
    .mockResolvedValueOnce({ id: 'grant' });
  mount('&kind=Model&grant=grant');
  fireEvent.click(button(/撤销 .*张三.* 的授权/));
  expect(mock.remove).not.toHaveBeenCalled();
  fireEvent.click(button('确认撤销'));
  expect(await screen.findByText('企业服务暂不可用')).toBeTruthy();
  fireEvent.click(button(/确认撤销/));
  await waitFor(() => expect(mock.remove).toHaveBeenCalledTimes(2));
  expect(mock.remove).toHaveBeenLastCalledWith('grant');
});
it('blocks writes when the response belongs to another enterprise', async () => {
  vi.mocked(apiGet).mockResolvedValue({ ...directory, tenantId: 'other' });
  mount('&resourceKind=Agent&resource=shared');
  expect(await screen.findByText('资源授权读取失败')).toBeTruthy();
  expect(screen.queryByText('添加授权')).toBeNull();
});

it('closes the assignment dialog if the resource is replaced while editing', async () => {
  const client = mount('&resourceKind=Mcp&resource=mcp');
  fireEvent.click(await screen.findByRole('button', { name: '添加授权' }));
  fireEvent.click(screen.getByText('全体有效成员'));
  expect(button('确认授权').hasAttribute('disabled')).toBe(false);
  vi.mocked(apiGet).mockResolvedValue({
    ...directory,
    resources: [{ kind: 'Mcp', id: 'mcp', name: '新数据源', binding: 'v3' }]
  });
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByText('新数据源')).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('prevents reassigning an existing grant to all members', async () => {
  mount('&resourceKind=Agent&resource=shared');
  fireEvent.click(await screen.findByRole('button', { name: '添加授权' }));
  fireEvent.click(screen.getByRole('radio', { name: '全体有效成员' }));
  expect(screen.getByText('已存在相同授权，无需重复分配。')).toBeTruthy();
  expect(button('确认授权').hasAttribute('disabled')).toBe(true);
  fireEvent.click(button('取消'));
  expect(apiCommand).not.toHaveBeenCalled();
});

it('refreshes after a grant conflict instead of retrying against a replacement', async () => {
  vi.mocked(apiCommand).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  mount('&resourceKind=Mcp&resource=mcp');
  fireEvent.click(await screen.findByRole('button', { name: '添加授权' }));
  fireEvent.click(screen.getByText('全体有效成员'));
  fireEvent.click(button('确认授权'));
  expect(await screen.findByText('资源或授权已变化，请核对最新信息后重试。')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(apiGet).toHaveBeenCalledTimes(2);
  expect(apiCommand).toHaveBeenCalledTimes(1);
});

it('does not read other resource directories with only model management permission', () => {
  mock.modelOnly = true;
  mount();
  expect(button(/企业模型.*管理授权/)).toBeTruthy();
  expect(screen.getAllByText('管理授权')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /待审批申请/ })).toBeNull();
  expect(apiGet).not.toHaveBeenCalled();
});

it('requires capability policy management even when opening a specific request link', () => {
  mock.modelOnly = true;
  mount('&requests=pending&requestId=request');
  expect(screen.getByText('需要资源授权管理权限')).toBeTruthy();
  expect(apiGet).not.toHaveBeenCalled();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('opens pending applications, confirms an applicant-only grant and refreshes both lists', async () => {
  requests = [application];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /待审批申请（1）/ }));
  expect(apiGet).toHaveBeenCalledWith(endpoint + '/requests', {
    query: { tenantId: 'enterprise' },
    signal: expect.any(AbortSignal)
  });
  fireEvent.click(await screen.findByRole('button', { name: /文档处理.*张三.*查看申请/ }));
  expect(screen.getByText(application.reason)).toBeTruthy();
  expect(screen.getByText('申请时间')).toBeTruthy();
  expect(screen.getByText(/仅向申请人授权/)).toBeTruthy();
  expect(screen.getByText(application.resourceId)).toBeTruthy();
  fireEvent.click(button('通过申请'));
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(button('取消'));
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.click(button('通过申请'));
  vi.mocked(apiGet).mockClear();
  requests = [];
  fireEvent.click(button('确认通过'));
  expect(await screen.findByText('暂无待审批申请')).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledTimes(1);
  expect(apiCommand).toHaveBeenCalledWith(
    endpoint + '/requests/decide',
    { tenantId: 'enterprise', id: 'request', decision: 'approve' },
    { query: { tenantId: 'enterprise' } }
  );
  expect(apiGet).toHaveBeenCalledWith(
    endpoint,
    expect.objectContaining({ query: { tenantId: 'enterprise' } })
  );
  expect(apiGet).toHaveBeenCalledWith(endpoint + '/requests', expect.anything());
});

it('opens only the linked applicant, requires a rejection reason and retains it for retry', async () => {
  requests = [{ ...application, id: 'other', subjectId: 'other', applicant: '李四' }, application];
  vi.mocked(apiCommand).mockRejectedValueOnce(new Error('网络错误'));
  mount('&requests=pending&requestId=request');
  expect(await screen.findByText(application.applicant)).toBeTruthy();
  expect(screen.queryByText('李四')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(button('拒绝申请'));
  const reason = screen.getByRole('textbox', { name: '拒绝原因' });
  expect(reason.getAttribute('maxlength')).toBe('500');
  fireEvent.change(reason, { target: { value: '   ' } });
  expect(button('确认拒绝').hasAttribute('disabled')).toBe(true);
  expect(apiCommand).not.toHaveBeenCalled();
  fireEvent.change(reason, { target: { value: '  请补充项目名称  ' } });
  fireEvent.click(button('确认拒绝'));
  expect(await screen.findByText('网络错误')).toBeTruthy();
  expect(screen.getByDisplayValue(/请补充项目名称/)).toBeTruthy();
  requests = [];
  fireEvent.click(button('确认拒绝'));
  expect(await screen.findByText('暂无待审批申请')).toBeTruthy();
  expect(apiCommand).toHaveBeenCalledTimes(2);
  expect(apiCommand).toHaveBeenLastCalledWith(
    endpoint + '/requests/decide',
    {
      tenantId: 'enterprise',
      id: 'request',
      decision: 'reject',
      reason: '请补充项目名称'
    },
    { query: { tenantId: 'enterprise' } }
  );
});

it('recovers after a failed request list read and refreshes without reloading the page', async () => {
  vi.mocked(apiGet).mockRejectedValueOnce(new Error('网络错误'));
  mount('&requests=pending');
  fireEvent.click(await screen.findByRole('button', { name: '重新读取' }));
  expect(await screen.findByText('暂无待审批申请')).toBeTruthy();
  requests = [application];
  fireEvent.click(button('刷新'));
  expect(await screen.findByText(application.applicant)).toBeTruthy();
  expect(apiCommand).not.toHaveBeenCalled();
});

it('does not select a different pending application after a concurrent review', async () => {
  requests = [application];
  vi.mocked(apiCommand).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  mount('&requestId=request');
  fireEvent.click(await screen.findByRole('button', { name: '通过申请' }));
  requests = [{ ...application, id: 'other' }];
  fireEvent.click(button('确认通过'));
  expect(await screen.findByText('申请已处理或不存在')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '通过申请' })).toBeNull();
  expect(apiCommand).toHaveBeenCalledTimes(1);
});

it('blocks new grants when subjects cannot be loaded', () => {
  mock.failed = true;
  mount('&resourceKind=Agent&resource=shared');
  expect(screen.getByText('资源授权读取失败')).toBeTruthy();
  expect(screen.queryByText('添加授权')).toBeNull();
});
