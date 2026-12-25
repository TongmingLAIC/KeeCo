import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ComponentsProvider } from '@keeco/components/basic';
import { FileSystemToolbarContext } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarContext';
import { TemplateLibraryPreview, TemplatesSection } from './TemplatesSection';
import { markSessionAbsent, runSessionAttempt } from '@keeco/shared/api/session';
import { SignalContext } from '@keeco/shared/pluginUI';
import { LOCAL_TEMPLATES_CHANGED } from '@keeco/shared/host/localResourceEvents';

const invokeTemplate = vi.hoisted(() => vi.fn());
const openOfficePreview = vi.hoisted(() => vi.fn(async () => false));
const uploadAgentAttachment = vi.hoisted(() => vi.fn());
vi.mock('./templateApi', () => ({ invokeTemplateOperation: invokeTemplate }));
vi.mock('@keeco/shared/api/agentAttachments', () => ({ uploadAgentAttachment }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', accountId: 'account', tenantId: 'tenant' } })
}));
vi.mock('@keeco/shared/pluginUI/templateOffice', async (original) => ({
  templateOffice: {
    ...(await original<typeof import('@keeco/shared/pluginUI/templateOffice')>()).templateOffice,
    useOfficePreview: () => ({ openOfficePreview })
  }
}));

const theme = {
  templateId: 'theme-briefing',
  revisionId: 'theme-briefing-rev',
  name: '商务汇报',
  format: 'pptx',
  kind: 'theme',
  origin: 'personal',
  manifestStatus: 'confirmed',
  revisionNumber: 3,
  manifest: {
    pages: [
      {
        order: 1,
        purpose: null,
        layout: 'cover',
        titleElementId: 'title-1',
        capacity: [{ elementId: 'title-1', maxLines: 1, cjkPerLine: 18 }]
      }
    ],
    layouts: [
      { name: 'cover' },
      { name: 'picture', note: '圆角 裁切 左 8% 上 6% 右 8% 下 6%' },
      { name: 'end' }
    ],
    styles: [{ name: '图表', note: '样式 10' }],
    tableStyles: [{ styleId: 'ThemeTable', name: 'ThemeTable', note: '全框线 表头填充 隔行填色' }]
  }
};

function Opened() {
  const id = new URLSearchParams(useLocation().search).get('documentId');
  return <p>{id ? `已打开${id}` : ''}</p>;
}

function TemplateLocation() {
  return <output aria-label="当前位置">{useLocation().search}</output>;
}

it('retains the application and filters when opening a template and restores keyboard focus on return', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [theme] };
    return { result: { pages: [] } };
  });
  render(
    <MemoryRouter initialEntries={['/market?section=templates&item=documents&search=文档']}>
      <TemplatesSection />
      <TemplateLocation />
    </MemoryRouter>
  );
  const row = await screen.findByRole('link', { name: '查看商务汇报 PPT' });
  fireEvent.keyDown(row, { key: 'Enter' });
  expect(await screen.findByRole('heading', { name: '商务汇报' })).toBeTruthy();
  let params = new URLSearchParams(screen.getByLabelText('当前位置').textContent!);
  expect(params.get('section')).toBe('templates');
  expect(params.get('item')).toBe('documents');
  expect(params.get('search')).toBe('文档');
  fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
  params = new URLSearchParams(screen.getByLabelText('当前位置').textContent!);
  expect(params.has('id')).toBe(false);
  expect(params.get('section')).toBe('templates');
  expect(document.activeElement).toBe(screen.getByRole('link', { name: '查看商务汇报 PPT' }));
});

it('retries a failed directory read without leaving the template route', async () => {
  invokeTemplate
    .mockRejectedValueOnce(new Error('读取失败'))
    .mockResolvedValue({ templates: [theme] });
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('link', { name: '查看商务汇报 PPT' })).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledTimes(2);
});

it('keeps the authoritative built-in source in both the list and detail', async () => {
  invokeTemplate.mockResolvedValue({ templates: [{ ...theme, origin: 'builtin' }] });
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  const row = await screen.findByRole('link', { name: '查看商务汇报 PPT' });
  expect(row.textContent).toContain('内置');
  expect(row.textContent).not.toContain('个人');
  fireEvent.click(row);
  expect(await screen.findByText('PPT 主题')).toBeTruthy();
  expect(screen.getByText('内置')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
});

it('allows confirmation of every page in a template longer than twelve pages', async () => {
  const pending = {
    ...theme,
    kind: 'template',
    manifestStatus: 'pending',
    manifest: {
      pages: Array.from({ length: 13 }, (_, index) => ({ order: index + 1, purpose: null }))
    }
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [pending] };
    if (operation === 'confirmtemplate')
      return { templates: [{ ...pending, manifestStatus: 'confirmed' }] };
    return { result: { pages: [] } };
  });
  render(
    <MemoryRouter initialEntries={['/market/templates?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  const inputs = await screen.findAllByRole('textbox');
  expect(inputs).toHaveLength(13);
  for (const input of inputs) fireEvent.change(input, { target: { value: '正文' } });
  fireEvent.click(screen.getByRole('button', { name: '确认用途' }));
  expect(await screen.findByText('已确认用途')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'confirmtemplate',
    {
      revisionId: theme.revisionId,
      purposes: Array.from({ length: 13 }, (_, index) => ({ order: index + 1, purpose: '正文' }))
    },
    expect.any(String)
  );
});

afterEach(() => {
  cleanup();
  invokeTemplate.mockReset();
  uploadAgentAttachment.mockReset();
  openOfficePreview.mockReset();
  openOfficePreview.mockResolvedValue(false);
});

it('opens a template from the row and creates a document', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [theme] };
    if (operation === 'previewtemplate')
      return {
        result: {
          revisionNumber: 3,
          pages: [{ order: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }]
        }
      };
    if (operation === 'create') return { documentId: 'doc-1', version: 1, digest: 'abc' };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
        <Route path="/session" element={<Opened />} />
      </Routes>
    </MemoryRouter>
  );
  const row = await screen.findByRole('link', { name: '查看商务汇报 PPT' });
  fireEvent.keyDown(row, { key: 'Enter' });
  expect(await screen.findByRole('heading', { name: '商务汇报' })).toBeTruthy();
  const preview = await screen.findByRole('img', { name: '第 1 页' });
  expect(screen.getByText('封面')).toBeTruthy();
  const create = screen.getByRole('button', { name: '用此模板新建' });
  expect(create.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '用此模板新建' }));
  expect(await screen.findByText('已打开doc-1')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'create',
    {
      title: '商务汇报',
      format: 'pptx',
      template: { templateId: 'theme-briefing', revisionId: 'theme-briefing-rev' }
    },
    expect.any(String)
  );
  expect(openOfficePreview).toHaveBeenCalledWith({ documentId: 'doc-1', name: '商务汇报' });
});

