/**
 * TagsPage 测试
 *
 * 覆盖：
 * 1. 纯函数：nextSimilarLabel / tagAccent / tagThemeLabel
 * 2. editId 参数驱动：'new'=新建视图、UUID=编辑视图、无参=列表视图
 * 3. 行点击进入编辑
 * 4. 未保存修改时底部操作栏状态
 * 5. 完整 UUID 展示（不截断）
 * 6. 预览侧栏存在
 * 7. 「复制为新标签」进入新建并带label 初值
 */

import { App } from '@keeco/components/basic';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { tagAccent } from '@keeco/components/basic/GlobalTags';
import TagsPage, { nextSimilarLabel, tagThemeLabel } from './TagsPage';
import type { GlobalTagView } from '@keeco/shared/api';

/* ───── mock：后台路由 */
vi.mock('@keeco/shared/menu/consoleRoutes', () => ({
  useAdminRouteQuery: () => ({ tid: 'tenant-1' })
}));

const auth = vi.hoisted(() => ({ canManage: true }));

/* ───── mock：数据 hooks */
const mockRows: { current: GlobalTagView[] } = { current: [] };
const createMutate = vi.fn().mockResolvedValue({ id: 'new-tag-id' });
const updateMutate = vi.fn().mockResolvedValue({});
const deleteMutate = vi.fn().mockResolvedValue({});

