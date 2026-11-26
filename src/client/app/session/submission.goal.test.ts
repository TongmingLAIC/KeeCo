import { afterEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ draft: vi.fn(), status: vi.fn(), submit: vi.fn() }));
vi.mock('./sessionApi', () => ({
  createSessionDraft: api.draft,
  getSessionSubmissionStatus: api.status,
  submitSessionInput: api.submit
}));
import { ApiError } from '@keeco/shared/api';
import {
  pendingSessionSubmission,
  presentSessionSubmissionError,
  recoverSessionSubmission,
  retryPendingSessionSubmission,
  sendSessionInput
} from './submission';
afterEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
});
const accepted = {
  status: 'accepted',
  sessionId: 'session',
  inputId: 'input',
  inputSeq: 1,
  disposition: 'attached',
  commandReceiptId: 'receipt',
  eventCursor: 'cursor',
  goalId: 'goal'
};
const launch = {
  text: '/goal 完成登录页并通过自测',
  kind: 'advance' as const,
  sessionId: 'session',
  modelId: 'selected',
  plugins: [{ installationId: 'installed', controlVersion: 3, operations: ['read'] }],
  skills: [{ skillId: 'skill', revisionId: 'rev' }],
  attachmentVersionIds: ['version'],
  executionOptions: { taskMode: 'execute' as const, approvalMode: 'always_ask' as const }
};
const refused = (status: number, code: string) => new ApiError(status, code, { error: { code } });
function setup() {
  api.draft.mockResolvedValue({ submissionToken: 'goal-server-issued-token', draftId: 'draft' });
  api.submit.mockResolvedValue(accepted);
  api.status.mockResolvedValue({ status: 'accepted', sessionId: 'session', inputId: 'input' });
}
function persist(key: string, attempt: Record<string, unknown>) {
  sessionStorage.setItem(
    `keeco.session.submission.${key}`,
    JSON.stringify({ token: 'stored-server-issued-token', ...attempt })
  );
}

it('sends the objective in one request and leaves the goal launch to the server', async () => {
  setup();
  expect(await sendSessionInput('goal-launch', launch)).toEqual(accepted);
  expect(api.draft).toHaveBeenCalledTimes(1);
  expect(api.draft).toHaveBeenCalledWith({ sessionId: 'session' });
  expect(api.submit.mock.calls[0][0]).toEqual({
    ...launch,
    submissionToken: 'goal-server-issued-token'
  });
  expect(pendingSessionSubmission('goal-launch')).toBeNull();
});

it('keeps the credential when the objective is saved but the goal does not start', async () => {
  setup();
  api.submit.mockRejectedValueOnce(refused(409, 'goal_launch_failed'));
  const error = await sendSessionInput('goal-launch-retry', launch).catch((reason) => reason);
  expect(presentSessionSubmissionError(error)).toBe('任务内容已保存，但目标没有启动。');
  expect(pendingSessionSubmission('goal-launch-retry')).toEqual({
    text: '完成登录页并通过自测',
    goalLaunch: true,
    goalLaunchFailed: true
  });
  expect(await recoverSessionSubmission('goal-launch-retry')).toMatchObject({ status: 'accepted' });
  await expect(retryPendingSessionSubmission('goal-launch-retry')).resolves.toEqual(accepted);
  expect(api.draft).toHaveBeenCalledTimes(1);
  expect(api.submit.mock.calls[1][0]).toEqual(api.submit.mock.calls[0][0]);
  expect(pendingSessionSubmission('goal-launch-retry')).toBeNull();
});

