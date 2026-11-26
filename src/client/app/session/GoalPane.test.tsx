import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GoalPane from './GoalPane';
import type { SessionGoalAttention } from '@keeco/contracts';
import type { SessionGoalView } from './types';
const api = vi.hoisted(() => ({
  listSessionGoals: vi.fn(),
  createSessionDraft: vi.fn(),
  createSessionGoal: vi.fn(),
  controlSessionGoal: vi.fn()
}));
vi.mock('./sessionApi', () => api);
vi.mock('../settings/CompanionGoalCloud', () => ({ CompanionGoalCloud: () => null }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
const goal: SessionGoalView = {
  id: 'goal',
  sessionId: 'session',
  revision: 3,
  objective: '完成项目测试',
  status: 'active',
  nextWake: null,
  quota: { maxWakes: 5, maxElapsedMs: 60_000, maxTokens: 100 },
  authorization: { principalId: 'owner' },
  tokenUsage: { status: 'available', charged: 40, reserved: 60, remaining: 0 }
};
const props = { sessionId: 'session', role: 'owner', revision: 1, paused: false };
beforeEach(() => {
  api.listSessionGoals.mockResolvedValue({ goals: [] });
  api.createSessionDraft.mockResolvedValue({
    submissionToken: 'server-issued-creation-token',
    draftId: 'server-id'
  });
  api.createSessionGoal.mockResolvedValue({ goal });
  api.controlSessionGoal.mockResolvedValue({ goal });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.sessionStorage.clear();
});
it('keeps charges and pending holds distinct and never renders a failed read as zero', async () => {
  api.listSessionGoals.mockResolvedValueOnce({ goals: [goal] });
  render(<GoalPane {...props} />);
  const budget = await screen.findByLabelText('模型 Token 额度');
  expect(within(budget).getByText('40')).toBeTruthy();
  expect(within(budget).getByText('60')).toBeTruthy();
  expect(within(budget).getByText(/不能当作实际消耗/)).toBeTruthy();
  api.listSessionGoals.mockResolvedValue({
    goals: [{ ...goal, tokenUsage: { status: 'unavailable' } }]
  });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('用量暂不可用，请刷新重试。');
  expect(screen.queryByText('已计入')).toBeNull();
});
it('creates a natural goal from the objective alone, without limits or an interval', async () => {
  render(<GoalPane {...props} />);
  await screen.findByText(/还没有目标/);
  fireEvent.change(screen.getByLabelText('目标内容'), {
    target: { value: '完成登录页并通过自测' }
  });
  expect(screen.queryByLabelText('最多续行次数')).toBeNull();
  expect(screen.queryByLabelText('续行有效时长（分钟，含暂停）')).toBeNull();
  expect(screen.queryByLabelText('间隔（分钟）')).toBeNull();
  expect(screen.queryByLabelText('模型 Token 上限（可选）')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
  await waitFor(() => expect(api.createSessionGoal).toHaveBeenCalledTimes(1));
  expect(api.createSessionGoal.mock.calls[0][0]).toBe('session');
  const body = api.createSessionGoal.mock.calls[0][1];
  expect(body).toMatchObject({
    draftId: 'server-id',
    creationToken: 'server-issued-creation-token',
    objective: '完成登录页并通过自测'
  });
  expect(body).not.toHaveProperty('quota');
  expect(body).not.toHaveProperty('continuationPolicy');
});
it('keeps budget fields only for a session that runs goals with an explicit budget', async () => {
  render(<GoalPane {...props} budgeted />);
  screen.getByRole('region', { name: '目标续行' });
  await screen.findByText(/还没有持续目标/);
  expect(screen.getByRole('heading', { name: '持续目标' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('目标内容'), { target: { value: '检查项目' } });
  fireEvent.change(screen.getByLabelText('目标内容'), { target: { value: '检查项目' } });
  fireEvent.change(screen.getByLabelText('模型 Token 上限（可选）'), {
    target: { value: '200000' }
  });
  fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
  await waitFor(() => expect(api.createSessionGoal).toHaveBeenCalledTimes(1));
  expect(api.createSessionGoal.mock.calls[0][1]).toMatchObject({
    draftId: 'server-id',
    creationToken: 'server-issued-creation-token',
    objective: '检查项目',
    quota: { maxWakes: 3, maxElapsedMs: 3_600_000, maxTokens: 200000 }
  });
});
it('titles the natural form as a plain goal', async () => {
  render(<GoalPane {...props} />);
  screen.getByRole('region', { name: '目标' });
  expect(screen.getByRole('heading', { name: '目标' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '持续目标' })).toBeNull();
});

it('uses bounded companion defaults, preserves the draft on refresh and keeps stop available while disabled', async () => {
  const view = render(<GoalPane {...props} companion />);
  await screen.findByText(/还没有持续目标/);
  fireEvent.change(screen.getByLabelText('目标内容'), { target: { value: '持续检查项目' } });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await waitFor(() => expect(api.listSessionGoals).toHaveBeenCalledTimes(2));
  expect((screen.getByLabelText('目标内容') as HTMLTextAreaElement).value).toBe('持续检查项目');
  fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
  await waitFor(() => expect(api.createSessionGoal).toHaveBeenCalledTimes(1));
  expect(api.createSessionGoal.mock.calls[0][1]).toMatchObject({
    quota: { maxWakes: 3, maxElapsedMs: 3600000 },
    continuationPolicy: { intervalMs: 600000, maxWakes: 3 }
  });
  expect(api.createSessionGoal.mock.calls[0][1].quota.maxTokens).toBeUndefined();
  api.listSessionGoals.mockResolvedValue({ goals: [goal] });
  view.rerender(<GoalPane {...props} companion paused revision={2} />);
  await screen.findByText(goal.objective);
  expect(screen.getByRole('button', { name: '开启目标' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '停止目标' }));
  await waitFor(() =>
    expect(api.controlSessionGoal).toHaveBeenCalledWith('session', 'goal', {
      expectedRevision: 3,
      status: 'stopped'
    })
  );
});
it('restores a pending natural goal after a lost response and retries the same content', async () => {
  api.createSessionGoal.mockRejectedValueOnce(Error('网络断开'));
  const view = render(<GoalPane {...props} />);
  fireEvent.change(screen.getByLabelText('目标内容'), {
    target: { value: '完成登录页并通过自测' }
  });
  fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
  await screen.findByText('网络断开');
  const original = api.createSessionGoal.mock.calls[0][1];
  view.unmount();
  render(<GoalPane {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  expect((screen.getByLabelText('目标内容') as HTMLTextAreaElement).value).toBe(
    '完成登录页并通过自测'
  );
  await waitFor(() => expect(api.createSessionGoal).toHaveBeenCalledTimes(2));
  expect(api.createSessionGoal.mock.calls[1][1]).toEqual(original);
  expect((screen.getByLabelText('目标内容') as HTMLTextAreaElement).value).toBe('');
  expect(api.createSessionDraft).toHaveBeenCalledTimes(1);
});
it('restores the exact pending cap after a lost response and retries without another credential', async () => {
  api.createSessionGoal.mockRejectedValueOnce(Error('网络断开'));
  const view = render(<GoalPane {...props} budgeted />);
  fireEvent.change(screen.getByLabelText('目标内容'), { target: { value: '持久任务' } });
  fireEvent.change(screen.getByLabelText('模型 Token 上限（可选）'), {
    target: { value: '320000' }
  });
  fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
  await screen.findByText('网络断开');
  const original = api.createSessionGoal.mock.calls[0][1];
  view.unmount();
  render(<GoalPane {...props} budgeted />);
  await screen.findByRole('button', { name: '重试原配置' });
  expect((screen.getByLabelText('模型 Token 上限（可选）') as HTMLInputElement).value).toBe(
    '320000'
  );
  fireEvent.click(screen.getByRole('button', { name: '重试原配置' }));
  await waitFor(() => expect(api.createSessionGoal).toHaveBeenCalledTimes(2));
  expect(api.createSessionGoal.mock.calls[1][1]).toEqual(original);
  expect(api.createSessionDraft).toHaveBeenCalledTimes(1);
});
it('controls the revision shown and does not offer resume after exhaustion', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [goal] });
  const view = render(<GoalPane {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: '暂停' }));
  await waitFor(() =>
    expect(api.controlSessionGoal).toHaveBeenCalledWith('session', 'goal', {
      expectedRevision: 3,
      status: 'paused'
    })
  );
  api.listSessionGoals.mockResolvedValue({ goals: [{ ...goal, status: 'budget_exhausted' }] });
  view.rerender(<GoalPane {...props} revision={2} />);
  await screen.findByText('已达到预算限制');
  expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  expect(screen.getByText(/目标尚未完成/)).toBeTruthy();
});
it('does not reveal the old session or apply an old response after switching sessions', async () => {
  let resolveOld!: (value: unknown) => void;
  api.listSessionGoals.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      })
  );
  const view = render(<GoalPane {...props} />);
  fireEvent.change(screen.getByLabelText('目标内容'), { target: { value: '旧草稿' } });
  view.rerender(<GoalPane {...props} sessionId="new-session" />);
  await screen.findByText(/还没有目标/);
  await act(async () => resolveOld({ goals: [goal] }));
  expect(screen.queryByText(goal.objective)).toBeNull();
  expect((screen.getByLabelText('目标内容') as HTMLInputElement).value).toBe('');
});
it('keeps viewing available while withholding writes from readers', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [goal] });
  render(<GoalPane {...props} role="viewer" />);
  await screen.findByText(goal.objective);
  expect(screen.queryByRole('button', { name: '暂停' })).toBeNull();
  expect(screen.queryByRole('button', { name: '开启目标' })).toBeNull();
});