it('draws each layout of a theme that has no content pages', async () => {
  const bare = {
    ...theme,
    templateId: 'theme-bare',
    pages: undefined,
    manifest: { pages: [], layouts: [] },
    variants: [
      { id: 'default', name: '商务汇报' },
      { id: 'business', name: '简约商务' }
    ]
  };
  invokeTemplate.mockImplementation(async (operation: string, body: { variant?: string }) => {
    if (operation === 'listtemplates') return { templates: [bare] };
    if (operation === 'previewtemplate')
      return {
        result: {
          pages: [
            {
              order: 1,
              layout: 'cover',
              svg: `<svg xmlns="http://www.w3.org/2000/svg">${body.variant ?? 'default'}</svg>`
            },
            { order: 2, layout: 'end', svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
            {
              order: 3,
              layout: 'future-layout',
              svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
            }
          ]
        }
      };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates?id=theme-bare']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByRole('img', { name: '第 1 页' })).toBeTruthy();
  expect(screen.getByText('封面')).toBeTruthy();
  expect(screen.getByText('结束')).toBeTruthy();
  expect(screen.getByText('其他版式')).toBeTruthy();
  expect(screen.queryByText('future-layout')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: '简约商务' }));
  await waitFor(() => {
    expect(invokeTemplate).toHaveBeenCalledWith(
      'previewtemplate',
      {
        variant: 'business',
        template: { templateId: 'theme-bare', revisionId: 'theme-briefing-rev' }
      },
      undefined,
      expect.any(AbortSignal)
    );
  });
});

it('creates a shipped theme in the chosen color', async () => {
  const colored = {
    ...theme,
    templateId: 'theme-briefing-color',
    key: 'builtin.office.theme.briefing.pptx',
    variants: [
      { id: 'default', name: '商务汇报' },
      { id: 'business', name: '简约商务' }
    ],
    scenes: ['周报', '季度回顾']
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [colored] };
    if (operation === 'previewtemplate') return { result: { revisionNumber: 3, pages: [] } };
    if (operation === 'create') return { documentId: 'doc-color', version: 1, digest: 'abc' };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates?id=theme-briefing-color']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
        <Route path="/session" element={<Opened />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByRole('heading', { name: '配色' })).toBeTruthy();
  expect((screen.getByRole('radio', { name: '商务汇报' }) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByRole('heading', { name: '适用' })).toBeTruthy();
  expect(screen.getByText('季度回顾')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '简约商务' }));
  fireEvent.click(await screen.findByRole('button', { name: '用此模板新建' }));
  expect(await screen.findByText('已打开doc-color')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'create',
    {
      title: '商务汇报',
      format: 'pptx',
      variant: 'business',
      template: { templateId: 'theme-briefing-color', revisionId: 'theme-briefing-rev' }
    },
    expect.any(String)
  );
});

it('confirms page purposes from the template detail', async () => {
  const pending = {
    templateId: 'draft-1',
    revisionId: 'draft-rev',
    name: '草稿',
    format: 'pptx',
    kind: 'template',
    origin: 'personal',
    manifestStatus: 'pending',
    manifest: {
      pages: [
        { order: 1, purpose: null },
        { order: 2, purpose: null }
      ]
    }
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [pending] };
    if (operation === 'previewtemplate')
      return {
        revisionNumber: 1,
        pages: [{ order: 1, svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }]
      };
    if (operation === 'confirmtemplate') {
      return {
        templates: [
          {
            ...pending,
            revisionId: 'draft-rev-2',
            manifestStatus: 'confirmed',
            manifest: {
              pages: [
                { order: 1, purpose: '封面' },
                { order: 2, purpose: '目录' }
              ]
            }
          }
        ]
      };
    }
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('link', { name: '查看草稿 PPT' }));
  const inputs = await screen.findAllByRole('textbox');
  const figure = inputs[0]?.closest('figure');
  expect(figure?.querySelector('img')).toBeTruthy();
  expect(inputs[1]?.closest('figure')).toBeTruthy();
  const confirm = screen.getByRole('button', { name: '确认用途' });
  expect(
    (figure?.compareDocumentPosition(confirm) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  fireEvent.change(inputs[0], { target: { value: '封面' } });
  fireEvent.change(inputs[1], { target: { value: '目录' } });
  fireEvent.click(screen.getByRole('button', { name: '确认用途' }));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'confirmtemplate',
    {
      revisionId: 'draft-rev',
      purposes: [
        { order: 1, purpose: '封面' },
        { order: 2, purpose: '目录' }
      ]
    },
    expect.any(String)
  );
  expect(await screen.findByText('已确认用途')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认用途' })).toBeNull();
});

it('shows the Excel fill area and Word styles on the template detail', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') {
      return {
        templates: [
          {
            templateId: 'sheet-1',
            revisionId: 'sheet-rev',
            name: '汇总',
            format: 'xlsx',
            kind: 'template',
            origin: 'personal',
            manifestStatus: 'confirmed',
            revisionNumber: 2,
            manifest: {
              styles: [
                { name: '数字', note: '#,##0.00' },
                { name: 'Header', note: '填充' },
                { name: '图表', note: '样式 10' }
              ],
              definedNames: [{ name: '输入', refersTo: '汇总!$B$2:$C$3' }],
              sheets: [
                {
                  formulaCells: ['D2', 'D3'],
                  tables: [{ name: '汇总表', ref: 'A1:D4' }],
                  numberFormats: [
                    { cell: 'B2', format: '#,##0.00' },
                    { cell: 'C2', format: '#,##0.00' }
                  ]
                }
              ]
            }
          },
          {
            templateId: 'doc-1',
            revisionId: 'doc-rev',
            name: '公文',
            format: 'docx',
            kind: 'template',
            origin: 'personal',
            manifestStatus: 'confirmed',
            manifest: {
              styles: [
                { styleId: 'Title', name: 'Title', note: '28 磅' },
                { name: 'heading 1' },
                { styleId: 'Quote', name: 'Quote', note: '斜体 左边线' }
              ],
              tableStyles: [{ styleId: 'ThemeTable', name: 'ThemeTable', note: '全框线 表头填充' }],
              sections: [
                { note: '封面 上 63.5 毫米 右 31.8 毫米 下 25.4 毫米 左 31.8 毫米 1 栏' },
                { note: '正文 上 25.4 毫米 右 31.8 毫米 下 25.4 毫米 左 31.8 毫米 1 栏' }
              ],
              headers: [
                { kind: 'header', type: 'default', text: '发文机关', align: 'center', rule: true },
                { kind: 'footer', type: 'first', text: '' }
              ],
              cover: [
                { style: 'Title', text: '通知' },
                { style: 'Subtitle', text: '' }
              ],
              numbering: [
                {
                  numId: '1',
                  levels: [
                    { level: 0, format: 'chineseCounting', text: '%1、' },
                    { level: 1, format: 'decimal', text: '%1.' }
                  ]
                }
              ]
            }
          }
        ]
      };
    }
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Excel' }));
  fireEvent.click(await screen.findByRole('link', { name: '查看汇总 Excel' }));
  fireEvent.click(await screen.findByText('查看格式'));
  expect(await screen.findByRole('heading', { name: '命名区域' })).toBeTruthy();
  expect(screen.getByText('输入 汇总!$B$2:$C$3')).toBeTruthy();
  expect(screen.getByText('汇总表 A1:D4')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '公式' })).toBeTruthy();
  expect(screen.getByText('D2 D3')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '数字格式' })).toBeTruthy();
  expect(screen.getByText('#,##0.00 B2 C2')).toBeTruthy();
  expect(screen.getByText('数字 #,##0.00')).toBeTruthy();
  expect(screen.getByText('表头 填充')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
  fireEvent.click(screen.getByRole('button', { name: 'Word' }));
  fireEvent.click(await screen.findByRole('link', { name: '查看公文 Word' }));
  fireEvent.click(await screen.findByText('查看格式'));
  expect(await screen.findByRole('heading', { name: '样式' })).toBeTruthy();
  expect(screen.getByText('标题 28 磅')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '页面' })).toBeTruthy();
  expect(
    screen.getByText('封面 上 63.5 毫米 右 31.8 毫米 下 25.4 毫米 左 31.8 毫米 1 栏')
  ).toBeTruthy();
  expect(screen.getByText('一级标题')).toBeTruthy();
  expect(screen.getByText('表格 全框线 表头填充')).toBeTruthy();
  expect(screen.getByText('引用 斜体 左边线')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '页眉页脚' })).toBeTruthy();
  expect(screen.getByText('页眉 发文机关 居中 下边线')).toBeTruthy();
  expect(screen.getByText('首页页脚')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '封面' })).toBeTruthy();
  expect(screen.getByText('通知')).toBeTruthy();
  expect(screen.getByText('副标题')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '编号' })).toBeTruthy();
  expect(screen.getByText('一、 1.')).toBeTruthy();
});

