import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SkillUpgradeItem from './SkillUpgradeItem';
import type { SessionItemView } from '@keeco/contracts';

const api = vi.hoisted(() => ({ read: vi.fn(), decide: vi.fn() }));
vi.mock('./upgradeRequest', () => ({
  getSessionSkillUpgrade: api.read,
  decideSessionSkillUpgrade: api.decide
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const item = (sessionId = 'session-1', revision = 1): SessionItemView => ({
  sessionId,
  revision,
  itemId: 'upgrade:1',
  kind: 'notice',
  parentItemId: null,
  audience: 'owner',
  throughCursor: 'cursor',
  payload: {}
});
const pending = {
  canApprove: true,
  upgrade: {
    id: 'request-1',
    sessionId: 'session-1',
    reportId: 'report-1',
    candidateId: 'candidate-1',
    baseRevisionId: 'base-1',
    status: 'pending',
    revisionId: null,
    createdAt: '2026-09-30T00:00:00Z'
  }
};

describe('skill upgrade owner decision', () => {
  it('does not offer the opposite gesture while a lost result is still unknown', async () => {
    api.read.mockResolvedValueOnce(pending).mockRejectedValue(new Error('offline'));
    api.decide.mockRejectedValue(new Error('lost acknowledgement'));
    render(<SkillUpgradeItem item={item()} requestId="request-1" onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认发布' }));
    await screen.findByText('决定结果待确认，请读回状态后重试。');
    expect(screen.queryByRole('button', { name: '拒绝' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试确认发布' }));
    await waitFor(() => expect(api.decide).toHaveBeenCalledTimes(2));
    expect(api.decide.mock.calls.every((args) => args[2] === true)).toBe(true);
  });

  it('a revision event during a pending decision neither unlocks it nor leaves it busy forever', async () => {
    api.read.mockResolvedValue(pending);
    let finish!: () => void;
    api.decide.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const view = render(
      <SkillUpgradeItem item={item()} requestId="request-1" onChanged={vi.fn()} />
    );
    fireEvent.click(await screen.findByRole('button', { name: '确认发布' }));
    view.rerender(
      <SkillUpgradeItem item={item('session-1', 2)} requestId="request-1" onChanged={vi.fn()} />
    );
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
    expect(
      (screen.getByRole('button', { name: '重试确认发布' }) as HTMLButtonElement).disabled
    ).toBe(true);
    await act(async () => {
      finish();
    });
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '重试确认发布' }) as HTMLButtonElement).disabled
      ).toBe(false)
    );
  });

  it('does not render an old session decision after navigation', async () => {
    api.read.mockResolvedValueOnce(pending);
    let finish!: () => void;
    api.decide.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const changed = vi.fn();
    const view = render(
      <SkillUpgradeItem item={item()} requestId="request-1" onChanged={changed} />
    );
    fireEvent.click(await screen.findByRole('button', { name: '确认发布' }));
    api.read.mockResolvedValue({
      ...pending,
      canApprove: false,
      upgrade: {
        ...pending.upgrade,
        id: 'request-2',
        sessionId: 'session-2',
        candidateId: 'new-candidate'
      }
    });
    view.rerender(
      <SkillUpgradeItem item={item('session-2')} requestId="request-2" onChanged={changed} />
    );
    await waitFor(() => expect(api.read).toHaveBeenLastCalledWith('session-2', 'request-2'));
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull());
    expect(screen.queryByText(/new-candidate|candidate-1|report-1|base-1|request-2/)).toBeNull();
    await act(async () => {
      finish();
    });
    expect(changed).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '重试确认发布' })).toBeNull();
  });
});