it('shows a durable refusal and retries the same goal with its current revision', async () => {
  const paused = {
    ...goal,
    status: 'paused' as const,
    attention: {
      kind: 'admission_refused' as const,
      reason: 'model_unavailable' as const,
      occurredAt: '2026-10-21T00:00:00Z'
    }
  };
  api.listSessionGoals
    .mockResolvedValueOnce({ goals: [paused] })
    .mockResolvedValue({ goals: [{ ...goal, revision: 4, attention: null }] });
  render(<GoalPane {...props} />);
  expect(await screen.findByText('等待处理')).toBeTruthy();
  expect(screen.getByText(/所选模型当前不可用或授权已变化/)).toBeTruthy();
  expect(api.controlSessionGoal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重试续行' }));
  await waitFor(() =>
    expect(api.controlSessionGoal).toHaveBeenCalledWith('session', 'goal', {
      expectedRevision: 3,
      status: 'active'
    })
  );
  await screen.findByText('运行中');
  expect(screen.queryByText(/所选模型当前不可用或授权已变化/)).toBeNull();
  expect(api.createSessionGoal).not.toHaveBeenCalled();
});
const naturalGoal = (
  status: SessionGoalView['status'],
  reason: SessionGoalAttention['reason'] | null
): SessionGoalView => ({
  id: 'natural',
  sessionId: 'session',
  revision: 2,
  objective: '完成登录页并通过自测',
  status,
  nextWake: null,
  quota: null,
  authorization: { principalId: 'owner' },
  ...(reason
    ? { attention: { kind: 'blocked' as const, reason, occurredAt: '2026-11-25T00:00:00Z' } }
    : {})
});
it('shows a natural goal without limits and continues it after its question was handled', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [naturalGoal('paused', 'awaiting_answer')] });
  render(<GoalPane {...props} />);
  expect(await screen.findByText('等待处理')).toBeTruthy();
  expect(
    screen.getByText('目标在等待你的回答。回答后会自动继续，也可以直接点“继续”。')
  ).toBeTruthy();
  expect(screen.queryByText('最多续行')).toBeNull();
  expect(screen.queryByText(/没有占用续行次数/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() =>
    expect(api.controlSessionGoal).toHaveBeenCalledWith('session', 'natural', {
      expectedRevision: 2,
      status: 'active'
    })
  );
});
it('explains a natural goal that stopped making progress', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [naturalGoal('paused', 'no_progress')] });
  render(<GoalPane {...props} />);
  expect(
    await screen.findByText('连续两轮没有取得进展，目标已暂停。补充信息或调整目标后再继续。')
  ).toBeTruthy();
  expect(screen.queryByLabelText('模型 Token 额度')).toBeNull();
});
it('explains a natural goal held for the review of its plan', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [naturalGoal('paused', 'plan_review')] });
  render(<GoalPane {...props} />);
  expect(
    await screen.findByText(
      '助手先为这个目标制定了方案。审阅并执行方案后，目标会自动继续；也可以直接点“继续”。'
    )
  ).toBeTruthy();
  expect(screen.queryByText('最多续行')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() =>
    expect(api.controlSessionGoal).toHaveBeenCalledWith('session', 'natural', {
      expectedRevision: 2,
      status: 'active'
    })
  );
});
it('shows a running natural goal as ongoing work with no next check', async () => {
  api.listSessionGoals.mockResolvedValue({ goals: [naturalGoal('active', null)] });
  render(<GoalPane {...props} />);
  expect(await screen.findByText('运行中')).toBeTruthy();
  expect(screen.queryByText(/下次检查/)).toBeNull();
  expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
});