it('finds templates by their familiar names and keeps the search and focus on return', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates')
      return {
        templates: [
          {
            ...theme,
            templateId: 'word-1',
            format: 'docx',
            kind: 'template',
            name: '项目会议纪要',
            description: '写下已经拍板的事，列清跟进人。',
            tags: [null, {}, '项目会议纪要'],
            manifest: { pages: [], styles: [] }
          },
          { ...theme, kind: 'template', name: '团队周会简报', tags: ['周报'] }
        ]
      };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  expect((await screen.findByRole('button', { name: '全部' })).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(screen.getByRole('link', { name: '查看项目会议纪要 Word' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看团队周会简报 PPT' })).toBeTruthy();
  const allSearch = screen.getByRole('textbox', { name: '搜索模板名称或用途' });
  fireEvent.change(allSearch, { target: { value: '周报' } });
  expect(screen.getByRole('link', { name: '查看团队周会简报 PPT' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '查看项目会议纪要 Word' })).toBeNull();
  fireEvent.change(allSearch, { target: { value: '会议纪要' } });
  expect(screen.queryByRole('link', { name: '查看团队周会简报 PPT' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '查看项目会议纪要 Word' }));
  fireEvent.click(await screen.findByRole('button', { name: '返回模板' }));
  expect(screen.getByRole('button', { name: '全部' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Word' }));
  expect(screen.queryByRole('link', { name: '查看团队周会简报 PPT' })).toBeNull();
  const search = screen.getByRole('textbox', { name: '搜索模板名称或用途' });
  fireEvent.change(search, { target: { value: '不存在的模板' } });
  expect(screen.getByText('没有匹配的结果')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
  fireEvent.change(search, { target: { value: '跟进人' } });
  fireEvent.click(screen.getByRole('link', { name: '查看项目会议纪要 Word' }));
  expect(await screen.findByText('写下已经拍板的事，列清跟进人。')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '返回模板' }));
  expect(screen.getByRole('button', { name: 'Word' }).getAttribute('aria-pressed')).toBe('true');
  expect(
    (screen.getByRole('textbox', { name: '搜索模板名称或用途' }) as HTMLInputElement).value
  ).toBe('跟进人');
  expect(document.activeElement).toBe(screen.getByRole('link', { name: '查看项目会议纪要 Word' }));
});

it('shows the printed page for its bundled revision and keeps older revisions readable', async () => {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../../../../office-kernel/templates/summary.xlsx')
  );
  const current = {
    ...theme,
    templateId: 'current',
    name: '经营对照表',
    kind: 'template',
    format: 'xlsx',
    key: 'builtin.office.template.summary.xlsx',
    origin: 'builtin',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  };
  const previous = {
    ...current,
    templateId: 'old',
    name: '旧表',
    digest: 'sha256:' + '0'.repeat(64)
  };
  invokeTemplate.mockImplementation(async (operation: string) =>
    operation === 'listtemplates'
      ? { templates: [current, previous] }
      : { excerpt: [['营业收入', '12,300']] }
  );
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  const card = await screen.findByRole('link', { name: '查看经营对照表 Excel' });
  expect(card.getAttribute('data-preview')).toBe('xlsx');
  expect(screen.getByRole('link', { name: '查看旧表 Excel' }).hasAttribute('data-preview')).toBe(
    false
  );
  fireEvent.click(card);
  expect(await screen.findByRole('img', { name: '第 1 页' })).toBeTruthy();
  const printed = await screen.findByRole('tab', { name: '页面预览' });
  fireEvent.keyDown(printed, { key: 'ArrowRight' });
  expect(screen.getByRole('table', { name: '工作表节选' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '12,300' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
  fireEvent.click(screen.getByRole('link', { name: '查看旧表 Excel' }));
  expect(await screen.findByRole('table', { name: '工作表节选' })).toBeTruthy();
  expect(screen.queryByRole('img', { name: '第 1 页' })).toBeNull();
});

/** The shipped proposal has twelve slides, as its catalog page purposes list. */
const PITCH_PAGES = 12;

function packagingTemplate() {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../../../../office-kernel/templates/pitch.pptx')
  );
  return {
    ...theme,
    name: '方案提案',
    kind: 'template',
    origin: 'builtin',
    key: 'builtin.office.template.pitch.pptx',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    manifest: { pages: Array.from({ length: PITCH_PAGES }, (_, i) => ({ order: i + 1 })) },
    variants: [
      { id: 'default', name: '原配色' },
      { id: 'business', name: '简约商务' }
    ]
  };
}

it('links the plugin preview to the authorized template and only shows a matching cover', async () => {
  const pitch = packagingTemplate();
  const oldSheet = {
    ...pitch,
    name: '旧表',
    format: 'xlsx',
    templateId: 'old-sheet',
    key: 'builtin.office.template.summary.xlsx',
    digest: 'sha256:' + '0'.repeat(64)
  };
  invokeTemplate.mockResolvedValue({ templates: [pitch, oldSheet] });
  render(
    <MemoryRouter initialEntries={['/market/plugins?plugin=%40keeco%2Fplugins%2Ftemplates']}>
      <TemplateLibraryPreview />
    </MemoryRouter>
  );
  const proposal = await screen.findByRole('link', { name: /方案提案/ });
  expect(proposal.getAttribute('href')).toBe('/market/templates?id=' + pitch.templateId);
  expect(proposal.querySelector('img')?.getAttribute('src')).toContain(pitch.digest.slice(7));
  const sheet = screen.getByRole('link', { name: /旧表/ });
  expect(sheet.getAttribute('href')).toBe('/market/templates?id=old-sheet');
  expect(sheet.querySelector('img[src*="template-thumbnails"]')).toBeNull();
});

it('opens shipped slides without rendering their SVGs and falls back for another color or a failed image', async () => {
  const pitch = packagingTemplate();
  invokeTemplate.mockImplementation(async (operation: string) =>
    operation === 'listtemplates'
      ? { templates: [pitch] }
      : { pages: [{ order: 1, svg: '<svg />' }] }
  );
  render(
    <MemoryRouter initialEntries={['/?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  await screen.findByRole('img', { name: '第 1 页' });
  fireEvent.keyDown(screen.getByRole('button', { name: '第 3 页' }), { key: 'Enter' });
  expect(screen.getByRole('img', { name: '第 3 页' }).getAttribute('src')).toMatch(
    /\.page-3.*\.jpg/
  );
  expect(invokeTemplate.mock.calls.map(([operation]) => operation)).toEqual(['listtemplates']);
  fireEvent.click(screen.getByRole('radio', { name: '简约商务' }));
  expect((await screen.findByRole('img', { name: '第 1 页' })).getAttribute('src')).toMatch(
    /^data:image\/svg/
  );
  expect(invokeTemplate.mock.lastCall?.[1]).toMatchObject({ variant: 'business' });
  fireEvent.click(screen.getByRole('radio', { name: '原配色' }));
  const cover = screen.getByRole('img', { name: '第 1 页' });
  expect(cover.getAttribute('src')).toMatch(/\.jpg/);
  fireEvent.error(cover);
  await waitFor(() =>
    expect(screen.getByRole('img', { name: '第 1 页' }).getAttribute('src')).toMatch(
      /^data:image\/svg/
    )
  );
});

it.each([
  ['extra printed page', PITCH_PAGES - 1, {}],
  ['missing printed page', PITCH_PAGES + 1, {}],
  ['older revision', PITCH_PAGES, { digest: 'sha256:' + '0'.repeat(64) }],
  ['personal copy', PITCH_PAGES, { origin: 'personal' }]
] as const)('uses the server preview for a %s', async (_scenario, count, revision) => {
  const pitch = {
    ...packagingTemplate(),
    ...revision,
    manifest: { pages: Array.from({ length: count }, (_, index) => ({ order: index + 1 })) }
  };
  invokeTemplate.mockImplementation(async (operation: string) =>
    operation === 'listtemplates'
      ? { templates: [pitch] }
      : { pages: [{ order: 1, svg: '<svg />' }] }
  );
  render(
    <MemoryRouter initialEntries={['/?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  expect((await screen.findByRole('img', { name: '第 1 页' })).getAttribute('src')).toMatch(
    /^data:image\/svg/
  );
});

it('pages through the printed Word revision and keeps the reader on its page after viewing an excerpt', async () => {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../../../../office-kernel/templates/special-report.docx')
  );
  const report = {
    ...theme,
    kind: 'template',
    origin: 'builtin',
    name: '专项工作进展报告',
    format: 'docx',
    key: 'builtin.office.template.special-report.docx',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  };
  invokeTemplate.mockImplementation(async (operation: string) =>
    operation === 'listtemplates'
      ? { templates: [report] }
      : { excerpt: [['Title', '一期完成了多少']] }
  );
  render(
    <MemoryRouter initialEntries={['/?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  const first = await screen.findByRole('img', { name: '第 1 页' });
  const firstSource = first.getAttribute('src');
  const next = screen.getByRole('button', { name: '下一页' });
  expect(screen.queryByRole('img', { name: '第 2 页' })).toBeNull();
  fireEvent.click(next);
  expect(screen.getByRole('img', { name: '第 2 页' }).getAttribute('src')).not.toBe(firstSource);
  fireEvent.click(await screen.findByRole('tab', { name: '正文节选' }));
  fireEvent.click(screen.getByRole('tab', { name: '页面预览' }));
  expect(screen.getByRole('img', { name: '第 2 页' })).toBeTruthy();
  // The shipped report prints on two pages, so the last one ends the reader.
  expect(screen.queryByRole('img', { name: '第 3 页' })).toBeNull();
  expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);
});

it('shows an empty catalog and a missing catalog as different states', async () => {
  invokeTemplate.mockResolvedValueOnce({ templates: [] });
  const { unmount } = render(
    <MemoryRouter initialEntries={['/files?section=templates']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  expect((await screen.findByText('没有模板')).closest('.content-state--fill')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '上传模板' })).toBeNull();
  unmount();
  invokeTemplate.mockRejectedValueOnce(new Error('Office 插件未启用'));
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  expect((await screen.findByRole('alert')).textContent).toContain('Office 插件未启用');
});

function DraftHome() {
  return <output aria-label="会话主页">{JSON.stringify(useLocation().state)}</output>;
}

function renderLibrary(query = '', signal?: AbortSignal) {
  render(
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <MemoryRouter initialEntries={['/files?section=templates' + query]}>
        <Routes>
          <Route
            path="/files"
            element={
              <SignalContext.Provider value={signal}>
                <TemplatesSection />
              </SignalContext.Provider>
            }
          />
          <Route path="/" element={<DraftHome />} />
        </Routes>
      </MemoryRouter>
    </ComponentsProvider>
  );
}

it('filters the built-in library, previews matched pages in place and hands a pinned draft to Home', async () => {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../../../../office-kernel/templates/weekly.pptx')
  );
  const weekly = {
    ...theme,
    templateId: 'weekly',
    revisionId: 'week-rev',
    name: '周例会汇报',
    kind: 'template',
    origin: 'builtin',
    key: 'builtin.office.template.weekly.pptx',
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    manifest: { pages: Array.from({ length: 8 }, (_, i) => ({ order: i + 1 })) }
  };
  invokeTemplate.mockResolvedValue({
    templates: [
      theme,
      weekly,
      { ...weekly, templateId: 'mine', origin: 'personal', name: '私人模板' },
      { ...weekly, templateId: 'extra', origin: 'enterprise', name: '企业模板' },
      {
        ...weekly,
        templateId: 'report',
        key: 'builtin.office.template.report.docx',
        name: '工作进展情况报告',
        format: 'docx'
      },
      {
        ...weekly,
        templateId: 'pitch',
        key: 'builtin.office.template.pitch.pptx',
        name: '方案提案'
      }
    ]
  });
  renderLibrary('&templateScene=report');
  await screen.findByRole('heading', { name: '模板库' });
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: '上传模板' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '演示文稿' }));
  const card = within(screen.getByRole('article', { name: weekly.name }));
  expect(card.getAllByRole('button')).toHaveLength(2);
  expect(screen.getByText('1 个模板')).toBeTruthy();
  fireEvent.click(card.getByRole('button', { name: '预览' }));
  const modal = within(await screen.findByRole('dialog'));
  expect(modal.getAllByRole('img', { name: /^第 \d+ 页$/ })).toHaveLength(8);
  expect(modal.getByAltText('第 1 页').getAttribute('src')).toContain('weekly.pptx.');
  fireEvent.click(modal.getByRole('button'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('tab', { name: '演示文稿', selected: true })).toBeTruthy();
  fireEvent.click(card.getByRole('button', { name: '使用该模板' }));
  const state = JSON.parse((await screen.findByLabelText('会话主页')).textContent!);
  expect(state.pluginDraft.value.template).toEqual({
    templateId: 'weekly',
    revisionId: 'week-rev',
    name: weekly.name,
    format: 'pptx'
  });
  expect(state.launchPrompt).toContain('下周计划');
  expect(invokeTemplate.mock.calls.map(([op]) => op)).toEqual(['listtemplates']);
});

it('keeps personal uploads in My templates and previews the authorized revision', async () => {
  uploadAgentAttachment.mockResolvedValue({ id: 'attached' });
  const mine = {
    ...theme,
    templateId: 'mine',
    revisionId: 'my-rev',
    name: '活动方案',
    kind: 'template',
    format: 'docx',
    manifestStatus: 'pending',
    manifest: {}
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [{ ...mine, origin: 'builtin' }] };
    if (operation === 'savetemplate') return { templates: [mine] };
    if (operation === 'previewtemplate') return { excerpt: [['title', '年度活动安排']] };
    throw new Error(operation);
  });
  renderLibrary('&templateScene=personal');
  await screen.findByRole('heading', { name: '我的模板' });
  expect(screen.queryByRole('article')).toBeNull();
  expect(screen.getByText('仅自己可见')).toBeTruthy();
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt')] } });
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(uploadAgentAttachment).not.toHaveBeenCalled();
  const file = new File(['pk'], '活动方案.DOCX');
  uploadAgentAttachment.mockRejectedValueOnce(new Error('文件上传失败'));
  fireEvent.change(input, { target: { files: [file] } });
  expect(await screen.findByText('文件上传失败')).toBeTruthy();
  expect(screen.queryByRole('article')).toBeNull();
  fireEvent.change(input, { target: { files: [file] } });
  const card = within(await screen.findByRole('article', { name: mine.name }));
  expect(uploadAgentAttachment).toHaveBeenCalledWith(file, expect.any(AbortSignal));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'savetemplate',
    { name: mine.name, format: 'docx', kind: 'template', attachmentId: 'attached' },
    expect.any(String),
    expect.any(AbortSignal)
  );
  expect(screen.getByRole('button', { name: '上传模板' })).toBeTruthy();
  fireEvent.click(card.getByRole('button', { name: '预览' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByText('年度活动安排')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'previewtemplate',
    { template: { templateId: 'mine', revisionId: 'my-rev' } },
    undefined,
    expect.any(AbortSignal)
  );
  fireEvent.click(dialog.getByRole('button'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(card.getByRole('button', { name: '使用该模板' }));
  expect(
    JSON.parse((await screen.findByLabelText('会话主页')).textContent!).pluginDraft.value.template
      .revisionId
  ).toBe('my-rev');
});

function pendingResult() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(['plugin', 'account', 'login attempt'])(
  'does not save an attachment after the %s changes during upload',
  async (change) => {
    const lifetime = new AbortController();
    const pending = pendingResult();
    uploadAgentAttachment.mockReturnValueOnce(pending.promise);
    invokeTemplate.mockResolvedValue({ templates: [] });
    renderLibrary('&templateScene=personal', lifetime.signal);
    await screen.findByRole('button', { name: '上传模板' });
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['pk'], '周报.pptx')] }
    });
    expect(uploadAgentAttachment).toHaveBeenCalledTimes(1);
    const signal = uploadAgentAttachment.mock.calls[0]![1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => {
      if (change === 'plugin') lifetime.abort();
      else if (change === 'account') markSessionAbsent();
      else await runSessionAttempt(async () => undefined);
      if (change !== 'login attempt') expect(signal.aborted).toBe(true);
      pending.resolve({ id: 'previous-upload' });
    });
    expect(signal.aborted).toBe(true);
    expect(invokeTemplate.mock.calls.map(([operation]) => operation)).toEqual(['listtemplates']);
    expect(screen.queryByRole('article')).toBeNull();
  }
);

it('cancels a personal save and ignores any late result when its plugin retires', async () => {
  const lifetime = new AbortController();
  const pending = pendingResult();
  uploadAgentAttachment.mockResolvedValue({ id: 'uploaded' });
  invokeTemplate.mockResolvedValueOnce({ templates: [] }).mockReturnValueOnce(pending.promise);
  renderLibrary('&templateScene=personal', lifetime.signal);
  await screen.findByRole('button', { name: '上传模板' });
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File(['pk'], '周报.pptx')] }
  });
  await waitFor(() => expect(invokeTemplate).toHaveBeenCalledTimes(2));
  const [operation, , , signal] = invokeTemplate.mock.calls[1]!;
  expect(operation).toBe('savetemplate');
  expect(signal.aborted).toBe(false);
  await act(async () => {
    lifetime.abort();
    pending.resolve({ templates: [{ ...theme, kind: 'template' }] });
  });
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole('article')).toBeNull();
});

