import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeOutlineEditor, outlineLayouts } from './OfficeOutlineEditor';
import type { OfficeGeneration } from './officeGeneration';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);
const generation: OfficeGeneration = {
  id: 'outline',
  title: '报告',
  format: 'docx',
  status: 'generating',
  completedPages: 1,
  pages: [
    { title: '概览', purpose: '已完成内容', status: 'completed', blockId: 'p1' },
    { title: '分析', purpose: '待调整的内容', status: 'pending' },
    { title: '结论', purpose: '第三部分', status: 'pending' }
  ]
};
const session = (run: ReturnType<typeof vi.fn>) =>
  ({ run, capabilities: {}, document: { result: { inspect: {} } } }) as unknown as OfficeSession;

it.each(['pptx', 'docx', 'xlsx'] as const)(
  'saves only changed outline fields for %s and keeps completed content out of the request',
  async (format) => {
    const run = vi.fn(async () => true),
      close = vi.fn();
    render(
      <OfficeOutlineEditor
        session={session(run)}
        generation={{ ...generation, format }}
        onClose={close}
      />
    );
    fireEvent.change(screen.getByRole('textbox', { name: '大纲第 2 页目标' }), {
      target: { value: '使用人工修订后的目标' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存大纲' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledWith('updateoutline', {
      outline: {
        pages: [{ pageIndex: 2, purpose: '使用人工修订后的目标' }],
        appendPages: [],
        removePages: []
      }
    });
    expect(JSON.stringify(run.mock.calls)).not.toContain('commands');
  }
);

it('offers only shipped theme layouts for a new presentation outline', () => {
  const run = vi.fn(async () => true);
  render(
    <OfficeOutlineEditor
      session={
        {
          run,
          capabilities: {
            layouts: [
              'cover',
              'hero',
              'agenda',
              'bullets',
              'steps',
              'case-study',
              'decision',
              'timeline',
              'metrics',
              'matrix',
              'dashboard',
              'section',
              'quote',
              'table',
              'picture',
              'data',
              'end',
              'columns',
              'comparison'
            ]
          },
          document: { result: { inspect: { layouts: ['case-study', 'decision'] } } }
        } as unknown as OfficeSession
      }
      generation={{
        ...generation,
        format: 'pptx',
        designMode: 'newTheme',
        pages: [{ title: '封面', purpose: '开场', status: 'pending', layout: 'hero' }]
      }}
      onClose={() => {}}
    />
  );
  expect(
    outlineLayouts(
      [
        'cover',
        'hero',
        'agenda',
        'bullets',
        'steps',
        'case-study',
        'decision',
        'timeline',
        'metrics',
        'matrix',
        'dashboard',
        'section',
        'quote',
        'table',
        'picture',
        'data',
        'end',
        'columns',
        'comparison'
      ],
      'hero'
    )
  ).toEqual([
    'hero',
    'cover',
    'agenda',
    'section',
    'bullets',
    'columns',
    'comparison',
    'picture',
    'data',
    'quote',
    'end',
    'steps',
    'case-study',
    'decision'
  ]);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '大纲第 1 页版式' }));
  const labels = screen.getAllByRole('option').map((option) => option.textContent);
  expect(labels).toContain('hero');
  expect(labels).toContain('case-study');
  expect(labels).not.toContain('timeline');
});

it('names the picture and data layouts in Chinese instead of leaking their ids', () => {
  const run = vi.fn(async () => true);
  render(
    <OfficeOutlineEditor
      session={
        {
          run,
          capabilities: { layouts: ['cover', 'picture', 'data'] },
          document: { result: { inspect: { layouts: ['picture', 'data'] } } }
        } as unknown as OfficeSession
      }
      generation={{
        ...generation,
        format: 'pptx',
        designMode: 'newTheme',
        pages: [{ title: '封面', purpose: '开场', status: 'pending', layout: 'cover' }]
      }}
      onClose={() => {}}
    />
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '大纲第 1 页版式' }));
  const visible = Array.from(document.querySelectorAll('.ant-select-item-option-content')).map(
    (option) => option.textContent
  );
  expect(visible).toContain('图片');
  expect(visible).toContain('数据');
  expect(visible).not.toContain('picture');
  expect(visible).not.toContain('data');
});

it('names an unknown slide layout in Chinese instead of leaking its id', () => {
  render(
    <OfficeOutlineEditor
      session={
        {
          run: vi.fn(async () => true),
          capabilities: { layouts: ['cover', 'future-layout'] },
          document: { result: { inspect: { layouts: ['cover', 'future-layout'] } } }
        } as unknown as OfficeSession
      }
      generation={{
        ...generation,
        format: 'pptx',
        designMode: 'newTheme',
        pages: [{ title: '封面', purpose: '开场', status: 'pending', layout: 'future-layout' }]
      }}
      onClose={() => {}}
    />
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '大纲第 1 页版式' }));
  const visible = Array.from(document.querySelectorAll('.ant-select-item-option-content')).map(
    (option) => option.textContent
  );
  expect(visible).toContain('其他版式');
  expect(visible).not.toContain('future-layout');
});

