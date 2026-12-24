import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowserTabStart } from './BrowserTabStart';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const resource: InteractionResourceSummary = {
  resourceId: 'browser-resource',
  kind: 'browser',
  status: 'active',
  fence: 1,
  createdAt: '2026-11-13T00:00:00Z',
  updatedAt: '2026-11-13T00:00:00Z'
};
function submit() {
  fireEvent.change(screen.getByRole('textbox', { name: '浏览器地址' }), {
    target: { value: 'example.com' }
  });
  fireEvent.click(screen.getByRole('button', { name: '打开网页' }));
}
it('offers settings before launch and remembers the address engine without a Google sign-in entry', async () => {
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const props = { onOpen: () => true, sessionId: 'current-session' };
  const key = 'keeco.browser.preferences.v1:guest';
  try {
    const view = render(<BrowserTabStart {...props} />);
    expect(screen.queryByRole('button', { name: '登录 Google' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    const settings = await screen.findByRole('menuitem', { name: '浏览器设置' });
    expect(screen.queryByRole('menuitem', { name: '登录 Google' })).toBeNull();
    fireEvent.click(settings);
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: '默认搜索引擎' }));
    fireEvent.click(
      await screen.findByText('Bing', { selector: '.ant-select-item-option-content' })
    );
    expect(JSON.parse(localStorage.getItem(key)!).searchEngine).toBe('Bing');
    fireEvent.click(screen.getByRole('button', { name: '外观与显示' }));
    fireEvent.click(screen.getByRole('switch', { name: '显示完整网址' }));
    expect(launch).not.toHaveBeenCalled();
    view.unmount();
    render(<BrowserTabStart {...props} />);
    expect(screen.getByPlaceholderText('搜索 Bing 或输入网址')).toBeTruthy();
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: '浏览器地址' });
    fireEvent.change(input, { target: { value: 'A & B' } });
    fireEvent.submit(input.form!);
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith({
        kind: 'browser',
        url: 'https://www.bing.com/search?q=A+%26+B',
        sessionId: props.sessionId
      })
    );
  } finally {
    localStorage.removeItem(key);
  }
});
it('uses the selected engine on the new-tab search page and leaves a blank tab local', async () => {
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const key = 'keeco.browser.preferences.v1:guest';
  try {
    localStorage.setItem(key, JSON.stringify({ searchEngine: 'Baidu' }));
    const view = render(<BrowserTabStart onOpen={() => true} />);
    const search = screen.getByRole<HTMLInputElement>('searchbox', { name: '百度 搜索' });
    fireEvent.change(search, { target: { value: 'C++ 文档' } });
    expect(launch).not.toHaveBeenCalled();
    fireEvent.submit(search.form!);
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith({
        kind: 'browser',
        url: 'https://www.baidu.com/s?wd=C%2B%2B+%E6%96%87%E6%A1%A3'
      })
    );
    view.unmount();
    launch.mockClear();
    localStorage.setItem(key, JSON.stringify({ newTabPage: 'blank' }));
    render(<BrowserTabStart onOpen={() => true} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('textbox', { name: '浏览器地址' })).toBeTruthy();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem(key);
  }
});
it('keeps Google Search local until submission, then opens the encoded query in the same session', async () => {
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const open = vi.fn(() => true);
  render(<BrowserTabStart onOpen={open} sessionId="current-session" />);
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Google 搜索' });
  fireEvent.submit(search.form!);
  fireEvent.change(search, { target: { value: '  例子 C++ & C#  ' } });
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '使用 Google 搜索' }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  const url = new URL('https://www.google.com/search');
  url.searchParams.set('q', '例子 C++ & C#');
  expect(launch).toHaveBeenCalledExactlyOnceWith({
    kind: 'browser',
    sessionId: 'current-session',
    url: url.href
  });
});

