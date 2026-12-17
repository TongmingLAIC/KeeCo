import { describe, expect, it } from 'vitest';
import {
  lookupPreviewTurn,
  SessionLookupPreview
} from '../packages/agent-runtime/src/session-lookup.js';

const user = { role: 'user', content: '查找文档并更新标题。' };
const runtimeContext = {
  role: 'user',
  source: { kind: 'runtime-context' },
  content: [
    {
      type: 'text',
      text: 'Current runtime context. 工具：catalog.search 查找模板；office.use 可回读文档。'
    }
  ]
};
const result = (id: string) => ({ role: 'tool', toolCallId: id, content: 'done' });
const write = { id: 'write', name: 'office.use', arguments: '{"operation":"edit"}' };
const lookup = { id: 'lookup', name: 'office.use', arguments: '{"operation":"listtemplates"}' };
const answer = 'The document title was updated. '.repeat(3);

describe.each(['driver', 'harness'])('%s session preview', (format) => {
  function assistant(...calls: (typeof write)[]) {
    return format === 'driver'
      ? { role: 'assistant', content: '', toolCalls: calls }
      : { role: 'assistant', content: calls.map((call) => ({ type: 'tool-call', ...call })) };
  }

  it('keeps a lookup preview deferred when a host progress reminder follows the result', () => {
    const notice = {
      role: 'user',
      source: { kind: 'runtime-notice' },
      content: 'Update progress.'
    };
    expect(lookupPreviewTurn([user, assistant(lookup), result(lookup.id), notice])).toBe(true);
  });

  it('streams the answer after a write even if the turn started with a lookup', () => {
    const preview = new SessionLookupPreview(
      lookupPreviewTurn([
        user,
        assistant(lookup),
        result(lookup.id),
        assistant(write),
        result(write.id)
      ])
    );
    expect(preview.text(answer)).toBe(answer);
    expect(preview.text('Done.')).toBe('Done.');
  });

  it('defers the immediate follow-up to a catalog lookup', () => {
    const preview = new SessionLookupPreview(
      lookupPreviewTurn([
        { role: 'user', content: 'Show me the templates.' },
        assistant(lookup),
        result(lookup.id)
      ])
    );
    expect(preview.text(answer)).toBe('');
  });

  it('streams mixed batches and results without a matching call', () => {
    expect(
      lookupPreviewTurn([user, assistant(write, lookup), result(write.id), result(lookup.id)])
    ).toBe(false);
    expect(lookupPreviewTurn([user, assistant(lookup), result('unknown')])).toBe(false);
  });

  it('streams ordinary answers when a runtime-context snapshot follows the real user', () => {
    const preview = new SessionLookupPreview(
      lookupPreviewTurn([
        { role: 'system', content: 'You are KeeCo.' },
        { role: 'user', content: '总结这份季度报告的结论。' },
        runtimeContext
      ])
    );
    expect(preview.text(answer)).toBe(answer);
  });

  it('still defers the lookup follow-up when a snapshot precedes the assistant call', () => {
    const preview = new SessionLookupPreview(
      lookupPreviewTurn([user, runtimeContext, assistant(lookup), result(lookup.id)])
    );
    expect(preview.text(answer)).toBe('');
  });

  it('uses the last tool result even when another snapshot follows it', () => {
    expect(lookupPreviewTurn([user, assistant(lookup), result(lookup.id), runtimeContext])).toBe(
      true
    );
    expect(lookupPreviewTurn([user, assistant(write), result(write.id), runtimeContext])).toBe(
      false
    );
  });

  it('does not read a runtime-context snapshot as the lookup request', () => {
    expect(lookupPreviewTurn([{ role: 'system', content: 'You are KeeCo.' }, runtimeContext])).toBe(
      false
    );
  });
});

it('retains an explicit lookup followed by a snapshot without lookup keywords', () => {
  expect(lookupPreviewTurn([user, { ...runtimeContext, content: '当前没有项目。' }])).toBe(true);
});

it('releases an ordinary preview when the 64th character arrives', () => {
  const preview = new SessionLookupPreview(false);
  const prefix = '甲'.repeat(63);
  expect(preview.text(prefix)).toBe('');
  expect(preview.text('乙')).toBe(prefix + '乙');
});
