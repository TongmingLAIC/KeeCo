import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeInspectResult } from '@keeco/shared/api/types/office';
import {
  OfficeProposalChanges,
  officeProposalChangeTarget,
  officeProposalChanges,
  sourceProposalPatches
} from './OfficeProposalChanges';
afterEach(cleanup);

it('locates a changed object only when it still exists in the current snapshot', () => {
  const current: OfficeInspectResult = {
    slides: [
      {
        slideId: 'slide-1',
        elements: [
          {
            elementId: 'title-1',
            name: 'Title',
            kind: 'shape',
            capability: 'editableVerified',
            text: '旧标题',
            paragraphs: []
          }
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      { ...current.slides![0], elements: [{ ...current.slides![0].elements[0], text: '新标题' }] }
    ]
  };
  expect(officeProposalChangeTarget('element:title-1', current)).toEqual({
    slideId: 'slide-1',
    elementId: 'title-1'
  });
  expect(officeProposalChangeTarget('element:new-object', current)).toBeUndefined();
  const onNavigate = vi.fn();
  render(
    <OfficeProposalChanges before={current} after={after} stale={false} onNavigate={onNavigate} />
  );
  fireEvent.click(screen.getByRole('button', { name: /定位到/ }));
  expect(onNavigate).toHaveBeenCalledWith('element:title-1');
});

it('does not offer false navigation for new objects or stale proposals', () => {
  const current: OfficeInspectResult = {
    blocks: [{ blockId: 'old', type: 'paragraph', text: '原文' }]
  };
  const after: OfficeInspectResult = {
    blocks: [{ blockId: 'new', type: 'paragraph', text: '新段落' }]
  };
  const onNavigate = vi.fn();
  const { rerender } = render(
    <OfficeProposalChanges before={current} after={after} stale={false} onNavigate={onNavigate} />
  );
  expect(screen.getAllByRole('button', { name: /定位到/ })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /定位到段落 · 新段落/ })).toBeNull();
  rerender(<OfficeProposalChanges before={current} after={after} stale onNavigate={onNavigate} />);
  expect(screen.queryByRole('button', { name: /定位到/ })).toBeNull();
});

it('shows exact source edits beyond the initial text window using verified proposal commands', () => {
  const before: OfficeInspectResult = { kind: 'markdown', text: '# unchanged', partial: true };
  const after: OfficeInspectResult = {
    kind: 'markdown',
    text: '# unchanged',
    partial: true,
    commands: [
      {
        type: 'patchSourceRange',
        startCharacter: 20000,
        endCharacter: 20005,
        expectedText: 'older',
        replacement: 'newer'
      }
    ]
  };
  expect(sourceProposalPatches(after)).toHaveLength(1);
  expect(officeProposalChanges(before, after)).toEqual([
    {
      key: 'source:20000:20005:0',
      label: '原文字符 20001–20005',
      before: 'older',
      after: 'newer'
    }
  ]);
  render(<OfficeProposalChanges before={before} after={after} stale={false} />);
  expect(screen.getByText('older')).toBeTruthy();
  expect(screen.getByText('newer')).toBeTruthy();
  expect(screen.queryByText(/未加载区域不代表空白或删除/)).toBeNull();
  expect(
    sourceProposalPatches({
      kind: 'markdown',
      commands: [{ type: 'patchSourceRange', startCharacter: -1, endCharacter: 2 }]
    })
  ).toEqual([]);
  expect(
    sourceProposalPatches({
      kind: 'markdown',
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'older',
          replacement: 'newer'
        },
        {
          type: 'patchSourceRange',
          startCharacter: 6,
          endCharacter: 8,
          expectedText: 'bad',
          replacement: 'x'
        }
      ]
    })
  ).toEqual([]);
});

it('identifies new Word paragraphs by content and keeps their formatting available on demand', () => {
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p3518816314',
        type: 'paragraph',
        text: '信息卡处理后的状态说明',
        style: 'Normal',
        format: { fontSizePt: 10.5, textColor: '#000000' }
      }
    ]
  };
  const changes = officeProposalChanges({ blocks: [] }, after);
  expect(changes[0].key).toBe('word:p3518816314');
  expect(changes[0].after).toBe('信息卡处理后的状态说明');
  const { container } = render(
    <OfficeProposalChanges before={{ blocks: [] }} after={after} stale={false} />
  );
  expect(screen.getByText('段落 · 信息卡处理后的状态说明')).toBeTruthy();
  expect(container.textContent).not.toContain('p3518816314');
  const format = container.querySelector('details');
  expect(format?.open).toBe(false);
  expect(format?.textContent).toContain('字号：10.5');
  expect(format?.textContent).toContain('文字颜色：#000000');
});

it('shows Word format-only changes immediately and keeps prose separate from format labels', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p912',
        type: 'paragraph',
        text: '字号：请按团队规范选择',
        format: { fontSizePt: 12 }
      }
    ]
  };
  const after: OfficeInspectResult = {
    blocks: [{ ...before.blocks![0], format: { fontSizePt: 14 } }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  expect(screen.getByText('段落 · 字号：请按团队规范选择')).toBeTruthy();
  expect(screen.getByText('格式调整')).toBeTruthy();
  expect(container.querySelector('details')?.open).toBe(true);
  expect(screen.getByText('字号：12')).toBeTruthy();
  expect(screen.getByText('字号：14')).toBeTruthy();
  expect(screen.queryByText('删除')).toBeNull();
  expect(screen.queryByText('（空）')).toBeNull();
});

it('preserves reordered and duplicate lines in a saved-version comparison', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '标题\n第一项\n第二项\n第一项\n结尾' }]
  };
  const after: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '标题\n第一项\n第一项\n第二项\n结尾' }]
  };
  const changes = officeProposalChanges(before, after, false);
  expect(changes).toHaveLength(1);
  expect(changes[0].before).toBe('第二项\n第一项');
  expect(changes[0].after).toBe('第一项\n第二项');
});

it('does not label an unloaded Word paragraph as a deletion', () => {
  const before: OfficeInspectResult = {
    partial: true,
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '第一页' }]
  };
  const after: OfficeInspectResult = {
    partial: true,
    blocks: [{ blockId: 'p200', type: 'paragraph', text: '后续页面' }]
  };
  expect(officeProposalChanges(before, after, false)).toHaveLength(0);
  render(<OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />);
  expect(screen.queryByText('删除')).toBeNull();
  expect(screen.getByText(/未加载区域不代表空白或删除/)).toBeTruthy();
});

it('does not call unloaded spreadsheet windows deletions and uses the saved selected-cell baseline', () => {
  const before: OfficeInspectResult = {
    partial: true,
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1200,
        cells: [{ cell: 'A1', value: '保留首格' }],
        window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
      }
    ]
  };
  const after: OfficeInspectResult = {
    partial: true,
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1200,
        cells: [{ cell: 'AZ1200', value: '新远端值' }],
        window: { rowStart: 1200, columnStart: 52, rowCount: 1, columnCount: 1 }
      }
    ]
  };
  expect(officeProposalChanges(before, after)).toHaveLength(0);
  after.comparisonBase = {
    ...after,
    sheets: [{ ...after.sheets![0], cells: [{ cell: 'AZ1200', value: '旧远端值' }] }]
  };
  const changes = officeProposalChanges(before, after);
  expect(changes).toHaveLength(1);
  expect(changes[0].before).toContain('旧远端值');
  expect(changes[0].after).toContain('新远端值');
});

