import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { render, within } from '@testing-library/react';
import type { CommunityModelAsset } from '@keeco/shared/hooks/useCommunityModelHub';
import type { ModelSpecView } from '@keeco/shared/api';
import {
  AssetDetail,
  AssetPriceDetail,
  filterModelSpecs,
  formatOfficialTokenLimit,
  formatReferenceAmount,
  formatReferenceUnit,
  pageForAsset,
  sourceKindLabel
} from './ModelSpecsPage';

const model: ModelSpecView = {
  id: 'zai/glm-5.2',
  vendor: 'zai',
  publisher: 'Z.AI',
  officialName: 'GLM-5.2',
  baseModelName: 'GLM-5.2',
  displayName: 'GLM-5.2',
  modelTypes: ['推理模型'],
  modelFeatures: ['Reasoning', 'Tools'],
  modalities: ['text'],
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  modelSource: 'open',
  description: '旗舰模型',
  openDocUrl: 'https://docs.z.ai/guides/llm/glm-5.2',
  releaseDate: '2026-07-01',
  status: 'stable',
  builtin: true
};

const asset: CommunityModelAsset = {
  ...model,
  modelIds: ['zai/glm-5.2'],
  defaultModelId: 'zai/glm-5.2',
  aliases: [],
  strengths: [],
  pricingNote: '',
  officialPrices: [],
  sources: []
};

it('shows the model asset description in the spec view, matching the tenant asset detail', () => {
  const { container } = render(
    createElement(AssetDetail, {
      asset,
      publicUrl: 'https://example.org',
      checkedAt: '2026-12-20T00:00:00.000Z',
      view: 'spec',
      onView: () => {}
    })
  );
  // The tenant ModelDetailPage renders the asset description as its own 描述
  // row; the platform asset spec view must not drop it.
  const term = [...container.querySelectorAll('dt')].find((node) => node.textContent === '描述');
  expect(term).toBeTruthy();
  expect(term!.nextElementSibling?.textContent).toContain('旗舰模型');
});

it('names model types and capabilities in the UI language instead of leaking raw codes', () => {
  const { container } = render(
    createElement(AssetDetail, {
      asset,
      publicUrl: 'https://example.org',
      checkedAt: '2026-12-20T00:00:00.000Z',
      view: 'spec',
      onView: () => {}
    })
  );
  const fields = new Map(
    [...container.querySelectorAll('dt')].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent ?? ''
    ])
  );
  expect(fields.get('模型类型')).toBe('推理模型');
  expect(fields.get('模型能力')).toBe('推理、工具调用');
  expect(container.textContent).not.toMatch(/\bReasoning\b|\bTools\b/);
});

it('names unknown modalities and source kinds in Chinese instead of leaking raw codes', () => {
  expect(sourceKindLabel('future_source')).toBe('其他资料来源');
  const { container } = render(
    createElement(AssetDetail, {
      asset: { ...asset, modalities: ['text', 'future_modality'] },
      publicUrl: 'https://example.org',
      checkedAt: '2026-12-20T00:00:00.000Z',
      view: 'spec',
      onView: () => {}
    })
  );
  const fields = new Map(
    [...container.querySelectorAll('dt')].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent ?? ''
    ])
  );
  expect(fields.get('模态')).toBe('文本、其他模态');
  expect(container.textContent).not.toContain('future_modality');
});

describe('ModelSpecsPage helpers', () => {
  it('filters platform assets across identity and descriptive fields', () => {
    expect(
      filterModelSpecs([model], { keyword: '旗舰', status: 'all', modelSource: 'all' })
    ).toEqual([model]);
    expect(
      filterModelSpecs([model], { keyword: '', status: 'preview', modelSource: 'all' })
    ).toEqual([]);
  });

  it('renders officially undisclosed token limits without inventing zero-token limits', () => {
    expect(formatOfficialTokenLimit(0)).toBe('未公布');
    expect(formatOfficialTokenLimit(128_000)).toBe('128,000');
  });
});

