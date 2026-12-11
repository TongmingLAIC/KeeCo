import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceMainTabsProvider } from './WorkspaceMainTabs';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'owner', accountId: 'owner', tenantId: 'local' }
  })
}));
vi.mock('../pages/usePluginUpdates', () => ({
  usePluginUpdates: () => ({ data: { packageKeys: [] } })
}));
vi.mock('../pages/PluginLibraryPage', () => ({
  PluginLibraryPage: () => <div>插件目录面板</div>
}));

function Location() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
}

function mount(entry = '/') {
  return render(
    <WorkspaceMainTabsProvider>
      <MemoryRouter initialEntries={[entry]}>
        <WorkspaceCapabilityMenu active={false} />
        <Location />
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
});

it('opens the session window market main tab in place', () => {
  mount('/session/one');
  const entry = screen.getByRole('button', { name: '能力市场' });
  entry.focus();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(entry.hasAttribute('aria-haspopup')).toBe(false);
  fireEvent.click(entry);
  // The open request dispatches into the session window; this rail stays put.
  expect(screen.getByLabelText('地址').textContent).toBe('/session/one');
});

it('keeps the direct catalog link for hosts without the main-tab host', () => {
  render(
    <MemoryRouter>
      <WorkspaceCapabilityMenu active />
      <Location />
    </MemoryRouter>
  );
  const entry = screen.getByRole('link', { name: '能力市场' });
  expect(entry.getAttribute('aria-current')).toBe('page');
  expect(entry.getAttribute('href')).toBe('/market/plugins');
});

it('shows available updates in the capability link tooltip', async () => {
  render(
    <WorkspaceMainTabsProvider>
      <MemoryRouter>
        <WorkspaceCapabilityMenu active updateCount={2} />
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
  const entry = screen.getByRole('button', { name: /能力市场/ });
  fireEvent.mouseEnter(entry);
  fireEvent.focus(entry);
  expect((await screen.findByRole('tooltip')).textContent).toBe('能力市场 · 2 个插件可更新');
  expect(screen.queryByRole('button', { name: '更新' })).toBeNull();
});
