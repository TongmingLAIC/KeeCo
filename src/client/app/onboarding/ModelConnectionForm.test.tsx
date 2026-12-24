import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  selfMaasProvidersApi,
  selfMaasCatalogApi,
  type SelfMaasCatalogView,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import { ApiError } from '@keeco/shared/api/errors';
import { arkModelConnectionApi } from '@keeco/plugins/volcengine-ark/client';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import { ModelSetupWizard } from './ModelConnectionForm';
import { checkModelReadiness, type ModelReadiness } from './modelReadiness';
import {
  changedConnectionEndpoint,
  ProviderDirectory
} from '@keeco/components/advanced/ProviderConnectionFields';

vi.mock('./modelReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modelReadiness')>()),
  checkModelReadiness: vi.fn()
}));

// UI and provider-directory metadata only; no model inference is replaced or exercised.
const provider = {
  id: 'saved-provider',
  name: 'Service',
  baseUrl: 'https://example.test/v1',
  credentialStatus: 'ok',
  hasCredential: true,
  status: 'active'
} as SelfMaasProviderView;
beforeEach(() => {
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
  vi.spyOn(selfMaasProvidersApi, 'list').mockResolvedValue({ data: [] });
  vi.spyOn(selfMaasProvidersApi, 'create').mockImplementation(async (body) => ({
    ...provider,
    name: body.name,
    baseUrl: body.baseUrl
  }));
  vi.spyOn(selfMaasProvidersApi, 'update').mockResolvedValue(provider);
  vi.spyOn(selfMaasProvidersApi, 'discoverModels').mockResolvedValue({
    data: [{ id: 'model-a', displayName: 'Friendly' }, { id: 'model-b' }]
  });
  vi.spyOn(selfMaasCatalogApi, 'create');
  vi.spyOn(arkModelConnectionApi, 'available').mockResolvedValue({ data: { available: false } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(initialChoice: string | undefined = undefined) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          fixedChoice={initialChoice}
          embedded
          storageKey="discovery-ui"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
function chooseProvider(label: string) {
  const change = screen.queryByRole('button', { name: '更换供应商' });
  if (change) fireEvent.click(change);
  fireEvent.click(screen.getByRole('button', { name: label }));
}
function fillConnection() {
  fireEvent.change(screen.getByLabelText('API 地址'), { target: { value: provider.baseUrl } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
}
const load = () => fireEvent.click(screen.getByRole('button', { name: '加载模型' }));
const discoveryHint =
  'model discovery failed: endpoint_missing (404). Check the base URL does not include extra path segments such as /chat/completions.';

it('keeps the full directory and custom setup reachable beside the desktop welcome shortcuts', () => {
  const onChange = vi.fn();
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDirectory welcome onOpenSettings={onOpenSettings} onChange={onChange} />
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '模型供应商' }));
  expect(directory.getAllByRole('button')).toHaveLength(9);
  fireEvent.click(directory.getByRole('button', { name: '更多供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('directory');
  fireEvent.click(directory.getByRole('button', { name: '自定义供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('custom');
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps the full directory and custom setup reachable beside the desktop welcome shortcuts', () => {
  const onChange = vi.fn();
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDirectory welcome onOpenSettings={onOpenSettings} onChange={onChange} />
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '模型供应商' }));
  expect(directory.getAllByRole('button')).toHaveLength(9);
  fireEvent.click(directory.getByRole('button', { name: '更多供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('directory');
  fireEvent.click(directory.getByRole('button', { name: '自定义供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('custom');
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps the full directory and custom setup reachable beside the desktop welcome shortcuts', () => {
  const onChange = vi.fn();
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDirectory welcome onOpenSettings={onOpenSettings} onChange={onChange} />
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '模型供应商' }));
  expect(directory.getAllByRole('button')).toHaveLength(9);
  fireEvent.click(directory.getByRole('button', { name: '更多供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('directory');
  fireEvent.click(directory.getByRole('button', { name: '自定义供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('custom');
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps the full directory and custom setup reachable beside the desktop welcome shortcuts', () => {
  const onChange = vi.fn();
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDirectory welcome onOpenSettings={onOpenSettings} onChange={onChange} />
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '模型供应商' }));
  expect(directory.getAllByRole('button')).toHaveLength(9);
  fireEvent.click(directory.getByRole('button', { name: '更多供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('directory');
  fireEvent.click(directory.getByRole('button', { name: '自定义供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('custom');
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps the full directory and custom setup reachable beside the desktop welcome shortcuts', () => {
  const onChange = vi.fn();
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDirectory welcome onOpenSettings={onOpenSettings} onChange={onChange} />
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '模型供应商' }));
  expect(directory.getAllByRole('button')).toHaveLength(9);
  fireEvent.click(directory.getByRole('button', { name: '更多供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('directory');
  fireEvent.click(directory.getByRole('button', { name: '自定义供应商' }));
  expect(onOpenSettings).toHaveBeenCalledWith('custom');
  expect(onChange).not.toHaveBeenCalled();
});

it('retries the saved connection list without blocking new connections', async () => {
  vi.mocked(selfMaasProvidersApi.list)
    .mockRejectedValueOnce(new ApiError(503, 'Unavailable'))
    .mockResolvedValueOnce({ data: [provider] });
  mount();
  const retry = await screen.findByRole('button', { name: '重试加载供应商' });
  expect(screen.getByRole('button', { name: '自定义供应商' })).toBeTruthy();
  fireEvent.click(retry);
  expect(await screen.findByLabelText('连接方式')).toBeTruthy();
  expect(selfMaasProvidersApi.list).toHaveBeenCalledTimes(2);
});

it('validates connection fields before saving or discovering', async () => {
  mount('custom');
  load();
  await screen.findByText('请填写 API 地址');
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
});

it('rejects a base URL that includes a concrete endpoint path', async () => {
  mount('custom');
  fireEvent.change(screen.getByLabelText('API 地址'), {
    target: { value: 'https://api.kimi.com/coding/v1/chat/completions' }
  });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
  load();
  await screen.findByText(
    '请填写基础地址（如 https://api.example.com/v1），不要包含 /chat/completions 等具体接口路径'
  );
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
});

it('rejects an endpoint path that only differs by a trailing slash', async () => {
  mount('custom');
  fireEvent.change(screen.getByLabelText('API 地址'), {
    target: { value: 'https://api.kimi.com/coding/v1/chat/completions/' }
  });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
  load();
  await screen.findByText(
    '请填写基础地址（如 https://api.example.com/v1），不要包含 /chat/completions 等具体接口路径'
  );
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
});

it('shows the Zhipu connection fields and validation in English', async () => {
  await i18n.changeLanguage('en-US');
  try {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Zhipu Coding Plan (China)' }));
    expect(screen.getByPlaceholderText('Paste your API key')).toBeTruthy();
    expect(await screen.findByLabelText('Max output tokens')).toBe(
      screen.getByPlaceholderText('e.g. 131072')
    );
    expect(screen.getByText('Enter this limit if your provider does not report it.')).toBeTruthy();
    cleanup();
    mount('custom');
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    expect(await screen.findByText('Enter the API URL.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('API URL'), {
      target: { value: 'https://api.kimi.com/coding/v1/chat/completions' }
    });
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    expect(
      await screen.findByText(
        'Enter a base URL such as https://api.example.com/v1, without an endpoint path like /chat/completions.'
      )
    ).toBeTruthy();
  } finally {
    cleanup();
    await i18n.changeLanguage('zh-CN');
  }
});

it('loads searchable choices without creating a model and clears them when the source changes', async () => {
  mount('custom');
  fillConnection();
  load();
  await screen.findByText('Friendly · model-a');
  expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledWith(provider.id, 'openai.chat');
  fireEvent.click(screen.getByText('Friendly · model-a'));
  const input = screen.getByLabelText('默认模型（选填）') as HTMLInputElement;
  expect(input.value).toBe('model-a');
  expect(selfMaasCatalogApi.create).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('API 地址'), {
    target: { value: 'https://other.test/v1' }
  });
  expect(input.value).toBe('');
  await screen.findByText('服务地址已变更，更换连接需要输入新密钥。');
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
  load();
  await waitFor(() =>
    expect(screen.getByLabelText('API Key').getAttribute('aria-invalid')).toBe('true')
  );
  expect(selfMaasProvidersApi.update).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'new-site-key' } });
  fireEvent.focus(input);
  fireEvent.mouseDown(input);
  expect(screen.queryByRole('option', { name: /model-a/ })).toBeNull();
  load();
  await waitFor(() =>
    expect(selfMaasProvidersApi.update).toHaveBeenCalledWith(
      provider.id,
      expect.objectContaining({ baseUrl: 'https://other.test/v1' })
    )
  );
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
});

it('keeps discovered models through a transient failure and clears them on access loss', async () => {
  mount('custom');
  fillConnection();
  load();
  fireEvent.click(await screen.findByText('Friendly · model-a'));
  const input = screen.getByLabelText('默认模型（选填）');
  for (const status of [503, 403]) {
    vi.mocked(selfMaasProvidersApi.discoverModels).mockRejectedValueOnce(
      new ApiError(status, 'Unavailable')
    );
    load();
    await waitFor(() =>
      expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledTimes(status === 503 ? 2 : 3)
    );
    await screen.findByRole('alert');
    fireEvent.focus(input);
    fireEvent.mouseDown(input);
    if (status === 503) {
      expect(await screen.findByRole('option', { name: /model-a/ })).toBeTruthy();
      fireEvent.keyDown(input, { key: 'Escape', keyCode: 27 });
    } else {
      expect((input as HTMLInputElement).value).toBe('model-a');
      fireEvent.change(input, { target: { value: '' } });
      await screen.findByRole('option', { name: '自动选择可用模型' });
      expect(screen.queryByRole('option', { name: /model-a/ })).toBeNull();
    }
  }
});

it('requires a new key when only the endpoint path changes on the same origin', async () => {
  mount('custom');
  fillConnection();
  load();
  await screen.findByText('Friendly · model-a');
  fireEvent.change(screen.getByLabelText('API 地址'), {
    target: { value: 'https://example.test/v2' }
  });
  expect(await screen.findByLabelText('API Key')).toBeTruthy();
  await screen.findByText('服务地址已变更，更换连接需要输入新密钥。');
  load();
  await waitFor(() =>
    expect(screen.getByLabelText('API Key').getAttribute('aria-invalid')).toBe('true')
  );
  expect(selfMaasProvidersApi.update).not.toHaveBeenCalled();
});

it('treats a changed query-string version as a different endpoint', () => {
  expect(
    changedConnectionEndpoint(
      'https://h.test/v1?api-version=2023-05-15',
      'https://h.test/v1?api-version=2025-01-01'
    )
  ).toBe(true);
  expect(changedConnectionEndpoint('https://h.test/v1/', 'https://h.test/v1')).toBe(false);
});

it('preserves manual input and the saved provider after discovery fails, then retries', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockRejectedValueOnce(new Error('unsupported'));
  mount('custom');
  fillConnection();
  const input = screen.getByLabelText('默认模型（选填）') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'manual-model' } });
  load();
  expect((await screen.findByRole('alert')).textContent).toContain('模型列表加载失败');
  expect(input.value).toBe('manual-model');
  expect(screen.getByRole('button', { name: '更换密钥' })).toBeTruthy();
  expect(screen.queryByDisplayValue('not-a-real-key')).toBeNull();
  load();
  await waitFor(() => expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
});

it('shows the gateway hint when loading models from an invalid base URL', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockRejectedValueOnce(
    new ApiError(502, discoveryHint, { code: 'modelhub_unavailable' })
  );
  mount('custom');
  fillConnection();
  fireEvent.change(screen.getByLabelText('API 地址'), {
    target: { value: 'https://example.test/v9' }
  });
  load();
  expect((await screen.findByRole('alert')).textContent).toContain(discoveryHint);
  expect(screen.getByLabelText<HTMLInputElement>('API 地址').value).toBe('https://example.test/v9');
});

it('uses the visible protocol choice for discovery and verification without losing the draft', async () => {
  mount('custom');
  fillConnection();
  expect(
    screen.getByRole('radio', { name: 'OpenAI Chat Completions', checked: true })
  ).toBeTruthy();
  const model = screen.getByLabelText('默认模型（选填）') as HTMLInputElement;
  fireEvent.change(model, { target: { value: 'model-a' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Anthropic Messages' }));
  expect(model.value).toBe('model-a');
  load();
  await screen.findByText('Friendly · model-a');
  expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledWith(
    provider.id,
    'anthropic.messages'
  );
  fireEvent.click(screen.getByText('Friendly · model-a'));
  vi.mocked(selfMaasCatalogApi.create).mockRejectedValueOnce(
    new ApiError(503, 'catalog unavailable')
  );
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: 'anthropic.messages', upstreamModelId: 'model-a' })
    )
  );
  await screen.findByText(/添加模型.*HTTP 503/);
  expect(checkModelReadiness).not.toHaveBeenCalled();
});

it('shows an empty directory distinctly and leaves manual entry available', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockResolvedValue({ data: [] });
  mount('custom');
  fillConnection();
  load();
  await screen.findByText('服务未返回模型列表，可手动输入模型名称。');
  const input = screen.getByLabelText('默认模型（选填）') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'custom-model' } });
  expect(input.value).toBe('custom-model');
});

it('does not duplicate an in-flight discovery or allow verification while loading', async () => {
  let finish!: (value: { data: [] }) => void;
  vi.mocked(selfMaasProvidersApi.discoverModels).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  mount('custom');
  fillConnection();
  load();
  await waitFor(() => expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledTimes(1));
  load();
  expect(
    (screen.getByRole('button', { name: '验证并开始使用' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
  expect(
    (screen.getByRole('radio', { name: 'Anthropic Messages' }) as HTMLInputElement).disabled
  ).toBe(true);
  await act(async () => finish({ data: [] }));
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '验证并开始使用' }) as HTMLButtonElement).disabled
    ).toBe(false)
  );
});

it('configures a Coding Plan key without requesting a URL, protocol or model name', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockRejectedValueOnce(new Error('no directory'));
  vi.mocked(selfMaasCatalogApi.create).mockRejectedValueOnce(new Error('stop before inference'));
  mount();
  expect(screen.queryByLabelText('API Key')).toBeNull();
  chooseProvider('智谱 Coding Plan（中国）');
  expect(screen.queryByRole('textbox', { name: 'API 地址' })).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'test-plan-key' } });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: provider.id,
        upstreamModelId: 'glm-5.3-flash',
        protocol: 'anthropic.messages'
      })
    )
  );
  expect(selfMaasProvidersApi.create).toHaveBeenCalledWith(
    expect.objectContaining({
      name: '智谱 Coding Plan（中国）',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1',
      apiKey: 'test-plan-key'
    })
  );
});

