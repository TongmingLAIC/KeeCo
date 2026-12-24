import { describe, expect, it, vi } from 'vitest';
import {
  modelCatalogPath,
  modelDetailPath,
  openModelDetailInNewTab
} from './modelDetailNavigation';

describe('modelDetailNavigation', () => {
  it('builds the tenant model detail path with id query', () => {
    expect(modelDetailPath('TenantA', 'model-1')).toBe('/tenant/models?tid=TenantA&id=model-1');
  });

  it('restores the catalog query without replaying detail or create operations', () => {
    const search = new URLSearchParams({
      tid: 'obsolete',
      id: 'old',
      section: 'price',
      create: 'provider-model',
      q: '模型',
      provider: 'provider-1',
      status: 'enabled',
      modelSource: 'closed',
      details: '1',
      page: '2',
      pageSize: '10',
      sort: 'displayName',
      order: 'asc'
    });
    const detail = new URL(modelDetailPath('TenantA', 'model-1', search), 'https://example.test');
    const back = new URL(modelCatalogPath('TenantA', detail.searchParams), detail);
    expect(Object.fromEntries(back.searchParams)).toEqual({
      tid: 'TenantA',
      q: '模型',
      provider: 'provider-1',
      status: 'enabled',
      modelSource: 'closed',
      details: '1',
      page: '2',
      pageSize: '10',
      sort: 'displayName',
      order: 'asc'
    });
  });

  it('opens the detail page in a new browser tab', () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    openModelDetailInNewTab('TenantA', 'model-1');
    expect(open).toHaveBeenCalledWith(
      '/tenant/models?tid=TenantA&id=model-1',
      '_blank',
      'noopener,noreferrer'
    );
  });
});
