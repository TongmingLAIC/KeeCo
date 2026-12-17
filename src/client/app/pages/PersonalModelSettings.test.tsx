import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { selfMaasProvidersApi } from '@keeco/shared/api';
import * as gateway from '@keeco/shared/api/client';
import { PersonalModelSettings } from './PersonalModelSettings';
const state = vi.hoisted(() => ({
  providers: {} as Record<string, unknown>,
  available: {} as Record<string, unknown>,
  usage: {} as Record<string, unknown>,
  models: {} as Record<string, unknown>,
  defaults: {} as Record<string, unknown>,
  update: vi.fn(),
  remove: vi.fn(),
  createModel: vi.fn(),
  updateModel: vi.fn(),
  check: vi.fn(),
  retry: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'account-owner' } })
}));
vi.mock('@keeco/shared/hooks', () => ({
  useSelfModels: () => state.available,
  useSelfUsage: () => state.usage,
  useSelfMaasProviders: () => state.providers,
  useSelfMaasModels: () => state.models,
  useUpdateSelfMaasProvider: () => ({ mutateAsync: state.update, reset: vi.fn() }),
  useDeleteSelfMaasProvider: () => ({ mutateAsync: state.remove, isPending: false }),
  useDeleteSelfMaasModel: () => ({ mutateAsync: vi.fn() }),
  useCreateSelfMaasModel: () => ({ mutateAsync: state.createModel, isPending: false }),
  useUpdateSelfMaasModel: () => ({ mutateAsync: state.updateModel, isPending: false })
}));
vi.mock('../onboarding/modelReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/modelReadiness')>()),
  checkModelReadiness: state.check
}));
vi.mock('../../shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => state.defaults
}));
const service = {
  id: 'private-provider-id',
  name: '我的服务',
  baseUrl: 'https://models.example/v1',
  status: 'active',
  credentialStatus: 'ok'
};
const mount = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <App>
        <PersonalModelSettings />
      </App>
    </QueryClientProvider>
  );
beforeEach(() => {
  state.usage = { isSuccess: false };
  state.available = { data: [], providers: [], isPending: false, refetch: state.retry };
  state.providers = { data: [], isPending: false, refetch: state.retry };
  state.models = { data: [], isPending: false, refetch: state.retry };
  state.defaults = {
    data: { defaultModelId: 'unresolved-platform-default', available: false, displayName: null },
    refetch: state.retry
  };
  state.update.mockReset();
  state.update.mockResolvedValue(service);
  state.remove.mockReset();
  state.remove.mockResolvedValue({ id: service.id });
  state.createModel.mockReset();
  state.createModel.mockResolvedValue({ id: 'created-model' });
  state.updateModel.mockReset();
  state.updateModel.mockResolvedValue({});
  state.check.mockReset();
  state.retry.mockReset();
  vi.spyOn(selfMaasProvidersApi, 'discoverModels').mockResolvedValue({
    data: [{ id: 'model-a' }]
  });
});
it('offers one connection entry without disabled selectors, duplicate empty cards or a setup form', () => {
  const { container } = mount();
  for (const name of ['账号授权', '企业提供', '自行连接'])
    expect(screen.getByRole('heading', { name })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: '连接服务' })).toHaveLength(1);
  expect(container.querySelectorAll('input,select,textarea').length).toBe(0);
  expect(screen.queryByText('已连接的服务')).toBeNull();
  expect(container.textContent).not.toContain('unresolved-platform-default');
});

