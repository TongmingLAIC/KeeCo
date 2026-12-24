import { describe, expect, it } from 'vitest';
import { describeToolDraft, formatBytes, partialJsonStrings, readToolDraft } from './toolDraft';

describe('partialJsonStrings', () => {
  it('reads complete and unterminated strings with their nearest keys', () => {
    expect(partialJsonStrings('{"title":"上海","tags":["a","b"],"body":"line\\nnext')).toEqual([
      { key: 'title', value: '上海', complete: true },
      { key: 'tags', value: 'a', complete: true },
      { key: 'tags', value: 'b', complete: true },
      { key: 'body', value: 'line\nnext', complete: false }
    ]);
  });
  it('decodes escapes and stops at a split escape sequence', () => {
    expect(partialJsonStrings('{"a":"\\u4e0a\\"q\\"","b":"x\\')).toEqual([
      { key: 'a', value: '上"q"', complete: true },
      { key: 'b', value: 'x', complete: false }
    ]);
    expect(partialJsonStrings('{"a":"\\u4e')).toEqual([{ key: 'a', value: '', complete: false }]);
  });
  it('does not mistake a value for a key after nested containers close', () => {
    expect(partialJsonStrings('{"o":{"k":"v"},"next":"w"}').map((s) => s.key)).toEqual([
      'k',
      'next'
    ]);
  });
});

describe('readToolDraft', () => {
  it('finds the page body inside Office commands encoded as a string', () => {
    const raw = JSON.stringify({
      operation: 'transact',
      arguments: {
        documentId: 'doc-1',
        commands: JSON.stringify([
          { type: 'replaceSourceText', replacement: '<html>\n<h1>上海</h1>\n</html>' }
        ])
      }
    });
    const partial = raw.slice(0, raw.indexOf('</h1>'));
    expect(readToolDraft(partial, 'commands')).toEqual({
      operation: 'transact',
      documentId: 'doc-1',
      body: '<html>\n<h1>上海'
    });
  });
  it('keeps the longest body and never treats a written JSON document as arguments', () => {
    const raw = JSON.stringify({
      path: 'data.json',
      content: '{"arguments":"not a call"}',
      text: 'short'
    });
    expect(readToolDraft(raw)).toEqual({
      name: 'data.json',
      body: '{"arguments":"not a call"}'
    });
  });
  it('only names a target once its string is complete, but shows a partial query', () => {
    expect(readToolDraft('{"title":"上海三')).toEqual({});
    expect(readToolDraft('{"query":"上海三')).toEqual({ query: '上海三' });
  });
});

describe('describeToolDraft', () => {
  it('describes a file being written with its size and line count', () => {
    const view = describeToolDraft(
      'office.use',
      JSON.stringify({ title: '行程.html', content: 'a\nb\n上' }).slice(0, -2)
    );
    expect(view).toMatchObject({
      headline: '正在准备写入',
      category: 'edit',
      target: '行程.html',
      body: 'a\nb\n上',
      size: '7 B',
      lines: 3
    });
  });
  it('resolves an existing document to its file name', () => {
    const view = describeToolDraft(
      'office.use',
      '{"operation":"transact","arguments":{"documentId":"doc-1","commands":"[',
      (id) => (id === 'doc-1' ? '报告.docx' : undefined)
    );
    expect(view.target).toBe('报告.docx');
    expect(view.headline).toMatch(/^正在/);
    expect(view.body).toBeUndefined();
  });
  it('keeps a confirmed workbook filename while streaming a worksheet rename', () => {
    const raw = JSON.stringify({
      operation: 'transact',
      arguments: {
        documentId: 'doc-1',
        commands: JSON.stringify([{ type: 'renameSheet', sheetId: 'sheet-1', name: '预算明细' }])
      }
    }).slice(0, -2);
    expect(describeToolDraft('office.use', raw, () => undefined).target).toBeUndefined();
    expect(describeToolDraft('office.use', raw, () => '年度预算.xlsx').target).toBe(
      '年度预算.xlsx'
    );
  });
  it('does not show the worksheet name when commands arrive before the document ID', () => {
    const commands = [{ type: 'renameSheet', sheetId: 'sheet-1', name: '预算明细' }];
    for (const value of [commands, JSON.stringify(commands)]) {
      const raw = JSON.stringify({ operation: 'transact', arguments: { commands: value } }).slice(
        0,
        -2
      );
      expect(describeToolDraft('office.use', raw, () => '年度预算.xlsx').target).toBeUndefined();
    }
  });
  it('names a call that writes no content by what it does', () => {
    const view = describeToolDraft('web.search', '{"query":"上海 天气');
    expect(view.headline).toMatch(/^正在/);
    expect(view.headline).not.toBe('正在准备写入');
    expect(view.target).toBe('上海 天气');
  });
});

it('formats byte sizes', () => {
  expect(formatBytes(12)).toBe('12 B');
  expect(formatBytes(2048)).toBe('2.0 KB');
  expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  expect(formatBytes(1_048_525)).toBe('1.0 MB');
});

it('does not present meeting notes or memory arguments as a file write', () => {
  for (const tool of ['meeting.notes.update', 'memory.write', 'session.question']) {
    const view = describeToolDraft(tool, '{"text":"整理会议风险与下一步行动');
    expect(view.headline).not.toBe('正在准备写入');
    expect(view.body).toBeUndefined();
    expect(view.size).toBeUndefined();
  }
  expect(describeToolDraft('meeting.notes.update', '{"text":"讨论预算').headline).toContain(
    '更新会议记录'
  );
  for (const tool of ['tools.load', 'capabilities.search', 'plugins.search'])
    expect(describeToolDraft(tool, '{"query":"PPT presentation create').target).toBeUndefined();
});
