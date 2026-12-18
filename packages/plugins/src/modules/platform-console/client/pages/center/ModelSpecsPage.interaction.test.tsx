import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommunityModelAsset } from '@keeco/shared/hooks/useCommunityModelHub';
import { ApiError } from '@keeco/shared/api';
import ModelSpecsPage from './ModelSpecsPage';

vi.mock('@keeco/shared/auth', () => ({
  useCan: (permission: string) => permission === 'tenant.manage'
}));

const hub = vi.hoisted(() => ({
  current: {
    data: undefined as
      | {
          catalog: { models: CommunityModelAsset[] };
          meta: { state: 'live'; checkedAt: string; publicUrl: string; revision: string };
        }
      | undefined,
    isFetching: false,
    error: null as Error | null,
    refetch: vi.fn()
  }
}));

vi.mock('@keeco/shared/hooks/useCommunityModelHub', () => ({
  useCommunityModelHub: () => hub.current
}));

const price = {
  dimension: 'input' as const,
  amount: '2.00',
  currency: 'CNY',
  unit: 'tokens' as const,
  unitQuantity: 1_000_000,
  modelVersion: 'Sample Reasoning',
  region: '中国大陆',
  conditions: '标准按量计费',
  effectiveFrom: '2026-11-01',
  effectiveTo: null,
  sourceUrl: 'https://example.com/models/reasoning/pricing',
  checkedAt: '2026-11-05T01:00:00.000Z'
};

function asset(id: string, patch: Partial<CommunityModelAsset> = {}): CommunityModelAsset {
  return {
    id,
    vendor: 'sample',
    publisher: '示例发布方 A',
    officialName: 'Sample Reasoning',
    baseModelName: 'Sample Reasoning',
    displayName: id === 'sample/reasoning' ? '示例推理模型' : id,
    modelTypes: ['推理模型'],
    modelFeatures: ['推理', '工具调用', '结构化输出'],
    modalities: ['text'],
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    modelSource: 'open',
    description: '',
    openDocUrl: 'https://example.com/models/reasoning',
    releaseDate: '2026-10-20',
    status: 'stable',
    builtin: true,
    modelIds: ['alias-model'],
    defaultModelId: 'alias-model',
    aliases: ['alias-model'],
    strengths: [],
    pricingNote: '',
    officialPrices: [{ ...price }, { ...price, dimension: 'output', amount: '8.00' }],
    sources: [
      {
        url: 'https://example.com/models/reasoning/pricing',
        kind: 'pricing',
        checkedAt: '2026-11-05T01:00:00.000Z',
        notes: '',
        supportsReleaseDate: false
      },
      {
        url: 'https://example.com/models/reasoning',
        kind: 'docs',
        checkedAt: '2026-11-05T01:00:00.000Z',
        notes: '',
        supportsReleaseDate: true
      }
    ],
    ...patch
  };
}

function LocationProbe({ children }: { children: ReactNode }) {
  const location = useLocation();
  return (
    <>
      <div data-testid="location">{`${location.pathname}${location.search}`}</div>
      {children}
    </>
  );
}

function renderCatalog(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <LocationProbe>
        <ModelSpecsPage />
      </LocationProbe>
    </MemoryRouter>
  );
}

function search() {
  return screen.getByTestId('location').textContent ?? '';
}

afterEach(() => {
  cleanup();
  hub.current.data = undefined;
  hub.current.error = null;
});

