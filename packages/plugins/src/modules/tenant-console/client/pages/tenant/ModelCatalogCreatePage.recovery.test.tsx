import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import { MemoryRouter, Route, Routes, useSearchParams } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { catalogApi } from '@keeco/shared/api';
import ModelCatalogCreatePage from './ModelCatalogCreatePage';

const { create, modelSpecs } = vi.hoisted(() => ({
  create: vi.fn(),
  modelSpecs: vi.fn(() => ({}))
}));
vi.mock('@keeco/shared/host/useHostFeature', () => ({ useHostFeature: vi.fn(() => true) }));
vi.mock('@keeco/shared/hooks', () => ({
  useProviders: () => ({}),
  useModelSpecs: modelSpecs,
  useCreateCatalog: () => ({ mutateAsync: create })
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'operator', tenantId: 'tenant' } })
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Detail() {
  const [params] = useSearchParams();
  return <output data-query={params.toString()}>{params.get('id')}</output>;
}
function openRecovery(tenantId: string) {
  const graph = {
    modelId: 'saved-model',
    protocols: ['openai.chat'],
    edges: [
      {
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'openai.chat',
        strategy: 'native' as const
      }
    ]
  };
  render(
    <App>
      <MemoryRouter
        initialEntries={[
          {
            pathname: '/console/models/new',
            search:
              '?tid=tenant&created=saved-model&q=GLM&status=enabled&provider=provider-0&sort=displayName&order=asc',
            state: { catalogRecovery: { tenantId, userId: 'operator', graph } }
          }
        ]}
      >
        <Routes>
          <Route path="/console/models/new" element={<ModelCatalogCreatePage />} />
          <Route path="/console/models" element={<Detail />} />
        </Routes>
      </MemoryRouter>
    </App>
  );
  return graph;
}

it('retries the saved graph after a second write failure and opens the original model', async () => {
  const save = vi
    .spyOn(catalogApi, 'putProtocolRouteGraph')
    .mockRejectedValueOnce(new Error('保存中断'));
  const graph = openRecovery('tenant');
  const retry = screen.getByRole('button', { name: '重试保存协议路由' });
  fireEvent.click(retry);
  await screen.findByText('保存中断');
  save.mockResolvedValue(graph);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('saved-model'));
  expect(Object.fromEntries(new URLSearchParams(screen.getByRole('status').dataset.query))).toEqual(
    {
      id: 'saved-model',
      tid: 'tenant',
      q: 'GLM',
      status: 'enabled',
      provider: 'provider-0',
      sort: 'displayName',
      order: 'asc'
    }
  );
  expect(save.mock.calls).toEqual([
    ['saved-model', graph],
    ['saved-model', graph]
  ]);
  expect(create).not.toHaveBeenCalled();
});

it('keeps a different tenant’s graph draft out of the current management session', async () => {
  openRecovery('other-tenant');
  expect(screen.queryByRole('button', { name: '重试保存协议路由' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看模型' }));
  await screen.findByText('saved-model');
  expect(create).not.toHaveBeenCalled();
});

it('does not query the standard asset endpoint on a host without the community model hub', () => {
  vi.mocked(useHostFeature).mockImplementation((feature) => feature !== 'communityModelHub');
  render(
    <App>
      <MemoryRouter initialEntries={['/console/models/new?tid=tenant']}>
        <ModelCatalogCreatePage />
      </MemoryRouter>
    </App>
  );
  expect(modelSpecs).toHaveBeenLastCalledWith({ enabled: false });
  expect(screen.getByText('社区模型库未启用')).toBeTruthy();
  expect(screen.getByRole('button', { name: '下一步' }).hasAttribute('disabled')).toBe(true);
  expect(create).not.toHaveBeenCalled();
});
