import { MemoryRouter } from 'react-router-dom';
import { App, ConfigProvider } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import {
  providersApi,
  identityGovernanceApi,
  catalogApi,
  selfMaasCatalogApi,
  type CatalogView,
  type ProviderView
} from '@keeco/shared/api';
import { renderWithQueryClient } from '@keeco/shared/test/renderWithQueryClient';
import ProvidersPage, {
  ProviderModelsTab,
  ProviderModelRows,
  ProviderSaveErrorAlert
} from './ProvidersPage';

describe('model discovery actions', () => {
  afterEach(cleanup);
  afterEach(() => vi.restoreAllMocks());
  const provider: ProviderView = {
    id: 'provider-a',
    tenantId: 'enterprise',
    providerKey: 'custom',
    name: 'Batch provider',
    baseUrl: 'https://example.invalid/v1',
    rpmLimit: 0,
    tpmLimit: 0,
    spendLimitMicros: null,
    status: 'active',
    hasCredential: true,
    credentialStatus: 'ok'
  };
  function mount(onOpenCatalogModel = vi.fn()) {
    renderWithQueryClient(
      <AuthContext.Provider
        value={{
          status: 'authenticated',
          user: { id: 'admin', name: 'Admin', email: '', roles: ['model_admin'] },
          login: vi.fn(),
          activateLogin: vi.fn(),
          completeExternalLogin: vi.fn(),
          refreshUser: vi.fn(),
          logout: vi.fn()
        }}
      >
        <ManagementScopeContext.Provider value={{ tenantId: 'enterprise' }}>
          <ProviderModelsTab
            provider={provider}
            active
            catalogReady
            configuredModels={[
              {
                id: 'saved-a',
                upstreamModelId: 'alpha',
                nativeProtocols: ['openai.chat'],
                status: 'enabled'
              } as CatalogView
            ]}
            onManage={vi.fn()}
            onOpenCatalogModel={onOpenCatalogModel}
            onAddModel={vi.fn()}
            onViewModel={vi.fn()}
          />
        </ManagementScopeContext.Provider>
      </AuthContext.Provider>
    );
  }
  it('opens a linked provider and retains only non-secret edits when saving fails', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ data: [provider] });
    vi.spyOn(catalogApi, 'list').mockResolvedValue({ data: [] });
    vi.spyOn(providersApi, 'listProtocolChecks').mockResolvedValue({ data: [] });
    const update = vi
      .spyOn(providersApi, 'update')
      .mockRejectedValue(new Error('服务器不可达：连接超时'));
    renderWithQueryClient(
      <App>
        <MemoryRouter initialEntries={['/console/endpoints?tid=enterprise&provider=provider-a']}>
          <ProvidersPage />
        </MemoryRouter>
      </App>
    );
    const address = await screen.findByDisplayValue(provider.baseUrl);
    fireEvent.change(address, { target: { value: 'https://api.newaddress.example/v1' } });
    const key = await screen.findByPlaceholderText('粘贴 API Key');
    fireEvent.change(key, { target: { value: 'new-credential' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    expect(await screen.findByText('服务器不可达：连接超时')).toBeTruthy();
    expect(update).toHaveBeenCalledWith(
      provider.id,
      expect.objectContaining({ baseUrl: 'https://api.newaddress.example/v1' })
    );
    expect(address).toHaveProperty('value', 'https://api.newaddress.example/v1');
    expect(key).toHaveProperty('value', '');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const directory = await screen.findByRole('table', { name: '供应商' });
    expect(within(directory).getAllByRole('columnheader')).toHaveLength(5);
    expect(within(directory).getByRole('button', { name: /检测 Batch provider/ })).toBeTruthy();
  });

  it('keeps selections across searches, grants to the chosen team, and retries just the unfinished rows', async () => {
    vi.spyOn(providersApi, 'discoverModels').mockResolvedValue({
      data: [{ id: 'alpha' }, { id: 'beta' }, { id: 'text-embedding' }]
    });
    vi.spyOn(identityGovernanceApi, 'teams').mockResolvedValue({
      data: [
        {
          id: 'team-a',
          name: '研发团队',
          status: 'active',
          memberCount: 1,
          activeCount: 1,
          createdAt: '',
          monthlyTokenLimit: 0,
          monthlyCostLimitCents: 0,
          memberMonthlyTokenLimit: 0,
          memberMonthlyCostLimitCents: 0
        }
      ]
    });
    const submit = vi
      .spyOn(providersApi, 'enableModels')
      .mockResolvedValueOnce({
        results: [
          { upstreamModelId: 'alpha', modelCatalogId: 'saved-a', needsPricing: true },
          { upstreamModelId: 'beta', error: '连接已变更' }
        ]
      })
      .mockResolvedValueOnce({
        results: [{ upstreamModelId: 'beta', modelCatalogId: 'saved-b', needsPricing: false }]
      });
    mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择 alpha' }));
    expect(
      screen.getByRole('checkbox', { name: '选择 text-embedding' }).hasAttribute('disabled')
    ).toBe(true);
    const filter = screen.getByRole('textbox', { name: '搜索上游模型' });
    fireEvent.change(filter, { target: { value: 'beta' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '全选搜索结果' }));
    fireEvent.change(filter, { target: { value: '' } });
    expect(screen.getByRole('button', { name: /启用模型.*2/ }).hasAttribute('disabled')).toBe(
      false
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '授权团队' }));
    fireEvent.click(await screen.findByText('研发团队'));
    fireEvent.click(screen.getByRole('button', { name: /启用并授权.*2/ }));
    expect(await screen.findByText(/启用 1 个模型，1 个未完成/)).toBeTruthy();
    expect(submit).toHaveBeenCalledWith('enterprise', {
      providerId: 'provider-a',
      teamId: 'team-a',
      protocol: 'openai.chat',
      upstreamModelIds: ['alpha', 'beta']
    });
    expect(screen.getByText('1 个模型待配置价格')).toBeTruthy();
    expect(screen.getByRole('button', { name: '配置未完成项' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '搜索上游模型' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(
      ((await screen.findByRole('checkbox', { name: '选择 beta' })) as HTMLInputElement).checked
    ).toBe(true);
    expect((screen.getByRole('checkbox', { name: '选择 alpha' }) as HTMLInputElement).checked).toBe(
      false
    );
    fireEvent.click(screen.getByRole('button', { name: /启用并授权.*1/ }));
    expect(await screen.findByText('已为研发团队启用 1 个模型')).toBeTruthy();
    expect(submit.mock.lastCall?.[1].upstreamModelIds).toEqual(['beta']);
  });
  it('enables the selection without granting to a team', async () => {
    vi.spyOn(providersApi, 'discoverModels').mockResolvedValue({ data: [{ id: 'alpha' }] });
    vi.spyOn(identityGovernanceApi, 'teams').mockResolvedValue({ data: [] });
    const submit = vi.spyOn(providersApi, 'enableModels').mockResolvedValue({
      results: [{ upstreamModelId: 'alpha', modelCatalogId: 'saved', needsPricing: true }]
    });
    mount();
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择 alpha' }));
    fireEvent.click(screen.getByRole('button', { name: /启用模型.*1/ }));
    expect(await screen.findByText('已启用 1 个模型')).toBeTruthy();
    expect(submit).toHaveBeenCalledWith('enterprise', {
      providerId: provider.id,
      protocol: 'openai.chat',
      upstreamModelIds: ['alpha']
    });
  });

  it('independently adds an unlisted enterprise model when upstream discovery fails', async () => {
    const discover = vi
      .spyOn(providersApi, 'discoverModels')
      .mockRejectedValue(new Error('List unavailable'));
    vi.spyOn(identityGovernanceApi, 'teams').mockResolvedValue({ data: [] });
    const create = vi
      .spyOn(catalogApi, 'create')
      .mockResolvedValue({ id: 'created' } as CatalogView);
    const personal = vi.spyOn(selfMaasCatalogApi, 'create');
    const enable = vi.spyOn(providersApi, 'enableModels');
    const openSaved = vi.fn();
    mount(openSaved);
    await screen.findByText('List unavailable');
    fireEvent.click(screen.getByRole('button', { name: '查看配置' }));
    expect(openSaved).toHaveBeenCalledWith('saved-a');
    fireEvent.click(screen.getByRole('button', { name: '手动新增模型' }));
    const form = within(await screen.findByRole('dialog'));
    fireEvent.change(form.getByLabelText('模型 ID'), { target: { value: 'private-preview' } });
    fireEvent.click(form.getByRole('button', { name: '添加' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: provider.id,
          modelId: 'custom:private-preview',
          upstreamModelId: 'private-preview',
          name: 'private-preview',
          protocol: 'openai.chat',
          modelTypes: ['text']
        })
      )
    );
    expect(personal).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('opens an existing configuration or a draft for the selected upstream model', () => {
    const models = [
      { id: 'chat-a', displayName: '对话模型' },
      { id: 'embed-b', displayName: '向量模型' }
    ];
    const viewModel = vi.fn();
    const addModel = vi.fn();
    const props = {
      models,
      search: '',
      configuredModelIDs: new Set(['chat-a']),
      onAddModel: addModel,
      onViewModel: viewModel
    };
    const view = render(<ProviderModelRows {...props} catalogReady />);
    fireEvent.click(screen.getByRole('button', { name: '查看配置' }));
    fireEvent.click(screen.getByRole('button', { name: '去配置' }));
    expect(viewModel).toHaveBeenCalledWith(models[0]);
    expect(addModel).toHaveBeenCalledWith(models[1]);
    view.rerender(<ProviderModelRows {...props} catalogReady={false} />);
    expect(screen.getAllByRole('button').every((button) => button.hasAttribute('disabled'))).toBe(
      true
    );
  });

  it('marks discovered models that report image input or thinking', () => {
    render(
      <ProviderModelRows
        models={[
          { id: 'vision-model', displayName: '看图模型', vision: true },
          {
            id: 'thinker',
            displayName: '推理模型',
            reasoning: true,
            contextLength: 128000,
            maxOutputTokens: 8192
          }
        ]}
        search=""
        configuredModelIDs={new Set()}
        catalogReady
        onAddModel={vi.fn()}
        onViewModel={vi.fn()}
      />
    );
    expect(screen.getByText('视觉')).toBeTruthy();
    expect(screen.getByText('推理')).toBeTruthy();
    expect(screen.getByText(/上下文 128,000/)).toBeTruthy();
    expect(screen.getByText(/输出上限 8,192/)).toBeTruthy();
  });
});

describe('provider drawer save error', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows inline error with reason after save failure, leaving inputs intact', () => {
    render(
      <ConfigProvider>
        <ProviderSaveErrorAlert error="连接超时，请检查地址" />
      </ConfigProvider>
    );
    expect(screen.getByText('保存失败，修改尚未生效。名称、地址和限额已保留。')).toBeTruthy();
    expect(screen.getByText('连接超时，请检查地址')).toBeTruthy();
  });

  it('renders nothing when there is no save error', () => {
    const { container } = render(
      <ConfigProvider>
        <ProviderSaveErrorAlert error={null} />
      </ConfigProvider>
    );
    expect(container.textContent).toBe('');
  });
});
