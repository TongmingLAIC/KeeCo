import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordTocSettingsDialog } from './OfficeWordTocSettingsDialog';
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

it('rebuilds the table of contents at the chosen depth', () => {
  const run = vi.fn();
  const close = vi.fn();
  render(<OfficeWordTocSettingsDialog session={session(run)} currentLevel={2} onClose={close} />);
  // The dialog opens on the existing depth.
  const two = screen.getByRole('radio', { name: '显示到标题 2 级' }) as HTMLInputElement;
  expect(two.checked).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: '显示到标题 4 级' }));
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'updateTableOfContents', maxLevel: 4 }]
  });
  expect(close).toHaveBeenCalled();
});

it('defaults to three levels when the current depth is unknown', () => {
  render(<OfficeWordTocSettingsDialog session={session()} onClose={vi.fn()} />);
  expect((screen.getByRole('radio', { name: '显示到标题 3 级' }) as HTMLInputElement).checked).toBe(
    true
  );
});

it('refuses to submit while the session is busy', () => {
  const run = vi.fn();
  const busy = { run, busy: true } as unknown as OfficeSession;
  render(<OfficeWordTocSettingsDialog session={busy} onClose={vi.fn()} />);
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).not.toHaveBeenCalled();
});