it('registers an Ark inference endpoint ID through the guided setup', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValueOnce({
    id: 'catalog-ark'
  } as SelfMaasCatalogView);
  vi.mocked(checkModelReadiness).mockResolvedValueOnce({
    status: 'unavailable',
    failure: { code: 'modelhub_not_found', status: 404 }
  } as ModelReadiness);

  mount();
  chooseProvider('火山方舟通用 API（北京）');
  expect(screen.getByRole('button', { name: '加载模型' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('方舟 API Key'), { target: { value: 'test-ark-key' } });
  fireEvent.change(screen.getByLabelText('默认模型（选填）'), {
    target: { value: 'ep-fixture' }
  });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));

  await waitFor(() => expect(checkModelReadiness).toHaveBeenCalledWith('catalog-ark'));
  expect(selfMaasProvidersApi.create).toHaveBeenCalledWith(
    expect.objectContaining({
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'test-ark-key'
    })
  );
  expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
    expect.objectContaining({
      providerId: provider.id,
      upstreamModelId: 'ep-fixture',
      protocol: 'openai.chat'
    })
  );
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
});

it.each([
  ['volcengine-ark', '火山方舟通用 API（北京）', '/api/v3'],
  ['volcengine-coding-plan', '火山方舟 Coding Plan', '/api/coding/v3']
])('reuses the %s browser authorization to load models', async (presetId, name, path) => {
  const imported = {
    ...provider,
    name,
    baseUrl: `https://ark.cn-beijing.volces.com${path}`
  };
  const id = 'browser-authorization';
  vi.mocked(arkModelConnectionApi.available).mockResolvedValue({ data: { available: true } });
  vi.spyOn(arkModelConnectionApi, 'start').mockResolvedValue({
    data: { id, status: 'authorizing' }
  });
  vi.spyOn(arkModelConnectionApi, 'view').mockResolvedValue({
    data: {
      id,
      status: 'ready',
      profiles: [{ name: 'main', region: 'cn-beijing', project: 'workspace' }]
    }
  });
  vi.spyOn(arkModelConnectionApi, 'importProfile').mockResolvedValue({ data: imported });
  vi.mocked(selfMaasProvidersApi.update).mockResolvedValue(imported);

  mount(presetId);
  fireEvent.click(await screen.findByRole('button', { name: '在浏览器登录方舟' }));
  fireEvent.mouseDown(await screen.findByRole('combobox', { name: '方舟配置' }));
  fireEvent.click((await screen.findAllByText('main · workspace'))[0]!);
  fireEvent.click(screen.getByRole('button', { name: '导入连接' }));
  await screen.findByRole('button', { name: '更换密钥' });
  expect(arkModelConnectionApi.start).toHaveBeenCalledWith(presetId);
  expect(arkModelConnectionApi.importProfile).toHaveBeenCalledWith(id, 'main', expect.any(String));
  load();
  await screen.findByText('Friendly · model-a');
  expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledWith(imported.id, 'openai.chat');
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(vi.mocked(selfMaasProvidersApi.update).mock.calls[0]?.[1]).not.toHaveProperty('apiKey');
});

