import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordTabsDialog } from './OfficeWordTabsDialog';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

function session(run = vi.fn().mockResolvedValue(true)) {
  return {
    run,
    busy: false,
    conflict: false,
    uncertain: false,
    awaitingRefresh: false
  } as unknown as OfficeSession;
}

it('writes the existing tab stops back on confirm', async () => {
  const run = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  render(
    <OfficeWordTabsDialog
      session={session(run)}
      blockId="p1"
      tabs={[
        { positionPt: 36, align: 'left' },
        { positionPt: 72, align: 'right', leader: 'dot' }
      ]}
      onClose={close}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setParagraphStyle',
        blockId: 'p1',
        tabs: [
          { positionPt: 36, align: 'left' },
          { positionPt: 72, align: 'right', leader: 'dot' }
        ]
      }
    ]
  });
  await waitFor(() => expect(close).toHaveBeenCalled());
});

it('adds a default stop and clears the list', () => {
  const run = vi.fn().mockResolvedValue(true);
  render(<OfficeWordTabsDialog session={session(run)} blockId="p1" tabs={[]} onClose={vi.fn()} />);
  // An empty list shows the empty hint and no rows.
  expect(screen.getByText('暂无制表位')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '添加制表位' }));
  expect(screen.queryByText('暂无制表位')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(screen.getByText('暂无制表位')).toBeTruthy();
  // An empty list clears the tab stops.
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setParagraphStyle', blockId: 'p1', tabs: [] }]
  });
});

it('refuses to submit while locked', () => {
  const run = vi.fn();
  render(
    <OfficeWordTabsDialog
      session={session(run)}
      blockId="p1"
      tabs={[{ positionPt: 10, align: 'left' }]}
      locked
      onClose={vi.fn()}
    />
  );
  expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
});
