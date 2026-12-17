import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { modelRoutingCatalogDetail, modelRoutingManagement } from './index';

const loaded = vi.hoisted(() => new Set<string>());
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('./ModelRoutingSettings', () => {
  loaded.add('settings');
  return { ModelRoutingSettings: () => null };
});
vi.mock('./ModelRoutingRecords', () => {
  loaded.add('records');
  return { ModelRoutingRecords: () => <h2>路由记录</h2> };
});

it('loads only the requested routing view when opening a disabled installation', async () => {
  const detail = modelRoutingCatalogDetail({
    pkg: { packageKey: '@keeco/plugins/model-routing', digest: 'routing' },
    serverIds: [],
    matchingIds: [],
    installed: true,
    enabledId: undefined,
    active: false,
    localOwner: true,
    management: true,
    manageAccounts: false,
    busy: false,
    onInstall: vi.fn(),
    onManage: vi.fn(),
    hostAccountConnection: null
  });
  expect(loaded.size).toBe(0);
  render(
    <MemoryRouter initialEntries={[modelRoutingManagement.href + '&view=records']}>
      {detail?.leadingSections?.[0]?.children}
    </MemoryRouter>
  );
  expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
  expect(await screen.findByRole('heading', { name: '路由记录' })).toBeTruthy();
  expect(loaded).toEqual(new Set(['records']));
});