describe('standard model asset catalog', () => {
  it('distinguishes an unavailable hub from a host without a catalog', () => {
    const view = renderCatalog('/platform/model-specs');
    expect(screen.getByText('当前环境未接入模型目录')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看服务实例' }).getAttribute('href')).toBe(
      '/platform/instances'
    );
    view.unmount();

    hub.current.error = new ApiError(503, '社区模型目录暂时不可用');
    renderCatalog('/platform/model-specs');
    expect(screen.queryByText('当前环境未接入模型目录')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    expect(hub.current.refetch).toHaveBeenCalledOnce();
  });

  it.each([401, 403])('drops cached model details and sources after HTTP %i', (status) => {
    hub.current.data = {
      catalog: { models: [asset('sample/reasoning')] },
      meta: { state: 'live', checkedAt: '', publicUrl: '', revision: 'v1' }
    };
    hub.current.error = new ApiError(status, '无权查看此目录');
    renderCatalog('/platform/model-specs?asset=sample%2Freasoning&view=prices');
    expect(screen.getByText('无权查看此目录')).toBeTruthy();
    expect(screen.queryByText('示例推理模型')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens specification and price source for the same asset, then keeps that asset located', async () => {
    hub.current.data = {
      catalog: {
        models: [
          asset('sample/reasoning'),
          asset('sample/speech', {
            displayName: '示例语音模型',
            officialPrices: [],
            sources: [],
            contextWindow: 0,
            maxOutputTokens: 0,
            publisher: ''
          })
        ]
      },
      meta: {
        state: 'live',
        checkedAt: '2026-11-05T02:30:00.000Z',
        publicUrl: 'https://hub.example/models',
        revision: 'a'.repeat(64)
      }
    };
    renderCatalog('/center/model-specs');
    expect(screen.queryByText('alias-model')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '示例推理模型' }));
    const dialog = await screen.findByRole('dialog');
    expect(search()).toContain('asset=sample%2Freasoning');
    expect(search()).toContain('view=spec');
    expect(within(dialog).getByText('sample/reasoning')).toBeTruthy();
    expect(dialog.querySelector('[data-asset-view="spec"]')?.getAttribute('data-asset-id')).toBe(
      'sample/reasoning'
    );
    expect(document.querySelector('tr[data-asset-id="sample/reasoning"]')).toBeTruthy();
    expect(within(dialog).getByText('1,000,000 Token')).toBeTruthy();
    expect(within(dialog).getByText('实际可用能力与限额由接入的供应商配置决定。')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: '价格与来源' }));
    expect(search()).toContain('view=prices');
    expect(dialog.querySelector('[data-asset-view="prices"]')?.getAttribute('data-asset-id')).toBe(
      'sample/reasoning'
    );
    expect(within(dialog).getByText('sample/reasoning')).toBeTruthy();
    expect(within(dialog).getAllByText('每 1,000,000 Token').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('CNY 2.00')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: '官方价格页 ↗' }).getAttribute('href')).toBe(
      'https://example.com/models/reasoning/pricing'
    );
    expect(within(dialog).getByRole('link', { name: '官方模型文档 ↗' }).getAttribute('href')).toBe(
      'https://example.com/models/reasoning'
    );

    fireEvent.click(within(dialog).getByRole('button', { name: /关闭|Close/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(search()).toContain('asset=sample%2Freasoning');
    expect(search()).not.toContain('view=');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '示例推理模型' }));
    expect(
      document.querySelector('tr[data-asset-id="sample/reasoning"]')?.getAttribute('aria-current')
    ).toBe('true');
  });

  it.each([true, false])(
    'shows a pricing note without a quote (sources: %s)',
    async (hasSources) => {
      const model = asset('sample/reasoning', {
        pricingNote: ' 按接入供应商价格配置。 ',
        officialPrices: []
      });
      model.sources = hasSources
        ? model.sources.map((source) => ({
            ...source,
            kind: source.supportsReleaseDate ? 'vendor_release' : 'vendor_api_catalog'
          }))
        : [];
      hub.current.data = {
        catalog: { models: [model] },
        meta: {
          state: 'live',
          checkedAt: '2026-11-05T02:30:00.000Z',
          publicUrl: 'https://hub.example/models',
          revision: 'a'.repeat(64)
        }
      };
      renderCatalog('/center/model-specs?asset=sample%2Freasoning&view=prices');
      const detail = within(await screen.findByRole('dialog'));
      expect(detail.getByText('暂无公开价格')).toBeTruthy();
      expect(detail.getByText('按接入供应商价格配置。')).toBeTruthy();
      expect(detail.queryByRole('table')).toBeNull();
      if (hasSources) {
        expect(detail.getByRole('link', { name: '官方 API 模型目录 ↗' })).toBeTruthy();
        expect(detail.getByRole('link', { name: '官方发布公告 ↗' })).toBeTruthy();
      } else {
        expect(detail.getByText('暂无已核验来源')).toBeTruthy();
      }
    }
  );

  it('keeps a directly opened asset on its page after returning to the list', async () => {
    hub.current.data = {
      catalog: {
        models: Array.from({ length: 11 }, (_, index) =>
          asset(index === 10 ? 'sample/last' : `sample/item-${index}`, {
            displayName: index === 10 ? '最后一项资产' : `资产 ${index}`
          })
        )
      },
      meta: {
        state: 'live',
        checkedAt: '2026-11-05T02:30:00.000Z',
        publicUrl: 'https://hub.example/models',
        revision: 'b'.repeat(64)
      }
    };
    renderCatalog('/center/model-specs?size=10&asset=sample%2Flast&view=spec');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('sample/last')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: /关闭|Close/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(search()).toContain('page=2'));
    expect(screen.getByText('sample/last')).toBeTruthy();
    expect(
      document.querySelector('tr[data-asset-id="sample/last"]')?.getAttribute('aria-current')
    ).toBe('true');
  });

  it('names the document modality instead of its raw code', async () => {
    hub.current.data = {
      catalog: {
        models: [asset('sample/reasoning', { modalities: ['text', 'image', 'document'] })]
      },
      meta: {
        state: 'live',
        checkedAt: '2026-11-05T02:30:00.000Z',
        publicUrl: 'https://hub.example/models',
        revision: 'd'.repeat(64)
      }
    };
    renderCatalog('/center/model-specs?asset=sample%2Freasoning&view=spec');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('文本、图像、文档')).toBeTruthy();
    expect(within(dialog).queryByText(/document/)).toBeNull();
  });

  it('reports a missing asset without substituting another identifier', async () => {
    hub.current.data = {
      catalog: { models: [asset('sample/reasoning')] },
      meta: {
        state: 'live',
        checkedAt: '2026-11-05T02:30:00.000Z',
        publicUrl: 'https://hub.example/models',
        revision: 'c'.repeat(64)
      }
    };
    renderCatalog('/center/model-specs?asset=missing%2Fmodel&view=spec');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('未找到标准资产')).toBeTruthy();
    expect(dialog.querySelector('[data-asset-id="missing/model"]')).toBeTruthy();
    expect(within(dialog).queryByText('sample/reasoning')).toBeNull();
  });

  it('can reveal the original asset again when the current filter hides it', async () => {
    hub.current.data = {
      catalog: {
        models: [asset('sample/reasoning'), asset('sample/vision', { displayName: '示例视觉模型' })]
      },
      meta: {
        state: 'live',
        checkedAt: '2026-11-05T02:30:00.000Z',
        publicUrl: 'https://hub.example/models',
        revision: 'd'.repeat(64)
      }
    };
    renderCatalog('/center/model-specs?asset=sample%2Freasoning');
    await waitFor(() =>
      expect(
        document.querySelector('tr[data-asset-id="sample/reasoning"]')?.getAttribute('aria-current')
      ).toBe('true')
    );
    fireEvent.change(screen.getByLabelText('搜索模型、发布方或能力'), {
      target: { value: '视觉' }
    });
    expect(await screen.findByText('当前筛选没有 sample/reasoning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '显示该资产' }));
    await waitFor(() => expect(screen.getByText('sample/reasoning')).toBeTruthy());
    expect(
      document.querySelector('tr[data-asset-id="sample/reasoning"]')?.getAttribute('aria-current')
    ).toBe('true');
  });
});