vi.mock('@keeco/shared/hooks', () => ({
  useGlobalTagsTable: () => ({
    data: {
      data: mockRows.current,
      canManage: auth.canManage,
      pagination: { total: mockRows.current.length, current: 1, pageSize: 10 }
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateGlobalTag: () => ({ mutateAsync: createMutate, isPending: false }),
  useUpdateGlobalTag: () => ({ mutateAsync: updateMutate, isPending: false }),
  useDeleteGlobalTag: () => ({ mutateAsync: deleteMutate, isPending: false })
}));

/* ───── mock：ProPageContainer/PageHeader/ListToolbar → passthrough div；DataProTable → 渲染行 */
vi.mock('@keeco/components/advanced', () => ({
  ProPageContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="page-container">{children}</div>
  ),
  PageHeader: ({
    title,
    description,
    back,
    actions,
    primaryAction,
    children
  }: {
    title: React.ReactNode;
    description?: React.ReactNode;
    back?: { label?: string; onBack: () => void };
    actions?: React.ReactNode;
    primaryAction?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <div data-testid="page-header">
      <div className="keeco-page-header-main">
        {back && <button type="button" aria-label={back.label} onClick={back.onBack} />}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
        <div className="keeco-page-actions">
          {actions}
          {primaryAction}
        </div>
      </div>
      {children}
    </div>
  ),
  PagePanel: ({
    title,
    description,
    children,
    className,
    onFocus
  }: {
    title?: React.ReactNode;
    description?: React.ReactNode;
    children: React.ReactNode;
    className?: string;
    onFocus?: React.FocusEventHandler<HTMLElement>;
  }) => (
    <section className={className} onFocus={onFocus}>
      {title && <h2>{title}</h2>}
      {description && <p>{description}</p>}
      {children}
    </section>
  ),
  ListToolbar: ({
    children,
    actions
  }: {
    children: React.ReactNode;
    actions?: React.ReactNode;
  }) => (
    <div data-testid="list-toolbar">
      <div className="keeco-list-filters">{children}</div>
      <div className="keeco-page-actions">{actions}</div>
    </div>
  ),
  DataProTable: ({
    dataSource,
    columnsState,
    columns
  }: {
    dataSource: GlobalTagView[];
    columnsState?: { value: Record<string, { show: boolean }> };
    columns: Array<{ key: string; render?: (dom: null, row: GlobalTagView) => React.ReactNode }>;
  }) => (
    <div data-testid="data-pro-table">
      {dataSource.map((row) => (
        <div key={row.id} data-testid={`tag-row-${row.id}`}>
          {columns.find((c) => c.key === 'label')?.render?.(null, row)}
          {columnsState?.value.actions?.show !== false &&
            columns.find((c) => c.key === 'actions')?.render?.(null, row)}
        </div>
      ))}
    </div>
  )
}));

/* ───── mock：TableActionGroup → 直接渲染按钮 */
vi.mock('@keeco/components', () => ({
  TableActionGroup: ({
    actions
  }: {
    actions: Array<{ key: string; label: string; onClick?: () => void }>;
  }) => (
    <div>
      {actions.map((a) => (
        <button key={a.key} type="button" onClick={a.onClick}>
          {a.label}
        </button>
      ))}
    </div>
  ),
  useRemoteTableState: () => [{ page: 1, pageSize: 10, search: '' }, vi.fn()]
}));

/* ───── 辅助：构建标签对象 */
function makeTag(overrides: Partial<GlobalTagView> = {}): GlobalTagView {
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

/* ───── 辅助：挂载页面 */
function mountPage(path = '/') {
  return render(
    <App>
      <MemoryRouter initialEntries={[path]}>
        <TagsPage />
      </MemoryRouter>
    </App>
  );
}

afterEach(() => {
  cleanup();
  auth.canManage = true;
  mockRows.current = [];
  createMutate.mockReset();
  createMutate.mockResolvedValue({ id: 'new-tag-id' });
  updateMutate.mockReset();
  updateMutate.mockResolvedValue({});
  deleteMutate.mockReset();
  deleteMutate.mockResolvedValue({});
});

/* ══════════════════════════════════════════════════
   1. 纯函数
════════════════════════════════════════════════════*/

describe('nextSimilarLabel（纯函数）', () => {
  it('空标签列表时返回"X副本"', () => {
    expect(nextSimilarLabel('测试', [])).toBe('测试 副本');
  });

  it('冲突时追加序号（大小写不敏感）', () => {
    expect(nextSimilarLabel('测试', ['测试 副本'])).toBe('测试 副本 2');
    expect(nextSimilarLabel('测试', ['测试 副本', '测试 副本 2'])).toBe('测试 副本 3');
  });

  it('空字符串源标签使用"标签"作为基底', () => {
    expect(nextSimilarLabel('', [])).toBe('标签 副本');
  });
});

describe('tagAccent（纯函数）', () => {
  it('自定义色colorHex 优先于主题色', () => {
    expect(tagAccent({ colorHex: '#ff0000', colorTheme: 'blue' })).toBe('#ff0000');
  });

  it('无colorHex 时返回主题色 hex', () => {
    expect(tagAccent({ colorHex: '', colorTheme: 'red' })).toBe('#f5222d');
  });

  it.each(['system', 'primary', 'unknown'])('%s 使用共享标签色', (colorTheme) => {
    expect(tagAccent({ colorHex: '', colorTheme })).toBe('var(--keeco-color-tag)');
  });
});

describe('tagThemeLabel（纯函数）', () => {
  it('有colorHex 时返回"自定义色"', () => {
    expect(tagThemeLabel({ colorHex: '#abc', colorTheme: 'red' })).toBe('自定义色');
  });

  it('system 主题返回"主题标签色"', () => {
    expect(tagThemeLabel({ colorHex: '', colorTheme: 'system' })).toBe('主题标签色');
  });

  it('具名主题返回中文标签', () => {
    expect(tagThemeLabel({ colorHex: '', colorTheme: 'red' })).toBe('红色');
  });

  it('未知主题回退中文标签而不泄露原始 code', () => {
    const label = tagThemeLabel({ colorHex: '', colorTheme: 'neon' });
    expect(label).toBe('其他主题色');
    expect(label).not.toContain('neon');
  });
});

/* ══════════════════════════════════════════════════
   2. editId 参数驱动：视图切换
════════════════════════════════════════════════════*/

describe('editId 参数驱动视图', () => {
  it('无editId →渲染列表视图（DataProTable）', () => {
    mountPage('/');
    expect(screen.getByTestId('data-pro-table')).toBeTruthy();
    expect(screen.getByText(/只用于标注和筛选模型与智能体，不改变它们的行为/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '返回标签列表' })).toBeNull();
  });

  it('editId=new → 渲染新建视图，面包屑含"新增标签"', () => {
    mountPage('/?editId=new');
    expect(screen.getByText('新增标签')).toBeTruthy();
    expect(screen.getByRole('button', { name: '返回标签列表' })).toBeTruthy();
    expect(screen.queryByTestId('data-pro-table')).toBeNull();
  });

  it('editId=UUID且列表含该tag → 渲染编辑视图并预填label', async () => {
    const tag = makeTag({ id: '01917a3f-bb00-7000-8000-000000000099', label: '待编辑标签' });
    mockRows.current = [tag];
    mountPage(`/?editId=${tag.id}`);
    // 页面异步从rows 中找到 editingTag；等待面包屑出现
    await waitFor(() => expect(screen.getAllByText('待编辑标签').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: '返回标签列表' })).toBeTruthy();
  });

  it('dates an existing tag in the edit sidebar, matching the list column', async () => {
    const tag = makeTag({
      id: '01917a3f-bb00-7000-8000-000000000098',
      label: '带时间标签',
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-12-10T03:30:00Z'
    });
    mockRows.current = [tag];
    mountPage(`/?editId=${tag.id}`);
    // 列表有「更新时间」列；编辑视图的「相关信息」侧栏必须保留创建/更新时间，
    // 否则打开后无法得知标签何时建立、何时改动。
    await waitFor(() => expect(screen.getAllByText('带时间标签').length).toBeGreaterThan(0));
    expect(screen.getByText('创建时间')).toBeTruthy();
    expect(screen.getByText('更新时间')).toBeTruthy();
  });

  it('返回按钮清除 editId 并回到列表', () => {
    mountPage('/?editId=new');
    expect(screen.getByText('新增标签')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回标签列表' }));
    expect(screen.getByTestId('data-pro-table')).toBeTruthy();
  });
});

/* ══════════════════════════════════════════════════
   3. 行点击进入编辑
════════════════════════════════════════════════════*/

describe('列表行操作', () => {
  beforeEach(() => {
    mockRows.current = [makeTag()];
  });

  it('点击标签行按钮 → 进入编辑视图', () => {
    mountPage('/');
    // DataProTable mock渲染了 label 列的 Button，其aria-label 为标签文本
    const tagBtn = screen.getByRole('button', { name: '测试标签' });
    fireEvent.click(tagBtn);
    expect(screen.getByRole('button', { name: '返回标签列表' })).toBeTruthy();
  });

  it('点击「复制为新标签」→ 进入新建视图，面包屑含来源标签名', () => {
    mountPage('/');
    fireEvent.click(screen.getByRole('button', { name: '复制为新标签' }));
    expect(screen.getByText(/复制标签：测试标签/)).toBeTruthy();
    expect(screen.getByText(/保存后创建新标签，不复制原标签的引用关系/)).toBeTruthy();
  });
});

/* ══════════════════════════════════════════════════
   4. 未保存修改时底部操作栏状态
════════════════════════════════════════════════════*/

describe('编辑视图底部操作栏', () => {
  it('初始状态显示"没有未保存的修改"', () => {
    mountPage('/?editId=new');
    expect(screen.getByText('没有未保存的修改')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建标签' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
  });

  it('修改 label 后出现"有未保存修改"', async () => {
    mountPage('/?editId=new');
    const input = screen.getByRole('textbox', { name: '标签文本' });
    fireEvent.change(input, { target: { value: '新名称' } });
    await waitFor(() => expect(screen.getByText('有未保存修改')).toBeTruthy());
  });

  it('取消按钮回到列表', () => {
    mountPage('/?editId=new');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByTestId('data-pro-table')).toBeTruthy();
  });
});

/* ══════════════════════════════════════════════════
   5. 完整 UUID 展示（不截断）
════════════════════════════════════════════════════*/

describe('UUID 展示', () => {
  it('编辑已有标签时 aria-label="标签 ID" 的 div 展示完整 UUID', async () => {
    const fullId = '01917a3f-bb00-7000-8000-123456789abc';
    const tag = makeTag({ id: fullId, label: '带ID标签' });
    mockRows.current = [tag];
    mountPage(`/?editId=${fullId}`);
    await waitFor(() => {
      const uuidDiv = document.querySelector('[aria-label="标签 ID"]');
      expect(uuidDiv?.textContent).toBe(fullId);
    });
  });

  it('新建模式下不显示 UUID 区块', () => {
    mountPage('/?editId=new');
    expect(document.querySelector('[aria-label="标签 ID"]')).toBeNull();
  });
});

/* ══════════════════════════════════════════════════
   6. 预览侧栏
════════════════════════════════════════════════════*/

describe('预览侧栏', () => {
  it('编辑视图始终渲染预览区（含"预览"文字）', () => {
    mountPage('/?editId=new');
    expect(screen.getByText('预览')).toBeTruthy();
  });

  it('复制新标签的视图同样显示预览区', () => {
    mockRows.current = [makeTag()];
    mountPage('/');
    fireEvent.click(screen.getByRole('button', { name: '复制为新标签' }));
    expect(screen.getByText('预览')).toBeTruthy();
  });
});

describe('标签写入边界', () => {
  it('找不到编辑目标时禁止保存', () => {
    mountPage('/?editId=missing');
    expect(screen.getByText('标签不存在')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
    expect(createMutate).not.toHaveBeenCalled();
  });
  it('没有平台目录管理权限时禁止深链创建', () => {
    auth.canManage = false;
    mountPage('/?editId=new');
    expect(screen.getByText('需要平台目录管理权限')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '创建标签' })).toBeNull();
  });
  it('复制保留原译文，保存失败后沿用编辑的译文重试', async () => {
    const tag = makeTag({
      i18n: {
        defaultLocale: 'zh-CN',
        translations: { en: { label: 'original', description: 'keep' } }
      }
    });
    mockRows.current = [tag];
    createMutate.mockRejectedValueOnce(new Error('暂时无法写入'));
    mountPage('/?editId=new&copyFrom=' + tag.id);
    fireEvent.click(screen.getByRole('tab', { name: '多语言' }));
    const english = screen.getByRole('textbox', { name: '标签文本 · en' }) as HTMLInputElement;
    expect(english.value).toBe('original');
    fireEvent.change(english, { target: { value: 'copy' } });
    fireEvent.click(screen.getByRole('button', { name: '创建标签' }));
    await screen.findByText('暂时无法写入');
    expect(english.value).toBe('copy');
    fireEvent.click(screen.getByRole('button', { name: '创建标签' }));
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(2));
    expect(createMutate.mock.calls[1]?.[0]).toMatchObject({
      label: '测试标签 副本',
      i18n: { translations: { en: { label: 'copy', description: 'keep' } } }
    });
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

it('只读详情允许复制 ID 并保留翻译浏览', async () => {
  auth.canManage = false;
  const tag = makeTag();
  mockRows.current = [tag];
  mountPage('/');
  expect(screen.queryByRole('button', { name: '新增标签' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: tag.label }));
  expect(screen.getByRole('button', { name: '复制 ID' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '多语言' }));
  expect(
    (screen.getByRole('textbox', { name: '标签文本 · en' }) as HTMLInputElement).disabled
  ).toBe(true);
});

describe('保存、失败与焦点', () => {
  it('编辑字段可依次聚焦，保存失败后保留草稿并回到原记录', async () => {
    const tag = makeTag({ label: '多模态', description: '旧描述' });
    mockRows.current = [tag];
    updateMutate.mockRejectedValueOnce(new Error('暂时无法写入'));
    mountPage(`/?editId=${tag.id}`);
    const label = await screen.findByRole('textbox', { name: '标签文本' });
    expect(
      screen.getByText('标签只用于标注和筛选；名称与样式的修改会同步到各处引用的标签展示。')
    ).toBeTruthy();
    label.focus();
    fireEvent.change(label, { target: { value: '未保存名称' } });
    const description = screen.getByRole('textbox', { name: '描述' });
    description.focus();
    fireEvent.change(description, { target: { value: '未保存描述' } });
    screen.getByRole('combobox', { name: '类型' }).focus();
    screen.getByRole('combobox', { name: '颜色' }).focus();
    screen.getByRole('combobox', { name: '右上徽标' }).focus();
    screen.getByRole('combobox', { name: '状态' }).focus();
    fireEvent.click(screen.getByRole('tab', { name: '多语言' }));
    const english = screen.getByRole('textbox', { name: '标签文本 · en' }) as HTMLInputElement;
    english.focus();
    fireEvent.change(english, { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('tab', { name: '基本信息' }));
    await waitFor(() => expect(screen.getByText('有未保存修改')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByText('暂时无法写入');
    expect((screen.getByRole('textbox', { name: '标签文本' }) as HTMLInputElement).value).toBe(
      '未保存名称'
    );
    expect((screen.getByRole('textbox', { name: '描述' }) as HTMLInputElement).value).toBe(
      '未保存描述'
    );
    fireEvent.click(screen.getByRole('tab', { name: '多语言' }));
    expect((screen.getByRole('textbox', { name: '标签文本 · en' }) as HTMLInputElement).value).toBe(
      'draft'
    );
    fireEvent.click(screen.getByRole('button', { name: '返回标签列表' }));
    const record = screen.getByRole('button', { name: '多模态' });
    expect(document.activeElement).toBe(record);
  });

  it('保存后列表显示新文本，焦点回到该记录', async () => {
    const tag = makeTag({ label: '多模态' });
    mockRows.current = [tag];
    updateMutate.mockImplementation(async ({ id, body }) => ({ ...tag, id, ...body }));
    mountPage('/');
    fireEvent.click(screen.getByRole('button', { name: '多模态' }));
    const label = await screen.findByRole('textbox', { name: '标签文本' });
    fireEvent.change(label, { target: { value: '多模态更新' } });
    await waitFor(() => expect(screen.getByText('有未保存修改')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => {
      const saved = screen.getByRole('button', { name: '多模态更新' });
      expect(document.activeElement).toBe(saved);
    });
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it('取消新建后焦点回到新增标签', () => {
    mountPage('/');
    fireEvent.click(screen.getByRole('button', { name: '新增标签' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '新增标签' }));
  });

  it('复制后关闭焦点回到原记录', () => {
    mockRows.current = [makeTag()];
    mountPage('/');
    fireEvent.click(screen.getByRole('button', { name: '复制为新标签' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '测试标签' }));
  });

  it('文本框回车保存，选择框回车不提交', async () => {
    const tag = makeTag({ label: '多模态' });
    mockRows.current = [tag];
    updateMutate.mockImplementation(async ({ id, body }) => ({ ...tag, id, ...body }));
    mountPage(`/?editId=${tag.id}`);
    const label = await screen.findByRole('textbox', { name: '标签文本' });
    fireEvent.change(label, { target: { value: '多模态更新' } });
    await waitFor(() => expect(screen.getByText('有未保存修改')).toBeTruthy());
    fireEvent.keyDown(screen.getByRole('combobox', { name: '类型' }), { key: 'Enter' });
    expect(updateMutate).not.toHaveBeenCalled();
    fireEvent.keyDown(label, { key: 'Enter' });
    await waitFor(() => {
      const saved = screen.getByRole('button', { name: '多模态更新' });
      expect(document.activeElement).toBe(saved);
    });
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });
});
