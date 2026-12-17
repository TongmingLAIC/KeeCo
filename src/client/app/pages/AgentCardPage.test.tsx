import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  clearSessionHint,
  getSessionFlag,
  markSessionAbsent,
  markSessionPresent,
  onAuthChallenge
} from '@keeco/shared/api/session';
import AgentCardPage from './AgentCardPage';

const { login, identity } = vi.hoisted(() => ({
  login: vi.fn(),
  identity: { status: 'authenticated', user: { id: 'recipient' } }
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => identity }));
vi.mock('@keeco/shared/auth/authChallengeContext', () => ({
  useAuthChallenge: () => ({ requestLogin: login })
}));
vi.mock(import('@keeco/shared/scan/agentCard'), async (original) => ({
  ...(await original()),
  loadAgentCard: async () => ({
    name: '资料助手',
    description: '整理资料',
    link: '/agent-cards/' + agent,
    origin: window.location.origin
  })
}));
const send = vi.fn();
const agent = '019f5aa0-1234-7000-8000-123456789abd';
function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/agent-cards/' + agent]}>
        <Routes>
          <Route path="/agent-cards/:agentId" element={<AgentCardPage />} />
          <Route path="/session/:sessionId" element={<p>已进入会话</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
beforeEach(() => {
  identity.status = 'authenticated';
  vi.stubGlobal('fetch', send.mockReset());
  login.mockReset();
  const stop = onAuthChallenge(login);
  return () => {
    stop();
    markSessionAbsent();
    clearSessionHint();
    vi.unstubAllGlobals();
  };
});
it('does not send on preview or login', async () => {
  identity.status = 'guest';
  mount();
  await screen.findByText('资料助手');
  fireEvent.click(screen.getByRole('button', { name: '登录 KeeCo 继续' }));
  expect(login).toHaveBeenCalledWith('manual');
  expect(send).not.toHaveBeenCalled();
});
it('keeps a denied turn retryable and navigates only to the server-returned Session', async () => {
  markSessionPresent();
  send
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockImplementationOnce(async (_, init) =>
      Response.json({
        id: JSON.parse(init.body).id,
        result: {
          task: { metadata: { 'keeco.sessionId': '019f5aa0-1234-7000-8000-123456789abc' } }
        }
      })
    );
  mount();
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: '请整理资料' } });
  fireEvent.click(screen.getByText('发送并打开会话'));
  await screen.findByText('当前账号没有调用权限，请联系发布者授权。');
  fireEvent.click(screen.getByText('发送并打开会话'));
  await screen.findByText('已进入会话');
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][1].body).toBe(send.mock.calls[1][1].body);
  expect(login).not.toHaveBeenCalled();
});

it.each([200, 401])(
  'checks a card rejection against the account session (/me %s)',
  async (status) => {
    markSessionPresent();
    send
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(Response.json({}, { status }));
    mount();
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: '请整理资料' } });
    fireEvent.click(screen.getByText('发送并打开会话'));
    await screen.findByText('未能打开会话，请重试。相同内容不会重复提交。');
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      '/a2a/' + agent + '/jsonrpc',
      '/api/center/v1/me'
    ]);
    expect(send.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'A2A-Version': '1.0' }
    });
    expect(getSessionFlag()).toBe(status === 200);
    if (status === 401) expect(login).toHaveBeenCalledExactlyOnceWith('expired');
    else expect(login).not.toHaveBeenCalled();
  }
);