it('registers a Seedance model for the video gateway from a saved Ark connection', async () => {
  const existing = {
    ...provider,
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    providerKey: 'ark-fixture'
  };
  vi.spyOn(arkModelConnectionApi, 'foundationModels').mockResolvedValue({
    data: {
      providerId: existing.id,
      queryId: 'base-models',
      source: 'provider',
      scope: 'foundation-models',
      models: [
        { id: 'doubao-seedance-fixture', domain: 'VideoGeneration' },
        { id: 'text-fixture', domain: 'LLM' }
      ]
    }
  });
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValue({ id: 'video-1' } as SelfMaasCatalogView);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="volcengine-ark"
          embedded
          existingProvider={existing}
          storageKey="ark-media-models"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const directory = within(screen.getByRole('region', { name: '方舟媒体和向量模型' }));
  const browse = directory.getByRole('button', { name: '浏览模型' }) as HTMLButtonElement;
  await waitFor(() => expect(browse.disabled).toBe(false));
  fireEvent.click(browse);
  fireEvent.mouseDown(await screen.findByRole('combobox', { name: '方舟基础模型' }));
  expect(screen.queryByText('text-fixture')).toBeNull();
  fireEvent.click((await screen.findAllByText('视频 · doubao-seedance-fixture'))[0]!);
  fireEvent.click(directory.getByRole('button', { name: '添加模型' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: existing.id,
        upstreamModelId: 'doubao-seedance-fixture',
        protocol: 'ark.video',
        modelTypes: ['video']
      })
    )
  );
});