it('includes style-only PPT edits without listing unchanged objects', () => {
  const element = {
    elementId: 'e',
    name: '标题',
    kind: 'shape',
    capability: 'editableVerified',
    text: '原文',
    paragraphs: [],
    fillColor: '#FFFFFF'
  };
  const before: OfficeInspectResult = { slides: [{ slideId: 's', elements: [element] }] };
  const after: OfficeInspectResult = {
    slides: [{ slideId: 's', elements: [{ ...element, fillColor: '#112233' }] }]
  };
  const changes = officeProposalChanges(before, after);
  expect(changes).toHaveLength(1);
  expect(changes[0].before).toContain('#FFFFFF');
  expect(changes[0].after).toContain('#112233');
});
it('shows native spreadsheet formulas and PDF notes as reviewable changes', () => {
  const sheets: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's3',
        name: '明细',
        rowCount: 1,
        cells: [{ cell: 'B1', value: '6', formula: 'A1*2', calculation: 'calculated' }]
      }
    ]
  };
  expect(
    officeProposalChanges(undefined, sheets).find((x) => x.label === '明细 · B1')?.after
  ).toContain('公式：=A1*2');
  const pdf: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 90,
        viewBox: [0, 0, 600, 800],
        annotations: [
          {
            annotationId: 'note',
            objectNumber: 1,
            type: 'Text',
            text: '核对金额',
            rect: [10, 10, 28, 28],
            editable: true
          }
        ]
      }
    ]
  };
  const changes = officeProposalChanges(undefined, pdf);
  expect(changes[0].after).toContain('旋转 90°');
  expect(changes[1].after).toContain('核对金额');
});
it('does not misrepresent a stale candidate as a diff against the current human revision', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '最新人工文字' }]
  };
  const after: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '旧提案文字' }]
  };
  render(<OfficeProposalChanges before={before} after={after} stale />);
  expect(screen.queryByText('最新人工文字')).toBeNull();
  expect(screen.getByText('旧提案文字')).toBeTruthy();
  expect(screen.getByText(/此提案已过期/)).toBeTruthy();
});
it('surfaces native chart data changes for proposal review', () => {
  const base = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'c1',
            kind: 'chart',
            name: 'Chart 1',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            chart: {
              kind: 'column' as const,
              title: '季度趋势',
              categories: ['Q1', 'Q2'],
              series: [{ name: '收入', values: [12, 18], color: '#396FC5' }]
            }
          }
        ]
      }
    ]
  };
  const next = structuredClone(base);
  next.slides[0]!.elements[0]!.chart.series[0]!.values = [20, 28];
  const changes = officeProposalChanges(base, next);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.after).toContain('收入（#396FC5）：20、28');
});

it('locates an existing native PDF annotation, but not a newly proposed or missing note', () => {
  const before: OfficeInspectResult = {
    kind: 'pdf',
    pages: [
      {
        page: 2,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: [
          {
            annotationId: 'note:stable',
            objectNumber: 10,
            type: 'Text',
            text: '原批注',
            rect: [10, 10, 20, 20],
            editable: true
          }
        ]
      }
    ]
  };
  const after = structuredClone(before);
  after.pages![0]!.annotations[0]!.text = '新批注';
  expect(officeProposalChangeTarget('pdf-note:2:note:stable', before)).toEqual({
    page: 2,
    annotationId: 'note:stable'
  });
  expect(officeProposalChangeTarget('pdf-note:1:note:stable', before)).toBeUndefined();
  expect(officeProposalChangeTarget('pdf-note:2:new', before)).toBeUndefined();
  const navigate = vi.fn();
  const mounted = render(
    <OfficeProposalChanges
      before={before}
      after={after}
      stale={false}
      activeChangeKey="pdf-note:2:note:stable"
      onNavigate={navigate}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '定位到第 2 页 · 批注' }));
  expect(navigate).toHaveBeenCalledWith('pdf-note:2:note:stable');
  expect(screen.getByText('已定位')).toBeTruthy();
  mounted.rerender(
    <OfficeProposalChanges
      before={before}
      after={after}
      stale
      activeChangeKey="pdf-note:2:note:stable"
      onNavigate={navigate}
    />
  );
  expect(screen.queryByText('已定位')).toBeNull();
  expect(screen.queryByRole('button', { name: /定位到/ })).toBeNull();
});

it('shows xlsx cell protection and reading-order changes in Chinese', () => {
  const before: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [{ cell: 'A1', value: 'x', format: { locked: true, readingOrder: 0 } }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [
          {
            cell: 'A1',
            value: 'x',
            format: { locked: false, formulaHidden: true, readingOrder: 2 }
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('锁定：否');
  expect(text).toContain('隐藏公式：是');
  expect(text).toContain('阅读顺序：从右到左');
});

it('shows pptx picture brightness, transparency and grayscale changes in Chinese', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'pic',
            name: '图片',
            kind: 'picture',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            lum: { brightness: 0, contrast: 0 }
          }
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            ...before.slides![0].elements[0],
            lum: { brightness: 20, contrast: -10 },
            transparency: 30,
            grayscale: true
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('亮度：20');
  expect(text).toContain('对比度：-10');
  expect(text).toContain('透明度：30');
  expect(text).toContain('灰度：是');
});

it('shows pptx element line, shadow and anchor changes in Chinese instead of leaking codes', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            name: '形状',
            kind: 'shape',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            lineColor: '#000000',
            lineDash: 'solid'
          }
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            ...before.slides![0].elements[0],
            lineColor: '#FF0000',
            lineWidthPt: 2,
            lineDash: 'dash',
            shadow: true,
            textAnchor: 'center',
            autoFit: 'shrinkText',
            shapePreset: 'roundRect'
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('线条颜色：#FF0000');
  expect(text).toContain('线条宽度：2');
  expect(text).toContain('线型：虚线');
  expect(text).toContain('阴影：是');
  expect(text).toContain('文字锚点：居中');
  expect(text).toContain('自动调整：缩小文字');
  expect(text).toContain('形状：圆角矩形');
  expect(text).not.toContain('线型：dash');
  expect(text).not.toContain('shrinkText');
});

it('shows xlsx cell format fields like wrap, vert-align, fill pattern and rotation in Chinese', () => {
  const before: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [{ cell: 'A1', value: 'x', format: { wrapText: true, vertAlign: 'superscript' } }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [
          {
            cell: 'A1',
            value: 'x',
            format: {
              wrapText: false,
              vertAlign: 'subscript',
              fontName: '宋体',
              fillPattern: 'solid',
              vertical: 'top',
              textRotation: 45,
              shrinkToFit: true,
              diagonalBorder: 'up'
            }
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('自动换行：否');
  expect(text).toContain('上下标：下标');
  expect(text).toContain('字体：宋体');
  expect(text).toContain('填充图案：纯色填充');
  expect(text).toContain('垂直对齐：顶端');
  expect(text).toContain('文字旋转：45');
  expect(text).toContain('缩小字体填充：是');
  expect(text).toContain('对角边框：向上');
  expect(text).not.toContain('superscript');
  expect(text).not.toContain('solid');
});

it('shows highlight, vertical-align and font changes in Chinese instead of leaking raw codes', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '文字', format: { highlight: 'yellow' } }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        ...before.blocks![0],
        format: { highlight: 'red', verticalAlign: 'superscript', fontLatin: 'Arial' }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const format = container.querySelector('details');
  expect(format?.textContent).toContain('高亮：红色');
  expect(format?.textContent).toContain('高亮：黄色');
  expect(format?.textContent).toContain('上下标：上标');
  expect(format?.textContent).toContain('西文字体：Arial');
  expect(format?.textContent).not.toContain('yellow');
  expect(format?.textContent).not.toContain('superscript');
});

it('names an alignment format change in Chinese instead of leaking the raw align code', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '标题', format: { align: 'left' } }]
  };
  const after: OfficeInspectResult = {
    blocks: [{ ...before.blocks![0], format: { align: 'center' } }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const format = container.querySelector('details');
  expect(format?.textContent).toContain('对齐：居中');
  expect(format?.textContent).not.toContain('center');
  expect(format?.textContent).toContain('对齐：左对齐');
  expect(format?.textContent).not.toContain('left');
});

