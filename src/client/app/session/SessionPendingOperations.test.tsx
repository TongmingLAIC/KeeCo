import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionPendingOperations, useSessionOperationReviews } from './SessionPendingOperations';
import type { PendingOperation } from './sessionApi';

const api = vi.hoisted(() => ({
  listPendingOperations: vi.fn(),
  resolvePendingOperation: vi.fn()
}));
vi.mock('./SessionAccess', () => ({ useSessionApi: () => api }));

const operation: PendingOperation = {
  operationId: 'operation-1',
  runId: 'run-1',
  tool: 'counter.post',
  inputDigest: 'sha256:abcd',
  dispatchedAt: '2026-01-01T08:00:00Z',
  reviewAt: '2026-01-01T08:10:00Z',
  state: 'unknown'
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

function show(entry: PendingOperation, canResolve = true) {
  api.listPendingOperations.mockResolvedValue({ operations: [entry] });
  function Panel() {
    const query = useSessionOperationReviews('session', 'account', undefined);
    return <SessionPendingOperations sessionId="session" query={query} canResolve={canResolve} />;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Panel />
    </QueryClientProvider>
  );
}

it('removes actions reviewed elsewhere and stops polling after the final review', async () => {
  vi.useFakeTimers();
  show(operation);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(screen.getByText('counter.post')).toBeTruthy();
  api.listPendingOperations.mockResolvedValue({
    operations: [],
    reviewed: [
      {
        runId: operation.runId,
        callId: 'original',
        state: 'applied'
      }
    ]
  });
  await act(() => vi.advanceTimersByTimeAsync(15_010));
  expect(screen.queryByText('counter.post')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(api.listPendingOperations).toHaveBeenCalledTimes(2);
  expect(api.resolvePendingOperation).not.toHaveBeenCalled();
});

it('refreshes in-flight operations without sending anything and allows review before the deadline', async () => {
  show({ ...operation, state: 'in-flight' });
  await screen.findByText('正在等待工具回执');
  expect(screen.queryByRole('radio')).toBeNull();
  api.listPendingOperations.mockResolvedValue({
    operations: [{ ...operation, reviewAt: new Date(Date.now() + 60_000).toISOString() }]
  });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('操作结果待核对');
  expect(screen.getByText('counter.post')).toBeTruthy();
  expect(screen.getByText(operation.operationId)).toBeTruthy();
  expect(screen.getByText(operation.inputDigest)).toBeTruthy();
  expect(screen.queryByText(/核对期限已到/)).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: '确认已生效' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  const save = screen.getByRole('button', { name: '保存核对结果' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('核对依据'), { target: { value: ' receipt-123 ' } });
  expect(api.resolvePendingOperation).not.toHaveBeenCalled();
  api.resolvePendingOperation.mockResolvedValue({ resolved: true });
  api.listPendingOperations.mockResolvedValue({ operations: [] });
  fireEvent.click(save);
  await screen.findByText('已保存核对结果。本次没有重发。');
  expect(api.resolvePendingOperation).toHaveBeenCalledWith('session', {
    operationId: operation.operationId,
    decision: 'applied',
    evidence: 'receipt-123'
  });
  await waitFor(() => expect(screen.queryByText('counter.post')).toBeNull());
});

it('requires risk confirmation for each decision and a refresh after an ambiguous save', async () => {
  show(operation);
  await screen.findByText(/核对期限已到/);
  fireEvent.click(screen.getByRole('radio', { name: /确认未生效/ }));
  fireEvent.change(screen.getByLabelText('核对依据'), { target: { value: 'checked logs' } });
  const save = screen.getByRole('button', { name: '保存核对结果' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(save.disabled).toBe(false);
  fireEvent.click(screen.getByRole('radio', { name: /允许另发/ }));
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  api.resolvePendingOperation.mockRejectedValue(new Error('private error'));
  fireEvent.click(save);
  await screen.findByText(/无法确认核对结果/);
  expect(screen.queryByText(/private error/)).toBeNull();
  expect(save.disabled).toBe(true);
  expect(api.resolvePendingOperation).toHaveBeenCalledTimes(1);
  expect(api.resolvePendingOperation).toHaveBeenCalledWith('session', {
    operationId: operation.operationId,
    decision: 'release',
    evidence: 'checked logs',
    acknowledgeRisk: true
  });
});

it('offers only a read-only refresh to a viewer', async () => {
  show(operation, false);
  await screen.findByText('操作结果待核对');
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await waitFor(() => expect(api.listPendingOperations).toHaveBeenCalledTimes(2));
  expect(api.resolvePendingOperation).not.toHaveBeenCalled();
});
