import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetLinkDialog, validSheetHyperlink } from './OfficeSheetLinkDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

function session(run = vi.fn()) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

it('accepts http, mailto, file and # internal targets only', () => {
  for (const url of [
    'https://example.com',
    'http://a.b',
    'mailto:x@y.z',
    'file:///tmp/a',
    '#Sheet2!A1'
  ])
    expect(validSheetHyperlink(url)).toBe(true);
  for (const url of ['', '#', 'javascript:alert(1)', 'not a url', 'ftp://x.y', 'https://a b'])
    expect(validSheetHyperlink(url)).toBe(false);
});

it('sends setHyperlink with the trimmed address', () => {
  const run = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  render(<OfficeSheetLinkDialog sheetId="s1" cell="B2" session={session(run)} onClose={close} />);
  fireEvent.change(screen.getByRole('textbox', { name: '链接地址' }), {
    target: { value: '  https://example.com/docs  ' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHyperlink', sheetId: 's1', cell: 'B2', url: 'https://example.com/docs' }]
  });
  return Promise.resolve().then(() => expect(close).toHaveBeenCalled());
});

it('refuses an invalid address without running a command', () => {
  const run = vi.fn().mockResolvedValue(true);
  render(<OfficeSheetLinkDialog sheetId="s1" cell="A1" session={session(run)} onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: '链接地址' }), {
    target: { value: 'javascript:alert(1)' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(run).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('请输入完整的');
});

it('removes an existing link with url null', () => {
  const run = vi.fn().mockResolvedValue(true);
  render(
    <OfficeSheetLinkDialog
      sheetId="s1"
      cell="A1"
      current="https://example.com"
      session={session(run)}
      onClose={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '移除链接' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHyperlink', sheetId: 's1', cell: 'A1', url: null }]
  });
});
