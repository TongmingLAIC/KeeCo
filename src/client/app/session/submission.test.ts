/** Written for US14; not executed during development. */
import { describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ draft: vi.fn(), status: vi.fn(), submit: vi.fn() }));
vi.mock('./sessionApi', () => ({
  createSessionDraft: api.draft,
  getSessionSubmissionStatus: api.status,
  submitSessionInput: api.submit
}));
vi.mock('@keeco/shared/api', () => ({
  ApiError: class extends Error {
    status = 0;
  }
}));
import { ApiError } from '@keeco/shared/api';
import {
  acknowledgeRecoveredSubmission,
  pendingSessionSubmission,
  recoverSessionSubmission,
  sendSessionInput,
  retryPendingSessionSubmission,
  presentSessionSubmissionError
} from './submission';

it('presents rejected submissions without raw API codes or resource identities', () => {
  const error = Object.assign(new ApiError(403, 'model_not_authorized: internal-model-id'), {
    status: 403,
    body: { error: { code: 'model_not_authorized' } }
  });
  expect(presentSessionSubmissionError(error)).toBe(
    '当前模型无法用于这次请求，请检查模型权限或智能体的已发布配置后重试。'
  );
  expect(presentSessionSubmissionError(new ApiError(500, 'unknown_failure: private-id'))).toBe(
    '发送失败，请稍后重试。'
  );
  expect(
    presentSessionSubmissionError(
      Object.assign(new ApiError(422, 'steer_not_supported'), {
        status: 422,
        body: { error: { code: 'steer_not_supported' } }
      })
    )
  ).toBe('当前执行流程无法在运行中接收补充。请改为下一轮发送，输入内容已保留。');
});

it.each([
  'model_not_authorized',
  'model_parameters_invalid',
  'model_parameter_profile_drift',
  'plugin_operation_revoked',
  'skill_selection_ambiguous',
  'skill_selection_unavailable'
])('presents the wrapped preflight refusal %s the same as its direct code', (code) => {
  const direct = Object.assign(new ApiError(422, code), {
    status: 422,
    body: { error: { code } }
  });
  const wrapped = Object.assign(new ApiError(422, code), {
    status: 422,
    body: { error: { code: 'model_admission_refused', message: code } }
  });
  expect(presentSessionSubmissionError(wrapped)).toBe(presentSessionSubmissionError(direct));
  expect(presentSessionSubmissionError(wrapped)).not.toBe('发送失败，请稍后重试。');
});

it.each([
  ['external_agent_authorization_required', '执行授权未生效或已变更'],
  ['external_agent_login_required', '需要登录'],
  ['native_project_directory_required', '单独授权访问本地文件夹'],
  ['native_session_resume_unavailable', '无法继续这段原生会话'],
  ['当前外部执行器尚未验证问答或计划模式约束，请使用原生会话或选择执行。', '任务模式改为“执行”']
])('explains external refusal %s without discarding the draft', (code, message) => {
  for (const detail of [{ code }, { code: 'model_admission_refused', message: code }]) {
    const error = Object.assign(new ApiError(422, 'internal diagnostic'), {
      status: 422,
      body: { error: detail }
    });
    expect(presentSessionSubmissionError(error)).toContain(message);
    expect(presentSessionSubmissionError(error)).toContain('任务内容已保留');
    expect(presentSessionSubmissionError(error)).not.toContain('internal diagnostic');
  }
});

it('does not expose an unknown preflight diagnostic', () => {
  const error = Object.assign(new ApiError(422, 'private diagnostic'), {
    status: 422,
    body: { error: { code: 'model_admission_refused', message: 'private diagnostic' } }
  });
  expect(presentSessionSubmissionError(error)).toBe('发送失败，请稍后重试。');
});

it.each(['model_parameters_invalid', 'model_parameter_profile_drift'])(
  'explains %s while preserving the draft',
  (code) => {
    const error = Object.assign(new ApiError(422, code), {
      status: 422,
      body: { error: { code } }
    });
    expect(presentSessionSubmissionError(error)).toBe(
      '当前模型不支持这些执行参数，请检查模型设置后重试。输入内容已保留。'
    );
  }
);

