import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import IntentSuggestion from './IntentSuggestion';
const api = vi.hoisted(() => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
vi.mock('@keeco/shared/api', () => api);
afterEach(cleanup);
const suggestion = {
  id: 'suggestion',
  sourceSessionId: 'source',
  kind: 'new_session',
  summary: '继续学习',
  name: '',
  description: '',
  candidates: [{ kind: 'new_session', title: '学习计划', projectId: 'project', shared: false }],
  expiresAt: '2099-01-01T00:00:00Z',
  status: 'suggested'
};
beforeEach(() => {
  vi.clearAllMocks();
  api.apiGet.mockResolvedValue({ suggestion });
});
function Location() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname + location.search}|{JSON.stringify(location.state)}
    </output>
  );
}
function show() {
  return render(
    <MemoryRouter initialEntries={['/session/source']}>
      <IntentSuggestion suggestionId="suggestion" />
      <Location />
    </MemoryRouter>
  );
}
it('only clicks resolve and navigate; editing a project draft never sends it', async () => {
  api.apiCommand.mockResolvedValue({
    destination: { kind: 'session_draft', projectId: 'project', summary: '修改摘要' }
  });
  show();
  await screen.findByRole('textbox', { name: '带入的摘要' });
  expect(api.apiCommand).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toContain('/session/source');
  fireEvent.change(screen.getByRole('textbox', { name: '带入的摘要' }), {
    target: { value: '修改摘要' }
  });
  fireEvent.click(screen.getByRole('button', { name: '打开新对话 · 学习计划' }));
  await waitFor(() =>
    expect(api.apiCommand).toHaveBeenCalledWith('/api/v1/intent-suggestions/suggestion/resolve', {
      candidate: 0,
      summary: '修改摘要'
    })
  );
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toContain(
      '/session?project=project&compose=1'
    )
  );
  expect(screen.getByTestId('location').textContent).toContain('修改摘要');
  expect(api.apiCommand).toHaveBeenCalledTimes(1);
});
it('refreshing an already resolved suggestion does not navigate or create again', async () => {
  api.apiGet.mockResolvedValue({
    suggestion: {
      ...suggestion,
      status: 'resolved',
      selection: { candidate: 0, summary: '已选摘要' },
      destination: { kind: 'session_draft', projectId: 'project', summary: '已选摘要' }
    }
  });
  show();
  await screen.findByRole('button', { name: '打开 · 学习计划' });
  expect(api.apiCommand).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toContain('/session/source');
});
it('never sends the private summary to a shared destination', async () => {
  api.apiGet.mockResolvedValue({
    suggestion: {
      ...suggestion,
      kind: 'open_session',
      candidates: [{ kind: 'open_session', id: 'shared', title: '讨论', shared: true }]
    }
  });
  api.apiCommand.mockResolvedValue({ destination: { kind: 'session', id: 'shared', summary: '' } });
  show();
  fireEvent.click(await screen.findByRole('button', { name: '打开 · 讨论' }));
  await waitFor(() =>
    expect(api.apiCommand).toHaveBeenCalledWith(expect.any(String), { candidate: 0, summary: '' })
  );
  expect(screen.queryByRole('textbox', { name: '带入的摘要' })).toBeNull();
});
it('uncertain results keep the exact original selection for retry', async () => {
  api.apiCommand.mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce({
    destination: { kind: 'session_draft', summary: '继续学习', projectId: 'project' }
  });
  show();
  fireEvent.click(await screen.findByRole('button', { name: '打开新对话 · 学习计划' }));
  await screen.findByRole('alert');
  expect(
    (screen.getByRole('textbox', { name: '带入的摘要' }) as HTMLTextAreaElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '打开新对话 · 学习计划' }));
  await waitFor(() => expect(api.apiCommand).toHaveBeenCalledTimes(2));
  expect(api.apiCommand.mock.calls[0]).toEqual(api.apiCommand.mock.calls[1]);
});
it('expired suggestions cannot be clicked', async () => {
  api.apiGet.mockResolvedValue({
    suggestion: { ...suggestion, expiresAt: '2000-01-01T00:00:00Z' }
  });
  show();
  const button = await screen.findByRole('button', { name: '打开新对话 · 学习计划' });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(api.apiCommand).not.toHaveBeenCalled();
});