it('browses template folders and returns from a template to its folder in Files', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => ({
    templates:
      operation === 'listtemplates'
        ? [
            theme,
            { ...theme, templateId: 'notice', name: '通知', kind: 'template', format: 'docx' }
          ]
        : []
  }));
  const toolbar = render(<div aria-label="文件工具栏" />).getByLabelText('文件工具栏');
  render(
    <MemoryRouter initialEntries={['/files?section=templates&templateFolder=']}>
      <FileSystemToolbarContext.Provider value={toolbar}>
        <TemplatesSection />
      </FileSystemToolbarContext.Provider>
    </MemoryRouter>
  );
  await screen.findByRole('button', { name: '内容模板' });
  const commands = within(toolbar);
  expect(commands.getByRole('button', { name: '新建' })).toBeTruthy();
  expect(commands.queryByRole('group', { name: '所选文件操作' })).toBeNull();
  expect(commands.getByRole('combobox', { name: '排序方式' })).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }));
  expect(screen.getByRole('checkbox', { name: '选择 内容模板' })).toHaveProperty('checked', true);
  expect(commands.queryByRole('button', { name: '上传模板' })).toBeNull();
  expect(commands.queryByRole('button', { name: '品牌' })).toBeNull();
  fireEvent.click(commands.getByRole('button', { name: '文件操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '品牌' }));
  await screen.findByText('暂无品牌');
  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
  const area = within(await screen.findByLabelText('模板文件区域'));
  await area.findByRole('button', { name: '内容模板' });
  fireEvent.click(commands.getByRole('button', { name: '输入文件夹路径' }));
  const address = commands.getByRole('textbox', { name: '文件夹路径' });
  fireEvent.change(address, { target: { value: 'cd /主题' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(await area.findByRole('button', { name: '商务汇报' }));
  const preview = within(await screen.findByRole('region', { name: '预览' }));
  expect(preview.getByRole('heading', { name: '商务汇报' })).toBeTruthy();
  fireEvent.click(preview.getByRole('button', { name: '返回文件列表' }));
  const row = within(screen.getByLabelText('模板文件区域')).getByRole('button', {
    name: '商务汇报'
  });
  expect(document.activeElement).toBe(row);
  fireEvent.click(commands.getByRole('button', { name: '上级文件夹' }));
  expect(
    within(screen.getByLabelText('模板文件区域')).getByRole('button', { name: '主题' })
  ).toBeTruthy();
});

it('shows nested disk folders and refreshes the current template directory after a rename', async () => {
  let current = { ...theme, name: '会议提纲', localPath: '报告/每周/会议提纲.pptx' };
  invokeTemplate.mockImplementation(async (operation: string) => ({
    templates: operation === 'listtemplates' ? [current] : []
  }));
  render(
    <MemoryRouter
      initialEntries={[
        '/files?section=templates&templateFolder=' + encodeURIComponent('disk:报告/每周')
      ]}
    >
      <TemplatesSection />
    </MemoryRouter>
  );
  const area = within(await screen.findByLabelText('模板文件区域'));
  expect(await area.findByRole('button', { name: '会议提纲' })).toBeTruthy();
  current = { ...current, name: '会议纪要', localPath: '报告/每周/会议纪要.pptx' };
  fireEvent(window, new Event(LOCAL_TEMPLATES_CHANGED));
  expect(await screen.findByRole('button', { name: '会议纪要' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '会议提纲' })).toBeNull();
});

it('uploads a personal template and opens it', async () => {
  uploadAgentAttachment.mockResolvedValue({ id: 'att-1' });
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [] };
    if (operation === 'savetemplate') {
      return {
        templates: [
          {
            templateId: 'saved-1',
            revisionId: 'saved-rev',
            name: '通知',
            format: 'docx',
            kind: 'template',
            origin: 'personal',
            manifestStatus: 'pending',
            manifest: { pages: [{ order: 1, purpose: null }] }
          }
        ]
      };
    }
    if (operation === 'previewtemplate') return { pages: [] };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByText('没有模板')).toBeTruthy();
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt')] } });
  expect(await screen.findByText('只接受 PPT、Word 或 Excel 文件')).toBeTruthy();
  const file = new File(['pk'], '通知.docx');
  fireEvent.change(input, { target: { files: [file] } });
  expect(await screen.findByRole('heading', { name: '通知' })).toBeTruthy();
  expect(uploadAgentAttachment).toHaveBeenCalledWith(file, expect.any(AbortSignal));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'savetemplate',
    { name: '通知', format: 'docx', kind: 'template', attachmentId: 'att-1' },
    expect.any(String),
    expect.any(AbortSignal)
  );
});

it('revokes a personal template and returns to the list', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates')
      return {
        templates: [
          {
            templateId: 'saved-1',
            revisionId: 'rev-1',
            key: 'saved.weekly',
            name: '我的周报',
            format: 'pptx',
            kind: 'template',
            origin: 'personal',
            manifestStatus: 'confirmed',
            manifest: { pages: [] }
          }
        ]
      };
    if (operation === 'previewtemplate') return { result: { pages: [] } };
    if (operation === 'revoketemplate') return { templates: [] };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.keyDown(await screen.findByRole('link', { name: '查看我的周报 PPT' }), {
    key: 'Enter'
  });
  fireEvent.click(await screen.findByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '撤销' }));
  expect(invokeTemplate.mock.calls.some(([operation]) => operation === 'revoketemplate')).toBe(
    false
  );
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '撤销' }));
  expect(await screen.findByText('已撤销，不能再新建。已建文档仍在。')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '我的周报' })).toBeNull();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'revoketemplate',
    { revisionId: 'rev-1' },
    expect.any(String)
  );
});