it('names the chart kind in Chinese instead of leaking the raw kind code', () => {
  const after = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'c1',
            kind: 'chart',
            name: 'Chart 1',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            chart: {
              kind: 'column' as const,
              title: '季度趋势',
              categories: ['Q1', 'Q2'],
              series: [{ name: '收入', values: [12, 18], color: '#396FC5' }]
            }
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={{ slides: [] }} after={after} stale={false} />
  );
  expect(container.textContent).toContain('图表类型：柱形图');
  expect(container.textContent).not.toContain('图表类型：column');
});

it('names unknown chart kinds, shape presets and image reasons in Chinese instead of leaking raw codes', () => {
  const after = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'c1',
            kind: 'chart',
            name: 'Chart 1',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            chart: {
              kind: 'future_chart' as never,
              title: '季度趋势',
              categories: ['Q1'],
              series: [{ name: '收入', values: [12], color: '#396FC5' }]
            }
          },
          {
            elementId: 'sh1',
            kind: 'shape',
            name: 'Shape 1',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            shapePreset: 'future_shape'
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={{ slides: [] }} after={after} stale={false} />
  );
  expect(container.textContent).toContain('图表类型：其他图表');
  expect(container.textContent).toContain('形状：其他形状');
  expect(container.textContent).not.toContain('future_chart');
  expect(container.textContent).not.toContain('future_shape');
});

it('shows Word paragraph page/column break and checkbox changes in Chinese', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '事项',
        checkbox: { checked: false },
        bookmarks: [{ name: 'mark', start: 0, end: 2 }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '事项',
        pageBreakBefore: true,
        columnBreak: true,
        checkbox: { checked: true },
        bookmarks: [{ name: 'target', start: 0, end: 1 }]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('段前分页：是');
  expect(text).toContain('分栏符：是');
  expect(text).toContain('待办：已完成');
  expect(text).toContain('待办：未完成');
  expect(text).toContain('书签：target');
});

it('shows Word table cell shading/alignment and row height changes in Chinese', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 't1',
        type: 'table',
        rows: 1,
        columns: 1,
        cells: [
          {
            row: 0,
            column: 0,
            rowSpan: 1,
            columnSpan: 1,
            children: [],
            background: 'FFFFFF',
            verticalAlign: 'top'
          }
        ],
        rowStyles: [{ row: 0, repeatHeader: true, heightPt: 20 }]
      }
    ]
  };
  const after = structuredClone(before);
  after.blocks![0]!.cells![0]!.background = 'FF0000';
  after.blocks![0]!.cells![0]!.verticalAlign = 'middle';
  after.blocks![0]!.rowStyles = [{ row: 0, cantSplit: true, heightPt: 30 }];
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('填充：#FF0000');
  expect(text).toContain('垂直对齐：居中');
  expect(text).toContain('第 1 行：行高：30、不跨页');
  expect(text).toContain('第 1 行：行高：20、重复标题行');
});

it('shows pptx table cell fill/anchor and style banding changes in Chinese', () => {
  const table = (cells: unknown, tableStyle: unknown) =>
    ({
      elementId: 't1',
      name: 'Table',
      kind: 'table',
      capability: 'editableVerified',
      text: '',
      paragraphs: [],
      cells,
      tableStyle
    }) as unknown as NonNullable<OfficeInspectResult['slides']>[number]['elements'][number];
  const off = {
    firstRow: false,
    lastRow: false,
    firstColumn: false,
    lastColumn: false,
    bandColumn: false,
    bandRow: false
  };
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          table(
            [
              {
                row: 0,
                column: 0,
                text: '甲',
                editable: true,
                fillColor: '#FFFFFF',
                anchor: 'top'
              }
            ],
            { ...off, firstRow: true, bandRow: true }
          )
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          table(
            [
              {
                row: 0,
                column: 0,
                text: '甲',
                editable: true,
                fillColor: '#FF0000',
                anchor: 'center'
              }
            ],
            { ...off, lastRow: true }
          )
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('填充：#FF0000');
  expect(text).toContain('垂直对齐：居中');
  expect(text).toContain('表格样式：首行、镶边行');
  expect(text).toContain('表格样式：末行');
  expect(text).not.toContain('center');
});

it('shows spreadsheet cell and Word paragraph border changes in Chinese', () => {
  const before: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '表',
        rowCount: 1,
        cells: [{ cell: 'A1', value: '1', format: { border: 'thin' } }]
      }
    ],
    blocks: [{ blockId: 'p1', type: 'paragraph', text: 'x', format: { border: 'horizontal' } }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '表',
        rowCount: 1,
        cells: [{ cell: 'A1', value: '1', format: { border: 'double' } }]
      }
    ],
    blocks: [{ blockId: 'p1', type: 'paragraph', text: 'x', format: { border: 'box' } }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('边框：双线');
  expect(text).toContain('边框：细线');
  expect(text).toContain('边框：方框');
  expect(text).toContain('边框：横线');
  expect(text).not.toContain('边框：double');
  expect(text).not.toContain('边框：horizontal');
});

it('shows pptx chart legend and Word image alt-text changes in Chinese', () => {
  const chart = (showLegend: boolean) =>
    ({
      slides: [
        {
          slideId: 's1',
          elements: [
            {
              elementId: 'c1',
              kind: 'chart',
              name: 'Chart 1',
              capability: 'editableVerified',
              text: '',
              paragraphs: [],
              chart: {
                kind: 'column' as const,
                title: '趋势',
                showLegend,
                categories: ['Q1'],
                series: [{ name: '收入', values: [1], color: '#000000' }]
              }
            }
          ]
        }
      ]
    }) as unknown as OfficeInspectResult;
  const chartChanges = officeProposalChanges(chart(true), chart(false), false);
  expect(chartChanges[0]?.after).toContain('显示图例：否');

  const image = (alt: string): OfficeInspectResult => ({
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '',
        images: [{ imageId: 'i1', textOffset: 0, alt, placement: 'inline', previewable: true }]
      }
    ]
  });
  const imageChanges = officeProposalChanges(image('旧图'), image('新图'), false);
  expect(imageChanges[0]?.after).toContain('图片 1：新图');
  expect(imageChanges[0]?.before).toContain('图片 1：旧图');
});