it('recognizes a saved goal launch after a reload', () => {
  persist('reload-failed', {
    body: JSON.stringify(launch),
    goalLaunchFailed: true
  });
  expect(pendingSessionSubmission('reload-failed')).toEqual({
    text: '完成登录页并通过自测',
    goalLaunch: true,
    goalLaunchFailed: true
  });
  persist('reload-unknown', { body: JSON.stringify(launch), unknownOutcome: true });
  expect(pendingSessionSubmission('reload-unknown')).toEqual({
    text: '完成登录页并通过自测',
    goalLaunch: true
  });
  persist('reload-ignored', { body: JSON.stringify(launch), goalLaunchFailed: 'yes' });
  expect(pendingSessionSubmission('reload-ignored')).toEqual({
    text: '完成登录页并通过自测',
    goalLaunch: true
  });
});

it('moves past a failed launch when the person sends something else', async () => {
  setup();
  api.submit.mockRejectedValueOnce(refused(409, 'goal_launch_failed'));
  await expect(sendSessionInput('goal-launch-moved-on', launch)).rejects.toThrow();
  api.draft.mockResolvedValueOnce({ submissionToken: 'next-server-issued-token' });
  await expect(
    sendSessionInput('goal-launch-moved-on', {
      ...launch,
      text: '先说明登录页的现有实现'
    })
  ).resolves.toEqual(accepted);
  expect(api.draft).toHaveBeenCalledTimes(2);
  expect(api.submit.mock.calls[1][0]).toMatchObject({
    text: '先说明登录页的现有实现',
    submissionToken: 'next-server-issued-token'
  });
});

it('forgets the credential when the objective itself was not stored', async () => {
  setup();
  api.submit.mockRejectedValueOnce(refused(409, 'goal_launch_failed'));
  api.status.mockResolvedValue({ status: 'not_found' });
  await expect(sendSessionInput('goal-launch-absent', launch)).rejects.toThrow();
  expect(pendingSessionSubmission('goal-launch-absent')).toBeNull();
  await expect(sendSessionInput('goal-launch-absent', launch)).resolves.toEqual(accepted);
  expect(api.draft).toHaveBeenCalledTimes(2);
});

it('treats a refused launch as definitive so the corrected draft gets a new credential', async () => {
  setup();
  const error = refused(422, 'goal_launch_refused');
  api.submit.mockRejectedValueOnce(error);
  await expect(sendSessionInput('goal-launch-refused', launch)).rejects.toBe(error);
  expect(api.status).not.toHaveBeenCalled();
  expect(pendingSessionSubmission('goal-launch-refused')).toBeNull();
  await expect(sendSessionInput('goal-launch-refused', launch)).resolves.toEqual(accepted);
  expect(api.draft).toHaveBeenCalledTimes(2);
});

it.each([
  ['/goal pause', '/goal pause'],
  ['/goal', '/goal'],
  ['整理资料', '整理资料'],
  ['/plan 梳理登录流程', '/plan 梳理登录流程']
])('does not report %s as a goal launch', (text, expected) => {
  persist(`not-a-launch:${expected}`, { body: JSON.stringify({ ...launch, text }) });
  expect(pendingSessionSubmission(`not-a-launch:${expected}`)).toEqual({ text: expected });
});

it('explains goal and command refusals with fixed copy', () => {
  expect(presentSessionSubmissionError(refused(409, 'goal_launch_failed'))).toBe(
    '任务内容已保存，但目标没有启动。'
  );
  expect(presentSessionSubmissionError(refused(422, 'goal_launch_refused'))).toBe(
    '目标没有启动：会话暂停时不能设置目标；分身会话请改用带预算的目标。'
  );
  expect(
    presentSessionSubmissionError(refused(422, 'session_command_incompatible_selection'))
  ).toBe('目标请使用原生助手或智能体；文档修改选区和外部智能体请先单独发送。任务内容已保留。');
  expect(presentSessionSubmissionError(refused(422, 'session_command_argument_required'))).toBe(
    '请在命令后写下要处理的内容，例如“/plan 梳理登录流程”。'
  );
  expect(presentSessionSubmissionError(refused(422, 'session_command_client_required'))).toBe(
    '此命令需要在输入框中发送才能执行。'
  );
});
