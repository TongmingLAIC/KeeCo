import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ConfigProvider } from 'antd';
import { HomeAttentionCard } from './HomeAttentionCard';
import type { HomeTodo } from './homeDashboardData';
const api = vi.hoisted(() => ({
  decide: vi.fn(),
  get: vi.fn(),
  answer: vi.fn(),
  command: vi.fn(),
  detail: vi.fn(),
  send: vi.fn(),
  connection: vi.fn()
}));
vi.mock('../session/sessionApi', () => ({
  decideRunApproval: api.decide,
  respondConnectionRequest: api.connection,
  answerSessionQuestions: api.answer,
  getSessionDetail: api.detail
}));
vi.mock('../session/submission', () => ({ sendSessionInput: api.send }));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get,
  apiCommand: api.command
}));
beforeEach(() => api.get.mockResolvedValue({ offer: null, offerDigest: '' }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const approval = {
  itemId: 'item',
  runId: 'run',
  callId: 'call',
  requestDigest: 'sha256:actual',
  action: '读取日历',
  category: 'read',
  reason: '仅本次调用',
  changes: [],
  more: 0
};
const base: HomeTodo = {
  sessionId: 'session',
  sessionTitle: '日程助手',
  itemId: 'item',
  title: '读取日历',
  kind: 'approval',
  approval
};
function setup(todo: HomeTodo) {
  const changed = vi.fn().mockResolvedValue(undefined);
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <MemoryRouter>
        <HomeAttentionCard todo={todo} onChanged={changed} />
      </MemoryRouter>
    </ConfigProvider>
  );
  return changed;
}
it('approves and rejects the exact request and preserves a retryable failed action', async () => {
  api.decide
    .mockRejectedValueOnce(new Error('授权未送达'))
    .mockResolvedValue({ outcome: 'accepted' });
  const changed = setup(base);
  fireEvent.click(await screen.findByRole('button', { name: '仅本次允许' }));
  await screen.findByText('授权未送达');
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '仅本次允许' }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(api.decide).toHaveBeenLastCalledWith('run', 'call', {
    requestDigest: 'sha256:actual',
    decision: 'approved'
  });
  const settled = screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement;
  await waitFor(() => expect(settled.disabled).toBe(true));
  const submissions = api.decide.mock.calls.length;
  fireEvent.click(settled);
  expect(api.decide).toHaveBeenCalledTimes(submissions);
  cleanup();
  setup({
    ...base,
    itemId: 'next-item',
    approval: {
      ...approval,
      itemId: 'next-item',
      callId: 'next-call',
      requestDigest: 'sha256:next'
    }
  });
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  await waitFor(() =>
    expect(api.decide).toHaveBeenLastCalledWith('run', 'next-call', {
      requestDigest: 'sha256:next',
      decision: 'rejected'
    })
  );
});
it('confirms and ignores a schedule through its existing approval, with its actual destination', async () => {
  api.decide.mockResolvedValue({ outcome: 'accepted' });
  const schedule: HomeTodo = {
    ...base,
    kind: 'approval',
    title: '产品评审',
    display: {
      title: '产品评审',
      label: '日程确认',
      icon: 'calendar',
      facts: [
        { label: '建议时间', from: '2026-10-30T14:00:00+08:00', to: '2026-10-30T15:00:00+08:00' },
        { label: '将写入', text: 'KeeCo 日程' }
      ]
    },
    sourceQuote: '下周一起评审'
  };
  setup(schedule);
  expect(screen.getByText(/将写入/).textContent).toContain('KeeCo 日程');
  fireEvent.click(await screen.findByRole('button', { name: '仅本次允许' }));
  await waitFor(() =>
    expect(api.decide).toHaveBeenCalledWith('run', 'call', {
      requestDigest: 'sha256:actual',
      decision: 'approved'
    })
  );
  const settled = screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement;
  await waitFor(() => expect(settled.disabled).toBe(true));
  const submissions = api.decide.mock.calls.length;
  fireEvent.click(settled);
  expect(api.decide).toHaveBeenCalledTimes(submissions);
  cleanup();
  setup({
    ...schedule,
    itemId: 'next-item',
    approval: {
      ...approval,
      itemId: 'next-item',
      callId: 'next-call',
      requestDigest: 'sha256:next'
    }
  });
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  await waitFor(() =>
    expect(api.decide).toHaveBeenLastCalledWith('run', 'next-call', {
      requestDigest: 'sha256:next',
      decision: 'rejected'
    })
  );
});
it('submits a real question identity through the shared answer form and keeps input after failure', async () => {
  api.answer.mockRejectedValueOnce(new Error('回答未送达')).mockResolvedValue({});
  const question = {
    itemId: 'question-item',
    sessionId: 'session',
    kind: 'question',
    throughCursor: '1',
    payload: { questionId: 'question', question: '发给谁？', status: 'open' }
  } as NonNullable<HomeTodo['question']>;
  setup({
    ...base,
    kind: 'question',
    approval: undefined,
    title: '发给谁？',
    question,
    sourceQuote: '这是系统主动问候触发，不是用户发言。'
  });
  expect(screen.queryByText(/这是系统主动问候触发/)).toBeNull();
  expect(screen.getByRole('link', { name: /来源/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '去回答' }));
  const input = await screen.findByRole('textbox', { name: '输入你的答案' });
  fireEvent.change(input, { target: { value: '产品团队' } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await screen.findByText('回答未送达');
  expect((input as HTMLTextAreaElement).value).toBe('产品团队');
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await waitFor(() =>
    expect(api.answer).toHaveBeenLastCalledWith('session', [
      { questionId: 'question', answer: '产品团队' }
    ])
  );
});
it('only retries a failure through an offered authoritative choice', async () => {
  api.command.mockResolvedValue({});
  const decision = {
    id: 'decision',
    runId: 'run',
    point: 'agent.failure.recover',
    digest: 'sha256:failure',
    candidates: ['retry'],
    status: 'pending',
    context: '连接超时'
  } as NonNullable<HomeTodo['decision']>;
  setup({ ...base, kind: 'failure', approval: undefined, decision, description: decision.context });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith(
      '/api/v1/sessions/session/human-decisions/decision/answer',
      { digest: 'sha256:failure', choice: 'retry' }
    )
  );
});

it('submits bounded task approval from the shared home approval card', async () => {
  api.get.mockResolvedValue({
    offerDigest: 'sha256:offer',
    offer: {
      title: '读取项目文件',
      scopeLabel: '当前项目目录',
      taskScope: { expiresAt: '2099-01-01T12:00:00.000Z' },
      capability: 'workspace.files.read',
      executorName: 'KeeCo'
    }
  });
  api.decide.mockResolvedValue({ outcome: 'accepted' });
  const changed = setup(base);
  const allow = await screen.findByRole('button', { name: '允许本任务' });
  expect(screen.getByRole('button', { name: '仅本次允许' })).toBeTruthy();
  fireEvent.click(screen.getByText('授权范围'));
  expect(screen.getByText(/当前项目目录/)).toBeTruthy();
  fireEvent.click(allow);
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(api.decide).toHaveBeenCalledWith('run', 'call', {
    requestDigest: 'sha256:actual',
    decision: 'task',
    offerDigest: 'sha256:offer'
  });
});
it('keeps stale approvals unresolved and refuses incomplete request content', async () => {
  api.decide.mockResolvedValue({ outcome: 'stale' });
  const changed = setup(base);
  fireEvent.click(await screen.findByRole('button', { name: '仅本次允许' }));
  await screen.findByText('授权请求已变化，请刷新后重新核对');
  expect(changed).not.toHaveBeenCalled();
  cleanup();
  setup({ ...base, approval: { ...approval, more: 1 } });
  api.decide.mockClear();
  fireEvent.click(await screen.findByRole('button', { name: '仅本次允许' }));
  await screen.findByText('完整请求无法读取，请刷新后重试');
  expect(api.decide).not.toHaveBeenCalled();
});

it('uses the shared connection card and retries the exact pending request without changing the session', async () => {
  const request: import('@keeco/contracts').ConnectionInteractionView = {
    id: 'connection-request',
    runId: 'original-run',
    callId: 'original-call',
    revision: 2,
    requestDigest: 'sha256:' + 'b'.repeat(64),
    status: 'pending',
    ready: false,
    selection: null,
    expiresAt: '2030-01-01T00:00:00Z',
    requirement: {
      providerId: 'github',
      providerTitle: 'GitHub',
      connectorId: 'github',
      operationId: 'read',
      operationTitle: '读取仓库',
      operationVersion: '2.0.0',
      requestedScopes: ['repo'],
      scopeTitles: { repo: '仓库读写' },
      reason: 'choose',
      candidates: [{ kind: 'local', connectionId: 'chosen', label: 'Personal account' }]
    }
  };
  api.connection
    .mockRejectedValueOnce(new Error('答复未送达'))
    .mockResolvedValue({ ok: true, interaction: { ...request, status: 'selected', revision: 3 } });
  const changed = setup({ ...base, kind: 'connection', approval: undefined, connection: request });
  fireEvent.click(await screen.findByRole('radio', { name: 'Personal account' }));
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  expect(await screen.findByText('答复未送达')).toBeTruthy();
  expect(changed).not.toHaveBeenCalled();
  expect(
    (screen.getByRole('radio', { name: 'Personal account' }) as HTMLInputElement).checked
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(api.connection).toHaveBeenLastCalledWith('original-run', 'connection-request', {
    requestDigest: request.requestDigest,
    expectedRevision: 2,
    response: { kind: 'selected', selection: { kind: 'local', connectionId: 'chosen' } }
  });
  expect(screen.getByRole('link', { name: /来源/ }).getAttribute('href')).toContain(
    '/session/session'
  );
});
