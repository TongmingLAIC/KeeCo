/**
 * TagsPage 列表头部布局测试（设计稿 154:810，issue #9）
 *
 * 覆盖：
 * 1. 页头：标题+刷新/新增标签+描述；面板内筛选行（搜索/类型/状态）+ 列设置
 * 2. ProTable 内置搜索表单与工具栏不再渲染（避免卡片内多余一行）
 * 3. URL 筛选恢复与清除（导航上下文保持）
 * 4. 搜索输入停顿后生效、刷新按钮触发重新读取
 * 5. 列设置弹层隐藏/恢复列并写入既有持久化键
 */
import { renderWithQueryClient as render } from '@keeco/shared/test/renderWithQueryClient';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TagsPage from './TagsPage';

const { tagQuery, tagRows, refetch, mutation, viewport } = vi.hoisted(() => ({
  tagQuery: vi.fn(),
  tagRows: [] as Array<Record<string, unknown>>,
  refetch: vi.fn(),
  mutation: { isPending: false, mutateAsync: vi.fn() },
  viewport: { width: 1440 }
}));

vi.mock('@keeco/shared/hooks', () => ({
  useGlobalTagsTable: (params: unknown) => {
    tagQuery(params);
    return {
      data: {
        data: tagRows,
        canManage: true,
        pagination: { total: tagRows.length, current: 1, pageSize: 10 }
      },
      isLoading: false,
      error: null,
      refetch
    };
  },
  useCreateGlobalTag: () => mutation,
  useUpdateGlobalTag: () => mutation,
  useDeleteGlobalTag: () => mutation
}));

function normalizeText(value: string) {
  return value.replace(/\s+/g, '');
}

function queryButton(name: string, scope: ParentNode = document): HTMLButtonElement | null {
  const normalizedName = normalizeText(name);
  return (
    Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) =>
        normalizeText(button.getAttribute('aria-label') ?? '') === normalizedName ||
        normalizeText(button.textContent ?? '') === normalizedName
    ) ?? null
  );
}

function getButton(name: string, scope: ParentNode = document): HTMLButtonElement {
  const button = queryButton(name, scope);
  if (!button) throw new Error(`Button not found: ${name}`);
  return button;
}

function queryColumnHeader(name: string): HTMLTableCellElement | null {
  const normalizedName = normalizeText(name);
  return (
    Array.from(document.querySelectorAll<HTMLTableCellElement>('th')).find(
      (header) => normalizeText(header.textContent ?? '') === normalizedName
    ) ?? null
  );
}

/** 在列设置弹层内按标签文字找到复选框 input。 */
function getSettingsCheckbox(label: string): HTMLInputElement {
  const list = document.querySelector('.tenant-tags-column-settings-list');
  if (!list) throw new Error('Column settings list not rendered');
  const matched = Array.from(list.querySelectorAll('label')).find(
    (item) => normalizeText(item.textContent ?? '') === normalizeText(label)
  );
  const input = matched?.querySelector('input');
  if (!input) throw new Error(`Settings checkbox not found: ${label}`);
  return input;
}

function tagFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: '01917a3f-bb00-7000-8000-000000000001',
    label: '测试标签',
    iconKey: '',
    avatarUrl: '',
    badge: '',
    colorTheme: 'system',
    colorHex: '',
    type: 'custom',
    description: '',
    status: 'active',
    sortOrder: 100,
    usageCount: 42,
    ...overrides
  };
}

function renderTagsPage(path = '/') {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={<TagsPage />} />
        </Routes>
      </MemoryRouter>
    </AntdApp>
  );
}

