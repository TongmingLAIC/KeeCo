import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  selfMaasProvidersApi,
  selfMaasCatalogApi,
  type SelfMaasCatalogView,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import { MemoryRouter } from 'react-router-dom';
import { ModelSetupWizard } from './ModelConnectionForm';
import { checkModelReadiness, type ModelReadiness } from './modelReadiness';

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

it('validates connection fields before saving or discovering', async () => {
  mount('custom');
  load();
  await screen.findByText('请填写 API 地址');
  expect(selfMaasProvidersApi.create).not.toHaveBeenCalled();
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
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
  await screen.findByText('服务地址已跨站，更换连接需要输入新密钥。');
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

it('preserves manual input and the saved provider after discovery fails, then retries', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockRejectedValueOnce(new Error('unsupported'));
  mount('custom');
  fillConnection();
  const input = screen.getByLabelText('默认模型（选填）') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'manual-model' } });
  load();
  await screen.findByRole('alert');
  expect(input.value).toBe('manual-model');
  expect(screen.getByRole('button', { name: '更换密钥' })).toBeTruthy();
  expect(screen.queryByDisplayValue('not-a-real-key')).toBeNull();
  load();
  await waitFor(() => expect(selfMaasProvidersApi.discoverModels).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(selfMaasProvidersApi.create).toHaveBeenCalledTimes(1);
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
  // Stop at catalog creation. This test only checks the submitted configuration.
  vi.mocked(selfMaasCatalogApi.create).mockRejectedValueOnce(new Error('catalog unavailable'));
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: 'anthropic.messages', upstreamModelId: 'model-a' })
    )
  );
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

it('requires a new key and saves a separate connection when switching providers after discovery', async () => {
  mount();
  chooseProvider('智谱标准 API（中国）');
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'first-test-key' } });
  load();
  await screen.findByText('Friendly · model-a');
  fireEvent.click(screen.getByText('Friendly · model-a'));
  chooseProvider('DeepSeek');
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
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

it('stores what the bundled declaration knows about the first model', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockRejectedValueOnce(new Error('stop before inference'));
  mount();
  chooseProvider('智谱 Coding Plan（中国）');
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'test-plan-key' } });
  fireEvent.click(screen.getByRole('button', { name: '验证并开始使用' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamModelId: 'glm-5.3-flash',
        protocol: 'anthropic.messages',
        contextLength: 1000000,
        modelFeatures: ['tools', 'reasoning'],
        protocolCapabilities: {
          'anthropic.messages': { inputModalities: ['text', 'image'] }
        }
      })
    )
  );
});