it('keeps contract test prices in their original currencies, units and validity groups', () => {
  // Contract fixtures only. These are not published model prices.
  const base: CommunityModelAsset['officialPrices'][number] = {
    dimension: 'input',
    amount: '0.000012345',
    currency: 'USD',
    unit: 'tokens',
    unitQuantity: 1000000,
    modelVersion: '契约测试版本',
    region: '测试地区',
    conditions: '契约测试条件 A',
    effectiveFrom: '2026-01-01',
    effectiveTo: '2026-06-30',
    sourceUrl: 'https://example.test/test-price',
    checkedAt: '2026-01-02'
  };
  const { getAllByRole, getByRole, unmount } = render(
    createElement(AssetPriceDetail, {
      prices: [
        base,
        { ...base, dimension: 'output', amount: '0', currency: 'CNY', unitQuantity: 1000 },
        {
          ...base,
          conditions: '契约测试条件 B',
          dimension: 'request',
          unit: 'requests',
          unitQuantity: 1
        },
        { ...base, effectiveFrom: '2026-07-01', effectiveTo: null }
      ],
      sources: []
    })
  );
  try {
    const tables = getAllByRole('table', { name: '公开参考价格' });
    expect(tables).toHaveLength(3);
    expect(
      within(tables[0]!)
        .getAllByRole('row')
        .map((row) => Array.from(row.children, (cell) => cell.textContent))
    ).toEqual([
      ['计费项', '金额', '单位'],
      ['输入', 'USD 0.000012345', '每 1,000,000 Token'],
      ['输出', 'CNY 0', '每 1,000 Token']
    ]);
    const groups = tables.map((table) => table.parentElement!);
    expect(groups[0]!.textContent).toContain('契约测试版本 · 测试地区 · 契约测试条件 A');
    expect(groups[0]!.textContent).toContain('2026-01-01 起生效 · 至 2026-06-30');
    expect(groups[0]!.textContent).toContain('适用条件');
    expect(groups[0]!.textContent).toContain('契约测试条件 A');
    expect(groups[1]!.textContent).toContain('契约测试条件 B');
    expect(within(tables[1]!).getByText('每 1 次')).toBeTruthy();
    expect(groups[2]!.textContent).toContain('2026-07-01 起生效 · 截止日期未公布');
    expect(getByRole('link', { name: '官方价格页 ↗' }).getAttribute('href')).toBe(base.sourceUrl);
    expect(getByRole('region', { name: '资料来源' }).textContent).toContain('核验于 2026-01-02');
    expect(getByRole('region', { name: '资料来源' }).textContent).toContain(
      'example.test/test-price'
    );
  } finally {
    unmount();
  }
});

it('shows missing price, unit and source instead of inventing them', () => {
  expect(formatReferenceAmount({ currency: 'CNY', amount: '' })).toBe('未公布');
  expect(formatReferenceUnit({ unit: '', unitQuantity: 1000 })).toBe('未公布');
  expect(formatReferenceUnit({ unit: 'tokens', unitQuantity: 0 })).toBe('未公布');
  expect(pageForAsset(['a', 'b', 'c'], 'c', 2)).toBe(2);
  const { getByText, queryByRole, unmount } = render(
    createElement(AssetPriceDetail, {
      prices: [
        {
          dimension: 'input',
          amount: '2.00',
          currency: 'CNY',
          unit: 'tokens',
          unitQuantity: 1000000,
          modelVersion: '',
          region: '',
          conditions: '',
          effectiveFrom: null,
          effectiveTo: null,
          sourceUrl: '',
          checkedAt: ''
        }
      ],
      sources: []
    })
  );
  try {
    expect(getByText('未公布 · 未公布 · 未公布')).toBeTruthy();
    expect(getByText('生效日期未公布 · 截止日期未公布 · 来源未核验')).toBeTruthy();
    expect(getByText('CNY 2.00')).toBeTruthy();
    expect(getByText('每 1,000,000 Token')).toBeTruthy();
    expect(getByText('价格来源未公布')).toBeTruthy();
    expect(getByText('暂无资料来源')).toBeTruthy();
    expect(queryByRole('link')).toBeNull();
  } finally {
    unmount();
  }
});
