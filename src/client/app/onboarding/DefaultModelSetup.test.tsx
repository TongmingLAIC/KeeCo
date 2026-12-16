import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import { selfModelsApi, selfMaasProvidersApi, type AuthorizedModel } from '@keeco/shared/api';
import { DefaultModelSetup } from './DefaultModelSetup';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'owner' }, status: 'authenticated' })
}));
vi.mock('./ModelConnectionForm', () => ({ ModelSetupWizard: () => <button>自定义供应商</button> }));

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
  vi.spyOn(selfModelsApi, 'listExecution').mockResolvedValue({ data: [] });
  vi.spyOn(selfMaasProvidersApi, 'list').mockResolvedValue({ data: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(firstUse = false, onClose = vi.fn(), inline = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DefaultModelSetup inline={inline} firstUse={firstUse} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return client;
}

it('keeps connection setup accessible while the model list loads', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ defaultModelId: 'auto', effectiveModelId: null, available: false })
  );
  vi.mocked(selfModelsApi.listExecution).mockReturnValue(new Promise(() => {}));
  mount();
  expect(screen.getByRole('status').querySelector('.loading-logo')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '连接模型服务' }));
  expect(await screen.findByRole('button', { name: '自定义供应商' })).toBeTruthy();
});

it('removes cached model choices after a directory permission change', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ defaultModelId: 'auto', effectiveModelId: null, available: false })
  );
  vi.mocked(selfModelsApi.listExecution).mockResolvedValue({
    data: [{ id: 'model-a', modelId: 'model-a', displayName: '企业模型 A' } as AuthorizedModel]
  });
  const client = mount(false, vi.fn(), true);
  await screen.findByText('企业模型 A');
  vi.mocked(selfModelsApi.listExecution).mockRejectedValue(new ApiError(403, '访问受限'));
  await client.refetchQueries({ type: 'active' });
  await screen.findByText('模型目录读取失败，请刷新后重试。');
  expect(screen.queryByText('企业模型 A')).toBeNull();
});

it('explains the unavailable connected selection and offers valid recovery destinations', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      defaultModelId: 'connected/old',
      effectiveModelId: null,
      displayName: 'Old',
      available: false
    })
  );
  mount();
  await screen.findByRole('button', { name: '自定义供应商' });
  expect(screen.getByRole('status').textContent).toContain('默认模型暂不可用');
  expect(screen.getByRole('link', { name: '查看企业资源' }).getAttribute('href')).toBe('/profile');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(request).toHaveBeenCalled();
});

it('reuses welcome choices when no default or catalog exists', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      defaultModelId: 'auto',
      effectiveModelId: null,
      displayName: null,
      available: false
    })
  );
  mount(true);
  fireEvent.click(await screen.findByRole('button', { name: '个人使用' }));
  expect(screen.getByRole('button', { name: '配置模型' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '连接设备' })).toBeTruthy();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
});

it('does not replace a failed default read with first-time welcome choices', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ error: { code: 'unavailable', message: 'unavailable' } }, { status: 400 })
  );
  mount();
  await screen.findByText('默认模型读取失败，请重试。', {}, { timeout: 10000 });
  expect(screen.queryByRole('button', { name: '个人使用' })).toBeNull();
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
});

it('opens the provider directory directly when a user explicitly asks to configure an empty catalog', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ defaultModelId: 'auto', effectiveModelId: null, available: false })
  );
  mount();
  await screen.findByRole('button', { name: '自定义供应商' });
  expect(screen.queryByRole('button', { name: '个人使用' })).toBeNull();
  expect(screen.queryByText('验证并设为默认')).toBeNull();
});

it('checks and saves the authorized catalog id from one row and retries a failed check', async () => {
  const model = {
    id: 'catalog-a',
    modelId: 'alias',
    displayName: '测试模型',
    providerName: '测试服务',
    modelTypes: ['chat'],
    modelFeatures: ['reasoning'],
    providerCapabilities: ['tools'] as NonNullable<AuthorizedModel['providerCapabilities']>
  } as AuthorizedModel;
  vi.mocked(selfModelsApi.listExecution).mockResolvedValue({ data: [model] });
  const reads = { defaultModelId: 'auto', effectiveModelId: model.id, available: true };
  const writes: [string, unknown][] = [];
  let ready = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (!init?.body) return Response.json(reads);
    writes.push([path, JSON.parse(String(init.body))]);
    if (path.endsWith('/check'))
      return Response.json(
        ready
          ? { status: 'available' }
          : { status: 'unavailable', failure: { code: 'provider_http_error', status: 429 } }
      );
    return Response.json({
      ...reads,
      defaultModelId: model.id,
      effectiveModelId: model.id,
      available: true
    });
  });
  const close = vi.fn();
  mount(false, close);
  fireEvent.click(await screen.findByRole('button', { name: '连接模型服务' }));
  expect(screen.getByRole('button', { name: '自定义供应商' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回选择模型' }));
  const choose = await screen.findByRole('button', { name: '将 测试模型 设为默认' });
  expect(screen.getByText('测试服务')).toBeTruthy();
  expect(screen.getByText('工具调用')).toBeTruthy();
  expect(screen.queryByText('推理')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.click(choose);
  await screen.findByText('模型服务限制了请求，请稍后重试或检查可用额度。（HTTP 429）');
  expect(writes).toEqual([['/api/v1/models/check', { modelId: 'catalog-a' }]]);
  expect(close).not.toHaveBeenCalled();
  ready = true;
  fireEvent.click(choose);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(writes.slice(1)).toEqual([
    ['/api/v1/models/check', { modelId: 'catalog-a' }],
    ['/api/self/v1/models/default', { defaultModelId: 'catalog-a' }]
  ]);
});

it('offers personal and enterprise models directly in default model settings', async () => {
  vi.mocked(selfModelsApi.listExecution).mockResolvedValue({
    data: [
      {
        id: 'catalog-v7',
        modelId: 'glm',
        displayName: 'GLM',
        modelOrigin: 'local-personal',
        modelTypes: ['text'],
        nativeProtocols: ['openai.chat'],
        protocolCapabilities: { 'openai.chat': { inputModalities: ['text', 'image'] } }
      } as AuthorizedModel,
      {
        id: 'enterprise-model-fixture',
        modelId: 'enterprise-model',
        displayName: '企业测试模型',
        modelOrigin: 'cloud-enterprise',
        modelTypes: ['text'],
        nativeProtocols: ['openai.chat']
      } as AuthorizedModel
    ]
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      defaultModelId: 'auto',
      effectiveModelId: null,
      available: false
    })
  );
  mount(false, vi.fn(), true);
  const row = await screen.findByRole('button', { name: '将 GLM 设为默认' });
  expect(row.closest('li')?.querySelector('.default-model-metadata')).toBeNull();
  expect(screen.queryByText('文本输入')).toBeNull();
  expect(screen.queryByText('图片理解')).toBeNull();
  expect(screen.getByRole('button', { name: '将 企业测试模型 设为默认' })).toBeTruthy();
  expect(screen.getByText('云端企业模型')).toBeTruthy();
  expect(row).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});