it('reads authorized extension schemas before sending an explicitly requested operation', async () => {
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'extension-id',
      providerId: service.id,
      displayName: 'Score',
      nativeProtocols: ['model.extension'],
      status: 'enabled',
      upstreamModelId: 'score-v1'
    }
  ];
  const command = vi
    .spyOn(gateway, 'apiCommand')
    .mockResolvedValueOnce({
      operations: { 'model.score': '1.2.0' },
      operationSchemas: {
        'model.score': {
          description: '给文本评分',
          input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          output: { type: 'object' }
        }
      }
    })
    .mockResolvedValueOnce({ score: 5 });
  onTestFinished(() => command.mockRestore());
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '查看操作' }));
  await screen.findByText('给文本评分');
  expect(command).toHaveBeenCalledWith(
    '/api/self/v1/gateway/operations',
    { model: 'extension-id', describe: true },
    expect.any(Object)
  );
  const invoke = screen.getByRole('button', { name: '执行操作' });
  fireEvent.click(invoke);
  await screen.findByText(/输入与操作要求不符/);
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText('输入参数（JSON）'), {
    target: { value: '{"text":"test"}' }
  });
  fireEvent.click(invoke);
  await screen.findByText(/"score": 5/);
  expect(command).toHaveBeenLastCalledWith('/api/self/v1/gateway/operations', {
    model: 'extension-id',
    operation: 'model.score',
    version: '1.2.0',
    input: { text: 'test' }
  });
});
it('keeps provider details scoped to the chosen service and saves a name without replacing its secret', async () => {
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'private-model-id',
      providerId: service.id,
      displayName: 'Qwen',
      upstreamModelId: 'private-call-alias',
      status: 'enabled'
    }
  ];
  const { container } = mount();
  expect(screen.queryByText('Qwen')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  expect(screen.getByText('Qwen')).toBeTruthy();
  expect(container.textContent).not.toContain('private-model-id');
  expect(container.textContent).not.toContain('private-provider-id');
  expect(container.textContent).not.toContain('private-call-alias');
  fireEvent.click(screen.getByRole('button', { name: '编辑连接' }));
  const alias = screen.getByLabelText('供应商别称') as HTMLInputElement;
  expect(alias.value).toBe('');
  expect(alias.placeholder).toBe(service.name);
  fireEvent.change(screen.getByLabelText('服务名称'), { target: { value: '旅行使用' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      id: service.id,
      body: { name: '旅行使用', baseUrl: service.baseUrl, status: 'active' }
    })
  );
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑连接' })).toBeNull());
  expect(screen.getByRole('heading', { name: '我的服务' })).toBeTruthy();
});
it.each([
  ['retains an untouched alias', undefined, {}],
  ['clears the saved alias', '', { alias: '旅行使用' }],
  ['saves an explicit alias', '出差专用', { alias: '出差专用' }]
] as const)('%s when editing a provider', async (_title, input, aliasPatch) => {
  state.providers.data = [{ ...service, alias: '备用连接' }];
  mount();
  fireEvent.click(screen.getByRole('button', { name: /备用连接/ }));
  fireEvent.click(screen.getByRole('button', { name: '编辑连接' }));
  fireEvent.change(screen.getByLabelText('服务名称'), { target: { value: '旅行使用' } });
  if (input !== undefined)
    fireEvent.change(screen.getByLabelText('供应商别称'), { target: { value: input } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(state.update).toHaveBeenCalledWith({
      id: service.id,
      body: { name: '旅行使用', baseUrl: service.baseUrl, status: 'active', ...aliasPatch }
    })
  );
});
it('keeps edits and the error visible after a failed save', async () => {
  state.providers.data = [service];
  state.update.mockRejectedValue(new Error('offline'));
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  fireEvent.click(screen.getByRole('button', { name: '编辑连接' }));
  fireEvent.change(screen.getByLabelText('服务名称'), { target: { value: '尚未保存的名称' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('保存失败，请检查连接信息后重试');
  expect((screen.getByLabelText('服务名称') as HTMLInputElement).value).toBe('尚未保存的名称');
  expect(screen.getByRole('dialog', { name: '编辑连接' })).toBeTruthy();
});
it('distinguishes a failed service read from an empty account and offers retry', () => {
  state.providers = { isError: true, refetch: state.retry };
  mount();
  expect(screen.getByText('模型服务读取失败')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '连接你的模型服务' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.retry).toHaveBeenCalledTimes(1);
});

it('shows granted and enterprise models independently of personally connected services', () => {
  state.available.data = [
    {
      id: 'granted-id',
      modelId: 'granted',
      displayName: '授权模型',
      providerName: '账号服务',
      modelAccessSource: 'account-authorized'
    },
    {
      id: 'company-id',
      modelId: 'connected/company/model',
      displayName: '企业模型',
      providerName: '企业服务',
      modelAccessSource: 'enterprise'
    }
  ];
  state.defaults.data = {
    available: true,
    displayName: '授权模型',
    modelAccessSource: 'account-authorized'
  };
  mount();
  expect(
    within(screen.getByRole('region', { name: '账号授权' })).getByRole('button', {
      name: /授权模型/
    })
  ).toBeTruthy();
  expect(
    within(screen.getByRole('region', { name: '企业提供' })).getByRole('button', {
      name: /企业模型/
    })
  ).toBeTruthy();
  expect(screen.getByText('尚未连接服务')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型或服务' }), {
    target: { value: '企业服务' }
  });
  expect(screen.queryByRole('button', { name: /授权模型/ })).toBeNull();
  expect(screen.getByRole('button', { name: /企业模型/ })).toBeTruthy();
});
it('retains known default and granted models when personal services fail to load', () => {
  state.providers = { isError: true, refetch: state.retry };
  state.available.data = [
    { modelId: 'legacy', displayName: '已有模型', providerName: '已授权来源' }
  ];
  state.defaults.data = {
    available: true,
    displayName: '当前默认',
    modelAccessSource: 'enterprise'
  };
  mount();
  expect(screen.getByText('当前默认')).toBeTruthy();
  expect(screen.getByText('模型服务读取失败')).toBeTruthy();
  expect(
    within(screen.getByRole('region', { name: '来源未确认' })).getByRole('button', {
      name: /已有模型/
    })
  ).toBeTruthy();
});

it('keeps the default model view focused on choosing a model', () => {
  state.providers.data = [service];
  render(
    <App>
      <PersonalModelSettings view="default" />
    </App>
  );
  expect(screen.getByText('会话默认模型')).toBeTruthy();
  expect(screen.getByRole('button', { name: '更换' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '连接服务' })).toBeNull();
  expect(screen.queryByText('我的服务')).toBeNull();
});

it('shows an available default without an alert and one retry if its refresh fails', () => {
  state.defaults.data = {
    available: true,
    displayName: '当前默认',
    modelAccessSource: 'enterprise'
  };
  const view = mount();
  expect(screen.getByText('当前默认')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  view.unmount();
  state.defaults.isError = true;
  mount();
  expect(screen.getByText('默认模型读取失败')).toBeTruthy();
  expect(screen.queryByText('当前默认')).toBeNull();
  expect(screen.queryByText('读取失败')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.retry).toHaveBeenCalledOnce();
});

it('opens a connected service in the connection panel and keeps the service list', async () => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  );
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'private-model-id',
      providerId: service.id,
      displayName: 'Qwen',
      upstreamModelId: 'qwen-plus',
      status: 'enabled',
      nativeProtocols: ['openai.chat']
    },
    {
      id: 'extension-id',
      providerId: service.id,
      displayName: 'Score',
      upstreamModelId: 'score-id',
      status: 'enabled',
      nativeProtocols: ['model.extension']
    }
  ];
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <App>
          <PersonalModelSettings view="services" sharedSearch="" />
        </App>
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  expect(screen.queryByRole('button', { name: '全部服务' })).toBeNull();
  expect(screen.queryByRole('button', { name: '编辑连接' })).toBeNull();
  expect(screen.getByRole('button', { name: /我的服务/ })).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe(service.baseUrl);
  expect(screen.getByRole('switch', { name: '启用 qwen-plus' }).getAttribute('aria-checked')).toBe(
    'true'
  );
  expect(screen.getByRole('button', { name: '查看操作' })).toBeTruthy();
  expect(screen.queryByRole('switch', { name: '启用 score-id' })).toBeNull();
  const deleteService = screen.getByRole('button', { name: '删除服务' }) as HTMLButtonElement;
  await waitFor(() => expect(deleteService.disabled).toBe(false));
  fireEvent.click(deleteService);
  expect(state.remove).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: '删除服务' })).toBeTruthy();
  expect(screen.getByText(/删除“我的服务”及其 2 个模型后/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除服务' })).toBeNull());
  expect(state.remove).not.toHaveBeenCalled();
});