it('shows pptx element position, size, rotation, flip and text-inset changes', () => {
  const element = (over: Record<string, unknown>) =>
    ({
      elementId: 'e1',
      name: '形状',
      kind: 'shape',
      capability: 'editableVerified',
      text: '',
      paragraphs: [],
      ...over
    }) as unknown as NonNullable<OfficeInspectResult['slides']>[number]['elements'][number];
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          element({
            xEmu: 12700,
            yEmu: 25400,
            cxEmu: 38100,
            cyEmu: 50800,
            rotationDeg: 0,
            textInsetsEmu: { left: 0, right: 0, top: 0, bottom: 0 }
          })
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          element({
            xEmu: 63500,
            yEmu: 25400,
            cxEmu: 38100,
            cyEmu: 76200,
            rotationDeg: 45,
            flipH: true,
            textInsetsEmu: { left: 91440, right: 0, top: 0, bottom: 0 }
          })
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('位置：5, 2 pt');
  expect(text).toContain('位置：1, 2 pt');
  expect(text).toContain('尺寸：3 × 6 pt');
  expect(text).toContain('旋转角度：45');
  expect(text).toContain('水平翻转：是');
  expect(text).toContain('文字边距：左 7.2 · 上 0 · 右 0 · 下 0 pt');
});

it('shows pptx element crop, text columns/direction and hyperlink changes in Chinese', () => {
  const element = (over: Record<string, unknown>) =>
    ({
      elementId: 'e1',
      name: '形状',
      kind: 'shape',
      capability: 'editableVerified',
      text: '',
      paragraphs: [],
      ...over
    }) as unknown as NonNullable<OfficeInspectResult['slides']>[number]['elements'][number];
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          element({
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
            textColumns: 1,
            hyperlink: 'https://a.example'
          })
        ]
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          element({
            crop: { left: 10, top: 5, right: 10, bottom: 5 },
            textColumns: 2,
            textDirection: 'vert',
            hyperlink: 'https://b.example'
          })
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('裁剪：左 10% · 上 5% · 右 10% · 下 5%');
  expect(text).toContain('分栏：2');
  expect(text).toContain('文字方向：竖排');
  expect(text).toContain('链接：https://b.example');
  expect(text).not.toContain('文字方向：vert');
});

it('shows workbook named ranges, calculation mode and cell styles in Chinese', () => {
  const before: OfficeInspectResult = {
    definedNames: [{ name: 'Rate', refersTo: 'Sheet1!$A$1' }],
    calcMode: 'auto',
    cellStyles: [{ name: 'Header' }]
  };
  const after: OfficeInspectResult = {
    definedNames: [{ name: 'Rate', refersTo: 'Sheet1!$B$1' }],
    calcMode: 'manual',
    cellStyles: [{ name: 'Header' }, { name: 'Total' }]
  };
  const changes = officeProposalChanges(before, after, false);
  const names = changes.find((change) => change.key === 'workbook:names');
  expect(names?.before).toContain('Rate：Sheet1!$A$1');
  expect(names?.after).toContain('Rate：Sheet1!$B$1');
  expect(changes.find((change) => change.key === 'workbook:calc')?.after).toContain(
    '计算方式：手动'
  );
  expect(changes.find((change) => change.key === 'workbook:styles')?.after).toContain(
    '样式：Header、Total'
  );
});

it('shows spreadsheet print-setup changes in Chinese', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '表', rowCount: 0, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '表',
        rowCount: 0,
        cells: [],
        pageOrientation: 'landscape',
        paperSize: 'A3',
        pageScale: 80,
        printArea: 'A1:D20',
        printTitles: { rows: '1:2' },
        rowPageBreaks: [10],
        firstPageNumber: 5,
        pageOrder: 'overThenDown',
        printBlackAndWhite: true,
        printErrors: 'dash',
        printOptions: { gridLines: false, horizontalCentered: true },
        printHeaderFooter: { header: '公司', footer: '机密' },
        printDifferentFirst: true
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('页面方向：横向');
  expect(text).toContain('纸张：A3');
  expect(text).toContain('缩放：80%');
  expect(text).toContain('打印区域：A1:D20');
  expect(text).toContain('重复行：1:2');
  expect(text).toContain('分页行：10');
  expect(text).toContain('起始页码：5');
  expect(text).toContain('打印顺序：先行后列');
  expect(text).toContain('黑白打印：是');
  expect(text).toContain('错误值打印：显示为 --');
  expect(text).toContain('打印网格线：否');
  expect(text).toContain('水平居中：是');
  expect(text).toContain('页眉：公司');
  expect(text).toContain('页脚：机密');
  expect(text).toContain('首页页眉页脚不同：是');
  expect(text).not.toContain('overThenDown');
  expect(text).not.toContain('landscape');
});

it('shows spreadsheet tab colour and visibility changes in Chinese', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 0, cells: [], tabColor: '#FF0000' }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 0,
        cells: [],
        tabColor: '#00FF00',
        hidden: true,
        visibility: 'veryHidden'
      }
    ]
  };
  const changes = officeProposalChanges(before, after, false);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.before).toContain('标签颜色：#FF0000');
  expect(changes[0]?.after).toContain('标签颜色：#00FF00');
  expect(changes[0]?.after).toContain('可见性：深度隐藏');
  expect(changes[0]?.after).not.toContain('veryHidden');
});

it('shows a spreadsheet hyperlink change instead of dropping it', () => {
  const before: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [{ cell: 'A1', value: '链接', hyperlink: 'https://a.example' }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [{ cell: 'A1', value: '链接', hyperlink: 'https://b.example' }]
      }
    ]
  };
  const changes = officeProposalChanges(before, after, false);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.before).toContain('链接：https://a.example');
  expect(changes[0]?.after).toContain('链接：https://b.example');
});

it('shows pptx paragraph alignment and run formatting changes in Chinese', () => {
  const element = {
    elementId: 'e1',
    name: '正文',
    kind: 'shape',
    capability: 'editableVerified',
    text: '同一段文字',
    paragraphs: [
      {
        paragraphId: 'p1',
        text: '同一段文字',
        align: 'left' as const,
        bullet: 'char' as const,
        runs: [{ startScalar: 0, endScalar: 5, bold: true }]
      }
    ]
  };
  const before: OfficeInspectResult = { slides: [{ slideId: 's1', elements: [element] }] };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            ...element,
            paragraphs: [
              {
                ...element.paragraphs[0],
                align: 'center',
                bullet: 'number',
                bulletNumberType: 'arabicPeriod',
                runs: [{ startScalar: 0, endScalar: 5, bold: false, color: '#FF0000' }]
              }
            ]
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('段落 1：对齐：居中');
  expect(text).toContain('对齐：左对齐');
  expect(text).toContain('项目符号：数字');
  expect(text).toContain('编号类型：阿拉伯数字加句点');
  expect(text).toContain('段落 1 片段 1：加粗：否、文字颜色：#FF0000');
  expect(text).not.toContain('对齐：center');
  expect(text).not.toContain('项目符号：number');
  expect(text).not.toContain('bulletNumberType');
});

it('shows slide layout, footer, page-number, hidden and transition changes in Chinese', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [],
        notes: '备注',
        layout: 'cover',
        footer: '旧页脚',
        transition: { effect: 'none' }
      }
    ]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [],
        notes: '备注',
        layout: 'agenda',
        footer: '新页脚',
        slideNumber: true,
        hidden: true,
        backgroundColor: '#112233',
        transition: { effect: 'fade', durationMs: 500 }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('版式：封面');
  expect(text).toContain('版式：目录');
  expect(text).toContain('页脚：新页脚');
  expect(text).toContain('显示页码：是');
  expect(text).toContain('隐藏：是');
  expect(text).toContain('背景：#112233');
  expect(text).toContain('切换效果：淡入淡出（500 毫秒）');
  expect(text).not.toContain('切换效果：fade');
  expect(text).not.toContain('版式：agenda');
});