it('requires a new key and saves a separate connection when switching providers after discovery', async () => {
  mount();
  chooseProvider('智谱标准 API（中国）');
  fireEvent.change(screen.getByLabelText('标准 API Key'), { target: { value: 'first-test-key' } });
  load();
  await screen.findByText('Friendly · model-a');
  fireEvent.click(screen.getByText('Friendly · model-a'));
  chooseProvider('DeepSeek');
  expect(((await screen.findByLabelText('API Key')) as HTMLInputElement).value).toBe('');
  load();
  await screen.findByText('请填写 API Key');
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'second-test-key' } });
  load();
  await waitFor(() =>
    expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledWith(provider.id, 'openai.chat')
  );
  const [first, second] = vi.mocked(selfMaasProvidersApi.create).mock.calls;
  expect(second![0].providerKey).not.toBe(first![0].providerKey);
  expect(second![0]).toMatchObject({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'second-test-key'
  });
  expect(selfMaasProvidersApi.update).not.toHaveBeenCalled();
});

it('shows the provider output capacity field only for Anthropic Messages routes', async () => {
  mount('custom');
  fillConnection();
  expect(screen.queryByLabelText('最大输出 Token 数')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Anthropic Messages' }));
  expect(await screen.findByLabelText('最大输出 Token 数')).toBeTruthy();
});

it('re-verifies with the entered output capacity when the provider cannot report it', async () => {
  vi.mocked(checkModelReadiness).mockResolvedValueOnce({
    defaultModelId: '',
    effectiveModelId: null,
    displayName: null,
    available: false,
    status: 'unavailable',
    failure: { code: 'provider_output_capacity_unknown' }
  } satisfies ModelReadiness);
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValue({
    id: 'catalog-1'
  } as SelfMaasCatalogView);
  const updateCatalog = vi.spyOn(selfMaasCatalogApi, 'update');
  mount('custom');
  fillConnection();
  fireEvent.click(screen.getByRole('radio', { name: 'Anthropic Messages' }));
  fireEvent.change(screen.getByLabelText('默认模型（选填）'), { target: { value: 'model-a' } });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await screen.findByText('请在该模型配置中填写服务商支持的最大输出 Token 数，再次验证。');
  fireEvent.change(screen.getByLabelText('最大输出 Token 数'), { target: { value: '64000' } });
  updateCatalog.mockRejectedValueOnce(new Error('stop before check'));
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(updateCatalog).toHaveBeenCalledWith(
      'catalog-1',
      expect.objectContaining({
        upstreamModelId: 'model-a',
        protocol: 'anthropic.messages',
        maxOutputTokens: 64000
      })
    )
  );
});

