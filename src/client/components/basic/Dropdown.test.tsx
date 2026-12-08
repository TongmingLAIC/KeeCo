import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Dropdown } from './Dropdown';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';

afterEach(() => vi.unstubAllGlobals());

it('opens its menu as a bottom sheet below the mobile breakpoint and returns focus', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === MOBILE_FORM_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  const remove = vi.fn();
  render(
    <Dropdown
      trigger={['click']}
      menu={{ items: [{ key: 'remove', label: '删除' }], onClick: remove }}
    >
      <button aria-label="更多操作">⋯</button>
    </Dropdown>
  );
  const trigger = screen.getByRole('button', { name: '更多操作' });
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '更多操作' });
  expect(dialog.querySelector('[role="menu"]')).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
  expect(remove).toHaveBeenCalledOnce();
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
  expect(document.activeElement).toBe(trigger);
});
