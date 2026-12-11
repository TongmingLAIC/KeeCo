import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { ToolPanel, ToolPanelProvider } from './ToolPanel';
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
    <ToolPanelProvider>
      <MemoryRouter initialEntries={[entry]}>
        <WorkspaceCapabilityMenu active={false} />
        <ToolPanel />
        <Location />
      </MemoryRouter>
    </ToolPanelProvider>
  );
}

beforeEach(() => {
  // The panel persists its open flag; one test's dock must not leak into the next.
  localStorage.clear();
});

it('opens the market main tab of the dock panel in place', () => {
  mount('/session/one');
  const entry = screen.getByRole('button', { name: '能力市场' });
  entry.focus();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(entry.hasAttribute('aria-haspopup')).toBe(false);
  fireEvent.click(entry);
  // The market tab opens beside the conversation; the route stays untouched.
  expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('插件目录面板')).toBeTruthy();
  expect(screen.getByLabelText('地址').textContent).toBe('/session/one');
});

it('keeps the direct catalog link for hosts without the dock panel', () => {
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
    <ToolPanelProvider>
      <MemoryRouter>
        <WorkspaceCapabilityMenu active updateCount={2} />
        <ToolPanel />
      </MemoryRouter>
    </ToolPanelProvider>
  );
  const entry = screen.getByRole('button', { name: /能力市场/ });
  fireEvent.mouseEnter(entry);
  fireEvent.focus(entry);
  expect((await screen.findByRole('tooltip')).textContent).toBe('能力市场 · 2 个插件可更新');
  expect(screen.queryByRole('button', { name: '更新' })).toBeNull();
});