it('keeps each auto-selected candidate on its own reported capacity', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockResolvedValue({
    data: [
      { id: 'model-a', displayName: 'Friendly' },
      { id: 'model-b', maxOutputTokens: 8192 }
    ]
  });
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValue({
    id: 'catalog-1'
  } as SelfMaasCatalogView);
  const updateCatalog = vi.spyOn(selfMaasCatalogApi, 'update');
  vi.mocked(checkModelReadiness)
    .mockResolvedValueOnce({
      defaultModelId: '',
      effectiveModelId: null,
      displayName: null,
      available: false,
      status: 'unavailable',
      failure: { code: 'modelhub_not_found', status: 404 }
    } satisfies ModelReadiness)
    .mockResolvedValueOnce({
      defaultModelId: 'catalog-1',
      effectiveModelId: 'catalog-1',
      displayName: 'Model B',
      available: true,
      status: 'available'
    } satisfies ModelReadiness);
  mount('custom');
  fillConnection();
  fireEvent.click(screen.getByRole('radio', { name: 'Anthropic Messages' }));
  fireEvent.change(await screen.findByLabelText('最大输出 Token 数'), {
    target: { value: '64000' }
  });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  // 手填值只兜底未上报容量的候选；备用模型保留自己上报的 8192，而非 64000。
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ upstreamModelId: 'model-a', maxOutputTokens: 64000 })
    )
  );
  await waitFor(() =>
    expect(updateCatalog).toHaveBeenCalledWith(
      'catalog-1',
      expect.objectContaining({ upstreamModelId: 'model-b', maxOutputTokens: 8192 })
    )
  );
});