it('treats another format of the same shipped theme as the current default', async () => {
  let saved: string | null = 'ppt-briefing';
  const deck = {
    ...theme,
    templateId: 'ppt-briefing',
    key: 'builtin.office.theme.briefing.pptx'
  };
  const word = {
    ...theme,
    templateId: 'word-briefing',
    format: 'docx' as const,
    key: 'builtin.office.theme.briefing.docx'
  };
  invokeTemplate.mockImplementation(async (operation: string, body?: { themeId?: string }) => {
    if (operation === 'listtemplates') return { templates: [deck, word] };
    if (operation === 'getdefaults') return { themeId: saved };
    if (operation === 'previewtemplate') return { result: { pages: [] } };
    if (operation === 'setdefaults') {
      saved = body?.themeId ? body.themeId : null;
      return { themeId: saved };
    }
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Word' }));
  fireEvent.keyDown(await screen.findByRole('link', { name: '查看商务汇报 Word' }), {
    key: 'Enter'
  });
  expect(await screen.findByText('当前默认')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '取消默认' }));
  await waitFor(() => expect(screen.queryByText('当前默认')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  expect(screen.queryByText('当前默认')).toBeNull();
  expect(invokeTemplate).toHaveBeenCalledWith('setdefaults', { themeId: '' }, expect.any(String));
  fireEvent.click(await screen.findByRole('menuitem', { name: '设为默认' }));
  expect(await screen.findByText('当前默认')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'setdefaults',
    { themeId: 'word-briefing' },
    expect.any(String)
  );
});

it('saves a brand kit and sets it as the default', async () => {
  const kit = {
    brandId: 'brand-1',
    key: 'north',
    name: '北窗',
    origin: 'personal',
    manifestStatus: 'confirmed',
    colors: { accent: '#396fc5' }
  };
  invokeTemplate.mockImplementation(
    async (operation: string, body?: { brandId?: string; name?: string }) => {
      if (operation === 'listtemplates') return { templates: [theme] };
      if (operation === 'listbrands') return { brands: [kit] };
      if (operation === 'getdefaults') return { brandId: 'brand-1' };
      if (operation === 'confirmbrand' && body?.brandId === 'brand-2')
        return {
          brands: [
            { ...kit, brandId: 'brand-2', key: 'second', name: '星河', manifestStatus: 'confirmed' }
          ]
        };
      if (operation === 'savebrand') {
        return {
          brands: [
            {
              brandId: 'brand-2',
              key: body?.name,
              name: body?.name,
              origin: 'personal',
              manifestStatus: 'pending',
              colors: { accent: '#8c3a2f' },
              fonts: {
                majorLatin: 'Source Han Sans SC',
                majorEa: 'Source Han Sans SC',
                minorLatin: 'Source Han Sans SC',
                minorEa: 'Source Han Sans SC'
              },
              logoDigest: 'logo-1'
            }
          ]
        };
      }
      if (operation === 'setdefaults') return { brandId: body?.brandId ?? null };
      throw new Error(operation);
    }
  );
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '品牌' }));
  expect(await screen.findByText('北窗')).toBeTruthy();
  expect(screen.getByText('#396fc5')).toBeTruthy();
  expect(screen.getByText('当前默认')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '新建品牌' }));
  fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: '星河' } });
  fireEvent.change(screen.getByRole('textbox', { name: '强调色' }), {
    target: { value: '8C3A2F' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '字体' }), {
    target: { value: 'Source Han Sans SC' }
  });
  const logoInput = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(logoInput, {
    target: { files: [new File(['gif'], 'mark.gif', { type: 'image/gif' })] }
  });
  expect(await screen.findByText('标志只接受 PNG 或 JPEG')).toBeTruthy();
  uploadAgentAttachment.mockResolvedValue({ id: 'att-logo' });
  fireEvent.change(logoInput, {
    target: {
      files: [new File([new Uint8Array([137, 80, 78, 71])], 'mark.png', { type: 'image/png' })]
    }
  });
  expect(uploadAgentAttachment).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '使用此图片' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const saved = await screen.findByText('星河');
  expect(saved.closest('li')?.textContent).toContain('Source Han Sans SC');
  expect(saved.closest('li')?.textContent).toContain('标志');
  expect(uploadAgentAttachment).toHaveBeenCalledTimes(1);
  expect(invokeTemplate).toHaveBeenCalledWith(
    'savebrand',
    {
      key: expect.stringMatching(/^brand-[0-9a-f]+$/),
      name: '星河',
      colors: { accent: '#8c3a2f' },
      fonts: {
        majorLatin: 'Source Han Sans SC',
        majorEa: 'Source Han Sans SC',
        minorLatin: 'Source Han Sans SC',
        minorEa: 'Source Han Sans SC'
      },
      attachmentId: 'att-logo'
    },
    expect.any(String)
  );
  fireEvent.click(screen.getByRole('button', { name: '设为默认' }));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'setdefaults',
    { brandId: 'brand-2' },
    expect.any(String)
  );
  expect(await screen.findByText('当前默认')).toBeTruthy();
  expect(screen.getAllByText('当前默认')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '确认品牌' }));
  expect(await screen.findByText('已确认品牌，租户成员现在可以使用。')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'confirmbrand',
    { brandId: 'brand-2' },
    expect.any(String)
  );
  expect(screen.queryByRole('button', { name: '确认品牌' })).toBeNull();
});

