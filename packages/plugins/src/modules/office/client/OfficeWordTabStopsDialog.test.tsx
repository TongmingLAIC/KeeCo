import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  OfficeWordTabStopsDialog,
  parseTabStopPositions
} from './OfficeWordTabStopsDialog';
import type { OfficeSession } from './useOfficeSession';

describe('parseTabStopPositions', () => {
  it('parses comma and whitespace separated positions', () => {
    expect(parseTabStopPositions('36, 144 216', 'left')).toEqual([
      { posPt: 36, align: 'left' },
      { posPt: 144, align: 'left' },
      { posPt: 216, align: 'left' }
    ]);
  });
  it('rejects negative or non-numeric positions', () => {
    expect(parseTabStopPositions('-1, 10', 'left')).toBeUndefined();
    expect(parseTabStopPositions('abc', 'left')).toBeUndefined();
  });
});

describe('OfficeWordTabStopsDialog', () => {
  it('submits the entered positions as setParagraphStyle tabStops', async () => {
    const run = vi.fn().mockResolvedValue(true);
    const session = { run } as unknown as OfficeSession;
    const onClose = vi.fn();
    render(
      <OfficeWordTabStopsDialog
        session={session}
        blockId="p10"
        current={[]}
        locked={false}
        onClose={onClose}
      />
    );
    const input = screen.getByRole('textbox', { name: '制表位位置' });
    fireEvent.change(input, { target: { value: '36, 144' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith('transact', {
        commands: [
          {
            type: 'setParagraphStyle',
            blockId: 'p10',
            tabStops: [
              { posPt: 36, align: 'left' },
              { posPt: 144, align: 'left' }
            ]
          }
        ]
      })
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('clears all stops with an empty array', async () => {
    const run = vi.fn().mockResolvedValue(true);
    const session = { run } as unknown as OfficeSession;
    render(
      <OfficeWordTabStopsDialog
        session={session}
        blockId="p10"
        current={[{ posPt: 36, align: 'left' }]}
        locked={false}
        onClose={() => {}}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '清除全部' }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith('transact', {
        commands: [{ type: 'setParagraphStyle', blockId: 'p10', tabStops: [] }]
      })
    );
  });
});
