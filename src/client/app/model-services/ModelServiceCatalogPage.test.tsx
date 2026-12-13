import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  selfMaasCatalogApi,
  selfMaasProvidersApi,
  type SelfMaasCatalogView,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import CapabilitiesPage from '../pages/CapabilitiesPage';
import { arkModelConnectionApi } from '@keeco/plugins/volcengine-ark/client';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { kind: 'local-owner', ownerId: 'owner-fixture' }
  })
}));
vi.mock('../pages/usePluginUpdates', () => ({ usePluginUpdates: () => ({ data: undefined }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Location() {
  const location = useLocation();
  return <output aria-label="location">{location.pathname}</output>;
}

it('discovers Ark, saves a connection and enables Seedance within the capability catalog', async () => {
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unexpected request in model catalog test');
    })
  );
  let saved: SelfMaasProviderView | undefined;
  const enabled: SelfMaasCatalogView[] = [];
  const url = 'https://ark.cn-beijing.volces.com/api/v3';
  vi.spyOn(selfMaasProvidersApi, 'list').mockImplementation(async () => ({
    data: saved ? [saved] : []
  }));
  const createProvider = vi
    .spyOn(selfMaasProvidersApi, 'create')
    .mockImplementation(async (body) => {
      saved = {
        id: '01900000-0000-7000-8000-000000000071',
        tenantId: 'tenant-fixture',
        providerKey: body.providerKey,
        name: body.name,
        baseUrl: body.baseUrl,
        alias: '方舟项目',
        rpmLimit: 0,
        tpmLimit: 0,
        spendLimitMicros: null,
        status: 'active',
        credentialStatus: 'ok',
        hasCredential: true
      };
      return saved;
    });
  vi.spyOn(selfMaasProvidersApi, 'discoverModels').mockResolvedValue({ data: [] });
  vi.spyOn(selfMaasCatalogApi, 'list').mockImplementation(async () => ({ data: [...enabled] }));
  const createModel = vi.spyOn(selfMaasCatalogApi, 'create').mockImplementation(async (body) => {
    const model = {
      ...body,
      id: '01900000-0000-7000-8000-000000000072',
      status: 'enabled',
      nativeProtocols: [body.protocol]
    } as SelfMaasCatalogView;
    enabled.push(model);
    return model;
  });
  vi.spyOn(arkModelConnectionApi, 'available').mockResolvedValue({ data: { available: false } });
  vi.spyOn(arkModelConnectionApi, 'foundationModels').mockImplementation(async (id) => ({
    data: {
      source: 'provider',
      providerId: id,
      queryId: 'base-models',
      scope: 'foundation-models',
      models: [{ id: 'seedance-fixture', domain: 'VideoGeneration' }]
    }
  }));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/market/models']}>
        <Routes>
          <Route path="/market/models" element={<CapabilitiesPage />} />
        </Routes>
        <Location />
      </MemoryRouter>
    </QueryClientProvider>
  );

  fireEvent.change(await screen.findByRole('searchbox', { name: '搜索供应商或模型能力' }), {
    target: { value: '视频生成' }
  });
  fireEvent.click(screen.getByRole('link', { name: /火山引擎方舟/ }));
  const offerings = await screen.findByRole('region', { name: '连接方式' });
  const ark = within(offerings).getByText('火山方舟通用 API（北京）').closest('li')!;
  expect(within(ark).getByText(/视频生成/)).toBeTruthy();
  expect(within(offerings).getByText('火山方舟 Coding Plan')).toBeTruthy();
  fireEvent.click(within(ark).getByRole('button', { name: '添加连接' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('方舟 API Key'), {
    target: { value: 'fixture-key-only' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存连接' }));
  await waitFor(() =>
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: url }))
  );
  const media = within(await screen.findByRole('region', { name: '方舟媒体和向量模型' }));
  const browse = media.getByRole('button', { name: '浏览模型' }) as HTMLButtonElement;
  await waitFor(() => expect(browse.disabled).toBe(false));
  fireEvent.click(browse);
  fireEvent.mouseDown(await media.findByRole('combobox', { name: '方舟基础模型' }));
  fireEvent.click((await screen.findAllByText('视频 · seedance-fixture'))[0]!);
  fireEvent.click(media.getByRole('button', { name: '添加模型' }));
  await waitFor(() =>
    expect(createModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: saved?.id,
        upstreamModelId: 'seedance-fixture',
        protocol: 'ark.video'
      })
    )
  );
  expect(await screen.findByText('已启用 1 个模型', { exact: false })).toBeTruthy();
  expect(screen.getByLabelText('location').textContent).toBe('/market/models');
});

it('connects a registered service that serves only a media operation', async () => {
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
  vi.spyOn(selfMaasCatalogApi, 'list').mockResolvedValue({ data: [] });
  const createProvider = vi
    .spyOn(selfMaasProvidersApi, 'create')
    .mockImplementation(async (body) => ({
      id: '01900000-0000-7000-8000-000000000081',
      tenantId: 'tenant-fixture',
      providerKey: body.providerKey,
      name: body.name,
      baseUrl: body.baseUrl,
      rpmLimit: 0,
      tpmLimit: 0,
      spendLimitMicros: null,
      status: 'active',
      credentialStatus: 'ok',
      hasCredential: true
    }));
  const createModel = vi
    .spyOn(selfMaasCatalogApi, 'create')
    .mockImplementation(async (body) => ({ ...body, id: 'model-fixture' }) as SelfMaasCatalogView);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/market/models']}>
        <Routes>
          <Route path="/market/models" element={<CapabilitiesPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );

  fireEvent.click(await screen.findByRole('link', { name: /Cohere/ }));
  const offerings = await screen.findByRole('region', { name: '连接方式' });
  fireEvent.click(within(offerings).getByRole('button', { name: '添加连接' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('API Key'), {
    target: { value: 'fixture-key-only' }
  });
  fireEvent.change(within(dialog).getByLabelText('上游模型 ID'), {
    target: { value: 'rerank-fixture' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '添加模型' }));
  await waitFor(() =>
    expect(createModel).toHaveBeenCalledWith(
      expect.objectContaining({ upstreamModelId: 'rerank-fixture', protocol: 'cohere.rerank' })
    )
  );
  expect(createProvider).toHaveBeenCalledWith(
    expect.objectContaining({ baseUrl: 'https://api.cohere.com/v2' })
  );
});
