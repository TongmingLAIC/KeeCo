import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import MemoryCallRecords from '../../../../packages/plugins/src/modules/memory/client/MemoryCallRecords';
const query = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/client', () => ({ apiQuery: query }));
afterEach(() => {
  cleanup();
  query.mockReset();
});
const result = {
  callId: 'one',
  state: 'entered',
  outcome: 'succeeded',
  recordedAt: null,
  policy: { id: 'context.relevance', version: '1' },
  restricted: false,
  materials: [
    {
      source: {
        provider: 'memory',
        resourceType: 'personal',
        id: 'source',
        part: 'body',
        revision: '8',
        digest: 'digest'
      },
      label: '个人记忆',
      private: true,
      text: '本次原文',
      reason: 'selected'
    }
  ]
};
function expand() {
  const details = screen.getByText('已载入记忆').closest('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  return details;
}
it('opens the exact event and reauthorizes content on reopening, without a toolbar or dialog', async () => {
  query.mockResolvedValue(result);
  render(<MemoryCallRecords sessionId="session" itemId="one" />);
  expect(query).not.toHaveBeenCalled();
  const details = expand();
  await screen.findByText('本次原文');
  expect(query.mock.calls[0][0]).toContain('/memory-calls/one');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '使用的记忆' })).toBeNull();
  details.open = false;
  fireEvent(details, new Event('toggle'));
  await waitFor(() => expect(screen.queryByText('本次原文')).toBeNull());
  query.mockResolvedValue({ ...result, materials: [], restricted: true });
  expand();
  await screen.findByText('部分记忆当前不可查看。');
  expect(screen.queryByText('本次原文')).toBeNull();
});
it('keeps a read failure distinct and retries the same event', async () => {
  query.mockRejectedValueOnce(new Error('403')).mockResolvedValueOnce(result);
  render(<MemoryCallRecords sessionId="session" itemId="one" />);
  expand();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('本次原文');
});
it('names the memory policy that drove the call', async () => {
  query.mockResolvedValue(result);
  render(<MemoryCallRecords sessionId="session-one" itemId="item-one" />);
  expand();
  await waitFor(() => expect(query).toHaveBeenCalled());
  // The record carries which policy (id + version) selected the memory; the
  // panel otherwise drops it.
  expect(await screen.findByText(/context\.relevance/)).toBeTruthy();
});

it('shows when the memory call was recorded', async () => {
  const recordedAt = '2026-12-03T09:30:00Z';
  query.mockResolvedValue({ ...result, recordedAt });
  const { container } = render(<MemoryCallRecords sessionId="session" itemId="one" />);
  expand();
  await screen.findByText('本次原文');
  // The record carries the intent time; the panel otherwise drops it.
  expect(container.querySelector(`time[datetime="${recordedAt}"]`)).not.toBeNull();
});

it('never displays prepared memory as already sent', async () => {
  query.mockResolvedValue({ ...result, state: 'prepared' });
  render(<MemoryCallRecords sessionId="session" itemId="one" />);
  expand();
  await screen.findByText('此调用未留存可核验的记忆记录');
  expect(screen.queryByText('本次原文')).toBeNull();
});
it('discards the response of a previous event after its identity changes', async () => {
  let finish!: (value: unknown) => void;
  query
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    )
    .mockResolvedValueOnce({
      ...result,
      materials: [{ ...result.materials[0], text: '第二次调用正文' }]
    });
  const view = render(<MemoryCallRecords sessionId="session" itemId="one" />);
  expand();
  await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
  view.rerender(<MemoryCallRecords sessionId="session" itemId="two" />);
  await screen.findByText('第二次调用正文');
  finish(result);
  await waitFor(() => expect(screen.queryByText('本次原文')).toBeNull());
});
