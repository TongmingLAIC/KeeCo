import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordRubyDialog, type WordRubySelection } from './OfficeWordRubyDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

function session(run = vi.fn(async () => true)) {
  return {
    values: {},
    staged: {},
    run,
    stage: vi.fn(),
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false,
    document: {
      documentId: 'word',
      result: {
        inspect: {
          blocks: [{ blockId: 'p1', type: 'paragraph', text: '文字', editable: true }]
        }
      }
    }
  } as unknown as OfficeSession;
}

const selection: WordRubySelection = {
  blockId: 'p1',
  start: 0,
  count: 2,
  paragraphText: '文字',
  text: '文字'
};

it('applies a phonetic guide with the typed pinyin', async () => {
  const run = vi.fn(async () => true);
  const onClose = vi.fn();
  render(<OfficeWordRubyDialog session={session(run)} selection={selection} onClose={onClose} />);
  const dialog = screen.getByRole('dialog', { name: '拼音指南' });
  const ok = within(dialog).getByRole('button', { name: '应用' }) as HTMLButtonElement;
  expect(ok.disabled).toBe(true);
  fireEvent.change(within(dialog).getByRole('textbox', { name: '拼音' }), {
    target: { value: 'wén zì' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '应用' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setRuby',
        blockId: 'p1',
        start: 0,
        count: 2,
        expectedText: '文字',
        rubyText: 'wén zì'
      }
    ]
  });
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('removes the guide with a null rubyText', async () => {
  const run = vi.fn(async () => true);
  const onClose = vi.fn();
  render(<OfficeWordRubyDialog session={session(run)} selection={selection} onClose={onClose} />);
  const dialog = screen.getByRole('dialog', { name: '拼音指南' });
  fireEvent.click(within(dialog).getByRole('button', { name: '移除拼音' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setRuby', blockId: 'p1', start: 0, count: 2, expectedText: '文字', rubyText: null }
    ]
  });
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});
