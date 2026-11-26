import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowserToolbar } from './BrowserToolbar';

const key = 'keeco.browser.preferences.v1:guest';
afterEach(() => {
  cleanup();
  localStorage.removeItem(key);
  vi.restoreAllMocks();
});
async function settings() {
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '浏览器设置' }));
  return screen.findByRole('dialog', { name: '浏览器设置' });
}

it('validates a home address before saving and navigates only when Home is pressed', async () => {
  const navigate = vi.fn();
  render(<BrowserToolbar address="https://example.test/current" onNavigate={navigate} />);
  const dialog = await settings();
  fireEvent.click(within(dialog).getByRole('switch', { name: '显示主页按钮' }));
  const input = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '主页地址' });
  for (const value of [
    'javascript:alert(1)',
    'https://user:secret@example.test/',
    'search words'
  ]) {
    fireEvent.change(input, { target: { value } });
    fireEvent.submit(input.form!);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key)!).homeAddress).toBe('');
  }
  fireEvent.change(input, { target: { value: 'docs.example.test/guide' } });
  fireEvent.submit(input.form!);
  expect(JSON.parse(localStorage.getItem(key)!).homeAddress).toBe(
    'https://docs.example.test/guide'
  );
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '打开主页' }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith('https://docs.example.test/guide');
});

it('keeps changes recoverable when storage fails, then resets and undoes only browser preferences', async () => {
  const previous = { searchEngine: 'Bing', fullAddress: true, showAgentPointer: false };
  localStorage.setItem(key, JSON.stringify(previous));
  localStorage.setItem('browser-settings-unrelated-test', 'keep');
  try {
    render(<BrowserToolbar onNavigate={vi.fn()} />);
    const dialog = await settings();
    fireEvent.click(within(dialog).getByRole('button', { name: '智能体协作' }));
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const pointer = within(dialog).getByRole('switch', { name: '显示智能体光标' });
    fireEvent.click(pointer);
    expect(pointer.getAttribute('aria-checked')).toBe('false');
    expect((await screen.findByRole('alert')).textContent).toContain('未保存');
    write.mockRestore();
    fireEvent.click(within(dialog).getByRole('button', { name: '隐私与重置' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复默认设置' }));
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      searchEngine: 'Google',
      fullAddress: false,
      showAgentPointer: true
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '撤销重置' }));
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject(previous);
    expect(localStorage.getItem('browser-settings-unrelated-test')).toBe('keep');
  } finally {
    localStorage.removeItem('browser-settings-unrelated-test');
  }
});

it('searches settings by their visible controls and reports no matches', async () => {
  render(<BrowserToolbar onNavigate={vi.fn()} />);
  const dialog = await settings();
  const search = within(dialog).getByRole('searchbox', { name: '搜索浏览器设置' });
  fireEvent.change(search, { target: { value: '光标' } });
  expect(within(dialog).getByRole('switch', { name: '显示智能体光标' })).toBeTruthy();
  fireEvent.change(search, { target: { value: 'no-such-setting' } });
  expect(within(dialog).getByText('没有匹配的设置项')).toBeTruthy();
});