it('adds a speech model from the services view of a connected provider', async () => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  );
  state.providers.data = [service];
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <App>
          <PersonalModelSettings view="services" sharedSearch="" />
        </App>
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  const addModel = screen.getByRole('button', { name: '添加模型' }) as HTMLButtonElement;
  await waitFor(() => expect(addModel.disabled).toBe(false));
  fireEvent.click(addModel);
  expect(await screen.findByRole('dialog', { name: '添加模型' })).toBeTruthy();
  const type = screen.getByRole('combobox', { name: '类型' });
  fireEvent.mouseDown(type);
  fireEvent.change(type, { target: { value: '语音合成' } });
  fireEvent.click(await screen.findByText('语音合成'));
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'tts-1' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(state.createModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: service.id,
        upstreamModelId: 'tts-1',
        protocol: 'openai.audio.speech'
      })
    )
  );
});

it('keeps the model services view and its search scoped to personal connections', () => {
  state.providers.data = [service];
  state.available.data = [
    {
      modelId: 'enterprise-model',
      displayName: 'Example Model',
      modelAccessSource: 'enterprise',
      providerName: 'Example'
    }
  ];
  render(
    <App>
      <PersonalModelSettings view="services" />
    </App>
  );
  expect(screen.queryByText('会话默认模型')).toBeNull();
  expect(screen.queryByText('账号授权')).toBeNull();
  expect(screen.queryByText('企业提供')).toBeNull();
  expect(screen.getByRole('button', { name: /我的服务/ })).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型或服务' }), {
    target: { value: 'Example Model' }
  });
  expect(screen.queryByRole('button', { name: /Example Model/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /我的服务/ })).toBeNull();
});