it.each([
  ['KeeCo', 'https://www.google.com/search?q=KeeCo'],
  [
    'site:example.com 文档',
    'https://www.google.com/search?q=site%3Aexample.com+%E6%96%87%E6%A1%A3'
  ],
  ['docs.example.org/a?q=x', 'https://docs.example.org/a?q=x'],
  ['localhost:9900', 'https://localhost:9900'],
  ['[::1]:8080/app', 'https://[::1]:8080/app'],
  ['http://devbox:9900', 'http://devbox:9900']
])('resolves address-bar input %s', async (value, url) => {
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  render(<BrowserTabStart onOpen={() => true} />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '浏览器地址' });
  fireEvent.change(input, { target: { value } });
  fireEvent.submit(input.form!);
  await waitFor(() => expect(launch).toHaveBeenCalledExactlyOnceWith({ kind: 'browser', url }));
});

it('keeps an unsupported address out of search and accepts the next valid edit', async () => {
  const launch = vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  render(<BrowserTabStart onOpen={() => true} />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '浏览器地址' });
  fireEvent.change(input, { target: { value: 'file:///private/notes' } });
  fireEvent.submit(input.form!);
  expect(input.validity.customError).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'example.com' } });
  expect(input.validity.customError).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '打开网页' }));
  await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
});

it('opens the address directly without browsing other resource sessions', async () => {
  const list = vi.spyOn(interactionsApi, 'listResources');
  vi.spyOn(interactionsApi, 'launch').mockResolvedValue(resource);
  const open = vi.fn(() => true);
  render(<BrowserTabStart onOpen={open} />);
  submit();
  await waitFor(() =>
    expect(open).toHaveBeenCalledWith({
      ...resource,
      url: 'https://example.com',
      title: 'https://example.com'
    })
  );
  expect(list).not.toHaveBeenCalled();
});
it('opens the workspace tab at the browser’s committed redirect address', async () => {
  const url = 'https://example.org/redirected';
  vi.spyOn(interactionsApi, 'launch').mockResolvedValue({ ...resource, url });
  const open = vi.fn(() => true);
  render(<BrowserTabStart onOpen={open} />);
  submit();
  await waitFor(() => expect(open).toHaveBeenCalledWith({ ...resource, url, title: url }));
});
it('closes the newly created browser when its originating tab has gone away', async () => {
  let complete!: (value: InteractionResourceSummary) => void;
  vi.spyOn(interactionsApi, 'launch').mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const stop = vi
    .spyOn(interactionsApi, 'stop')
    .mockResolvedValue({ stopped: true, stopConfirmed: true, leftovers: [] });
  const open = vi.fn(() => true);
  const view = render(<BrowserTabStart onOpen={open} />);
  submit();
  view.unmount();
  await act(async () => complete(resource));
  expect(open).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledWith(resource.resourceId, 'browser-tab-closed-during-launch');
});
it('keeps the failed address editable and retries the explicit navigation', async () => {
  const launch = vi
    .spyOn(interactionsApi, 'launch')
    .mockRejectedValueOnce(new Error('无法连接网页'))
    .mockResolvedValue(resource);
  const open = vi.fn(() => true);
  render(<BrowserTabStart onOpen={open} />);
  submit();
  const reload = screen.getByRole('button', { name: '刷新' });
  expect(reload.getAttribute('aria-busy')).toBe('true');
  expect(screen.queryByText('正在打开…')).toBeNull();
  expect((await screen.findByRole('alert')).textContent).toContain('无法连接网页');
  expect(reload.getAttribute('aria-busy')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '打开网页' }));
  expect(reload.getAttribute('aria-busy')).toBe('true');
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(reload.getAttribute('aria-busy')).toBe('false');
  expect(launch).toHaveBeenCalledTimes(2);
});

it('parses navigation and search on browsers without URL.canParse', async () => {
  const { browserAddressTarget } = await import('@keeco/shared/browserAddress');
  const saved = Object.getOwnPropertyDescriptor(URL, 'canParse');
  Object.defineProperty(URL, 'canParse', { value: undefined, configurable: true });
  try {
    expect(browserAddressTarget('example.org')?.url).toBe('https://example.org');
    expect(browserAddressTarget('https://')).toBeNull();
    expect(browserAddressTarget('two words')?.kind).toBe('search');
  } finally {
    if (saved) Object.defineProperty(URL, 'canParse', saved);
    else Reflect.deleteProperty(URL, 'canParse');
  }
});
