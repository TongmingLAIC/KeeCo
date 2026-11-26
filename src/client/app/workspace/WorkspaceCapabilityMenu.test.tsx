import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it } from 'vitest';
import { WorkspaceCapabilityMenu } from './WorkspaceCapabilityMenu';

function Location() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
}

it('opens the capability workspace by link without a hover or focus menu', () => {
  render(
    <MemoryRouter>
      <WorkspaceCapabilityMenu active={false} />
      <Location />
    </MemoryRouter>
  );
  const entry = screen.getByRole('link', { name: '能力' });
  fireEvent.mouseEnter(entry);
  entry.focus();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(entry.hasAttribute('aria-haspopup')).toBe(false);
  fireEvent.click(entry);
  expect(screen.getByLabelText('地址').textContent).toBe('/market/plugins');
});

it('restores the retained category and its query rather than resetting navigation', () => {
  render(
    <MemoryRouter>
      <WorkspaceCapabilityMenu active to="/market/mcp?search=文档&section=installed" />
      <Location />
    </MemoryRouter>
  );
  const entry = screen.getByRole('link', { name: '能力' });
  expect(entry.getAttribute('aria-current')).toBe('page');
  fireEvent.click(entry);
  expect(screen.getByLabelText('地址').textContent).toBe(
    '/market/mcp?search=文档&section=installed'
  );
});

it('shows available updates in the capability link tooltip', async () => {
  render(
    <MemoryRouter>
      <WorkspaceCapabilityMenu active updateCount={2} />
    </MemoryRouter>
  );
  const entry = screen.getByRole('link', { name: '能力' });
  expect(entry.textContent).toContain('2');
  fireEvent.focus(entry);
  expect((await screen.findByRole('tooltip')).textContent).toBe('能力 · 2 个插件可更新');
  expect(screen.queryByRole('button', { name: '更新' })).toBeNull();
});
