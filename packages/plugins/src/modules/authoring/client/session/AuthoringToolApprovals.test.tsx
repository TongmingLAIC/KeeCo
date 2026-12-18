import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, it, expect, vi } from 'vitest';
import { AuthoringToolApprovals } from './AuthoringToolApprovals';
const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: api.get, apiCommand: api.command }));
const pending = {
  approvals: [
    {
      runId: 'test/run',
      callId: 'call:inspect',
      capability: 'browser.open',
      arguments: { url: 'https://example.test/' },
      requestDigest: 'review-a'
    }
  ]
};
function renderApprovals() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthoringToolApprovals sessionId="session" enabled />
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  api.get.mockReset();
  api.command.mockReset();
});

it.each([
  ['允许本次操作', 'approved'],
  ['拒绝', 'rejected']
])('keeps the reviewed authoring request bound to %s', async (label, decision) => {
  api.get.mockResolvedValueOnce(pending).mockResolvedValue({ approvals: [] });
  api.command.mockResolvedValue({});
  renderApprovals();
  expect(await screen.findByRole('article', { name: '工具授权' })).toBeTruthy();
  expect(screen.getByText('browser.open')).toBeTruthy();
  expect(screen.getByRole('button', { name: '操作参数，查看全文' }).textContent).toContain(
    'https://example.test/'
  );
  fireEvent.click(screen.getByRole('button', { name: label }));
  await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  expect(api.command.mock.calls).toEqual([
    ['/api/v1/runs/test%2Frun/approvals/call%3Ainspect', { requestDigest: 'review-a', decision }]
  ]);
});

it('offers retry after an authoring approval read failure without submitting an action', async () => {
  api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(pending);
  renderApprovals();
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  expect(await screen.findByRole('article', { name: '工具授权' })).toBeTruthy();
  expect(api.command).not.toHaveBeenCalled();
});
