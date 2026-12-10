import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@keeco/shared/i18n';
import { WorkspaceSearch } from './WorkspaceSearch';
import { applicationCatalog } from '../../shared/applications/catalog';
const api = vi.hoisted(() => ({
  query: vi.fn(),
  user: {
    id: 'owner',
    tenantId: 'personal',
    roles: [] as string[],
    productSurface: 'application' as 'application' | 'web'
  }
}));
vi.mock('@keeco/shared/api', () => ({ apiCommand: api.query }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: api.user }) }));
vi.mock('../../shared/auth/useManagementScopes', () => ({
  useManagementScopes: () => ({ scopes: [{ tenantId: 'enterprise', roles: api.user.roles }] })
}));
const first = {
  id: '01a12573-73a9-759e-8dfd-1510ea567fd3',
  kind: 'session',
  category: 'sessions',
  title: '发布计划',
  location: '产品发布',
  href: '/session/01a12573-73a9-759e-8dfd-1510ea567fd3',
  excerpt: '',
  updatedAt: '',
  matchedField: 'title'
};
const second = {
  ...first,
  id: '01a12573-73a9-759e-8dfd-1510ea567fd4',
  title: '发布复盘',
  href: '/session/01a12573-73a9-759e-8dfd-1510ea567fd4'
};
function Location() {
  return <output aria-label="当前路径">{useLocation().pathname}</output>;
}
function show(props: Partial<Parameters<typeof WorkspaceSearch>[0]> = {}) {
  const close = vi.fn();
  const view = render(
    <MemoryRouter>
      <WorkspaceSearch open signedIn onClose={close} onLogin={vi.fn()} {...props} />
      <Location />
    </MemoryRouter>
  );
  return { ...view, close };
}
const input = () => screen.getByRole('combobox', { name: '搜索工作空间内容' });
const results = () => within(screen.getByRole('listbox', { name: '搜索结果' }));
beforeEach(() => {
  api.query.mockResolvedValue({ items: [first, second], unavailable: [], hasMore: false });
});
afterEach(() => {
  cleanup();
  api.user.roles = [];
  api.user.productSurface = 'application';
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
it.each([
  { productSurface: 'application', desktop: false, visible: false },
  { productSurface: 'web', desktop: false, visible: true },
  { productSurface: 'web', desktop: true, visible: false }
] as const)(
  'lists management search entries for $productSurface with desktop=$desktop only when allowed',
  ({ productSurface, desktop, visible }) => {
    if (desktop) vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    api.user.roles = ['system_admin'];
    api.user.productSurface = productSurface;
    show();
    fireEvent.change(input(), { target: { value: '模型与供应商' } });
    expect(Boolean(results().queryByRole('option', { name: /模型与供应商/ }))).toBe(visible);
  }
);
it('shows recent conversations with project context and opens the keyboard selection', async () => {
  const { close } = show();
  await results().findByRole('option', { name: /发布计划/ });
  expect(api.query.mock.calls[0]?.[1]).toEqual({
    query: '',
    category: 'sessions',
    offset: 0,
    language: 'zh'
  });
  expect(results().getAllByText('产品发布')).toHaveLength(2);
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  expect(
    results()
      .getByRole('option', { name: /发布复盘/ })
      .getAttribute('aria-selected')
  ).toBe('true');
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(screen.getByLabelText('当前路径').textContent).toBe(second.href);
  expect(close).toHaveBeenCalledOnce();
});
it('ignores Enter during Chinese composition and supports direct result shortcuts', async () => {
  const { close } = show();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.getByRole('tablist', { name: '搜索范围' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '搜索文件' })).toBeNull();
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(input(), { key: '2', ctrlKey: true });
  expect(screen.getByLabelText('当前路径').textContent).toBe(second.href);
});
it('uses the backend for the selected scope, appends pages and rejects stale responses', async () => {
  let resolveOld!: (value: unknown) => void;
  api.query.mockImplementation((_path, body) =>
    body.query === '旧'
      ? new Promise((resolve) => {
          resolveOld = resolve;
        })
      : Promise.resolve({
          items: body.offset ? [second] : [first],
          unavailable: [],
          hasMore: !body.offset
        })
  );
  show();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  await results().findByRole('option', { name: /发布计划/ });
  fireEvent.click(screen.getByRole('button', { name: '加载更多结果' }));
  await results().findByRole('option', { name: /发布复盘/ });
  expect(api.query.mock.calls.at(-1)?.[1].offset).toBe(20);
  fireEvent.change(input(), { target: { value: '旧' } });
  await waitFor(() => expect(resolveOld).toBeDefined());
  const oldSignal = api.query.mock.calls.at(-1)?.[2].signal as AbortSignal;
  fireEvent.change(input(), { target: { value: '新' } });
  await results().findByRole('option', { name: /发布计划/ });
  expect(oldSignal.aborted).toBe(true);
  expect(api.query.mock.calls.at(-1)?.[1].category).toBe('sessions');
  resolveOld({ items: [second], unavailable: [], hasMore: false });
  await waitFor(() => expect(results().queryByRole('option', { name: /发布复盘/ })).toBeNull());
});
it('keeps the dialog open when the existing draft navigation guard blocks a result', async () => {
  const guard = vi.fn(() => false);
  const { close } = show({ beforeNavigate: guard });
  fireEvent.click(await results().findByRole('option', { name: /发布计划/ }));
  expect(guard).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByLabelText('当前路径').textContent).toBe('/');
});
it('retries failed requests without presenting failure as an empty result', async () => {
  api.query.mockRejectedValueOnce(new Error('offline'));
  show();
  await screen.findByRole('alert');
  expect(screen.queryByText('暂无最近记录')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await results().findByRole('option', { name: /发布计划/ });
});
it('switches search scope through category tabs and respects the search length limit', async () => {
  show();
  fireEvent.click(screen.getByRole('tab', { name: applicationCatalog.files.name }));
  await waitFor(() => expect(api.query.mock.calls.at(-1)?.[1].category).toBe('files'));
  expect(input().getAttribute('maxlength')).toBe('120');
  fireEvent.click(screen.getByRole('tab', { name: '知识库' }));
  await waitFor(() => expect(api.query.mock.calls.at(-1)?.[1].category).toBe('knowledge'));
  expect(document.activeElement).toBe(input());
});
it('updates scope tabs and unavailable category names when the interface language changes', async () => {
  api.query.mockResolvedValue({ items: [], unavailable: ['files'], hasMore: false });
  show();
  const warning = await screen.findByText(/部分内容暂时无法搜索/);
  expect(warning.textContent).toContain('文件');
  expect(screen.getByRole('tab', { name: '文件' })).toBeTruthy();

  try {
    await act(() => i18n.changeLanguage('en-US'));
    const translated = await screen.findByText(/Some content cannot be searched/);
    expect(translated.textContent).toContain('Files');
    expect(screen.getByRole('tab', { name: 'Files' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});
it('uses one global panel for quick actions and backend-supported categories', async () => {
  api.query.mockResolvedValue({
    items: [first],
    unavailable: [],
    hasMore: false,
    categories: ['sessions', 'files', 'projects']
  });
  show();
  await results().findByRole('option', { name: /发布计划/ });
  expect(screen.queryByRole('tab', { name: '知识库' })).toBeNull();
  expect(screen.getByRole('tab', { name: '项目' })).toBeTruthy();
  const calls = api.query.mock.calls.length;
  fireEvent.click(screen.getByRole('tab', { name: '操作' }));
  expect(results().queryByRole('option', { name: /发布计划/ })).toBeNull();
  fireEvent.keyDown(input(), { key: 'ArrowDown' });
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(screen.getByLabelText('当前路径').textContent).toBe('/projects');
  expect(api.query).toHaveBeenCalledTimes(calls);
});

it('keeps category navigation after the input and results and closes with Escape', async () => {
  const { close } = show();
  await results().findByRole('option', { name: /发布计划/ });
  const tabs = screen.getByRole('tablist', { name: '搜索范围' });
  expect(input().compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    screen.getByRole('listbox').compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

it('preserves supported scopes while appending another page of results', async () => {
  api.query.mockImplementation(async (_url, body) => ({
    items: body.offset ? [second] : [first],
    unavailable: [],
    hasMore: !body.offset,
    categories: ['sessions']
  }));
  show();
  await results().findByRole('option', { name: /发布计划/ });
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  fireEvent.click(await screen.findByRole('button', { name: '加载更多结果' }));
  await results().findByRole('option', { name: /发布复盘/ });
  expect(results().getByRole('option', { name: /发布计划/ })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '知识库' })).toBeNull();
  expect(screen.queryByRole('button', { name: '加载更多结果' })).toBeNull();
});

it('keeps local quick actions usable after remote search fails', async () => {
  api.query.mockRejectedValue(new Error('offline'));
  show();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('tab', { name: '操作' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(results().getByRole('option', { name: '新会话' })).toBeTruthy();
});