it('shows the capacity field for a fixed Anthropic preset and clears it when switching providers', async () => {
  mount();
  chooseProvider('智谱 Coding Plan（中国）');
  expect(screen.queryByRole('radio')).toBeNull();
  const capacity = await screen.findByLabelText('最大输出 Token 数');
  fireEvent.change(capacity, { target: { value: '64000' } });
  chooseProvider('DeepSeek');
  await waitFor(() => expect(screen.queryByLabelText('最大输出 Token 数')).toBeNull());
  chooseProvider('智谱 Coding Plan（中国）');
  expect(((await screen.findByLabelText('最大输出 Token 数')) as HTMLInputElement).value).toBe('');
});

it('shows a clicked provider as a connection panel with its known models', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValue({
    id: 'catalog-1'
  } as SelfMaasCatalogView);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="moonshot"
          embedded
          storageKey="provider-panel"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe(
    'https://api.moonshot.ai/v1'
  );
  const alias = screen.getByLabelText('供应商别称') as HTMLInputElement;
  expect(alias.value).toBe('Moonshot AI · Kimi');
  fireEvent.change(alias, { target: { value: '个人 Kimi' } });
  expect(screen.getByRole('combobox', { name: 'API 格式' })).toBeTruthy();
  expect(screen.getByText('kimi-k2.6')).toBeTruthy();
  expect(screen.queryByText('1M')).toBeNull();
  expect(screen.queryByText('视觉')).toBeNull();
  expect(screen.queryByLabelText('配置用途')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'test-kimi-key' } });
  fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
  await waitFor(() =>
    expect(selfMaasProvidersApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://api.moonshot.ai/v1',
        apiKey: 'test-kimi-key',
        name: 'Moonshot AI · Kimi',
        alias: '个人 Kimi'
      })
    )
  );
  expect(selfMaasCatalogApi.create).toHaveBeenCalledTimes(1);
  expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
    expect.objectContaining({
      upstreamModelId: 'kimi-k3.1-pro',
      protocol: 'openai.chat',
      modelFeatures: []
    })
  );
  const created = vi.mocked(selfMaasCatalogApi.create).mock.calls[0]?.[0];
  expect(created).not.toHaveProperty('contextLength');
  expect(created).not.toHaveProperty('protocolCapabilities');
});

it('verifies the enabled model from the provider panel without a model input field', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockResolvedValue({
    id: 'catalog-1'
  } as SelfMaasCatalogView);
  vi.mocked(checkModelReadiness).mockResolvedValueOnce({ status: 'unavailable' } as ModelReadiness);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          chatSetup
          fixedChoice="custom"
          embedded
          existingProvider={provider}
          storageKey="provider-panel-chat"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('switch', { name: '启用 model-b' }));
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() => expect(checkModelReadiness).toHaveBeenCalledWith('catalog-1'));
  expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
    expect.objectContaining({ upstreamModelId: 'model-b' })
  );
});

it('updates switch state on a saved connection without creating another provider', async () => {
  vi.spyOn(selfMaasCatalogApi, 'update').mockResolvedValue({
    id: 'updated'
  } as SelfMaasCatalogView);
  const saved = {
    ...provider,
    id: 'moonshot-provider',
    name: 'Moonshot AI · Kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    providerKey: 'moonshot-key'
  };
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="moonshot"
          embedded
          existingProvider={saved}
          existingModels={
            [
              {
                id: 'on-model',
                upstreamModelId: 'kimi-k2.6',
                status: 'enabled',
                nativeProtocols: ['openai.chat']
              },
              {
                id: 'off-model',
                upstreamModelId: 'kimi-k3',
                status: 'disabled',
                nativeProtocols: ['openai.chat']
              }
            ] as SelfMaasCatalogView[]
          }
          storageKey="provider-panel"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByText('已加入 2 个模型');
  expect((screen.getByLabelText('供应商别称') as HTMLInputElement).value).toBe(saved.name);
  fireEvent.change(screen.getByLabelText('供应商别称'), { target: { value: '备用 Kimi' } });
  expect(screen.getByRole('switch', { name: '启用 kimi-k2.6' }).getAttribute('aria-checked')).toBe(
    'true'
  );
  expect(screen.getByRole('switch', { name: '启用 kimi-k3' }).getAttribute('aria-checked')).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('switch', { name: '启用 kimi-k3' }));
  fireEvent.click(screen.getByRole('switch', { name: '启用 kimi-k2.6' }));
  fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
  await waitFor(() =>
    expect(selfMaasProvidersApi.update).toHaveBeenCalledWith(
      'moonshot-provider',
      expect.objectContaining({
        name: 'Moonshot AI · Kimi',
        alias: '备用 Kimi',
        baseUrl: 'https://api.moonshot.ai/v1'
      })
    )
  );
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasCatalogApi.create).not.toHaveBeenCalled();
  expect(selfMaasCatalogApi.update).toHaveBeenCalledWith('off-model', { status: 'enabled' });
  expect(selfMaasCatalogApi.update).toHaveBeenCalledWith('on-model', { status: 'disabled' });
});

