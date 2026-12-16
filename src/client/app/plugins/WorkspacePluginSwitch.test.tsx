import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { WorkspacePluginSwitch } from './WorkspacePluginSwitch';

const user = vi.hoisted(() => ({ accountId: 'one' }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user }) }));
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  user.accountId = 'one';
});

const name = '在工作台左下角显示';
const control = () => screen.getByRole('switch', { name });

it('shows the saved shortcut preference only for its account and package', () => {
  const view = render(<WorkspacePluginSwitch packageKey="boards" />, { wrapper: App });
  expect(control().getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByText(name));
  expect(control().getAttribute('aria-checked')).toBe('true');
  view.rerender(<WorkspacePluginSwitch packageKey="meetings" />);
  expect(control().getAttribute('aria-checked')).toBe('false');
  user.accountId = 'two';
  view.rerender(<WorkspacePluginSwitch packageKey="boards" />);
  expect(control().getAttribute('aria-checked')).toBe('false');
  user.accountId = 'one';
  view.rerender(<WorkspacePluginSwitch packageKey="boards" disabled />);
  expect(control().getAttribute('aria-checked')).toBe('true');
  expect(control().hasAttribute('disabled')).toBe(true);
  user.accountId = '';
  view.rerender(<WorkspacePluginSwitch packageKey="boards" />);
  expect(screen.queryByRole('switch')).toBeNull();
});

it('keeps the saved value and shows a retry message if storage refuses the write', async () => {
  render(<WorkspacePluginSwitch packageKey="boards" />, { wrapper: App });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  fireEvent.click(control());
  expect(await screen.findByText('设置未保存，请检查本机存储后重试。')).toBeTruthy();
  expect(control().getAttribute('aria-checked')).toBe('false');
  fireEvent.click(control());
  expect(control().getAttribute('aria-checked')).toBe('true');
});
