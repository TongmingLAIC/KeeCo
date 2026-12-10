import { App as AntApp, ConfigProvider, Form } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, useState } from 'react';
import { ApiError, type ModelSpecView } from '../../shared/api';
import type {
  ModelCatalogFormProps,
  ModelCatalogFormSection,
  ModelCatalogFormValues,
  ModelCatalogProviderOption
} from './ModelCatalogForm';
import { defaultModelCatalogPriceTierValue, ModelCatalogForm } from './ModelCatalogForm';

const modelSpec: ModelSpecView = {
  id: 'moonshot/kimi-k3',
  vendor: 'moonshot',
  publisher: 'Moonshot AI',
  officialName: 'Kimi K3',
  baseModelName: 'Kimi K3',
  displayName: 'Kimi K3',
  modelTypes: ['多模态'],
  modelFeatures: ['Tools'],
  modalities: ['text', 'image'],
  contextWindow: 1_000_000,
  maxOutputTokens: 0,
  modelSource: 'closed',
  description: '标准模型资产',
  openDocUrl: 'https://platform.moonshot.cn/docs',
  releaseDate: null,
  status: 'stable',
  builtin: true
};

function Fixture({
  modelSpecs = [modelSpec],
  modelSpecsQuery,
  selectedModelSpecId,
  sections,
  provider,
  onCheckModel
}: {
  modelSpecs?: ModelSpecView[];
  modelSpecsQuery?: ModelCatalogFormProps<ModelCatalogFormValues>['modelSpecsQuery'];
  selectedModelSpecId?: string;
  sections?: readonly ModelCatalogFormSection[];
  provider?: ModelCatalogProviderOption;
  onCheckModel?: () => void;
}) {
  const [form] = Form.useForm<ModelCatalogFormValues>();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });

  useEffect(() => {
    form.setFieldsValue({
      modelSpecId: selectedModelSpecId,
      providerId: provider?.value,
      priceUnit: 'cny_1k',
      priceTiers: [defaultModelCatalogPriceTierValue()]
    });
  }, [form, provider?.value, selectedModelSpecId]);

  return (
    <QueryClientProvider client={queryClient}>
      <ConfigProvider>
        <AntApp>
          <ModelCatalogForm
            form={form}
            providerOptions={provider ? [provider] : []}
            onCheckModel={onCheckModel}
            modelSpecs={modelSpecs}
            {...(modelSpecsQuery ? { modelSpecsQuery } : {})}
            priceMode="tiers"
            sections={sections}
          />
        </AntApp>
      </ConfigProvider>
    </QueryClientProvider>
  );
}

function PriceUnitFixture() {
  const [form] = Form.useForm<ModelCatalogFormValues>();
  const [snapshot, setSnapshot] = useState('');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });

  useEffect(() => {
    form.setFieldsValue({
      priceUnit: 'cny_1k',
      priceTiers: [
        {
          ...defaultModelCatalogPriceTierValue(),
          inputPrice: 1,
          outputPrice: 2
        }
      ]
    });
  }, [form]);

  return (
    <QueryClientProvider client={queryClient}>
      <ConfigProvider>
        <AntApp>
          <ModelCatalogForm
            form={form}
            providerOptions={[]}
            modelSpecs={[modelSpec]}
            priceMode="tiers"
          />
          <button
            type="button"
            onClick={() => setSnapshot(JSON.stringify(form.getFieldValue('priceTiers') ?? []))}
          >
            读取价格
          </button>
          <output data-testid="price-snapshot">{snapshot}</output>
        </AntApp>
      </ConfigProvider>
    </QueryClientProvider>
  );
}