it('refreshes the model list from the provider and leaves new rows switched off', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels)
    .mockRejectedValueOnce(new ApiError(502, discoveryHint, { code: 'modelhub_unavailable' }))
    .mockResolvedValue({
      data: [
        { id: 'kimi-k2.6', contextLength: 262144, providerCapabilities: ['image-input'] },
        { id: 'kimi-refresh', contextLength: 1000000, providerCapabilities: ['reasoning'] }
      ]
    });
  const saved = {
    ...provider,
    id: 'moonshot-provider',
    name: 'Moonshot AI · Kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    providerKey: 'moonshot-key'
  };
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="moonshot"
          embedded
          existingProvider={saved}
          existingModels={
            [
              {
                id: 'on-model',
                upstreamModelId: 'kimi-k2.6',
                status: 'enabled',
                nativeProtocols: ['openai.chat']
              }
            ] as SelfMaasCatalogView[]
          }
          storageKey="provider-panel"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  expect((await screen.findByRole('alert')).textContent).toContain(discoveryHint);
  expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledWith(
    'moonshot-provider',
    'openai.chat'
  );
  const refresh = await screen.findByRole('button', { name: '刷新模型列表', busy: false });
  await act(async () => {
    fireEvent.click(refresh);
  });
  await screen.findByText('已加入 1 个模型');
  await act(async () => {
    fireEvent.click(refresh);
  });
  await screen.findByText('模型列表已刷新');
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.update).not.toHaveBeenCalled();
  expect(screen.getByText('kimi-refresh')).toBeTruthy();
  expect(screen.queryByText('262K')).toBeNull();
  expect(screen.queryByText('1M')).toBeNull();
  expect(screen.getByText('图片理解')).toBeTruthy();
  expect(screen.getByText('推理')).toBeTruthy();
  expect(
    screen.getByRole('switch', { name: '启用 kimi-refresh' }).getAttribute('aria-checked')
  ).toBe('false');
  expect(screen.getByRole('switch', { name: '启用 kimi-k2.6' }).getAttribute('aria-checked')).toBe(
    'true'
  );
});

it('drops only discovered panel rows and their selections after access is denied', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels)
    .mockResolvedValueOnce({ data: [{ id: 'model-a', providerCapabilities: ['reasoning'] }] })
    .mockRejectedValueOnce(new ApiError(503, 'Unavailable'))
    .mockRejectedValueOnce(new ApiError(403, 'Forbidden'))
    .mockResolvedValueOnce({ data: [{ id: 'model-a' }] });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          embedded
          fixedChoice="custom"
          existingProvider={provider}
          existingModels={
            [{ id: 'saved', upstreamModelId: 'saved', status: 'enabled' }] as SelfMaasCatalogView[]
          }
          storageKey="provider-panel"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('switch', { name: '启用 model-a' }));
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  const input = screen.getByLabelText('模型 ID');
  fireEvent.change(input, { target: { value: 'manual' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  const refresh = async () => {
    const button = screen.getByRole('button', { name: '刷新模型列表' });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
  };
  await refresh();
  await screen.findByRole('alert');
  expect(screen.getByRole('switch', { name: '启用 model-a' }).getAttribute('aria-checked')).toBe(
    'true'
  );
  await refresh();
  await waitFor(() => expect(screen.queryByText('model-a')).toBeNull());
  expect(screen.queryByText('推理')).toBeNull();
  for (const id of ['saved', 'manual']) {
    expect(screen.getByRole('switch', { name: '启用 ' + id }).getAttribute('aria-checked')).toBe(
      'true'
    );
  }
  await refresh();
  const restored = await screen.findByRole('switch', { name: '启用 model-a' });
  expect(restored.getAttribute('aria-checked')).toBe('false');
});

it('stores the first model the provider directory returned, without a local capability guess', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockRejectedValueOnce(new Error('stop before inference'));
  mount();
  chooseProvider('智谱 Coding Plan（中国）');
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'test-plan-key' } });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamModelId: 'model-a',
        protocol: 'anthropic.messages',
        modelFeatures: []
      })
    )
  );
  const created = vi.mocked(selfMaasCatalogApi.create).mock.calls[0]?.[0];
  expect(created).not.toHaveProperty('contextLength');
  expect(created).not.toHaveProperty('protocolCapabilities');
});

