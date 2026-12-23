import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComponentsProvider } from '@keeco/components/basic';
import { THEME_CHANGE_EVENT } from '@keeco/shared/themeDom';
import { AgentMessageContent, splitAgentMessageContent } from './AgentMessageContent';
import {
  OfficePreviewDock,
  OfficePreviewProvider
} from '@keeco/plugins/documents/client/OfficePreview';
import { downloadAgentAttachment, getAgentAttachment } from '@keeco/shared/api/agentAttachments';
import { downloadOfficeAttachment, invokeOffice } from '@keeco/plugins/documents/client/api/office';

vi.mock('@keeco/shared/api/agentAttachments', () => ({
  downloadAgentAttachment: vi.fn(),
  getAgentAttachment: vi.fn()
}));
vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>();
  return {
    ...actual,
    downloadOfficeAttachment: vi.fn(),
    invokeOffice: vi.fn(),
    fetchOfficeCapabilities: vi.fn(async () => ({})),
    listOfficeProposals: vi.fn().mockResolvedValue([])
  };
});

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn()
  }
}));

describe('AgentMessageContent', () => {
  beforeEach(async () => {
    vi.mocked(getAgentAttachment).mockRejectedValue(new Error('metadata unavailable'));
    const mermaid = await import('mermaid');
    vi.mocked(mermaid.default.render).mockImplementation(async (id, source) => ({
      svg: `<svg id="${id}" data-diagram="${source.split('\n')[0] ?? ''}"></svg>`,
      diagramType: 'flowchart-v2'
    }));
  });

  afterEach(() => {
    document.documentElement.classList.remove('theme-dark');
    document.documentElement.removeAttribute('style');
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders structured markdown, safe external links, images and wrapping tables', () => {
    render(
      <AgentMessageContent
        content={`## 结论\n\n- 第一项\n- 第二项\n\n[官方资料](https://example.com/docs)\n\n![架构图](https://example.com/diagram.png)\n\n| 字段 | 值 |\n| --- | --- |\n| 状态 | 完成 |`}
      />
    );

    expect(screen.getByRole('heading', { name: '结论' })).toBeTruthy();
    const link = screen.getByRole('link', { name: /官方资料/ });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(screen.getByRole('img', { name: '架构图' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '表格' })).toBeTruthy();
  });

  it('renders plain break tags as line breaks while keeping code, escaped text and other HTML inert', () => {
    const { container, rerender } = render(
      <AgentMessageContent content={'| 提议 | 待补齐 |\n| --- | --- |\n| 检查清单 | 责任人<br'} />
    );
    expect(container.querySelector('tbody br')).toBeNull();
    rerender(
      <AgentMessageContent
        content={
          '| 提议 | 待补齐 |\n| --- | --- |\n| 检查清单 | 责任人<br>时限<BR />验收标准<br/>记录位置 |\n\n' +
          '代码示例 `<br>`，转义文本 &lt;br&gt;，不受信任的标签 <br onclick="alert(1)"> 与 <script>alert(1)</script>。'
        }
      />
    );
    expect(container.querySelectorAll('tbody br')).toHaveLength(3);
    expect(screen.getByRole('cell', { name: /责任人\s*时限\s*验收标准\s*记录位置/ })).toBeTruthy();
    expect(container.querySelector('code')?.textContent).toBe('<br>');
    expect(container.textContent).toContain('转义文本 <br>');
    expect(container.textContent).toContain('<br onclick="alert(1)">');
    expect(container.querySelector('script, [onclick]')).toBeNull();
    expect(container.querySelectorAll('br')).toHaveLength(3);
  });

  it('keeps wide tables keyboard-scrollable within the message column', () => {
    render(
      <AgentMessageContent
        content={
          '| 提议 | 待补齐 | 发布结果 |\n| --- | --- | --- |\n| 检查清单 | 责任人 | 完成时限 |'
        }
      />
    );
    const table = screen.getByRole('region', { name: '表格' });
    expect(table.tabIndex).toBe(0);
    expect(table.getAttribute('aria-describedby')).toBeNull();
    expect(screen.queryByText('左右滑动查看完整表格')).toBeNull();
  });

  it('preserves syntax highlighting on later lines of multiline comments and strings', () => {
    const source = [
      '/* first comment line',
      '   second comment line */',
      'const message = `hello ${name}',
      'world`;',
      'const tag = "<div>&amp;</div>";'
    ].join('\n');
    render(<AgentMessageContent content={`\`\`\`ts\n${source}\n\`\`\``} />);

    const code = screen.getByRole('region', { name: 'TypeScript 代码片段' });
    const codeLines = code.querySelectorAll('.agent-message-code-line');
    expect(codeLines).toHaveLength(5);
    expect(codeLines[0].querySelector('.token.comment')?.textContent).toBe('/* first comment line');
    expect(codeLines[1].querySelector('.token.comment')?.textContent).toBe(
      '   second comment line */'
    );
    expect(codeLines[3].querySelector('.token.template-string .token.string')?.textContent).toBe(
      'world'
    );
    expect(codeLines[4].textContent).toBe('const tag = "<div>&amp;</div>";');
    expect(code.querySelector('code div')).toBeNull();
  });

  it('presents fenced code with language and local copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    render(<AgentMessageContent content={'```ts\nconst value = 1;\nconsole.log(value);\n```'} />);

    const code = screen.getByRole('region', { name: 'TypeScript 代码片段' });
    expect(within(code).queryByText(/行$/)).toBeNull();
    expect(code.querySelector('.agent-message-code-number')).toBeNull();
    expect(code.querySelector('.token.keyword')?.textContent).toBe('const');
    fireEvent.click(within(code).getByRole('button', { name: '复制代码' }));
    expect(writeText).toHaveBeenCalledWith('const value = 1;\nconsole.log(value);');
  });

  it('collapses multi-file replies into one grouped batch card', async () => {
    render(
      <AgentMessageContent
        content={
          '[下载 周报.docx](/api/self/v1/agent-attachments/download?attachmentId=doc-1)\n[下载 台账.xlsx](/api/self/v1/agent-attachments/download?attachmentId=sheet-1)\n[下载 deck.pptx](/api/self/v1/agent-attachments/download?attachmentId=deck-1)'
        }
      />
    );
    const group = await screen.findByRole('region', { name: '已生成 3 个文件' });
    expect(group.textContent).toContain('周报.docx');
    expect(group.textContent).toContain('台账.xlsx');
    expect(screen.getByRole('button', { name: '查看 台账.xlsx' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '文件：deck.pptx' })).toBeNull();
  });

  it('opens delivered files from the card and downloads in the preview without navigating away', async () => {
    const document = {
      documentId: 'deck',
      version: 1,
      digest: 'v1',
      result: {
        inspect: { slides: [{ slideId: 'slide-1', elements: [] }] },
        svg: '<svg xmlns="http://www.w3.org/2000/svg" />'
      }
    };
    vi.mocked(invokeOffice).mockImplementation(async (operation) =>
      operation === 'export'
        ? { ...document, attachmentId: 'current-version', name: 'deck.pptx' }
        : document
    );
    vi.mocked(downloadOfficeAttachment)
      .mockReset()
      .mockRejectedValueOnce(new Error('文件下载失败，请重试。'))
      .mockResolvedValueOnce(undefined);
    render(
      <OfficePreviewProvider>
        <AgentMessageContent
          content={
            '[下载 deck.pptx](/api/self/v1/agent-attachments/download?attachmentId=export-1)'
          }
        />
        <OfficePreviewDock />
      </OfficePreviewProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开 deck.pptx' }));
    await screen.findByRole('img', { name: '第 1 页：幻灯片' });
    const preview = screen.getByRole('region', { name: '文档预览：deck.pptx' });
    const link = within(preview).getByRole<HTMLButtonElement>('button', { name: '下载 deck.pptx' });
    async function confirmDownload(previousAttempts: number) {
      await waitFor(() => {
        expect(link.disabled).toBe(false);
        expect(link.classList.contains('ant-btn-loading')).toBe(false);
      });
      fireEvent.click(link);
      const dialog = await screen.findByRole('dialog', { name: '导出文档' });
      expect(downloadOfficeAttachment).toHaveBeenCalledTimes(previousAttempts);
      fireEvent.click(within(dialog).getByRole('button', { name: /下\s*载/ }));
    }
    await confirmDownload(0);
    expect((await within(preview).findByRole('alert')).textContent).toContain('文件下载失败');
    expect(downloadOfficeAttachment).toHaveBeenCalledWith('current-version', 'deck.pptx');
    await confirmDownload(1);
    await waitFor(() => {
      expect(downloadOfficeAttachment).toHaveBeenCalledTimes(2);
      expect(link.classList.contains('ant-btn-loading')).toBe(false);
      expect(within(preview).queryByRole('alert')).toBeNull();
    });
  });

  it('never authenticates external URLs disguised as attachment downloads', () => {
    vi.mocked(downloadAgentAttachment).mockClear();
    render(
      <AgentMessageContent
        content={
          '[external](https://example.com/api/self/v1/agent-attachments/download?attachmentId=export-1)'
        }
      />
    );
    expect(screen.getByRole('link', { name: 'external' }).getAttribute('target')).toBe('_blank');
    expect(downloadAgentAttachment).not.toHaveBeenCalled();
  });

  it('opens canvas and html on demand in an opaque-origin preview and unmounts on close', async () => {
    render(
      <AgentMessageContent
        content={
          '```canvas\nctx.fillRect(10, 10, 80, 40);\n```\n\n```html\n<section>预览</section>\n```'
        }
      />
    );

    expect(screen.queryByTitle('Canvas 画布预览')).toBeNull();
    const launchers = screen.getAllByRole('button', { name: '打开 Canvas 画布预览' });
    fireEvent.click(launchers[0]!);
    const canvas = screen.getByTitle('Canvas 画布预览');
    expect(canvas.getAttribute('sandbox')).toBe('allow-scripts');
    expect(canvas.getAttribute('srcdoc')).toContain('ctx.fillRect');
    expect(canvas.getAttribute('srcdoc')).toContain("connect-src 'none'");
    expect(canvas.getAttribute('srcdoc')).toContain('agent-message-preview');
    expect(canvas.getAttribute('srcdoc')).toContain('无法创建画布上下文');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTitle('Canvas 画布预览')).toBeNull());
    expect(document.activeElement).toBe(launchers[0]);
    fireEvent.click(launchers[1]!);
    const html = screen.getByTitle('Canvas 画布预览');
    expect(html.getAttribute('sandbox')).toBe('allow-scripts');
    expect(html.getAttribute('srcdoc')).toContain('agent-message-preview');
    expect(html.getAttribute('srcdoc')).toContain('Array[name] = function (array)');
    expect(html.getAttribute('srcdoc')).toContain('window.onerror');
    expect(html.getAttribute('srcdoc')).toContain('Math.min(480');
    expect(screen.getByRole('dialog').textContent).toContain('Canvas 画布');
  });

  it('keeps ordinary fenced code as markdown and promotes only existing rich fences', () => {
    expect(splitAgentMessageContent('before\n```json\n{"ok":true}\n```\nafter')).toEqual([
      { kind: 'markdown', content: 'before\n```json\n{"ok":true}\n```\nafter' }
    ]);
    expect(splitAgentMessageContent('```canvas\nctx.clearRect(0, 0, 10, 10);\n```')).toEqual([
      { kind: 'canvas', content: 'ctx.clearRect(0, 0, 10, 10);' }
    ]);
    expect(splitAgentMessageContent('```mermaid\nflowchart LR\nA --> B\n```')).toEqual([
      { kind: 'markdown', content: '```mermaid\nflowchart LR\nA --> B\n```' }
    ]);
  });

  it('renders a validated ask-human-help flow and returns the completed answers', () => {
    const onSubmit = vi.fn();
    render(
      <AgentMessageContent
        onHumanHelpSubmit={onSubmit}
        content={`请补充自动化配置：
\`\`\`ask-human-help
{"version":"1","id":"daily-brief","title":"设置每日工作简报","description":"回答后继续生成配置","submitLabel":"确认并继续","fields":[{"id":"modules","type":"multi_select","label":"简报包含哪些内容？","required":true,"allowOther":true,"options":[{"value":"done","label":"昨日/已完成工作","description":"关键成果与数据指标"},{"value":"risk","label":"风险与异常"}]},{"id":"time","type":"time","label":"每天几点发送？","required":true}]}
\`\`\``}
      />
    );

    const card = screen.getByRole('region', { name: '设置每日工作简报' });
    expect(within(card).getByRole('heading', { name: '设置每日工作简报' })).toBeTruthy();
    expect(within(card).queryByLabelText('每天几点发送？')).toBeNull();
    fireEvent.click(within(card).getByRole('checkbox', { name: /昨日\/已完成工作/ }));
    fireEvent.click(within(card).getByRole('checkbox', { name: /其他/ }));
    fireEvent.change(within(card).getByRole('textbox', { name: '简报包含哪些内容？的其他补充' }), {
      target: { value: '客户反馈' }
    });
    fireEvent.click(within(card).getByRole('button', { name: /下一步/ }));
    fireEvent.change(within(card).getByLabelText('每天几点发送？'), {
      target: { value: '18:00' }
    });
    fireEvent.click(within(card).getByRole('button', { name: '确认并继续' }));

    expect(onSubmit).toHaveBeenCalledWith(
      '我已完成“设置每日工作简报”的补充：\n- 简报包含哪些内容？：昨日/已完成工作、客户反馈\n- 每天几点发送？：18:00'
    );
    expect(screen.queryByRole('region', { name: '设置每日工作简报' })).toBeNull();
  });

  it('promotes a complete validated bare ask-human-help payload and leaves ordinary JSON inert', () => {
    const payload =
      '{"version":"1","id":"clarify-ppt","title":"请确认 PPT 内容","fields":[{"id":"topic","type":"short_text","label":"主题","required":true}]}';
    expect(splitAgentMessageContent(payload)).toEqual([
      { kind: 'ask-human-help', content: payload }
    ]);
    expect(splitAgentMessageContent('{"version":"1","status":"ok"}')).toEqual([
      { kind: 'markdown', content: '{"version":"1","status":"ok"}' }
    ]);
  });

  it('can omit a collected ask-human-help form from historical content', () => {
    render(
      <AgentMessageContent
        hideAskHumanHelp
        content={`请补充自动化配置：
\`\`\`ask-human-help
{"version":"1","id":"daily-brief","title":"设置每日工作简报","fields":[{"id":"time","type":"time","label":"每天几点发送？","required":true}]}
\`\`\``}
      />
    );
    expect(screen.getByText('请补充自动化配置：')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '设置每日工作简报' })).toBeNull();
  });

  it('renders a model-authored suggestions fence as guide chips that only prefill', () => {
    const onSelect = vi.fn();
    render(
      <AgentMessageContent
        onSuggestionSelect={onSelect}
        content={'结论如下。\n```suggestions\n["整理成一页 PPT", " 补充 Q3   风险项 "]\n```'}
      />
    );
    const group = screen.getByRole('group', { name: '下一步建议' });
    expect(screen.getByText('结论如下。')).toBeTruthy();
    expect(within(group).getAllByRole('button')).toHaveLength(2);
    fireEvent.click(within(group).getByRole('button', { name: '补充 Q3 风险项' }));
    expect(onSelect).toHaveBeenCalledWith('补充 Q3 风险项');
    expect(screen.queryByText(/\[/)).toBeNull();
  });

  it('keeps suggestions inert without a handler and hides them for history', () => {
    const content = '```suggestions\n["继续"]\n```';
    const { unmount } = render(<AgentMessageContent content={content} />);
    expect((screen.getByRole('button', { name: '继续' }) as HTMLButtonElement).disabled).toBe(true);
    unmount();
    render(<AgentMessageContent content={content} hideSuggestions />);
    expect(screen.queryByRole('group', { name: '下一步建议' })).toBeNull();
  });

  it('keeps out-of-contract suggestions fences inert as code', () => {
    const invalidPayloads = [
      '[]',
      '["a","b","c","d","e"]',
      '["重复","重复"]',
      '[1]',
      '["  "]',
      `["${'长'.repeat(61)}"]`,
      '{"items":["x"]}'
    ];
    for (const payload of invalidPayloads) {
      const blocks = splitAgentMessageContent(`\`\`\`suggestions\n${payload}\n\`\`\``);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.kind).toBe('markdown');
    }
  });

  it('keeps invalid ask-human-help payloads inert as code', () => {
    render(
      <AgentMessageContent content={'```ask-human-help\n{"version":"1","id":"unsafe"}\n```'} />
    );
    expect(screen.queryByRole('region', { name: /unsafe/ })).toBeNull();
    expect(screen.getByText(/"version"/)).toBeTruthy();
  });

  it('rejects partially malformed, ambiguous and reserved ask-human-help options', () => {
    const invalidPayloads = [
      '{"version":"1","id":"mixed","title":"选择","fields":[{"id":"choice","type":"single_select","label":"请选择","options":["有效",{"value":"","label":"无效"}]}]}',
      '{"version":"1","id":"duplicate","title":"选择","fields":[{"id":"choice","type":"single_select","label":"请选择","options":["same",{"value":"same","label":"重复"}]}]}',
      '{"version":"1","id":"reserved","title":"选择","fields":[{"id":"choice","type":"single_select","label":"请选择","options":["__other__"]}]}',
      '{"version":"1","id":"unknown","title":"选择","fields":[{"id":"choice","type":"single_select","label":"请选择","options":[{"value":"x","label":"X","unsafe":true}]}]}',
      '{"version":"1","id":"text-options","title":"补充","fields":[{"id":"name","type":"short_text","label":"姓名","options":["错误"]}]}',
      '{"version":"1","id":"text-other","title":"补充","fields":[{"id":"name","type":"short_text","label":"姓名","allowOther":true}]}',
      '{"version":"1","id":"blank-submit","title":"补充","submitLabel":"  ","fields":[{"id":"name","type":"short_text","label":"姓名"}]}',
      '{"version":"1","id":"blank-title","title":"  ","fields":[{"id":"name","type":"short_text","label":"姓名"}]}'
    ];

    for (const payload of invalidPayloads) {
      const blocks = splitAgentMessageContent(`\`\`\`ask-human-help\n${payload}\n\`\`\``);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.kind).toBe('markdown');
    }
  });

  it('blocks an optional Other answer until its accompanying text is complete', () => {
    const onSubmit = vi.fn();
    render(
      <AgentMessageContent
        onHumanHelpSubmit={onSubmit}
        content={
          '```ask-human-help\n{"version":"1","id":"optional-other","title":"补充偏好","fields":[{"id":"preference","type":"single_select","label":"偏好","allowOther":true,"options":["默认"]}]}\n```'
        }
      />
    );

    const card = screen.getByRole('region', { name: '补充偏好' });
    const submit = within(card).getByRole('button', { name: '提交并继续' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(within(card).getByRole('radio', { name: '其他' }));
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(card).getByRole('textbox', { name: '偏好的其他补充' }), {
      target: { value: '自定义偏好' }
    });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledWith('我已完成“补充偏好”的补充：\n- 偏好：自定义偏好');
  });

  it('previews Mermaid and flowchart fences inline and in a dialog with copy and source toggle', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    const mermaid = await import('mermaid');
    render(
      <ComponentsProvider theme={{ token: { motion: false } }}>
        <AgentMessageContent
          content={'```mermaid\nflowchart LR\n    A --> B\n```\n\n```flowchart\nX --> Y\n```'}
        />
      </ComponentsProvider>
    );

    const mermaidBlock = await screen.findByRole('region', { name: 'MERMAID 图表' });
    const flowchartBlock = await screen.findByRole('region', { name: 'FLOWCHART 图表' });
    expect(await within(mermaidBlock).findByRole('img', { name: 'MERMAID 图表' })).toBeTruthy();
    expect(await within(flowchartBlock).findByRole('img', { name: 'FLOWCHART 图表' })).toBeTruthy();
    expect(mermaid.default.render).toHaveBeenCalledWith(
      expect.any(String),
      'flowchart LR\n    A --> B'
    );
    expect(mermaid.default.render).toHaveBeenCalledWith(
      expect.any(String),
      'flowchart LR\nX --> Y'
    );

    fireEvent.click(within(mermaidBlock).getByRole('button', { name: '复制代码' }));
    expect(writeText).toHaveBeenCalledWith('flowchart LR\n    A --> B');

    fireEvent.click(within(mermaidBlock).getByRole('button', { name: '查看源码' }));
    expect(within(mermaidBlock).getByText('flowchart LR')).toBeTruthy();
    expect(within(mermaidBlock).queryByRole('img', { name: 'MERMAID 图表' })).toBeNull();
    fireEvent.click(within(mermaidBlock).getByRole('button', { name: '查看图表' }));
    expect(within(mermaidBlock).getByRole('img', { name: 'MERMAID 图表' })).toBeTruthy();

    fireEvent.click(within(mermaidBlock).getByRole('button', { name: '放大' }));
    const dialog = await screen.findByRole('dialog');
    const diagram = await within(dialog).findByRole('img', { name: 'MERMAID 图表' });
    expect(diagram.querySelector('svg')?.id).not.toBe(
      mermaidBlock.querySelector('[role="img"] svg')?.id
    );
    fireEvent.keyDown(diagram, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps copy and source available when mermaid rendering fails', async () => {
    const mermaid = await import('mermaid');
    vi.mocked(mermaid.default.render).mockRejectedValueOnce(new Error('parse failed'));
    render(<AgentMessageContent content={'```mermaid\nnot a diagram\n```'} />);

    expect((await screen.findByRole('alert')).textContent).toBe('无法渲染图表：parse failed');
    fireEvent.click(screen.getByRole('button', { name: '查看源码' }));
    expect(screen.getByText('not a diagram')).toBeTruthy();
  });

  it('re-renders an existing diagram when only font, size or accent changes', async () => {
    const mermaid = await import('mermaid');
    render(<AgentMessageContent content={'```mermaid\nflowchart LR\nA --> B\n```'} />);
    await screen.findByRole('img', { name: 'MERMAID 图表' });
    const root = document.documentElement;
    root.style.setProperty('--keeco-font-family', 'Songti SC');
    root.style.setProperty('--keeco-font-size', '18px');
    root.style.setProperty('--keeco-color-primary', '#15803d');
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
    await waitFor(() =>
      expect(mermaid.default.initialize).toHaveBeenLastCalledWith(
        expect.objectContaining({
          fontFamily: 'Songti SC',
          fontSize: 18,
          themeVariables: expect.objectContaining({
            primaryBorderColor: '#15803d',
            lineColor: '#15803d'
          })
        })
      )
    );
  });

  it('re-renders mermaid with the dark theme when document appearance changes', async () => {
    const mermaid = await import('mermaid');
    render(<AgentMessageContent content={'```mermaid\nflowchart LR\nA --> B\n```'} />);
    await screen.findByRole('img', { name: 'MERMAID 图表' });
    expect(mermaid.default.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: 'base',
        themeVariables: expect.objectContaining({ darkMode: false })
      })
    );

    document.documentElement.classList.add('theme-dark');
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));

    await waitFor(() => {
      expect(mermaid.default.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          theme: 'base',
          themeVariables: expect.objectContaining({ darkMode: true })
        })
      );
    });
    expect(
      screen.getByText('MERMAID').closest('.agent-message-content')?.getAttribute('data-appearance')
    ).toBe('dark');
  });
});