it('revokes a personal brand kit from the brand panel', async () => {
  const kit = {
    brandId: 'brand-9',
    key: 'old',
    name: '旧品牌',
    origin: 'personal',
    manifestStatus: 'confirmed',
    colors: { accent: '#123456' }
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [theme] };
    if (operation === 'listbrands') return { brands: [kit] };
    if (operation === 'getdefaults') return { brandId: null };
    if (operation === 'revokebrand') return { brands: [] };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '品牌' }));
  expect(await screen.findByText('旧品牌')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '撤销品牌' }));
  expect(invokeTemplate).not.toHaveBeenCalledWith(
    'revokebrand',
    expect.anything(),
    expect.anything()
  );
  fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'revokebrand',
    { brandId: 'brand-9' },
    expect.any(String)
  );
  expect(await screen.findByText('已撤销品牌，不能再用于新文档。已建文档不受影响。')).toBeTruthy();
  expect(screen.queryByText('旧品牌')).toBeNull();
});

it('confirms a pending brand in the actor’s tenant from the brand panel', async () => {
  const kit = {
    brandId: 'brand-ent',
    key: 'corp',
    name: '企业品牌',
    origin: 'personal',
    manifestStatus: 'pending',
    colors: { accent: '#0f766e' }
  };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [theme] };
    if (operation === 'listbrands') return { brands: [kit] };
    if (operation === 'getdefaults') return { brandId: null };
    if (operation === 'confirmbrand') return { brands: [{ ...kit, manifestStatus: 'confirmed' }] };
    throw new Error(operation);
  });
  render(
    <MemoryRouter initialEntries={['/market/templates']}>
      <Routes>
        <Route path="/market/templates" element={<TemplatesSection />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '品牌' }));
  expect(await screen.findByText('企业品牌')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认品牌' }));
  expect(invokeTemplate).toHaveBeenCalledWith(
    'confirmbrand',
    { brandId: 'brand-ent' },
    expect.any(String)
  );
  expect(await screen.findByText('已确认品牌，租户成员现在可以使用。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认品牌' })).toBeNull();
});