it('renders the connection content a service declares with the host controls', async () => {
  const host = modelServiceDirectory.builtin();
  modelServiceDirectory.configure(undefined, {
    builtin: host.map((registration) =>
      registration.service.id !== 'Model/keeco/deepseek'
        ? registration
        : {
            ...registration,
            service: {
              ...registration.service,
              endpoints: registration.service.endpoints.map((endpoint) => ({
                ...endpoint,
                connection: {
                  credentialUrl: 'https://console.acme.example/keys',
                  credentialHelp: '在控制台创建密钥。',
                  modelIdHelp: '填写部署名称。',
                  documentationUrl: 'https://docs.acme.example/models',
                  i18n: { 'en-US': { modelIdHelp: 'Enter the deployment name.' } }
                }
              }))
            }
          }
    )
  });
  try {
    mount('deepseek');
    expect(screen.getByText('在控制台创建密钥。')).toBeTruthy();
    expect(screen.getByRole('link', { name: /获取 API Key/ }).getAttribute('href')).toBe(
      'https://console.acme.example/keys'
    );
    expect(screen.getByText('console.acme.example')).toBeTruthy();
    expect(screen.getByText('填写部署名称。')).toBeTruthy();
    expect(screen.queryByText('可直接输入模型名称。加载列表时会保存连接。')).toBeNull();
    expect(screen.getByRole('link', { name: /模型文档/ }).getAttribute('href')).toBe(
      'https://docs.acme.example/models'
    );
    cleanup();
    await i18n.changeLanguage('en-US');
    mount('deepseek');
    expect(screen.getByText('Enter the deployment name.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Get an API key/ })).toBeTruthy();
    cleanup();
    mount('volcengine-ark');
    expect(screen.getByLabelText('Ark API Key')).toBeTruthy();
  } finally {
    cleanup();
    await i18n.changeLanguage('zh-CN');
    modelServiceDirectory.configure(undefined, { builtin: host });
  }
});

it('names the credential an endpoint declares and lists every key it accepts', () => {
  mount();
  chooseProvider('智谱 Coding Plan（中国）');
  expect(screen.getByLabelText('API Key')).toBeTruthy();
  expect(
    screen.getByText('可使用：个人 Coding Plan API Key / 团队 Coding Plan API Key')
  ).toBeTruthy();
  cleanup();
  mount('volcengine-ark');
  expect(screen.getByLabelText('方舟 API Key')).toBeTruthy();
});

it('saves a brand-new connection before handing it to the host model dialog', async () => {
  const onAddModel = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="custom"
          embedded
          storageKey="provider-panel"
          onClose={() => {}}
          onAddModel={onAddModel}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: provider.baseUrl } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  await waitFor(() =>
    expect(onAddModel).toHaveBeenCalledWith(
      expect.objectContaining({ id: provider.id, baseUrl: provider.baseUrl })
    )
  );
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
  // The inline text-model input stays closed: the host owns the model dialog.
  expect(screen.queryByLabelText('模型 ID')).toBeNull();
  expect(selfMaasCatalogApi.create).not.toHaveBeenCalled();
});

it('hands an already saved connection to the model dialog without saving again', async () => {
  const onAddModel = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="custom"
          embedded
          existingProvider={provider}
          storageKey="provider-panel"
          onClose={() => {}}
          onAddModel={onAddModel}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const addModel = screen.getByRole('button', { name: '添加模型' }) as HTMLButtonElement;
  // A saved connection refreshes its model list on open; the button waits for that.
  await waitFor(() => expect(addModel.disabled).toBe(false));
  fireEvent.click(addModel);
  await waitFor(() => expect(onAddModel).toHaveBeenCalledWith(provider));
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.update).not.toHaveBeenCalled();
});

it('keeps the inline model input when no host dialog is supplied', async () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <MemoryRouter>
        <ModelSetupWizard
          manage
          fixedChoice="custom"
          embedded
          storageKey="provider-panel"
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: provider.baseUrl } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'not-a-real-key' } });
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  // Hosts that supply no dialog (the setup flows) still get the inline text-model input,
  // and nothing is saved until the person submits the connection.
  expect(await screen.findByLabelText('模型 ID')).toBeTruthy();
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
});
