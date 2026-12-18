import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../shared/i18n';
import SessionMessageText from './SessionMessageText';
import { automationSignalSourceLabels } from '@keeco/contracts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function expectStreamingParity(
  full: string,
  steps: readonly number[] = [1, 7, 64],
  initialOffset?: number
) {
  const streamed = render(<SessionMessageText text="" streaming />);
  const baseline = render(<SessionMessageText text="" />);
  try {
    for (const step of steps) {
      for (let len = initialOffset ?? step; len <= full.length; len += step) {
        const slice = full.slice(0, len);
        streamed.rerender(<SessionMessageText text={slice} streaming />);
        baseline.rerender(<SessionMessageText text={slice} />);
        expect(streamed.container.querySelector('.sess-message-markdown')!.innerHTML).toBe(
          baseline.container.querySelector('.sess-message-markdown')!.innerHTML
        );
      }
      streamed.rerender(<SessionMessageText text={full} streaming />);
      baseline.rerender(<SessionMessageText text={full} />);
      expect(streamed.container.querySelector('.sess-message-markdown')!.innerHTML).toBe(
        baseline.container.querySelector('.sess-message-markdown')!.innerHTML
      );
    }
  } finally {
    streamed.unmount();
    baseline.unmount();
  }
}

describe('session answer formatting', () => {
  it('displays registered signal names only in scheduled prose and keeps link targets and code intact', () => {
    const id = 'sessions.waiting@1';
    const url = '/session/fixture?source=' + id;
    const text = `来源为 **${id}**、sessions.waiting@11。[查看会话](${url})（\`items.due@1\`）。\n\n\`const source = "${id}"\``;
    const view = render(<SessionMessageText text={text} attentionSources />);
    expect(view.container.querySelector('strong')?.textContent).toBe(
      automationSignalSourceLabels[id]
    );
    expect(view.container.textContent).toContain('sessions.waiting@11');
    expect(view.container.textContent).toContain(automationSignalSourceLabels['items.due@1']);
    expect(view.container.querySelector('code')?.textContent).toContain(id);
    expect(screen.getByRole('link', { name: '查看会话' }).getAttribute('href')).toBe(url);
    view.rerender(<SessionMessageText text={text} />);
    expect(view.container.querySelector('strong')?.textContent).toBe(id);
  });

  it('waits for a completed Mermaid fence and preserves access to its source', () => {
    const text = '```mermaid\nflowchart LR\nA-->B\n```';
    const view = render(<SessionMessageText text={text} streaming />);
    expect(view.container.querySelector('pre code')?.textContent).toContain('A-->B');
    expect(screen.queryByRole('button', { name: '查看源码' })).toBeNull();
    view.rerender(<SessionMessageText text={text} />);
    fireEvent.click(screen.getByRole('button', { name: '查看源码' }));
    expect(view.container.querySelector('pre code')?.textContent).toContain('A-->B');
    expect(screen.getByRole('button', { name: '查看图表' })).toBeTruthy();
  });

  it('groups adjacent photos in order, keeps prose boundaries, and downloads the viewed photo', async () => {
    const path =
      '/api/v1/agent-attachments/download?attachmentId=01900000-0000-7000-8000-00000000000';
    render(
      <SessionMessageText
        text={`![客流](${path}1)\n\n![座位](${path}2)\n\n以下是另一项统计。\n\n![借还](${path}3)`}
      />
    );
    const group = screen.getByRole('group', { name: '图片组' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
    ).toEqual(['客流', '座位']);
    expect(screen.getByRole('button', { name: /查看原图.*借还/ })).toBeTruthy();
    fireEvent.click(within(group).getByRole('button', { name: '客流' }));
    const dialog = await screen.findByRole('dialog', { name: '客流' });
    fireEvent.keyDown(within(dialog).getByRole('button', { name: '下一张' }), {
      key: 'ArrowRight'
    });
    expect(screen.getByRole('dialog', { name: '座位' })).toBe(dialog);
    expect(within(dialog).getByRole('link', { name: '下载原图' }).getAttribute('href')).toBe(
      path + '2'
    );
    const stage = within(dialog).getByRole('img', { name: '座位' });
    fireEvent.touchStart(stage, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 20, clientY: 110 }] });
    expect(screen.getByRole('dialog', { name: '座位' })).toBe(dialog);
    fireEvent.touchStart(stage, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 110, clientY: 20 }] });
    expect(screen.getByRole('dialog', { name: '客流' })).toBe(dialog);
  });

  it('only opens a citation when both its label and URL match the source entry', () => {
    render(
      <SessionMessageText
        text={
          '[S1](https://example.org/source)\n\n另一篇 [S1](https://example.org/other)。\n\n- S1 · 2026-11-21 · 馆刊 · [开放时间](https://example.org/source)'
        }
      />
    );
    expect(screen.getByRole('button', { name: 'S1' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'S1' }).getAttribute('href')).toBe(
      'https://example.org/other'
    );
  });

  it('opens citation details when the source list has blank lines between entries', async () => {
    const source = 'https://example.org/source';
    const other = 'https://example.org/other';
    render(
      <SessionMessageText
        sourceListCards
        text={[
          `开放时间见 [S1](${source})，更多信息见 [S2](${other})。`,
          `- S1 · 2026-11-21 · 馆刊 · [开放时间](${source})`,
          `- S2 · 2026-11-22 · 馆刊 · [活动日程](${other})`
        ].join('\n\n')}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'S1' }));
    expect((await screen.findByRole('link', { name: '打开原文' })).getAttribute('href')).toBe(
      source
    );
    expect(screen.getByRole('button', { name: 'S2' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /活动日程.*2026-11-22/ }).getAttribute('href')).toBe(
      other
    );
  });

  it('links the files delivered in this run to KeeCo when the answer invents a download host', () => {
    const id = '019f0000-0000-7000-8000-000000000004';
    const path = '/api/v1/agent-attachments/download?attachmentId=' + id;
    const elsewhere = 'https://example.com' + path.replace(/4$/, '5');
    render(
      <SessionMessageText
        deliveredFileIds={[id]}
        text={`[简报](https://internal-api.keeco.cn${path})\n\n[其他附件](${elsewhere}) 和 [原文](https://news.example/story)`}
      />
    );
    expect(screen.getByRole('link', { name: '简报' }).getAttribute('href')).toBe(path);
    expect(screen.getByRole('link', { name: '其他附件' }).getAttribute('href')).toBe(elsewhere);
    expect(screen.getByRole('link', { name: '原文' }).getAttribute('href')).toBe(
      'https://news.example/story'
    );
  });

  it('keeps model-authored line breaks inside table cells without enabling arbitrary HTML', () => {
    const { container } = render(
      <SessionMessageText
        text={
          '| 核对结果 |\n|---|\n| 标题正确<br>正文正确<BR />保存成功 |\n\n`<br>`\n\n<br onclick="alert(1)">\n\n<script>alert(1)</script>'
        }
      />
    );
    const cell = screen.getByRole('cell');
    expect(cell.querySelectorAll('br')).toHaveLength(2);
    expect(cell.textContent).toBe('标题正确\n正文正确\n保存成功');
    expect(container.querySelector('code')?.textContent).toBe('<br>');
    expect(container.querySelector('[onclick], script')).toBeNull();
    expect(container.querySelectorAll('br')).toHaveLength(2);
  });

  it('recovers escaped list boundaries in a final summary without rewriting literal escapes in items', () => {
    const text = String.raw`大纲：\n\n1. 封面\n2. 文件 C:\notes\n\n完成。`;
    const view = render(<SessionMessageText text={text} finalAnswer />);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '封面',
      String.raw`文件 C:\notes`
    ]);
    view.rerender(<SessionMessageText text={text} />);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('restores member table headings, cells and notes while retaining the original numbers and empty cells', () => {
    const text = [
      '2. 分档表（K | 方案 | 总损失）',
      '30 | 甲 | 2688',
      '36 | 乙 | 1768',
      '注：交叉核对。',
      '',
      '3. 完全枚举表（逐行复核）',
      '订单|件数|备注',
      'A|36|',
      'B|24|正常',
      '结束。'
    ].join('\n');
    const view = render(<SessionMessageText memberReport text={text} />);
    const [decision, enumeration] = screen.getAllByRole('table');
    expect(screen.getByRole('heading', { name: '分档表' })).toBeTruthy();
    expect(
      within(decision!)
        .getAllByRole('columnheader')
        .map((h) => h.textContent)
    ).toEqual(['K', '方案', '总损失']);
    expect(
      within(decision!)
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['30', '甲', '2688', '36', '乙', '1768']);
    expect(
      within(enumeration!)
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['A', '36', '', 'B', '24', '正常']);
    expect(view.container.textContent).toContain('注：交叉核对。');
    view.rerender(<SessionMessageText text={text} />);
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('leaves code, ragged data and literal pipes alone and preserves authored Markdown tables', () => {
    const text = [
      '```text',
      'A|B',
      '1|2',
      '3|4',
      '```',
      '',
      '名称|值',
      '甲|1',
      '乙|2|3',
      '',
      String.raw`名称\|值`,
      '甲|1',
      '乙|2',
      '',
      '| A | B |',
      '|---|---|',
      '| **甲** | `x` |'
    ].join('\n');
    const { container } = render(<SessionMessageText memberReport text={text} />);
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(container.querySelector('table strong')?.textContent).toBe('甲');
    expect(container.querySelector('pre')?.textContent).toContain('A|B');
  });
  it('copies exact fenced code and displays a scrollable table', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { container } = render(
      <SessionMessageText
        text={'| A | B |\n|---|---|\n| 1 | 2 |\n\n```python\nprint("hello")\n```'}
      />
    );
    expect(screen.getByRole('table').parentElement?.className).toBe('sess-markdown-table');
    expect(screen.getByText('python')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('print("hello")\n'));
    expect(screen.getByText('已复制')).toBeTruthy();
    expect(container.querySelector('pre code')?.textContent).toBe('print("hello")\n');
  });
  it('shows a clipboard failure without claiming success and leaves HTML inert', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }
    });
    const { container } = render(
      <SessionMessageText
        text={'<script>alert(1)</script>\n\n```html\n<button>literal</button>\n```'}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await screen.findByText('复制失败，请手动选择');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('pre button')).toBeNull();
  });

  it('produces identical DOM to an unsplit SessionMessageText pass across streaming chunks and preserves global refs', async () => {
    const samples = [
      [
        '# Heading 1',
        '',
        'Intro paragraph with **bold**, *italic*, and `inline` code.',
        '',
        '```ts',
        'function add(a: number, b: number) {',
        '',
        '  return a + b;',
        '}',
        '```',
        '',
        '| Col A | Col B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        '- first item',
        '',
        '- second item',
        '',
        '> quoted line',
        'lazy line',
        '',
        'Closing paragraph.'
      ].join('\n'),
      [
        'Paragraph referencing [ref-link][r1] and ![img](https://example.org/a.png).',
        '',
        '![img2](https://example.org/b.png)',
        '',
        '![img3](https://example.org/c.png)',
        '',
        'More text before reference definition arrives.',
        '',
        '[r1]: https://example.org/target'
      ].join('\n'),
      [
        'Check citation [S1](https://example.org/source) inline.',
        '',
        'Second paragraph before sources.',
        '',
        '- S1 · 2026-11-21 · 馆刊 · [开放时间](https://example.org/source)'
      ].join('\n')
    ];

    for (const full of samples) {
      expectStreamingParity(full, [5], 4);
    }
  });

  it('preserves literal prose and open code when formatting arrives mid-stream', () => {
    for (const sample of [
      '开始输出 English  示例 &amp; **加粗**',
      'More at www.example.org and https://example.org',
      'Contact team@example.org',
      'Heading\n---\n\n继续 [链接](/session)',
      '```c++\n\n\tif (a < b) return `<br>`;\n\n```\n\nDone',
      '```\n<script>1</script>\r\n```'
    ])
      expectStreamingParity(sample, [1]);
  });

  it('freezes settled blocks during streaming without splitting inside fenced code blocks', async () => {
    const { createStreamingMarkdownSplitState, splitStreamingMarkdown } =
      await import('./streamingMarkdownBlocks');
    const state = createStreamingMarkdownSplitState();
    const part1 = '# Title\n\nParagraph one.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nPart';
    const first = splitStreamingMarkdown(part1, state);
    expect(first.chunks).toEqual([
      '# Title\n\n',
      'Paragraph one.\n\n',
      '```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n'
    ]);
    expect(first.tail).toBe('Part');
    const prevChunksRef = first.chunks;
    const part2 = part1 + 'ial trailing text';
    const second = splitStreamingMarkdown(part2, state);
    expect(second.chunks).toBe(prevChunksRef);
    expect(second.tail).toBe('Partial trailing text');
  });

  it('preserves multi-blank HTML blocks and loose lists with 3-space continuations, fences, and digit tokens across streaming steps', () => {
    const filler12Paras = Array.from({ length: 12 }, (_, i) => `Filler paragraph ${i + 1}.`).join(
      '\n\n'
    );
    const edgeCases = [
      `${filler12Paras}\n\n<!-- open\n\nstill inside\n\nmore comment\n-->\n\nAfter comment.\n\nTail.`,
      `${filler12Paras}\n\n<pre>\n\nline a\n\nline b\n</pre>\n\nAfter pre.`,
      `${filler12Paras}\n\n<style>\n\n.a { color: red; }\n\n.b { color: blue; }\n</style>\n\nAfter style.`,
      `${filler12Paras}\n\n1. First item\n\n   Nested paragraph\n\n2. Second item`,
      `${filler12Paras}\n\n1. First item\n\n   \`\`\`js\n   const a = 1;\n   \`\`\`\n\n2. Second item`,
      `${filler12Paras}\n\n- Outer bullet\n\n  1. Inner one\n\n     \`\`\`ts\n     const x = 1;\n     \`\`\`\n\n  2. Inner two\n\n- Second outer\n\nAfter list.\n\nNext.`,
      `- item\n\n  ~~~lang\n\noutside\n~~~\n\nfirst\n\nsecond`,
      `1. item\n\n   \`\`\`ts\n\noutside\n\`\`\`\n\nfirst\n\nsecond`,
      `> \`\`\`ts\n>\n> inner\n\noutside\n\`\`\`\n\nfirst\n\nsecond`,
      `1. item\n\n   <!-- comment\n\nstill\n-->\n\nAfter`,
      `> <!-- comment\n\n<script>\n\n</script>\n\nAfter`,
      `[ref-link][r]\n\nFiller paragraph.\n\n> [r]: https://example.org/target`,
      `[ref-link][r]\n\nFiller paragraph.\n\n- [r]: https://example.org/target`,
      `Check [S1](https://example.org/source) inline.\n\nSecond paragraph.\n\n- S1 &middot; 2026-11-21 &middot; 馆刊 &middot; [开放时间](https://example.org/source)`,
      `Check [S1](https://example.org/source) inline.\n\nSecond paragraph.\n\n- S1 &#183; 2026-11-21 &#xb7; 馆刊 &#183; [开放时间](https://example.org/source)`,
      `One\n\u00a0\nTwo\n\nThree`,
      `~~~\ninside\n~~~\u00a0\n\nAfter`,
      `First\r\rSecond\r\rThird`,
      `First\r\n\r\nSecond\r\n\r\nThird`,
      `Intro.\n\n<https://example.org>\n\nTail paragraph.`
    ];

    for (const full of edgeCases) {
      expectStreamingParity(full, [1, 7, 64]);
    }
    expectStreamingParity(
      '<https://example.org>\n\nSecond paragraph.\n\nTail paragraph.',
      [1, 7, 64],
      2
    );
  });

  it('settles leading autolinks and resets cleanly on non-monotonic same-length tail rewrites', async () => {
    const { createStreamingMarkdownSplitState, splitStreamingMarkdown } =
      await import('./streamingMarkdownBlocks');
    const autolinkState = createStreamingMarkdownSplitState();
    const autolinkSplit = splitStreamingMarkdown(
      '<https://example.org>\n\nSecond paragraph.\n\nTail',
      autolinkState
    );
    expect(autolinkSplit.chunks).toEqual(['<https://example.org>\n\n', 'Second paragraph.\n\n']);
    expect(autolinkSplit.tail).toBe('Tail');

    const rewriteState = createStreamingMarkdownSplitState();
    const initial = 'See [ref][r]\n\nBody paragraph.\n\nFiller text abcdefghijkl';
    const rewritten = 'See [ref][r]\n\nBody paragraph.\n\n[r]: https://example.org';
    expect(rewritten.length).toBe(initial.length);
    const first = splitStreamingMarkdown(initial, rewriteState);
    expect(first.chunks).toEqual(['See [ref][r]\n\n', 'Body paragraph.\n\n']);
    const second = splitStreamingMarkdown(rewritten, rewriteState);
    expect(second.chunks).toEqual([]);
    expect(second.tail).toBe(rewritten);

    const view = render(<SessionMessageText text={initial} streaming />);
    view.rerender(<SessionMessageText text={rewritten} streaming />);
    expect(screen.getByRole('link', { name: 'ref' }).getAttribute('href')).toBe(
      'https://example.org'
    );
  });

  it('updates memoized image captions and citation copy when switching interface language during streaming', async () => {
    try {
      const settledImageText = [
        '![](https://example.org/photo.png)',
        '',
        'Settled middle paragraph.',
        '',
        'Trailing tail'
      ].join('\n');
      const view = render(<SessionMessageText text={settledImageText} streaming />);
      expect(view.container.querySelector('.sess-media-info strong')?.textContent).toBe('图片');

      await act(async () => {
        await i18n.changeLanguage('en-US');
      });
      expect(view.container.querySelector('.sess-media-info strong')?.textContent).toBe('Image');

      await act(async () => {
        await i18n.changeLanguage('zh-CN');
      });
      const citationText = [
        'Check citation [S1](https://example.org/source).',
        '',
        '- S1 · 2026-11-21 · 馆刊 · [原文](https://example.org/source)'
      ].join('\n');
      view.rerender(<SessionMessageText text={citationText} streaming />);
      fireEvent.click(screen.getByRole('button', { name: 'S1' }));
      expect(await screen.findByRole('link', { name: '打开原文' })).toBeTruthy();

      await act(async () => {
        await i18n.changeLanguage('en-US');
      });
      fireEvent.click(screen.getByRole('button', { name: 'S1' }));
      expect(await screen.findByRole('link', { name: 'Open original source' })).toBeTruthy();
    } finally {
      await act(async () => {
        await i18n.changeLanguage('zh-CN');
      });
    }
  });
});