describe('shared desktop / Session admission', () => {
  it('reuses the server token when the accept response is lost', async () => {
    api.draft.mockResolvedValue({ submissionToken: 'server-token-retry' });
    api.submit
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce({ sessionId: 's', inputId: 'i' });
    const body = {
      kind: 'advance' as const,
      text: '整理资料',
      attachmentVersionIds: ['upload-1'],
      plugins: []
    };
    await expect(sendSessionInput('retry-user:new', body)).rejects.toThrow('connection lost');
    const first = api.submit.mock.calls.at(-1)![0];
    await sendSessionInput('retry-user:new', body);
    expect(api.submit.mock.calls.at(-1)![0]).toEqual(first);
  });

  it('does not create another send when an edited draft still has an unknown outcome', async () => {
    api.draft.mockResolvedValue({ submissionToken: 'server-token-unknown' });
    api.submit.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      sendSessionInput('unknown-user:new', { kind: 'advance', text: '原内容' })
    ).rejects.toThrow();
    api.status.mockResolvedValueOnce({ status: 'pending' });
    const calls = api.submit.mock.calls.length;
    await expect(
      sendSessionInput('unknown-user:new', { kind: 'advance', text: '修改后' })
    ).rejects.toThrow('待确认');
    expect(api.submit.mock.calls.length).toBe(calls);
  });

  it('resolves a bridge failure from the durable receipt without submitting twice', async () => {
    api.draft.mockResolvedValueOnce({ submissionToken: 'server-token-mobile-receipt' });
    api.submit.mockRejectedValueOnce(new ApiError(503, '手机服务未返回回执'));
    api.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'durable-session' });
    const count = api.submit.mock.calls.length;
    await expect(
      sendSessionInput('receipt-user:new', { kind: 'advance', text: '核对回执' })
    ).rejects.toMatchObject({ sessionId: 'durable-session' });
    expect(api.submit.mock.calls.length).toBe(count + 1);
    acknowledgeRecoveredSubmission('receipt-user:new', 'durable-session');
  });

  it('clears a pre-dispatch mobile refusal only when no earlier send is in doubt', async () => {
    const key = 'mobile-not-ready:new';
    const input = { kind: 'advance' as const, text: '原请求' };
    const unavailable = Object.assign(new ApiError(503, 'not ready'), {
      status: 503,
      body: { error: { code: 'mobile_native_runtime_not_ready' } }
    });
    api.draft.mockResolvedValue({ submissionToken: 'server-token-mobile-not-ready' });
    api.submit.mockRejectedValueOnce(unavailable);
    await expect(sendSessionInput(key, input)).rejects.toBe(unavailable);
    expect(pendingSessionSubmission(key)).toBeNull();

    api.submit.mockRejectedValueOnce(new Error('lost response')).mockRejectedValueOnce(unavailable);
    await expect(sendSessionInput(key, input)).rejects.toThrow('lost response');
    api.status.mockResolvedValueOnce({ status: 'pending' });
    await expect(retryPendingSessionSubmission(key)).rejects.toBe(unavailable);
    expect(pendingSessionSubmission(key)).toEqual({ text: input.text });
  });

  it('does not restore a retry already completed while a receipt check was pending', async () => {
    const key = 'late-receipt:new';
    api.draft.mockResolvedValueOnce({ submissionToken: 'server-token-late-receipt' });
    api.submit.mockRejectedValueOnce(new Error('offline'));
    await expect(sendSessionInput(key, { kind: 'advance', text: '原请求' })).rejects.toThrow();
    let confirm!: () => void;
    api.status.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = () => resolve({ status: 'accepted', sessionId: 'received' });
      })
    );
    const check = recoverSessionSubmission(key);
    api.submit.mockResolvedValueOnce({ sessionId: 'received', inputId: 'i' });
    await retryPendingSessionSubmission(key);
    confirm();
    expect(await check).toBeNull();
    expect(pendingSessionSubmission(key)).toBeNull();
  });

  it('serializes double clicks before requesting a second draft', async () => {
    let release!: (value: { submissionToken: string }) => void;
    api.draft.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    api.submit.mockResolvedValueOnce({ sessionId: 'once', inputId: 'i' });
    const body = { kind: 'advance' as const, text: '只发送一次' };
    const first = sendSessionInput('click-user:new', body);
    await expect(sendSessionInput('click-user:new', body)).rejects.toThrow('仍在进行');
    release({ submissionToken: 'server-token-click' });
    await first;
  });
  it('offers the accepted Session when an edited retry follows a lost acknowledgement', async () => {
    api.draft.mockResolvedValue({ submissionToken: 'server-token-recovered' });
    api.submit.mockRejectedValueOnce(new Error('lost response'));
    await expect(
      sendSessionInput('recovered-user:new', { kind: 'advance', text: '原内容' })
    ).rejects.toThrow();
    const before = api.submit.mock.calls.length;
    api.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'confirmed-session' });
    await expect(
      sendSessionInput('recovered-user:new', { kind: 'advance', text: '新草稿' })
    ).rejects.toMatchObject({ sessionId: 'confirmed-session' });
    expect(api.submit.mock.calls.length).toBe(before);
    acknowledgeRecoveredSubmission('recovered-user:new', 'confirmed-session');
    api.submit.mockResolvedValueOnce({ sessionId: 'next-session', inputId: 'next-input' });
    await expect(
      sendSessionInput('recovered-user:new', { kind: 'advance', text: '新草稿' })
    ).resolves.toMatchObject({ sessionId: 'next-session' });
  });

  it('allows correcting a definitive preflight refusal without trapping the draft', async () => {
    api.draft.mockResolvedValue({ submissionToken: 'server-token-refused' });
    const error = Object.assign(new ApiError(422, '模型不可用'), { status: 422 });
    api.submit.mockRejectedValueOnce(error);
    await expect(
      sendSessionInput('refused-user:new', { kind: 'advance', text: '重试内容' })
    ).rejects.toBe(error);
    api.draft.mockResolvedValueOnce({ submissionToken: 'server-token-corrected' });
    api.submit.mockResolvedValueOnce({ sessionId: 'corrected', inputId: 'i' });
    await sendSessionInput('refused-user:new', { kind: 'advance', text: '修改后内容' });
    expect(api.submit.mock.calls.at(-1)![0].submissionToken).toBe('server-token-corrected');
  });

  it('forgets a confirmed receipt after a page reload', async () => {
    const key = 'reload-confirmed-receipt';
    const storageKey = 'keeco.session.submission.' + key;
    sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        token: 'server-token-confirmed-reload',
        body: JSON.stringify({ kind: 'advance', text: '继续原任务' }),
        recoveredSessionId: 'confirmed-after-reload'
      })
    );
    vi.resetModules();
    const fresh = await import('./submission');
    fresh.acknowledgeRecoveredSubmission(key, 'confirmed-after-reload');
    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });
});

it.each([true, false])(
  'retries pre-migration unsent input only when its Application selection is empty (%s)',
  async (empty) => {
    const key = 'recover-retired-' + empty;
    const token = 'server-issued-retired-token';
    sessionStorage.setItem(
      'keeco.session.submission.' + key,
      JSON.stringify({
        token,
        body: JSON.stringify({
          kind: 'advance',
          text: '原稿',
          applications: empty ? [] : [{ installationId: 'retired' }]
        })
      })
    );
    api.status.mockResolvedValueOnce({ status: 'not_found' });
    const calls = api.submit.mock.calls.length;
    if (empty) {
      api.submit.mockResolvedValueOnce({ sessionId: 'session', inputId: 'input' });
      await retryPendingSessionSubmission(key);
      expect(api.submit.mock.calls.at(-1)![0]).toMatchObject({
        submissionToken: token,
        plugins: [],
        text: '原稿'
      });
      expect(api.submit.mock.calls.at(-1)![0]).not.toHaveProperty('applications');
    } else {
      await expect(retryPendingSessionSubmission(key)).rejects.toThrow('重新选择插件');
      expect(api.submit.mock.calls.length).toBe(calls);
    }
  }
);