it('keeps purpose drafts with their own template revision across navigation', async () => {
  const pending = { ...theme, kind: 'template', manifestStatus: 'pending' };
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates')
      return {
        templates: [
          pending,
          { ...pending, templateId: 'other', revisionId: 'other-rev', name: '另一份' }
        ]
      };
    return { result: { pages: [] } };
  });
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('link', { name: '查看商务汇报 PPT' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '经营回顾' } });
  fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
  fireEvent.click(screen.getByRole('link', { name: '查看另一份 PPT' }));
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
  expect(screen.getByRole('button', { name: '确认用途' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
  fireEvent.click(screen.getByRole('link', { name: '查看商务汇报 PPT' }));
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('经营回顾');
});

it('keeps the draft when the confirmation response does not contain a confirmed template', async () => {
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates')
      return { templates: [{ ...theme, manifestStatus: 'pending' }] };
    return { result: { pages: [] } };
  });
  render(
    <MemoryRouter initialEntries={['/?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: '封面' } });
  fireEvent.click(screen.getByRole('button', { name: '确认用途' }));
  expect(await screen.findByText('未能确认模板，请重试')).toBeTruthy();
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('封面');
  expect(screen.queryByText('已确认用途')).toBeNull();
});

it('offers retry on brand load failure and prevents creation until the directory is loaded', async () => {
  let fail = true;
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [] };
    if (operation === 'listbrands') {
      if (fail) throw new Error('品牌读取失败');
      return { brands: [] };
    }
    return { brandId: null };
  });
  render(
    <MemoryRouter>
      <TemplatesSection />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '品牌' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('暂无品牌')).toBeNull();
  expect(screen.getByRole('button', { name: '新建品牌' }).hasAttribute('disabled')).toBe(true);
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('暂无品牌')).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建品牌' }).hasAttribute('disabled')).toBe(false);
});

