import type { ReactElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '../../../shared/i18n';
import { CommunityProductDetail, CommunityProductList } from './CommunityVisual';
import type { PluginDisplayDocument } from './display';

afterEach(cleanup);

const rendered = (node: ReactElement) => render(node, { wrapper: MemoryRouter });

const item: PluginDisplayDocument = {
  schemaVersion: 'tlaic.plugin.display/v1',
  product: {
    sourceNamespace: 'enterprise',
    packageKey: 'search',
    name: '资料检索',
    summary: '检索获准资料',
    publisher: 'KeeCo',
    publisherOrigin: 'third-party',
    distributionSource: 'enterprise',
    delivery: 'remote',
    sceneTags: [],
    contracts: []
  },
  release: null,
  context: { kind: 'selector', health: 'available', selected: false, configuration: 'optional' },
  actions: []
};

describe('Community visual baselines', () => {
  it('shows an empty directory when the host has no products and offers only working entries', () => {
    const { rerender } = rendered(<CommunityProductList documents={[]} groupByCapability />);
    expect(screen.getByRole('heading', { name: '暂无可用插件' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '灵玑专区' })).toBeNull();
    rerender(<CommunityProductList documents={[item]} groupByCapability />);
    expect(screen.getByRole('heading', { name: '扩展插件' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /资料检索/ })).toBeNull();
    rerender(<CommunityProductList documents={[item]} onOpen={() => {}} />);
    expect(screen.getByRole('button', { name: /资料检索/ })).toBeTruthy();
  });

  it('updates names and summaries together in lists and details while preserving source identity', async () => {
    const document = structuredClone(item);
    document.product.i18n = {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': {
          name: '资料检索',
          summary: '检索获准访问的资料。',
          'tags.count': '1',
          'tags.0': '检索'
        },
        en: {
          name: 'Resource search',
          summary: 'Search authorized material.',
          'tags.count': '2',
          'tags.0': 'Search',
          'tags.1': 'Sources'
        }
      }
    };
    document.product.sceneTags = ['检索'];
    const original = structuredClone(document);
    const { container } = rendered(
      <>
        <CommunityProductList documents={[document]} />
        <CommunityProductDetail document={document} />
      </>
    );
    try {
      await act(() => i18n.changeLanguage('en-US'));
      expect(container.querySelector('.catalog-item__title')?.textContent).toBe('Resource search');
      expect(container.querySelector('.plugin-detail-identity h1')?.textContent).toContain(
        'Resource search'
      );
      expect(container.querySelector('.catalog-item__description')?.textContent).toBe(
        'Search authorized material.'
      );
      expect(container.querySelector('.plugin-detail-description')?.textContent).toBe(
        'Search authorized material.'
      );
      expect(screen.getByText('Search、Sources')).toBeTruthy();
      expect(document).toEqual(original);
    } finally {
      await act(() => i18n.changeLanguage('zh-CN'));
    }
  });

  it('renders the desktop catalog and detail surfaces', () => {
    const document = structuredClone(item);
    const { container } = rendered(
      <div data-viewport="desktop">
        <CommunityProductList documents={[document]} viewport="desktop" />
        <CommunityProductDetail document={document} viewport="desktop" />
      </div>
    );
    expect(container.querySelector('.plugin-catalog-list')?.getAttribute('data-viewport')).toBe(
      'desktop'
    );
    expect(container.querySelector('.plugin-product-detail')?.getAttribute('data-viewport')).toBe(
      'desktop'
    );
    expect(container.querySelector('.plugin-detail-document')).toBeTruthy();
    expect(screen.getAllByText('资料检索').length).toBeGreaterThan(0);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByLabelText('资源信息')).toBeTruthy();
    expect(screen.getAllByText('可用').length).toBeGreaterThan(0);
  });

  it('renders the narrow catalog and stacked detail surfaces', () => {
    const document = structuredClone(item);
    const { container } = rendered(
      <div data-viewport="narrow">
        <CommunityProductList documents={[document]} viewport="narrow" />
        <CommunityProductDetail document={document} viewport="narrow" />
      </div>
    );
    expect(container.querySelector('.plugin-catalog-list')?.getAttribute('data-viewport')).toBe(
      'narrow'
    );
    expect(container.querySelector('.plugin-product-detail')?.getAttribute('data-viewport')).toBe(
      'narrow'
    );
    expect(container.querySelector('.catalog-item')).toBeTruthy();
    expect(container.querySelector('.lk-card-button')).toBeNull();
  });
});