it('attributes metered calls to their exact connection and model, keeping unpriced usage visible', () => {
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'speech-a',
      providerId: service.id,
      displayName: '转写 A',
      modelTypes: ['audio'],
      nativeProtocols: ['openai.audio.transcriptions'],
      status: 'enabled'
    }
  ];
  const metrics = { requestCount: 3, totalTokens: 180, pricingStatus: 'unpriced', costCents: 0 };
  state.usage = {
    isSuccess: true,
    data: {
      byProvider: [{ ...metrics, id: service.id }],
      byModel: [
        { ...metrics, id: 'speech-a', requestCount: 2 },
        { ...metrics, id: 'other', requestCount: 99 }
      ]
    }
  };
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  expect(screen.getByText(/3 次调用.*180 tokens.*未计价/)).toBeTruthy();
  expect(screen.getByText(/2 次调用.*180 tokens.*未计价/)).toBeTruthy();
  expect(screen.queryByText(/99 次调用/)).toBeNull();
  expect(screen.queryByRole('button', { name: '选择使用' })).toBeNull();
  expect(screen.getByRole('button', { name: '语音转写' })).toBeTruthy();
});

it('adds a switched-on directory model without calling it or changing the default', async () => {
  state.providers.data = [service];
  state.createModel.mockImplementation(async () => {
    state.models.data = [
      {
        id: 'created-model',
        providerId: service.id,
        displayName: 'Model A',
        upstreamModelId: 'model-a',
        modelTypes: ['text'],
        nativeProtocols: ['openai.chat'],
        status: 'enabled'
      }
    ];
    return { id: 'created-model' };
  });
  state.check.mockResolvedValue({
    defaultModelId: '',
    effectiveModelId: 'created-model',
    displayName: 'Model A',
    available: true,
    status: 'available'
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  fireEvent.click(await screen.findByRole('switch', { name: 'model-a' }));
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(state.createModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: service.id,
        upstreamModelId: 'model-a',
        protocol: 'openai.chat'
      })
    )
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  // Adding stores the model switched on; nothing calls it or changes the default.
  expect(state.check).not.toHaveBeenCalled();
  expect(screen.getByRole('switch', { name: 'Model A' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '测试' }));
  await screen.findByText('可用');
});

it('switches a model off and on from its row, keeping it on when the write fails', async () => {
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'private-model-id',
      providerId: service.id,
      displayName: 'Qwen',
      upstreamModelId: 'private-call-alias',
      modelTypes: ['text'],
      nativeProtocols: ['openai.chat'],
      status: 'enabled'
    }
  ];
  state.updateModel.mockRejectedValueOnce(new Error('offline'));
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  const toggle = screen.getByRole('switch', { name: 'Qwen' });
  fireEvent.click(toggle);
  await screen.findByText('停用失败，请重试');
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(state.updateModel).toHaveBeenCalledWith({
      id: 'private-model-id',
      body: { status: 'disabled' }
    })
  );
});

it('edits a model from its row and saves only what changed', async () => {
  state.providers.data = [service];
  state.models.data = [
    {
      id: 'private-model-id',
      providerId: service.id,
      displayName: 'Qwen',
      upstreamModelId: 'private-call-alias',
      modelTypes: ['text'],
      nativeProtocols: ['openai.chat'],
      status: 'enabled'
    }
  ];
  mount();
  fireEvent.click(screen.getByRole('button', { name: /我的服务/ }));
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  fireEvent.change(await screen.findByLabelText('上下文窗口'), { target: { value: '128000' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(state.updateModel).toHaveBeenCalledWith({
      id: 'private-model-id',
      body: { contextLength: 128000 }
    })
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