describe('TagsPage layout（设计稿 154:810）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewport.width = 1440;
    tagRows.length = 0;
    window.localStorage.clear();
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: matchesViewport(query, viewport.width),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('页头给出菜单同名标题与说明，筛选行即时生效且无查询按钮', () => {
    renderTagsPage();

    const title = document.querySelector('.keeco-page-header h1');
    expect(title?.textContent).toBe('标签');
    expect(getButton('刷新')).toBeTruthy();
    expect(getButton('新增标签')).toBeTruthy();
    expect(screen.getByText(/只用于标注和筛选模型与智能体，不改变它们的行为/)).toBeTruthy();

    expect(screen.getByRole('textbox', { name: '搜索标签' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: '类型' })).toBeTruthy();
    const statuses = screen.getByRole('group', { name: '状态' });
    expect(getButton('全部状态', statuses).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(getButton('停用', statuses));
    expect(tagQuery).toHaveBeenCalledWith(expect.objectContaining({ status: 'disabled' }));
    fireEvent.click(getButton('全部状态', statuses));
    expect(queryButton('查询')).toBeNull();
    expect(queryButton('清除筛选')).toBeNull();
    expect(getButton('列设置')).toBeTruthy();
  });

  it('不再渲染 ProTable 内置搜索表单与卡片内工具栏', () => {
    tagRows.push(tagFixture());
    renderTagsPage();

    expect(document.querySelector('.ant-pro-table-search')).toBeNull();
    expect(document.querySelector('.ant-pro-table-list-toolbar')).toBeNull();
    expect(queryButton('新增标签', document.querySelector('.data-pro-table') ?? document)).toBe(
      null
    );
  });

  it('从 URL 恢复筛选条件，重置后回到全部', async () => {
    renderTagsPage('/?q=官方&type=official&status=active&page=2');

    expect(tagQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        search: '官方',
        type: 'official',
        status: 'active',
        page: 2
      })
    );
    expect(screen.getByDisplayValue('官方')).toBeTruthy();

    fireEvent.click(getButton('清除筛选'));
    await waitFor(() => {
      expect(tagQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          search: undefined,
          type: undefined,
          status: undefined,
          page: 1
        })
      );
    });
    expect((screen.getByRole('textbox', { name: '搜索标签' }) as HTMLInputElement).value).toBe('');
  });

  it('搜索输入停顿后生效，刷新按钮重新读取列表', async () => {
    renderTagsPage();

    const searchBox = screen.getByRole('textbox', { name: '搜索标签' });
    tagQuery.mockClear();
    fireEvent.change(searchBox, { target: { value: '徽标' } });
    expect(tagQuery).not.toHaveBeenCalledWith(expect.objectContaining({ search: '徽标' }));
    await waitFor(() =>
      expect(tagQuery).toHaveBeenCalledWith(expect.objectContaining({ search: '徽标' }))
    );
    expect((searchBox as HTMLInputElement).value).toBe('徽标');

    fireEvent.click(getButton('刷新'));
    expect(refetch).toHaveBeenCalled();
  });

  it('列设置隐藏指定列并写入既有持久化键，弹层内重置恢复', async () => {
    tagRows.push(tagFixture());
    renderTagsPage();

    expect(queryColumnHeader('更新时间')).toBeNull();
    expect(queryColumnHeader('操作')).toBeNull();
    for (const column of ['标签', '类型', '主题', '使用情况', '状态']) {
      expect(queryColumnHeader(column)).toBeTruthy();
    }

    fireEvent.click(getButton('列设置'));
    await waitFor(() =>
      expect(document.querySelector('.tenant-tags-column-settings')).toBeTruthy()
    );

    fireEvent.click(getSettingsCheckbox('类型'));
    await waitFor(() => expect(queryColumnHeader('类型')).toBeNull());
    expect(queryColumnHeader('标签')).toBeTruthy();

    // 持久化沿用原 columnsStateKey，老用户的隐藏列配置无缝迁移
    const stored = JSON.parse(
      window.localStorage.getItem('tenant-global-tags-protable-v1') ?? '{}'
    ) as Record<string, { show?: boolean }>;
    expect(stored.type?.show).toBe(false);

    const popover = document.querySelector('.tenant-tags-column-settings');
    if (!popover) throw new Error('popover missing');
    fireEvent.click(getButton('重置', popover));
    await waitFor(() => expect(queryColumnHeader('类型')).toBeTruthy());

    // 重新进入页面时从持久化恢复隐藏列
    fireEvent.click(getSettingsCheckbox('类型'));
    await waitFor(() => expect(queryColumnHeader('类型')).toBeNull());
    cleanup();
    renderTagsPage();
    await waitFor(() => expect(queryColumnHeader('类型')).toBeNull());
    expect(queryColumnHeader('标签')).toBeTruthy();
  });

  it('在手机列表中同时展示标签状态、使用情况和操作入口', () => {
    viewport.width = 390;
    tagRows.push(tagFixture({ status: 'disabled' }));
    renderTagsPage();
    const row = document.querySelector('.tenant-tag-summary');
    expect(row?.textContent).toContain('42 处');
    expect(row?.textContent).toContain('停用');
    expect(row?.querySelector('button[aria-label="测试标签"]')).toBeTruthy();
    expect(row?.querySelector('button[aria-label="测试标签的操作"]')).toBeTruthy();
  });
});

function matchesViewport(query: string, width: number) {
  const minWidth = query.match(/min-width:\s*(\d+)px/);
  const maxWidth = query.match(/max-width:\s*(\d+)px/);
  if (minWidth && width < Number(minWidth[1])) return false;
  if (maxWidth && width > Number(maxWidth[1])) return false;
  return true;
}
