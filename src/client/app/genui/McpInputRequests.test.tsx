import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import McpInputRequests from './McpInputRequests';
const mocks = vi.hoisted(() => ({
  features: [] as string[],
  queryOptions: vi.fn(),
  command: vi.fn().mockResolvedValue({}),
  refetch: vi.fn().mockResolvedValue({}),
  snapshot: {
    data: {
      data: [
        {
          sessionId: 'current-session',
          requestId: 'backend-request',
          runId: 'run-current',
          request: {
            params: {
              message: 'Current request',
              requestedSchema: { type: 'object', properties: {}, additionalProperties: false }
            }
          }
        },
        {
          sessionId: 'other-session',
          requestId: 'other-request',
          runId: 'run-other',
          request: { params: { message: 'Other conversation' } }
        }
      ]
    },
    error: null as unknown,
    isError: false
  }
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    mocks.queryOptions(options);
    return { ...mocks.snapshot, refetch: mocks.refetch };
  }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'account', unavailableFeatures: mocks.features } })
}));
vi.mock('@keeco/shared/api', () => ({ apiCommand: mocks.command, apiRequest: vi.fn() }));
afterEach(() => {
  cleanup();
  mocks.features = [];
  mocks.queryOptions.mockClear();
  mocks.command.mockClear();
  mocks.refetch.mockClear();
  mocks.snapshot.error = null;
  mocks.snapshot.isError = false;
});
it.each([
  ['拒绝提供', 'decline'],
  ['取消此次请求', 'cancel']
] as const)(
  'shows only this run and sends %s with the backend request identity',
  async (label, action) => {
    render(<McpInputRequests runId="run-current" />);
    expect(screen.getByText('Current request')).toBeTruthy();
    expect(screen.queryByText('Other conversation')).toBeNull();
    expect(screen.getByRole('button', { name: '拒绝提供' }).nextElementSibling).toBe(
      screen.getByRole('button', { name: '提交补充信息' })
    );
    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() =>
      expect(mocks.command).toHaveBeenCalledWith('/api/v1/mcp/input-requests/decide', {
        requestId: 'backend-request',
        action
      })
    );
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalled());
  }
);
it('does not offer an unavailable host a fabricated input form', () => {
  mocks.snapshot.error = { status: 404 };
  mocks.snapshot.isError = true;
  const { container } = render(<McpInputRequests runId="run-current" />);
  expect(container.textContent).toBe('');
});

it('keeps a child run request in its parent conversation', () => {
  render(<McpInputRequests runId="parent-run" sessionId="current-session" />);
  expect(screen.getByText('Current request')).toBeTruthy();
  expect(screen.queryByText('Other conversation')).toBeNull();
});

it('does not poll an input owner absent from this trusted host', () => {
  mocks.features = ['mcpInputs'];
  const { container } = render(<McpInputRequests runId="run-current" />);
  expect(container.textContent).toBe('');
  expect(mocks.queryOptions).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
});