describe('ModelCatalogForm standard layout', () => {
  beforeEach(() => {
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => getComputedStyle(element));
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('requires an asset and keeps channel and segmented-price configuration', () => {
    render(<Fixture />);

    expect(screen.getByRole('heading', { name: '标准模型资产' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '渠道模型' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '分段价格' })).toBeTruthy();
    expect(screen.getByLabelText('标准模型资产')).toBeTruthy();
    expect(screen.queryByText('协议配置')).toBeNull();
    expect(screen.queryByText('初始开通协议')).toBeNull();
    expect(screen.queryByText('模型商品')).toBeNull();
    expect(screen.queryByText('商品显示名称')).toBeNull();
    expect(screen.queryByText('兼容模式')).toBeNull();
    expect(screen.getByText('适用范围')).toBeTruthy();
    expect(screen.getByText('基础计费')).toBeTruthy();
    expect(screen.getByText('缓存计费')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByLabelText('允许模型原生联网搜索')).toBeTruthy();
  });

  it('uses the manual model ID field for Ark in the shared catalog form', async () => {
    render(
      <Fixture
        sections={['channel']}
        provider={{
          value: 'ark',
          label: '火山方舟通用 API',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
        }}
        onCheckModel={vi.fn()}
      />
    );

    expect(await screen.findByText('填写模型 ID 或推理接入点 ID。')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '上游模型 ID' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '验证' })).toBeNull();
  });

  it('inherits media pricing fields from the asset during a pricing-only edit', async () => {
    render(
      <Fixture
        sections={['pricing']}
        selectedModelSpecId={modelSpec.id}
        modelSpecs={[
          {
            ...modelSpec,
            protocolCapabilities: { 'openai.images.generations': { nonStreaming: true } }
          }
        ]}
      />
    );
    expect(
      await screen.findByText(
        '非语言接口按下列单位计费，币种沿用模型价格设置。未配置的接口不能调用。'
      )
    ).toBeTruthy();
    expect(
      document.querySelector('[id$="_inferencePricing_openai.images.generations_unit"]')
    ).toBeTruthy();
    expect(document.querySelector('[id$="_inferencePricing_openai.audio.speech_unit"]')).toBeNull();
    expect(screen.queryByLabelText('标准模型资产')).toBeNull();
  });

  it('directs operators to a platform administrator when no standard assets exist', () => {
    render(<Fixture modelSpecs={[]} />);

    expect(screen.getByText('暂无标准模型资产')).toBeTruthy();
    expect(screen.getByText(/联系平台超级管理员添加/)).toBeTruthy();
    expect((screen.getByLabelText('标准模型资产') as HTMLInputElement).disabled).toBe(true);
  });

  it('offers a retry instead of reporting an empty catalog when the upstream is unavailable', () => {
    const refetch = vi.fn();
    render(
      <Fixture
        sections={['asset']}
        modelSpecsQuery={{
          data: undefined,
          error: new ApiError(503, 'community_model_hub_unavailable'),
          isLoading: false,
          refetch
        }}
      />
    );
    expect(screen.getByText('依赖服务暂不可用')).toBeTruthy();
    expect(screen.queryByText('暂无标准模型资产')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('uses the compact selected label and asset summary after an asset is chosen', async () => {
    const { container } = render(<Fixture selectedModelSpecId={modelSpec.id} />);

    expect(container.querySelector('.model-catalog-reference-selected-label')).toBeTruthy();
    await waitFor(() =>
      expect(container.querySelector('.model-catalog-asset-summary')).toBeTruthy()
    );
    expect(screen.getAllByText('Kimi K3').length).toBeGreaterThan(0);
  });

  it('converts existing tier values when the unified price unit changes', async () => {
    render(<PriceUnitFixture />);

    const unitInput = screen.getByLabelText('价格单位');
    fireEvent.mouseDown(unitInput);
    fireEvent.click(screen.getByText('￥/1M'));
    await waitFor(() => expect(unitInput.closest('.ant-select')?.textContent).toContain('￥/1M'));
    fireEvent.click(screen.getByRole('button', { name: '读取价格' }));

    expect(screen.getByTestId('price-snapshot').textContent).toContain('"inputPrice":1000');
    expect(screen.getByTestId('price-snapshot').textContent).toContain('"outputPrice":2000');
  });
});