it('names a non-text PDF annotation in Chinese instead of leaking its PDF subtype', () => {
  const pdf: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: [
          {
            annotationId: 'hl',
            objectNumber: 2,
            type: 'Highlight',
            text: '高亮片段',
            rect: [10, 10, 60, 24],
            editable: false
          }
        ]
      }
    ]
  };
  const changes = officeProposalChanges(undefined, pdf);
  const note = changes.find((change) => change.key.startsWith('pdf-note:'));
  expect(note?.label).toContain('高亮');
  expect(note?.label).not.toContain('Highlight');
});

it('reports a page setup, page background and theme change that belong to no block', () => {
  const before: OfficeInspectResult = {
    pageLayout: {
      pageSize: 'A4',
      orientation: 'portrait',
      widthPt: 595.3,
      heightPt: 841.9,
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 90,
      marginRightPt: 90
    }
  };
  const after: OfficeInspectResult = {
    pageLayout: {
      pageSize: 'A4',
      orientation: 'landscape',
      widthPt: 841.9,
      heightPt: 595.3,
      marginTopPt: 50,
      marginBottomPt: 50,
      marginLeftPt: 60,
      marginRightPt: 60,
      gutterPt: 20,
      columns: 2,
      pageNumberFormat: 'upperRoman',
      pageNumberStart: 3,
      pageBorder: 'box',
      pageVerticalAlign: 'center'
    },
    documentBackground: '#F2F2F2',
    theme: {
      label: 'Office 主题',
      ink: '000000',
      accent: '4472C4',
      paper: 'FFFFFF',
      soft: 'F2F2F2',
      muted: '808080'
    },
    masterBackground: '#FFFFFF'
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('页面：A4 · 横向');
  expect(text).toContain('页边距：上 50 · 下 50 · 左 60 · 右 60 pt');
  expect(text).toContain('装订线：20 pt');
  expect(text).toContain('分栏：2');
  expect(text).toContain('页码格式：大写罗马数字');
  expect(text).toContain('起始页码：3');
  expect(text).toContain('页面边框：方框');
  expect(text).toContain('垂直对齐：居中');
  expect(text).toContain('页面背景：#F2F2F2');
  expect(text).toContain('主题：Office 主题');
  expect(text).toContain('母版背景：#FFFFFF');
  expect(text).not.toContain('页码格式：upperRoman');
  expect(text).not.toContain('垂直对齐：center');
  expect(text).not.toContain('横向 · 595.3');
});

it('reports inline Word shapes, text boxes and ruby guides that are not part of the text', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文',
        shapes: [{ preset: 'roundRect', widthPt: 100, heightPt: 40 }],
        textBoxes: [{ text: '框内文字', widthPt: 120, heightPt: 60 }],
        ruby: [{ text: '漢', rubyText: 'かん', start: 0 }]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('形状：圆角矩形（100 × 40 pt）');
  expect(text).toContain('文本框：框内文字（120 × 60 pt）');
  expect(text).toContain('注音：漢（かん）');
  expect(text).not.toContain('roundRect');
});

it('shows Word table style, default cell margins and per-cell width/border changes', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 't1',
        type: 'table',
        rows: 1,
        columns: 1,
        tableStyle: 'TableGrid',
        cells: [{ row: 0, column: 0, rowSpan: 1, columnSpan: 1, children: [] }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 't1',
        type: 'table',
        rows: 1,
        columns: 1,
        tableStyle: 'LightShading',
        border: 'outer',
        cellMarginsPt: { top: 2, left: 4, bottom: 2, right: 4 },
        cells: [
          {
            row: 0,
            column: 0,
            rowSpan: 1,
            columnSpan: 1,
            children: [],
            widthPt: 80,
            cellMarginPt: 6,
            border: 'box',
            hideMark: true
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('表格样式：LightShading');
  expect(text).toContain('表格边框：外框');
  expect(text).toContain('默认单元格边距：上 2 · 左 4 · 下 2 · 右 4 pt');
  expect(text).toContain('列宽：80 pt');
  expect(text).toContain('边距：6 pt');
  expect(text).toContain('单元格边框：方框');
  expect(text).toContain('隐藏单元格标记');
  expect(text).not.toContain('表格边框：outer');
});

it('reports worksheet structure: merges, freeze, filter, tables and hidden rows', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 20, columnCount: 8, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 20,
        columnCount: 8,
        cells: [],
        mergedCells: ['A1:B2'],
        frozenRows: 2,
        frozenColumns: 1,
        autoFilter: 'A1:D20',
        filterColumns: [{ colId: 1, values: ['华东'] }],
        tables: [
          {
            name: '销售表',
            ref: 'A1:D5',
            style: 'TableStyleMedium2',
            headerRows: 1,
            rowStripes: true
          }
        ],
        hiddenColumns: ['C'],
        hiddenRows: [5],
        defaultColumnWidth: 8.43,
        defaultRowHeight: 15,
        columnWidths: { A: 8.43, B: 20 },
        rowHeights: { 1: 15, 2: 30 }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('合并单元格：A1:B2');
  expect(text).toContain('冻结行：2');
  expect(text).toContain('冻结列：1');
  expect(text).toContain('自动筛选：A1:D20');
  expect(text).toContain('筛选列 2：华东');
  expect(text).toContain('表格 销售表：A1:D5 · TableStyleMedium2（镶边行）');
  expect(text).toContain('隐藏列：C');
  expect(text).toContain('隐藏行：5');
  expect(text).toContain('列宽：B=20');
  expect(text).toContain('行高：2=30');
  expect(text).not.toContain('列宽：A=8.43');
  expect(text).not.toContain('行高：1=15');
});

it('names a worksheet view mode instead of printing its code', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 5, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 5,
        cells: [],
        viewMode: 'pageBreakPreview',
        showGridLines: false,
        showZeros: false,
        zoomScale: 150,
        rightToLeft: true
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('视图模式：分页预览');
  expect(text).toContain('显示网格线：否');
  expect(text).toContain('显示零值：否');
  expect(text).toContain('缩放比例：150%');
  expect(text).toContain('从右到左：是');
  expect(text).not.toContain('视图模式：pageBreakPreview');
});

it('shows a native pptx table geometry change that the cell text does not carry', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 't1',
            kind: 'table',
            name: 'Table 1',
            capability: 'preserveOnly',
            text: '',
            paragraphs: [],
            tableGeometry: { headerRows: 1, rowHeights: [20, 30], columnWidths: [80, 120] }
          }
        ]
      }
    ]
  };
  const after = structuredClone(before);
  after.slides![0]!.elements[0]!.tableGeometry = {
    headerRows: 2,
    rowHeights: [25, 30],
    columnWidths: [90, 120]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('表格行高：25、30 pt');
  expect(text).toContain('表格列宽：90、120 pt');
  expect(text).toContain('表头行数：2');
  expect(text).toContain('表格行高：20、30 pt');
});

it('shows a Word heading outline level and list numbering change', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '一级标题',
        outlineLevel: 0,
        list: { label: '1.', level: 0, format: 'decimal' }
      }
    ]
  };
  const after = structuredClone(before);
  after.blocks![0]!.outlineLevel = 1;
  after.blocks![0]!.list = { label: 'a.', level: 1, format: 'lowerLetter' };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('大纲级别：1');
  expect(text).toContain('大纲级别：2');
  expect(text).toContain('列表：1.（第 1 级 · 阿拉伯数字）');
  expect(text).toContain('列表：a.（第 2 级 · 小写字母）');
});