it('reorders pending instructions, removes pending pages and adds a new page without restarting generation', async () => {
  const run = vi.fn(async () => true);
  render(<OfficeOutlineEditor session={session(run)} generation={generation} onClose={() => {}} />);
  expect(screen.queryByRole('button', { name: '移除大纲第 1 页' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '下移大纲第 2 页' }));
  expect((screen.getByRole('textbox', { name: '大纲第 2 页主题' }) as HTMLInputElement).value).toBe(
    '结论'
  );
  fireEvent.click(screen.getByRole('button', { name: '移除大纲第 3 页' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  fireEvent.click(screen.getByRole('button', { name: '增加内容页' }));
  fireEvent.change(screen.getByRole('textbox', { name: '大纲第 3 页主题' }), {
    target: { value: '行动' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '大纲第 3 页目标' }), {
    target: { value: '确定下一步' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存大纲' }));
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(run).toHaveBeenCalledWith('updateoutline', {
    outline: {
      pages: [{ pageIndex: 2, title: '结论', purpose: '第三部分' }],
      removePages: [3],
      appendPages: [{ title: '行动', purpose: '确定下一步' }]
    }
  });
});

it('retains edited outline fields after a failed save', async () => {
  const run = vi.fn(async () => false),
    close = vi.fn();
  render(<OfficeOutlineEditor session={session(run)} generation={generation} onClose={close} />);
  fireEvent.change(screen.getByRole('textbox', { name: '大纲第 2 页主题' }), {
    target: { value: '继续保留的主题' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存大纲' }));
  await screen.findByRole('alert');
  expect(close).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: '大纲第 2 页主题' }) as HTMLInputElement).value).toBe(
    '继续保留的主题'
  );
});

it('submits a full version-pinned presentation outline when appending another use of a prototype', async () => {
  const run = vi.fn(async () => true);
  const close = vi.fn();
  const template: OfficeGeneration = {
    ...generation,
    format: 'pptx',
    designMode: 'preserveTemplate',
    pages: [
      {
        title: '已确认',
        purpose: '说明结论',
        status: 'completed',
        templateSlideId: 'cover',
        slideId: 'cover'
      },
      {
        title: '进度',
        purpose: '说明指标',
        status: 'pending',
        templateSlideId: 'metrics',
        slideId: 'metrics'
      }
    ]
  };
  const makeSession = (version: number) =>
    ({
      ...session(run),
      document: {
        documentId: 'deck',
        version,
        digest: String(version).repeat(64),
        result: {
          inspect: {
            slides: [
              { slideId: 'metrics', elements: [{ text: '经营指标' }] },
              { slideId: 'cover', elements: [{ text: '封面' }] }
            ]
          }
        }
      }
    }) as unknown as OfficeSession;
  const view = render(
    <OfficeOutlineEditor session={makeSession(3)} generation={template} onClose={close} />
  );
  expect(
    (screen.getByRole('textbox', { name: '大纲第 1 页主题' }) as HTMLInputElement).disabled
  ).toBe(true);
  expect(
    (screen.getByRole('textbox', { name: '大纲第 1 页目标' }) as HTMLTextAreaElement).disabled
  ).toBe(true);
  expect(
    (screen.getByRole('combobox', { name: '大纲第 1 页模板' }) as HTMLInputElement).disabled
  ).toBe(true);
  expect(screen.queryByRole('button', { name: '移除大纲第 1 页' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '增加内容页' }));
  fireEvent.change(screen.getByRole('textbox', { name: '大纲第 3 页主题' }), {
    target: { value: '新增指标' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '大纲第 3 页目标' }), {
    target: { value: '解释区域差异' }
  });
  fireEvent.click(screen.getByRole('button', { name: '上移大纲第 3 页' }));
  view.rerender(
    <OfficeOutlineEditor session={makeSession(4)} generation={template} onClose={close} />
  );
  fireEvent.click(screen.getByRole('button', { name: '保存大纲' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(run).toHaveBeenCalledWith('updateoutline', {
    baseVersion: 3,
    baseDigest: '3'.repeat(64),
    outline: {
      title: '报告',
      designMode: 'preserveTemplate',
      pages: [
        { title: '已确认', purpose: '说明结论', templateSlideId: 'cover' },
        { title: '新增指标', purpose: '解释区域差异', templateSlideId: 'metrics' },
        { title: '进度', purpose: '说明指标', templateSlideId: 'metrics' }
      ]
    }
  });
});
