import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { communityCatalogDetail } from './catalogDetail';

vi.mock('./connection', async (load) => ({
  ...(await load<typeof import('./connection')>()),
  useCommunityConnection: () => ({
    isSuccess: true,
    data: { enabled: true, credentialStorage: true, account: null }
  })
}));
afterEach(cleanup);

it.each([false, true])(
  'keeps the community introduction after its markets (management: %s)',
  (management) => {
    const detail = communityCatalogDetail({
      pkg: {
        packageKey: '@keeco/plugins/linkee-community',
        builtin: 'linkee-community',
        digest: 'community'
      },
      serverIds: [],
      matchingIds: ['installation'],
      installed: true,
      enabledId: 'installation',
      active: true,
      localOwner: true,
      management,
      manageAccounts: true,
      busy: false,
      onInstall: vi.fn(),
      onManage: vi.fn(),
      hostAccountConnection: null
    });
    render(
      <MemoryRouter>
        {detail?.accounts}
        {detail?.body}
      </MemoryRouter>
    );
    expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
      '连接与授权',
      '社区市场',
      '关于灵玑社区'
    ]);
  }
);