it('shows a placed chart and pivot table that a cell-only diff drops', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 10, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 10,
        cells: [],
        charts: [
          {
            chartId: 'c1',
            name: '图表 1',
            title: '销售',
            row: 2,
            column: 4,
            offsetX: 0,
            offsetY: 0,
            svg: '<svg/>'
          },
          {
            chartId: 'c2',
            name: '图表 2',
            title: '',
            row: 1,
            column: 1,
            offsetX: 0,
            offsetY: 0,
            svg: '<svg/>',
            dataSourceDeleted: ['华东', '华南']
          }
        ],
        pivots: [
          {
            name: '透视表1',
            ref: 'A3:B6',
            cacheId: '1',
            summary: {
              source: '数据!A1:C20',
              rows: [{ name: '地区' }],
              columns: [],
              values: [{ name: '销量' }]
            }
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('图表「图表 1」：销售 · 位置 D2');
  expect(text).toContain('图表「图表 2」：无标题 · 位置 A1（数据源已删除：华东、华南）');
  expect(text).toContain('数据透视表「透视表1」：A3:B6（数据源 数据!A1:C20 · 行 地区 · 值 销量）');
});

it('shows a cell display value, deferred-recalc reason and truncation', () => {
  const before: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 2,
        cells: [{ cell: 'A1', value: '1234.5', displayValue: '1234.5' }]
      }
    ]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 2,
        cells: [
          {
            cell: 'A1',
            value: '1234.5',
            displayValue: '¥1,234.50',
            formula: 'B1*2',
            calculation: 'deferred',
            calculationReason: '公式依赖尚未计算。',
            truncated: true
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('显示：¥1,234.50');
  expect(text).toContain('重算说明：公式依赖尚未计算。');
  expect(text).toContain('内容已截断');
  expect(text).not.toContain('显示：1234.5');
});

it('shows a Word run link, note reference and paragraph base format', () => {
  const before: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文脚注',
        runs: [{ text: '正文' }],
        textBaseFormat: { fontSizePt: 12, fontLatin: 'Arial' }
      }
    ]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文脚注',
        runs: [
          { text: '正文', link: 'https://example.com' },
          { text: '1', note: { kind: 'footnote', id: 1 } }
        ],
        textBaseFormat: { fontSizePt: 14, fontLatin: 'Arial' }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('片段 1（正文）：链接：https://example.com');
  expect(text).toContain('片段 2（1）：脚注 1');
  expect(text).toContain('基础格式：字号：14、西文字体：Arial');
  // The before/after columns each keep their own base format.
  expect(text).toContain('基础格式：字号：12、西文字体：Arial');
});

it('shows footnote and endnote text changes that no block carries', () => {
  const before: OfficeInspectResult = {
    notes: [{ id: 1, kind: 'footnote', text: '旧脚注' }]
  };
  const after: OfficeInspectResult = {
    notes: [
      { id: 1, kind: 'footnote', text: '新脚注' },
      { id: 2, kind: 'endnote', text: '尾注文本' }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('脚注 1：新脚注');
  expect(text).toContain('尾注 2：尾注文本');
  expect(text).toContain('脚注 1：旧脚注');
});

it('shows a PDF page rotation, display size and extracted text change', () => {
  const before: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: []
      }
    ]
  };
  const after: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 90,
        displayWidthPt: 800,
        displayHeightPt: 600,
        viewBox: [0, 0, 600, 800],
        text: '页面文字',
        textPositionStatus: 'partial',
        truncated: true,
        annotations: []
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('旋转 90°');
  expect(text).toContain('显示尺寸：800 × 600 pt');
  expect(text).toContain('文字：页面文字');
  expect(text).toContain('文字定位：部分可定位');
  expect(text).toContain('文字已截断');
  expect(text).not.toContain('文字定位：partial');
});

