import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HumanDecisionView } from '@keeco/contracts';
import HumanDecisionPanel from './HumanDecisionPanel';
const mocks = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: mocks.get, apiCommand: mocks.command }));
afterEach(() => {
  vi.clearAllMocks();
});
const item: HumanDecisionView = {
  id: 'server-decision',
  runId: 'run',
  point: 'agent.turn.complete',
  digest: 'a'.repeat(64),
  candidates: ['complete', 'continue', 'block'],
  status: 'pending',
  requestedAt: '2026-10-18T00:00:00.000Z',
  expiresAt: '2099-10-19T00:00:00.000Z',
  choice: null,
  answeredAt: null,
  answeredBy: null,
  context: '已完成草稿，但需要验收'
};
const snapshot = (items = [item]) => ({
  items,
  preferences: { completion: 'human', recovery: 'automatic', revision: 3 }
});

it('shows exact server choices and prevents a double submission while the response is pending', async () => {
  mocks.get.mockResolvedValue(snapshot());
  let resolve!: () => void;
  mocks.command.mockReturnValue(
    new Promise<void>((done) => {
      resolve = done;
    })
  );
  render(<HumanDecisionPanel sessionId="session" />);
  const button = await screen.findByRole('button', { name: '确认完成' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mocks.command).toHaveBeenCalledTimes(1);
  expect(mocks.command).toHaveBeenCalledWith(
    '/api/v1/sessions/session/human-decisions/server-decision/answer',
    { digest: item.digest, choice: 'complete' }
  );
  mocks.get.mockResolvedValue(snapshot([{ ...item, status: 'answered', choice: 'complete' }]));
  resolve();
  await screen.findByText(/你的选择已保存/);
  expect(screen.queryByRole('button', { name: '确认完成' })).toBeNull();
});

it('keeps refusal visible and lets the user retry without removing the pending card', async () => {
  mocks.get.mockResolvedValue(snapshot());
  mocks.command.mockRejectedValue(new Error('权限已变更'));
  render(<HumanDecisionPanel sessionId="session" />);
  fireEvent.click(await screen.findByRole('button', { name: '继续检查和执行' }));
  expect((await screen.findByRole('alert')).textContent).toContain('权限已变更');
  expect((screen.getByRole('button', { name: '确认完成' }) as HTMLButtonElement).disabled).toBe(
    false
  );
  expect(screen.queryByText('决策方式')).toBeNull();
});

it('does not repeat settled decisions in a separate conversation footer', async () => {
  mocks.get.mockResolvedValue(
    snapshot([
      { ...item, status: 'consumed', choice: 'complete', answeredAt: '2026-10-18T01:00:00.000Z' }
    ])
  );
  render(<HumanDecisionPanel sessionId="session" />);
  await waitFor(() => expect(mocks.get).toHaveBeenCalled());
  expect(screen.queryByText(/完成判断 · 确认完成/)).toBeNull();
  expect(screen.queryByRole('region', { name: '任务决策' })).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('决策方式')).toBeNull();
});

it('hides unsupported endpoints', async () => {
  mocks.get.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
  const view = render(<HumanDecisionPanel sessionId="unsupported" />);
  await waitFor(() => expect(mocks.get).toHaveBeenCalled());
  expect(screen.queryByRole('region', { name: '任务决策' })).toBeNull();
  expect(screen.queryByText('决策方式')).toBeNull();
  view.unmount();
});

it('removes stale choices after session access is revoked', async () => {
  mocks.get.mockResolvedValue(snapshot());
  render(<HumanDecisionPanel sessionId="session" />);
  await screen.findByRole('button', { name: '确认完成' });
  mocks.get.mockRejectedValue(Object.assign(new Error('会话访问已撤销'), { status: 403 }));
  await screen.findByText('会话访问已撤销', {}, { timeout: 3000 });
  expect(screen.queryByRole('button', { name: '确认完成' })).toBeNull();
});

it('does not re-render when the 2s poll returns an unchanged snapshot', async () => {
  // The panel polls every 2s while a decision is pending. The endpoint builds
  // a fresh body per request, so accepting an equal payload would replace the
  // snapshot identity and re-render the whole panel on every idle tick.
  mocks.get.mockImplementation(async () => snapshot());
  let commits = 0;
  render(
    <Profiler
      id="human-decision-panel"
      onRender={() => {
        commits += 1;
      }}
    >
      <HumanDecisionPanel sessionId="session" />
    </Profiler>
  );
  await screen.findByRole('button', { name: '确认完成' });
  const settled = commits;
  await new Promise((resolve) => setTimeout(resolve, 4500));
  expect(commits).toBe(settled);
  // Control: a real change still reaches the panel; the guard only drops
  // payloads that are byte-for-byte equal.
  mocks.get.mockImplementation(async () => snapshot([{ ...item, status: 'answered' }]));
  expect(await screen.findByText(/你的选择已保存/, {}, { timeout: 4000 })).toBeTruthy();
});

it('does not append a global automatic-decision counter after the conversation', async () => {
  mocks.get.mockResolvedValue({
    ...snapshot([]),
    automatic: [
      {
        id: 'decision',
        point: 'agent.turn.complete',
        choice: 'complete',
        status: 'applied',
        requestedAt: '2026-10-19T00:00:00Z'
      }
    ]
  });
  render(<HumanDecisionPanel sessionId="session" />);
  await waitFor(() => expect(mocks.get).toHaveBeenCalled());
  expect(screen.queryByText('自动决策 · 1')).toBeNull();
  expect(screen.queryByRole('region', { name: '任务决策' })).toBeNull();
  expect(screen.queryByRole('button', { name: '确认完成' })).toBeNull();
});
