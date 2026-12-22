import { setupI18n } from '../i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  selfMaasCatalogApi,
  selfMaasProvidersApi,
  selfMaasModelAssetsApi,
  selfModelsApi
} from '../api';
import type { AuthorizedModel, SelfMaasCatalogView, SelfMaasProviderView } from '../api';
import { useSelfExecutionModels } from './index';

const providers = ['personal-a', 'personal-b'].map((id) => ({
  id,
  name: id,
  providerKey: 'openai',
  status: 'active',
  credentialStatus: 'ok'
})) as SelfMaasProviderView[];
const personalModel = (providerId: string, id = providerId + '-model') =>
  ({
    id,
    providerId,
    modelId: 'same-upstream-id',
    displayName: id,
    status: 'enabled'
  }) as SelfMaasCatalogView;

function setup() {
  const directory = vi.spyOn(selfModelsApi, 'listExecution').mockResolvedValue({
    data: [
      {
        modelCatalogId: 'tenant-model',
        modelId: 'same-upstream-id',
        providerId: 'tenant',
        displayName: 'Platform model'
      } as AuthorizedModel
    ]
  });
  const listProviders = vi
    .spyOn(selfMaasProvidersApi, 'list')
    .mockResolvedValue({ data: providers });
  const catalog = vi.spyOn(selfMaasCatalogApi, 'list').mockResolvedValue({
    data: providers.map((provider) => personalModel(provider.id))
  });
  const discovery = vi
    .spyOn(selfMaasProvidersApi, 'discoverModels')
    .mockResolvedValue({ data: [] });
  vi.spyOn(selfMaasModelAssetsApi, 'listModels').mockResolvedValue({ data: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { directory, listProviders, catalog, discovery, wrapper };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('personal providers in the collaboration model picker', () => {
  it('keeps model choices stable across renders and updates their names when the language changes', async () => {
    const { directory, wrapper } = setup();
    const model = {
      modelCatalogId: 'tenant-model',
      modelId: 'stable-route',
      providerId: 'tenant',
      displayName: 'Legacy',
      name: { zh: '中文模型', en: 'English model' }
    } as unknown as AuthorizedModel;
    directory.mockResolvedValue({ data: [model] });
    const language = setupI18n();
    await language.changeLanguage('zh-CN');
    const { result, rerender } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.data?.[0]?.displayName).toBe('中文模型'));
    const choices = result.current.data;
    rerender();
    expect(result.current.data).toBe(choices);
    await act(async () => {
      await language.changeLanguage('en-US');
    });
    expect(result.current.data?.[0]).toMatchObject({
      displayName: 'English model',
      modelId: 'stable-route'
    });
    expect(model.displayName).toBe('Legacy');
    await act(async () => {
      await language.changeLanguage('zh-CN');
    });
  });
  it('resolves a restored personal catalog selection without waiting for upstream discovery', async () => {
    const { catalog, discovery, wrapper } = setup();
    const { result } = renderHook(
      () =>
        useSelfExecutionModels({
          includePersonalProviders: true,
          scopeKey: 'account-owner',
          selectedModelId: 'personal-a-model'
        }),
      { wrapper }
    );
    await waitFor(() =>
      expect(
        result.current.data?.find((model) => model.modelCatalogId === 'personal-a-model')
          ?.displayName
      ).toBe('personal-a-model')
    );
    expect(result.current.selectedModelUnavailable).toBe(false);
    expect(catalog).toHaveBeenCalledOnce();
    expect(discovery).not.toHaveBeenCalled();
  });
  it('marks a saved model unavailable only after its authorized catalog has loaded', async () => {
    const { wrapper, catalog } = setup();
    let finish!: (result: { data: SelfMaasCatalogView[] }) => void;
    catalog.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true, selectedModelId: 'retired' }),
      { wrapper }
    );
    await waitFor(() => expect(catalog).toHaveBeenCalled());
    expect(result.current.selectedModelUnavailable).toBe(false);
    await act(async () => finish({ data: [] }));
    await waitFor(() => expect(result.current.selectedModelUnavailable).toBe(true));
  });
  it('does not offer upstream models the user left switched off', async () => {
    const { listProviders, catalog, discovery, wrapper } = setup();
    // Discovery also works when the optional saved catalog cannot be loaded.
    catalog.mockRejectedValue(new Error('catalog unavailable'));
    listProviders.mockResolvedValue({
      data: [
        { ...providers[0]!, baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1' },
        providers[1]!
      ]
    });
    discovery.mockResolvedValue({ data: [{ id: 'GLM-5' }, { id: 'vendor/unknown-model' }] });
    const create = vi.spyOn(selfMaasCatalogApi, 'create');
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    expect(discovery).not.toHaveBeenCalled();
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    expect(discovery).toHaveBeenCalledWith('personal-a', 'anthropic.messages');
    expect(result.current.data!.some((model) => model.personalDirect)).toBe(false);
    expect(
      result.current.data!.some((model) => String(model.modelId).includes('vendor/unknown-model'))
    ).toBe(false);
    expect(selfMaasModelAssetsApi.listModels).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('reads fresh effort options after discovery, then follows the execution directory without rediscovery', async () => {
    const { listProviders, catalog, discovery, directory, wrapper } = setup();
    const provider = { ...providers[0]!, baseUrl: 'https://api.openai.com/v1' };
    listProviders.mockResolvedValue({ data: [provider] });
    const model = {
      ...personalModel(provider.id),
      sessionProtocol: 'openai.chat' as const,
      sessionParameterProfile: { revision: 'previous', controls: [] }
    };
    discovery.mockImplementation(async () => {
      await Promise.resolve();
      model.sessionParameterProfile = { revision: 'fresh', controls: [] };
      return { data: [] };
    });
    catalog.mockImplementation(async () => ({ data: [{ ...model }] }));
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(1));
    act(() => result.current.loadProviderModels(provider.id));
    const revision = () =>
      result.current.data?.find((row) => row.modelCatalogId === model.id)?.sessionParameterProfile
        ?.revision;
    await waitFor(() => expect(revision()).toBe('fresh'));
    directory.mockResolvedValue({
      data: [
        {
          ...model,
          modelCatalogId: model.id,
          sessionParameterProfile: { revision: 'polled', controls: [] }
        } as unknown as AuthorizedModel
      ]
    });
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(revision()).toBe('polled'));
    expect(discovery).toHaveBeenCalledOnce();
  });

  it('keeps saved models available when upstream discovery fails', async () => {
    const { discovery, wrapper } = setup();
    discovery.mockRejectedValue(new Error('upstream offline'));
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].warning).toBeTruthy());
    expect(result.current.data?.some((model) => model.modelCatalogId === 'personal-a-model')).toBe(
      true
    );
  });

  it('loads saved Ark models without attempting an upstream directory request', async () => {
    const { listProviders, discovery, wrapper } = setup();
    listProviders.mockResolvedValue({
      data: [
        { ...providers[0]!, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
        providers[1]!
      ]
    });
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    expect(result.current.providers[0].warning).toBeUndefined();
    expect(result.current.data?.some((model) => model.modelCatalogId === 'personal-a-model')).toBe(
      true
    );
    expect(discovery).not.toHaveBeenCalled();
  });

  it('keeps overlapping provider responses separate when requests finish out of order', async () => {
    const { catalog, wrapper } = setup();
    let resolveFirst!: (value: { data: SelfMaasCatalogView[] }) => void;
    let resolveSecond!: (value: { data: SelfMaasCatalogView[] }) => void;
    catalog
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(1));
    act(() => result.current.loadProviderModels('personal-b'));
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(2));
    const response = { data: providers.map((provider) => personalModel(provider.id)) };
    await act(async () => resolveSecond(response));
    await waitFor(() => expect(result.current.providers[1].modelsLoaded).toBe(true));
    expect(result.current.providers[0].modelsLoaded).toBe(false);
    expect(result.current.data?.map((model) => model.modelCatalogId)).toEqual([
      'tenant-model',
      'personal-b-model'
    ]);
    await act(async () => resolveFirst(response));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    expect(result.current.data?.map((model) => model.modelCatalogId)).toEqual([
      'tenant-model',
      'personal-a-model',
      'personal-b-model'
    ]);
  });

  it('lists providers independently and loads only selected provider models, preserving catalog IDs', async () => {
    const { catalog, wrapper } = setup();
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    expect(catalog).not.toHaveBeenCalled();
    expect(result.current.providers[0].modelsLoaded).toBe(false);
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    expect(result.current.data?.map((model) => model.modelCatalogId)).toEqual([
      'tenant-model',
      'personal-a-model'
    ]);
    act(() => result.current.loadProviderModels('personal-b'));
    await waitFor(() => expect(result.current.providers[1].modelsLoaded).toBe(true));
    expect(result.current.data?.map((model) => model.modelCatalogId)).toEqual([
      'tenant-model',
      'personal-a-model',
      'personal-b-model'
    ]);
    expect(catalog).toHaveBeenCalledTimes(2);
    act(() => result.current.loadProviderModels('tenant'));
    expect(catalog).toHaveBeenCalledTimes(2);
  });

  it('can retry failures and refresh a provider without retaining deleted models', async () => {
    const { catalog, directory, discovery, wrapper } = setup();
    directory.mockResolvedValue({
      data: [
        {
          ...personalModel('personal-a'),
          modelCatalogId: 'personal-a-model'
        } as unknown as AuthorizedModel
      ]
    });
    catalog.mockRejectedValueOnce(new Error('temporarily unavailable'));
    discovery.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const { result } = renderHook(
      () => useSelfExecutionModels({ includePersonalProviders: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].error).toBeTruthy());
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    catalog.mockResolvedValue({ data: [] });
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.providers[0].modelsLoaded).toBe(true);
  });

  it('omits switched-off models from the picker and keeps personal loading off while signed out', async () => {
    const { catalog, listProviders, wrapper } = setup();
    catalog.mockResolvedValue({ data: [{ ...personalModel('personal-a'), status: 'disabled' }] });
    const { result, rerender } = renderHook(
      ({ enabled }) => useSelfExecutionModels({ enabled, includePersonalProviders: true }),
      { wrapper, initialProps: { enabled: false } }
    );
    expect(listProviders).not.toHaveBeenCalled();
    expect(catalog).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.providers).toHaveLength(2));
    act(() => result.current.loadProviderModels('personal-a'));
    await waitFor(() => expect(result.current.providers[0].modelsLoaded).toBe(true));
    expect(result.current.data?.some((model) => model.modelCatalogId === 'personal-a-model')).toBe(
      false
    );
  });
});