it('shows a PDF bookmark title and target change that no page carries', () => {
  const before: OfficeInspectResult = {
    outline: [
      { title: '第一章', page: 1, level: 0 },
      { title: '第一节', page: 2, level: 1 }
    ]
  };
  const after: OfficeInspectResult = {
    outline: [
      { title: '第一章', page: 1, level: 0 },
      { title: '第一节（修订）', page: 3, level: 1 }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('第一节（修订） → 第 3 页');
  expect(text).toContain('第一节 → 第 2 页');
});

it('shows a Word section header/footer change that no body block carries', () => {
  const before: OfficeInspectResult = {
    pageStories: [{ header: [{ runs: [{ text: '旧页眉' }] }] }]
  };
  const after: OfficeInspectResult = {
    pageStories: [
      {
        header: [{ runs: [{ text: '公司机密' }] }],
        footer: [{ align: 'center', runs: [{ field: 'page' }] }],
        firstHeader: [{ runs: [{ text: '首页页眉' }] }]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('第 1 节页眉：公司机密');
  expect(text).toContain('第 1 节页脚：〔页码〕');
  expect(text).toContain('第 1 节首页页眉：首页页眉');
  expect(text).toContain('第 1 节页眉：旧页眉');
  expect(text).not.toContain('第 1 节页脚：page');
});

it('shows a declared Word style, list definition and table style change', () => {
  const before: OfficeInspectResult = {
    styles: [{ id: 'Heading1', name: '标题 1', default: false, format: { fontSizePt: 16 } }],
    numbering: [{ numId: '1', levels: [{ level: 0, format: 'decimal', text: '%1.' }] }],
    tableStyles: [{ styleId: 'TableGrid', name: '网格型' }]
  };
  const after: OfficeInspectResult = {
    styles: [
      { id: 'Heading1', name: '标题 1', default: true, format: { fontSizePt: 18, bold: true } }
    ],
    numbering: [{ numId: '1', levels: [{ level: 0, format: 'lowerLetter', text: '%a)' }] }],
    tableStyles: [{ styleId: 'TableGrid', name: '网格型', note: '细线网格' }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('标题 1（默认）：加粗：是、字号：18');
  expect(text).toContain('标题 1：字号：16');
  expect(text).toContain('列表 1 · 第 1 级：%a) · 小写字母');
  expect(text).toContain('列表 1 · 第 1 级：%1. · 阿拉伯数字');
  expect(text).toContain('网格型：细线网格');
  expect(text).not.toContain('列表 1 · 第 1 级：%a) · lowerLetter');
});

it('shows a document title, page count and totals that no block carries', () => {
  const before: OfficeInspectResult = {
    title: '旧标题',
    statistics: { paragraphs: 8, characters: 2000 }
  };
  const after: OfficeInspectResult = {
    title: '季度报告',
    pageCount: 12,
    statistics: { paragraphs: 10, tables: 2, characters: 3000 }
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('标题：季度报告');
  expect(text).toContain('页数：12');
  expect(text).toContain('段落数：10');
  expect(text).toContain('表格数：2');
  expect(text).toContain('字符数：3000');
  expect(text).toContain('标题：旧标题');
});

it('shows a plain-text encoding and character/line count change', () => {
  const before: OfficeInspectResult = { encoding: 'utf-8', characterCount: 100, lineCount: 10 };
  const after: OfficeInspectResult = { encoding: 'utf-16le', characterCount: 120, lineCount: 12 };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('编码：UTF-16 小端');
  expect(text).toContain('字符数：120');
  expect(text).toContain('行数：12');
  expect(text).not.toContain('编码：utf-16le');
});

it('shows Word character and paragraph format changes the labels now cover', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', format: {} }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文',
        format: {
          underlineColor: '#FF0000',
          shading: '#FFFF00',
          characterBorder: true,
          emphasisMark: true,
          caps: true,
          characterScale: 120,
          lineSpacingPercent: 150,
          keepNext: true,
          widowControl: true,
          outline: true,
          lineSpacingRule: 'exact',
          textAlignment: 'center',
          tabStops: [
            { posPt: 36, align: 'left' },
            { posPt: 72, align: 'decimal', leader: 'dot' }
          ]
        }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('下划线颜色：#FF0000');
  expect(text).toContain('底纹：#FFFF00');
  expect(text).toContain('字符边框：是');
  expect(text).toContain('着重号：是');
  expect(text).toContain('全部大写：是');
  expect(text).toContain('字符缩放：120');
  expect(text).toContain('行距百分比：150');
  expect(text).toContain('与下段同页：是');
  expect(text).toContain('孤行控制：是');
  expect(text).toContain('空心：是');
  expect(text).toContain('行距规则：固定值');
  expect(text).toContain('字符垂直对齐：居中');
  expect(text).toContain('制表位：36 pt 左对齐、72 pt 小数点（点线）');
  expect(text).not.toContain('行距规则：exact');
  expect(text).not.toContain('制表位：36 pt left');
});

it('shows a worksheet view zoom, ruler and page-header option change', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 5, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 5,
        cells: [],
        zoomScaleNormalView: 110,
        zoomScalePageLayoutView: 90,
        pageBreakZoom: 80,
        zoomToFit: true,
        showRuler: true,
        hideWhitespace: true,
        printHeaderScalesWithDoc: false,
        printHeaderAlignWithMargins: false,
        pivotRanges: ['A3:B6']
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('普通视图缩放：110%');
  expect(text).toContain('页面视图缩放：90%');
  expect(text).toContain('分页预览缩放：80%');
  expect(text).toContain('按窗口缩放：是');
  expect(text).toContain('显示标尺：是');
  expect(text).toContain('分页预览隐藏空白：是');
  expect(text).toContain('页眉页脚随页面缩放：否');
  expect(text).toContain('页眉页脚对齐页边距：否');
  expect(text).toContain('透视输出区域：A3:B6');
});

it('shows a theme-colored worksheet tab that carries no rgb value', () => {
  const before: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 5, cells: [] }]
  };
  const after: OfficeInspectResult = {
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 5, cells: [], tabColored: true }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  expect(container.textContent ?? '').toContain('标签颜色：主题色');
});

it('shows a Word table width, indent, alignment and layout warning change', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 't1', type: 'table', text: '', rows: 2, columns: 2 }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 't1',
        type: 'table',
        text: '',
        rows: 2,
        columns: 2,
        gridWidthsPt: [80, 120],
        widthPercent: 90,
        widthMode: 'full',
        autofit: true,
        align: 'center',
        background: 'EEEEEE',
        indentPt: 6,
        layoutWarnings: ['表格宽度超出页面']
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('列宽：80、120 pt');
  expect(text).toContain('表格宽度：90%');
  expect(text).toContain('宽度方式：满宽');
  expect(text).toContain('自动调整：是');
  expect(text).toContain('表格对齐：居中');
  expect(text).toContain('表格底纹：#EEEEEE');
  expect(text).toContain('表格缩进：6 pt');
  expect(text).toContain('布局警告：表格宽度超出页面');
});

it('shows a Word block section, text segments and an unpreviewable image reason', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文',
        sectionIndex: 1,
        textSegments: ['前段', '后段'],
        hasHyperlinks: true,
        images: [
          {
            imageId: 'img1',
            textOffset: 0,
            alt: '',
            placement: 'inline',
            previewable: false,
            reason: 'external'
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('节：2');
  expect(text).toContain('含链接：是');
  expect(text).toContain('文字分段：前段 ｜ 后段');
  expect(text).toContain('图片（img1）：不可预览（外部图片）');
  expect(text).not.toContain('不可预览（external）');
});

it('names unknown layouts, transitions, elements and document codes in Chinese instead of leaking them', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            name: '',
            kind: 'future-kind',
            capability: 'editableVerified',
            text: '',
            paragraphs: []
          }
        ],
        layout: 'cover',
        transition: { effect: 'none' }
      }
    ]
  };
  const after: OfficeInspectResult = {
    readOnlyCode: 'future_read_only',
    statistics: { future_stat: 3 } as never,
    sheets: [
      {
        sheetId: 'sheet-1',
        name: '表',
        rowCount: 0,
        cells: [],
        pageOrientation: 'future_orientation' as never
      }
    ],
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            name: '',
            kind: 'future-kind',
            capability: 'future_capability' as never,
            text: '',
            paragraphs: []
          }
        ],
        layout: 'future_layout',
        transition: { effect: 'future_effect' as never }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('版式：其他版式');
  expect(text).toContain('切换效果：其他效果');
  expect(text).toContain('第 1 页 · 其他元素');
  expect(text).toContain('可编辑文字：否（不可编辑）');
  expect(text).toContain('页面方向：其他方向');
  expect(text).toContain('其他统计：3');
  expect(text).not.toContain('future_layout');
  expect(text).not.toContain('future_effect');
  expect(text).not.toContain('future-kind');
  expect(text).not.toContain('future_capability');
  expect(text).not.toContain('future_orientation');
  expect(text).not.toContain('future_stat');
  expect(text).not.toContain('future_read_only');
});

it('names an unknown unpreviewable image reason in Chinese instead of leaking the raw code', () => {
  const before: OfficeInspectResult = {
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
  };
  const after: OfficeInspectResult = {
    blocks: [
      {
        blockId: 'p1',
        type: 'paragraph',
        text: '正文',
        images: [
          {
            imageId: 'img1',
            textOffset: 0,
            alt: '',
            placement: 'inline',
            previewable: false,
            reason: 'future_reason' as never
          }
        ]
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  expect(container.textContent).toContain('不可预览（其他原因）');
  expect(container.textContent).not.toContain('future_reason');
});

it('shows a slide canvas size and layout catalog change', () => {
  const before: OfficeInspectResult = {
    pageWidthEmu: 9144000,
    pageHeightEmu: 6858000,
    layouts: ['标题幻灯片']
  };
  const after: OfficeInspectResult = {
    pageWidthEmu: 12192000,
    pageHeightEmu: 6858000,
    layouts: ['标题幻灯片', '目录', '结尾']
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('画布：960 × 540 pt');
  expect(text).toContain('版式：标题幻灯片、目录、结尾');
  expect(text).toContain('画布：720 × 540 pt');
});

it('shows a PDF text layer word count and view box', () => {
  const before: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: []
      }
    ]
  };
  const after: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [10, 20, 610, 820],
        annotations: [],
        textLayer: {
          source: 'pdftotext-bbox-layout',
          coordinateSpace: 'displayedCropPageTopLeftPt',
          widthPt: 600,
          heightPt: 800,
          words: [
            { index: 0, flow: 0, line: 0, text: '你好', rect: [10, 20, 30, 36] },
            { index: 1, flow: 0, line: 0, text: '世界', rect: [40, 20, 60, 36] }
          ],
          truncated: true,
          omittedWords: 3
        }
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('视图框：10, 20, 610, 820 pt');
  expect(text).toContain('文字层：2 词（省略 3 词）');
});

it('shows a sheet becoming read-only and unrenameable, and a workbook lock', () => {
  const before: OfficeInspectResult = {
    editable: true,
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 5, cells: [], editable: true }]
  };
  const after: OfficeInspectResult = {
    editable: false,
    readOnlyReason: '此工作簿受保护，暂为只读。',
    sheetStructureEditable: false,
    sheetStructureReason: '当前文件含图表、透视表，不能安全复制工作表',
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 5,
        cells: [],
        editable: false,
        readOnlyReason: '此工作表受保护，暂为只读。',
        renameBlocked: true,
        renameReason: '受保护',
        deleteBlocked: true,
        deleteReason: '被图表引用',
        pivotReadOnly: true
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('可编辑：否（此工作簿受保护，暂为只读。）');
  expect(text).toContain('工作表结构可编辑：否（当前文件含图表、透视表，不能安全复制工作表）');
  expect(text).toContain('可编辑：否（此工作表受保护，暂为只读。）');
  expect(text).toContain('透视区域只读：是');
  expect(text).toContain('不可重命名：受保护');
  expect(text).toContain('不可删除：被图表引用');
});