it('retries preview failures without creating a document', async () => {
  let attempt = 0;
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [theme] };
    if (++attempt === 1) throw new Error('preview unavailable');
    return { result: { pages: [{ order: 1, svg: '<svg />' }] } };
  });
  render(
    <MemoryRouter initialEntries={['/?id=theme-briefing']}>
      <TemplatesSection />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '重试预览' }));
  expect(await screen.findByRole('img', { name: '第 1 页' })).toBeTruthy();
  expect(invokeTemplate.mock.calls.some(([operation]) => operation === 'create')).toBe(false);
});

it('opens the document created from the selected revision in Materials and reuses its key on retry', async () => {
  let attempts = 0;
  invokeTemplate.mockImplementation(async (operation: string) => {
    if (operation === 'listtemplates') return { templates: [{ ...theme, format: 'docx' }] };
    if (operation === 'create' && ++attempts === 1) throw new Error('连接中断');
    return { documentId: 'created-document' };
  });
  render(
    <MemoryRouter initialEntries={['/files?section=templates&id=theme-briefing']}>
      <TemplatesSection />
      <TemplateLocation />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '用此模板新建' }));
  await screen.findByText('连接中断');
  fireEvent.click(await screen.findByRole('button', { name: '用此模板新建' }));
  await waitFor(() =>
    expect(screen.getByLabelText('当前位置').textContent).toBe(
      '?section=self&fileKind=document&fileId=created-document'
    )
  );
  const creates = invokeTemplate.mock.calls.filter(([op]) => op === 'create');
  expect(creates).toHaveLength(2);
  expect(creates[0]).toEqual(creates[1]);
  expect(creates[0]?.[1].template).toEqual({
    templateId: theme.templateId,
    revisionId: theme.revisionId
  });
  expect(openOfficePreview).not.toHaveBeenCalled();
});

it('reads an archived project library without offering uploads or template mutations', async () => {
  invokeTemplate.mockResolvedValue({
    templates: [{ ...theme, format: 'docx', origin: 'project' }]
  });
  render(
    <MemoryRouter initialEntries={['/session?project=one&tab=templates']}>
      <TemplatesSection project={{ id: 'one', active: false }} />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('link', { name: '查看商务汇报 Word' }));
  expect(await screen.findByText('Word 主题')).toBeTruthy();
  expect(screen.getByText('本项目')).toBeTruthy();
  expect(invokeTemplate).toHaveBeenCalledWith(
    'listtemplates',
    {},
    undefined,
    expect.any(AbortSignal),
    'one'
  );
  expect(screen.queryByRole('button', { name: '使用模板' })).toBeNull();
  expect(screen.queryByRole('button', { name: '用此模板新建' })).toBeNull();
});
