import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AgentSessionEntry } from './AgentSessionEntry';

const command = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', () => ({ apiCommand: command }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function Destination() {
  const location = useLocation();
  return (
    <div>
      {location.pathname} {location.state?.mentionAgent?.id} {location.state?.mentionAgent?.name}
    </div>
  );
}
function renderEntry() {
  render(
    <MemoryRouter initialEntries={['/application']}>
      <Routes>
        <Route
          path="/application"
          element={<AgentSessionEntry runtimeSessionId="runtime" title="销售分析" />}
        />
        <Route path="/session/:sessionId" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );
}
it('opens the server-owned Session with the installed agent selected', async () => {
  command.mockResolvedValue({ sessionId: 'saved-session', agentId: 'installed-agent' });
  renderEntry();
  expect(await screen.findByText('/session/saved-session installed-agent 销售分析')).toBeTruthy();
  expect(command).toHaveBeenCalledWith('/api/v1/agent-executions/conversation', {
    runtimeSessionId: 'runtime'
  });
});
it('shows a refusal without starting a separate execution', async () => {
  command.mockRejectedValue(new Error('revoked'));
  renderEntry();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(command).toHaveBeenCalledTimes(1);
});

it('retries a transient failure in place using the original runtime session', async () => {
  command
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ sessionId: 'saved-session', agentId: 'installed-agent' });
  renderEntry();
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  expect(await screen.findByText('/session/saved-session installed-agent 销售分析')).toBeTruthy();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls.map((call) => call[1])).toEqual([
    { runtimeSessionId: 'runtime' },
    { runtimeSessionId: 'runtime' }
  ]);
});
it.each([401, 403, 404, 410])(
  'does not offer a retry for a definitive refusal: %s',
  async (status) => {
    command.mockRejectedValue({ status });
    renderEntry();
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(command).toHaveBeenCalledTimes(1);
  }
);
it('ignores a late completion after the entry is closed', async () => {
  let finish!: (value: { sessionId: string; agentId: string }) => void;
  command.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  renderEntry();
  cleanup();
  await act(async () => finish({ sessionId: 'late', agentId: 'agent' }));
  expect(screen.queryByText('/session/late agent 销售分析')).toBeNull();
});