it('shows a slide element, Word block and PDF annotation losing editability', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            kind: 'shape',
            name: '标题',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            transformEditable: true
          }
        ]
      }
    ],
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }],
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: [
          {
            annotationId: 'a1',
            objectNumber: 1,
            type: 'Highlight',
            text: '高亮',
            rect: [0, 0, 10, 10],
            editable: true
          }
        ]
      }
    ]
  };
  const after = structuredClone(before);
  after.slides![0]!.elements[0]!.capability = 'preserveOnly';
  after.slides![0]!.elements[0]!.transformEditable = false;
  after.blocks![0]!.editable = false;
  after.pages![0]!.annotations[0]!.editable = false;
  after.annotationEditable = false;
  after.pageRotationEditable = false;
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('可编辑文字：否（仅保留）');
  expect(text).toContain('可变换：否');
  expect(text).toContain('可编辑：否');
  expect(text).toContain('批注可编辑：否');
  expect(text).toContain('页面旋转可编辑：否');
});

it('shows a nested slide element and a sheet read-only reason code', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            kind: 'shape',
            name: '形状',
            capability: 'editableVerified',
            text: '子形状',
            paragraphs: []
          }
        ]
      }
    ],
    sheets: [{ sheetId: 's1', name: '数据', rowCount: 3, cells: [], editable: true }]
  };
  const after: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            kind: 'shape',
            name: '形状',
            capability: 'editableVerified',
            text: '子形状',
            paragraphs: [],
            parentId: 'g1'
          }
        ]
      }
    ],
    sheets: [
      {
        sheetId: 's1',
        name: '数据',
        rowCount: 3,
        cells: [],
        editable: false,
        readOnlyReason: '此工作簿含数据透视表、外部链接或计算链，暂为只读。',
        readOnlyCode: 'structured_workbook'
      }
    ]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('所属组合：g1');
  expect(text).toContain('［结构化工作簿］');
  expect(text).not.toContain('［structured_workbook］');
});

it('shows a sheet-structure constraint and rename lock change', () => {
  const before: OfficeInspectResult = {
    sheetStructureEditable: true,
    sheetRenameEditable: true
  };
  const after: OfficeInspectResult = {
    sheetStructureEditable: false,
    sheetStructureReason: '当前文件受保护或含图表、透视表、外部链接，不能安全复制工作表',
    sheetStructureConstraint: 'external_or_structured_references',
    sheetRenameEditable: false
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('［含外部链接或结构化对象］');
  expect(text).toContain('工作表重命名：否');
  expect(text).not.toContain('［external_or_structured_references］');
});

it('localizes a PDF read-only code instead of leaking the raw code', () => {
  // The PDF engine reports readOnlyCode encrypted/signed/unsupported/resource_budget;
  // the change diff must name them like the PDF editor does, not print the code.
  const before: OfficeInspectResult = { editable: true };
  const after: OfficeInspectResult = {
    editable: false,
    readOnlyCode: 'signed',
    readOnlyReason: '已签名 PDF 仅支持阅读，避免编辑破坏签名。'
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('已签名');
  expect(text).not.toContain('只读原因码：signed');
});

it('shows the page-setup details beyond size and margins', () => {
  const before: OfficeInspectResult = {
    pageLayout: {
      pageSize: 'A4',
      orientation: 'portrait',
      widthPt: 595.3,
      heightPt: 841.9,
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 90,
      marginRightPt: 90
    }
  };
  const after: OfficeInspectResult = {
    pageLayout: {
      pageSize: 'A4',
      orientation: 'portrait',
      widthPt: 595.3,
      heightPt: 841.9,
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 90,
      marginRightPt: 90,
      headerDistancePt: 36,
      footerDistancePt: 30,
      mirrorMargins: true,
      differentFirstPage: true,
      columnSpacePt: 18,
      lineGridPt: 20,
      lineNumbers: true,
      lineNumberRestart: 'continuous'
    }
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('页眉距边：36 pt');
  expect(text).toContain('页脚距边：30 pt');
  expect(text).toContain('镜像页边距：是');
  expect(text).toContain('首页不同：是');
  expect(text).toContain('分栏间距：18 pt');
  expect(text).toContain('行网格：20 pt');
  expect(text).toContain('行号：连续编号');
  expect(text).not.toContain('行号：continuous');
});

it('shows a pptx table cell editability and a chart series color change', () => {
  const before: OfficeInspectResult = {
    slides: [
      {
        slideId: 's1',
        elements: [
          {
            elementId: 'e1',
            kind: 'chart',
            name: '图表',
            capability: 'editableVerified',
            text: '',
            paragraphs: [],
            cells: [{ row: 0, column: 0, text: 'A', editable: true }],
            chart: {
              kind: 'column',
              categories: ['Q1'],
              series: [{ name: '华东', values: [1], color: 'FF0000' }]
            }
          }
        ]
      }
    ]
  };
  const after = structuredClone(before);
  after.slides![0]!.elements[0]!.cells![0]!.editable = false;
  after.slides![0]!.elements[0]!.chart!.series[0]!.color = '00FF00';
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('表格 1,1：A（不可编辑）');
  expect(text).toContain('华东（#00FF00）：1');
  expect(text).toContain('华东（#FF0000）：1');
});

it('shows a PDF annotation object number and a created-note mapping', () => {
  const before: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: []
      }
    ]
  };
  const after: OfficeInspectResult = {
    pages: [
      {
        page: 1,
        widthPt: 600,
        heightPt: 800,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        annotations: [
          {
            annotationId: '',
            objectNumber: 7,
            type: 'Highlight',
            text: '高亮',
            rect: [0, 0, 10, 10],
            editable: true
          }
        ]
      }
    ],
    createdPdfNotes: [{ clientRef: 'r1', annotationId: 'new-1' }]
  };
  const { container } = render(
    <OfficeProposalChanges before={before} after={after} stale={false} purpose="version" />
  );
  const text = container.textContent ?? '';
  expect(text).toContain('对象号：7');
  expect(text).toContain('新建批注：r1 → new-1');
});