it('distinguishes an agent completion report from human confirmation and exposes its criteria', async () => {
  const completion: NonNullable<SessionGoalView['completion']> = {
    kind: 'agent_reported',
    runId: 'run',
    inputId: 'input',
    finishCallId: 'finish',
    reportedAt: '2026-10-21T04:00:00.000Z',
    objectiveDigest: 'sha256:fixture',
    report: {
      objective: goal.objective,
      summary: '项目测试通过。',
      criteria: [
        { requirement: '复现原故障', purpose: 'observation', callIds: ['baseline'] },
        { requirement: '验证实际项目测试结果', callIds: ['check'] }
      ]
    },
    evidence: [
      {
        callId: 'baseline',
        tool: 'project.process.run',
        purpose: 'observation',
        resultDigest: 'sha256:baseline'
      },
      { callId: 'check', tool: 'project.process.run', resultDigest: 'sha256:fixture' }
    ]
  };
  api.listSessionGoals.mockResolvedValue({ goals: [{ ...goal, status: 'complete', completion }] });
  render(<GoalPane {...props} />);
  await screen.findByText('智能体报告完成');
  expect(screen.getByText('查看完成依据（2 项）')).toBeTruthy();
  fireEvent.click(screen.getByText('查看完成依据（2 项）'));
  expect(screen.getByText('验证实际项目测试结果')).toBeTruthy();
  expect(screen.getByText('观察记录：')).toBeTruthy();
  expect(screen.getByText('观察记录说明当时的结果，不代表修复验证通过。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  api.listSessionGoals.mockResolvedValue({
    goals: [
      {
        ...goal,
        status: 'complete',
        completion: {
          kind: 'user_confirmed',
          confirmedBy: 'owner',
          reportedAt: completion.reportedAt
        }
      }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('用户已确认目标完成。');
  expect(screen.queryByText('智能体报告完成')).toBeNull();
});

it('only delegates the two calendar associations explicitly selected by the session owner', async () => {
  const http = await import('@keeco/shared/api');
  const read = vi.spyOn(http, 'apiGet');
  const ids = [
    '01a1bc6a-15dc-758e-a6ca-60c17cc3a321',
    '01a1bc6a-15dc-758e-a6ca-60c17cc3a322',
    '01a1bc6a-15dc-758e-a6ca-60c17cc3a323',
    '01a1bc6a-15dc-758e-a6ca-60c17cc3a324'
  ];
  read.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({
    todos: ['设计', '预算'].map((title, i) => ({
      id: ids[i],
      title,
      meetingAction: { sessionId: props.sessionId },
      details: { links: [{ kind: 'calendar', target: ids[i + 2], label: title + '评审' }] }
    }))
  });
  api.listSessionGoals.mockResolvedValue({ goals: [], calendarWatchAvailable: true });
  try {
    render(<GoalPane {...props} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '跟进会议待办的日程冲突' }));
    fireEvent.click(await screen.findByRole('button', { name: /^重试$/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '设计 · 设计评审' }));
    expect(screen.getByRole('button', { name: '开启目标' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '预算 · 预算评审' }));
    fireEvent.click(screen.getByRole('button', { name: '开启目标' }));
    await waitFor(() =>
      expect(api.createSessionGoal).toHaveBeenCalledWith(
        props.sessionId,
        expect.objectContaining({
          calendarWatch: [
            { todoId: ids[0], eventId: ids[2] },
            { todoId: ids[1], eventId: ids[3] }
          ]
        })
      )
    );
  } finally {
    read.mockRestore();
  }
});

it('shows an admitted calendar change as waiting for its receipt until the original goal records it', async () => {
  const calendarGoal = {
    ...goal,
    nextWake: '2026-12-01T08:00:00Z',
    authorization: {
      ...goal.authorization,
      calendarDecision: { phase: 'admitted' }
    }
  };
  api.listSessionGoals.mockResolvedValue({ goals: [calendarGoal] });
  render(<GoalPane {...props} />);
  await screen.findByText('改期正在执行，等候执行回执。');
  expect(screen.queryByText(/下次检查/)).toBeNull();
  expect(screen.queryByText('所选日程已改期。')).toBeNull();
  api.listSessionGoals.mockResolvedValue({
    goals: [
      {
        ...calendarGoal,
        authorization: {
          ...calendarGoal.authorization,
          calendarDecision: { phase: 'applied' }
        }
      }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('所选日程已改期。');
});
