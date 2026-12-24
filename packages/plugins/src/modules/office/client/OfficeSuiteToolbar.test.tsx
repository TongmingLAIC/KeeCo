import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSuiteToolbar } from './OfficeSuiteToolbar';
import type { OfficeSession } from './useOfficeSession';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(['cell', 'formula'])(
  'waits for the %s editor to finish before autosaving its draft',
  async (kind) => {
    vi.useFakeTimers();
    const save = vi.fn(async () => true);
    const session = {
      document: { format: 'xlsx' },
      dirty: true,
      staged: { cell: [{}] },
      save
    } as unknown as OfficeSession;
    render(
      <>
        <div className="office-grid-editor">
          <div
            data-editing={kind === 'cell' ? 'true' : undefined}
            className={kind === 'formula' ? 'office-formula-bar' : undefined}
          >
            <input aria-label="cell input" defaultValue="=SUM(" />
          </div>
          <button>next cell</button>
        </div>
        <OfficeSuiteToolbar session={session} zoom={100} onZoom={() => {}} section="status" />
      </>
    );
    act(() => screen.getByLabelText('cell input').focus());
    await act(async () => {
      vi.advanceTimersByTime(2400);
    });
    expect(save).not.toHaveBeenCalled();
    act(() => screen.getByRole('button', { name: 'next cell' }).focus());
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(save).toHaveBeenCalledOnce();
  }
);

it('still autosaves a sheet format gesture when no cell is being edited', async () => {
  vi.useFakeTimers();
  const save = vi.fn(async () => true);
  const session = {
    document: { format: 'xlsx' },
    dirty: true,
    staged: {},
    save
  } as unknown as OfficeSession;
  render(<OfficeSuiteToolbar session={session} zoom={100} onZoom={() => {}} section="status" />);
  await act(async () => {
    vi.advanceTimersByTime(1200);
  });
  expect(save).toHaveBeenCalledOnce();
});

it('delegates coediting autosave to the session and keeps the switch available', async () => {
  vi.useFakeTimers();
  const save = vi.fn();
  const setAutoSave = vi.fn();
  const session = {
    dirty: true,
    staged: {},
    save,
    autoSave: true,
    setAutoSave,
    coediting: true
  } as unknown as OfficeSession;
  render(<OfficeSuiteToolbar session={session} zoom={100} onZoom={() => {}} section="status" />);
  await act(async () => {
    vi.advanceTimersByTime(2400);
  });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  expect(setAutoSave).toHaveBeenCalledOnce();
});
