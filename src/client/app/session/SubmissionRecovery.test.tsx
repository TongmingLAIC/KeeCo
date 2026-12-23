/** Prepared for unified US14 verification. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '@keeco/shared/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  submit: vi.fn(),
  draft: vi.fn(),
  navigate: vi.fn()
}));
vi.mock('./sessionApi', () => ({
  getSessionSubmissionStatus: mocks.status,
  submitSessionInput: mocks.submit,
  createSessionDraft: mocks.draft
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
import SubmissionRecovery from './SubmissionRecovery';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.sessionStorage.clear();
  vi.resetAllMocks();
});
function persist(key: string, text: string, extra: Record<string, unknown> = {}) {
  window.sessionStorage.setItem(
    `keeco.session.submission.${key}`,
    JSON.stringify({
      token: 'server-issued-submission-token',
      ...extra,
      body: JSON.stringify({
        kind: 'advance',
        text,
        attachmentVersionIds: ['original-version'],
        executionOptions: {
          approvalMode: 'on_demand',
          thinkingEffort: 'standard',
          speedPreference: 'balanced',
          modelParameters: {}
        }
      })
    })
  );
}

describe('submission recovery after reload', () => {
  it('acknowledges a late receipt in the current session without reopening it', async () => {
    const key = 'user:session:current';
    persist(key, '原请求');
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'current' });
    const accepted = vi.fn();
    render(
      <SubmissionRecovery
        submissionKey={key}
        currentSessionId="current"
        busy={false}
        onAccepted={accepted}
      />
    );
    await waitFor(() => expect(accepted).toHaveBeenCalledWith('current', '原请求', false));
    expect(screen.queryByRole('status', { name: '发送恢复' })).toBeNull();
    expect(sessionStorage.getItem(`keeco.session.submission.${key}`)).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('keeps recovery beside the editable draft and rechecks the receipt on resume', async () => {
    persist('mobile-edit:new', '原请求');
    mocks.status.mockRejectedValueOnce(new Error('offline'));
    const view = (draftText: string) => (
      <SubmissionRecovery
        mobile
        submissionKey="mobile-edit:new"
        busy={false}
        draftText={draftText}
        onAccepted={vi.fn()}
      />
    );
    const { rerender } = render(view('原请求'));
    expect(await screen.findByText('暂未确认送达')).toBeTruthy();
    expect(screen.queryByText('原请求')).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    rerender(view('新草稿'));
    expect(screen.getByText('原请求')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试原消息' })).toBeTruthy();
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'received' });
    fireEvent.focus(window);
    expect(await screen.findByRole('button', { name: '打开会话' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试原消息' })).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('reads a delayed mobile receipt without sending again or waiting for app resume', async () => {
    vi.useFakeTimers();
    persist('late-mobile:new', '原请求');
    mocks.status
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'accepted', sessionId: 'received' });
    render(
      <SubmissionRecovery
        mobile
        submissionKey="late-mobile:new"
        busy={false}
        onAccepted={vi.fn()}
      />
    );
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole('button', { name: '打开会话' })).toBeTruthy();
    expect(mocks.status).toHaveBeenCalledTimes(2);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('recovers the original mobile receipt through temporary 503s and pending reads', async () => {
    vi.useFakeTimers();
    persist('mobile-transient:new', '原请求');
    mocks.status
      .mockRejectedValueOnce(new ApiError(503, 'unavailable'))
      .mockResolvedValueOnce({ status: 'pending' })
      .mockRejectedValueOnce(new ApiError(503, 'unavailable'))
      .mockResolvedValueOnce({ status: 'accepted', sessionId: 'received' });
    const confirmed = vi.fn();
    render(
      <SubmissionRecovery
        mobile
        submissionKey="mobile-transient:new"
        busy={false}
        onConfirmed={confirmed}
        onAccepted={vi.fn()}
      />
    );
    await act(() => vi.advanceTimersByTimeAsync(9999));
    expect(confirmed).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(confirmed).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: '打开会话' })).toBeTruthy();
    expect(mocks.status.mock.calls).toEqual(Array(4).fill(['server-issued-submission-token']));
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.draft).not.toHaveBeenCalled();
  });
  it.each([
    [503, 4],
    [403, 1]
  ])('bounds mobile receipt checks on status %i', async (status, reads) => {
    vi.useFakeTimers();
    const submissionKey = `mobile-error-${status}:new`;
    persist(submissionKey, '原请求');
    mocks.status.mockRejectedValue(new ApiError(status, 'unavailable'));
    render(
      <SubmissionRecovery mobile submissionKey={submissionKey} busy={false} onAccepted={vi.fn()} />
    );
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.status).toHaveBeenCalledTimes(reads);
    expect(screen.getByText('暂未确认送达')).toBeTruthy();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.draft).not.toHaveBeenCalled();
  });
  it('cancels a delayed mobile receipt check when the submission changes', async () => {
    vi.useFakeTimers();
    persist('mobile-abort:new', '原请求');
    mocks.status.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    const view = (key: string) => (
      <SubmissionRecovery mobile submissionKey={key} busy={false} onAccepted={vi.fn()} />
    );
    const { rerender } = render(view('mobile-abort:new'));
    await act(() => vi.advanceTimersByTimeAsync(500));
    rerender(view('another:new'));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(mocks.status).toHaveBeenCalledOnce();
    expect(screen.queryByText('暂未确认送达')).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('does not turn a confirmed delivery back into a retry on reload', () => {
    persist('received-mobile:new', '原请求', { recoveredSessionId: 'received' });
    render(
      <SubmissionRecovery
        mobile
        submissionKey="received-mobile:new"
        busy={false}
        onAccepted={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开会话' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/session/received');
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it.each([null, 'received'])(
    'recovers a lost mobile retry response from %s',
    async (currentSessionId) => {
      const key = currentSessionId ? 'mobile-retry:session:received' : 'mobile-retry:new';
      persist(key, '原请求');
      mocks.status
        .mockResolvedValueOnce({ status: 'pending' })
        .mockResolvedValueOnce({ status: 'accepted', sessionId: 'received' });
      mocks.submit.mockRejectedValueOnce(new ApiError(503, '暂时无法完成操作，请稍后重试。'));
      const accepted = vi.fn();
      render(
        <SubmissionRecovery
          mobile
          submissionKey={key}
          currentSessionId={currentSessionId}
          busy={false}
          onAccepted={accepted}
          draftText="原请求"
        />
      );
      fireEvent.click(await screen.findByRole('button', { name: '重试' }));
      if (currentSessionId) {
        await waitFor(() => expect(accepted).toHaveBeenCalledWith('received', '原请求', false));
        expect(screen.queryByRole('status', { name: '发送恢复' })).toBeNull();
        expect(mocks.navigate).not.toHaveBeenCalled();
      } else {
        fireEvent.click(await screen.findByRole('button', { name: '打开会话' }));
        expect(mocks.navigate).toHaveBeenCalledWith('/session/received');
      }
      expect(mocks.submit).toHaveBeenCalledTimes(1);
      expect(mocks.draft).not.toHaveBeenCalled();
    }
  );
  it('removes the retry action when a refused input is confirmed unaccepted', async () => {
    persist('mobile-refused:new', '原请求');
    mocks.status
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'not_accepted' });
    mocks.submit.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
    const refused = vi.fn();
    render(
      <SubmissionRecovery
        mobile
        submissionKey="mobile-refused:new"
        busy={false}
        onAccepted={vi.fn()}
        onRefused={refused}
        draftText="原请求"
      />
    );
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    await waitFor(() => expect(refused).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });
  it('keeps a send pending without offering the session while its status is unconfirmed', async () => {
    persist('pending-with-session:new', '继续之前的目标');
    mocks.status.mockResolvedValueOnce({ status: 'pending', sessionId: 'partially-created' });
    const confirmed = vi.fn();
    render(
      <SubmissionRecovery
        submissionKey="pending-with-session:new"
        busy={false}
        onConfirmed={confirmed}
        onAccepted={vi.fn()}
      />
    );
    await waitFor(() => expect(mocks.status).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: '打开会话' })).toBeNull();
    expect(confirmed).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('retries the launch of a saved objective with the original request', async () => {
    persist('goal-not-started:new', '/goal 完成登录页并通过自测', { goalLaunchFailed: true });
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'session-with-objective' });
    mocks.submit.mockResolvedValueOnce({ sessionId: 'recovered', inputId: 'input' });
    const accepted = vi.fn();
    const confirmed = vi.fn();
    render(
      <SubmissionRecovery
        submissionKey="goal-not-started:new"
        busy={false}
        onConfirmed={confirmed}
        onAccepted={accepted}
      />
    );
    expect(await screen.findByText('任务内容已保存，但目标没有启动。')).toBeTruthy();
    expect(screen.queryByText('有一条发送尚待确认，原内容和附件已保留。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试启动目标' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/session/recovered'));
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.submit.mock.calls[0][0]).toMatchObject({
      text: '/goal 完成登录页并通过自测',
      submissionToken: 'server-issued-submission-token'
    });
    expect(mocks.draft).not.toHaveBeenCalled();
    expect(confirmed).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledWith('recovered', '完成登录页并通过自测', true);
    expect(screen.queryByText('任务内容已保存，但目标没有启动。')).toBeNull();
  });

  it('opens the session of a saved objective without resubmitting it', async () => {
    persist('goal-saved:new', '/goal 完成登录页并通过自测', { goalLaunchFailed: true });
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'session-with-objective' });
    const accepted = vi.fn();
    render(
      <SubmissionRecovery submissionKey="goal-saved:new" busy={false} onAccepted={accepted} />
    );
    fireEvent.click(await screen.findByRole('button', { name: '打开会话' }));
    expect(accepted).toHaveBeenCalledWith('session-with-objective', '完成登录页并通过自测', true);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('still retries a goal launch whose response was lost after the session was confirmed', async () => {
    persist('goal-unknown:session:session-confirmed', '/goal 完成登录页并通过自测');
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'session-confirmed' });
    render(
      <SubmissionRecovery
        submissionKey="goal-unknown:session:session-confirmed"
        currentSessionId="session-confirmed"
        busy={false}
        onAccepted={vi.fn()}
      />
    );
    await screen.findByText('上一次内容已发送。');
    expect(screen.queryByRole('button', { name: '打开会话' })).toBeNull();
    expect(screen.getByRole('button', { name: '重试启动目标' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试原请求' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('status', { name: '发送恢复' })).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('only reads on mount and opens an accepted Session without another submit', async () => {
    persist('reload-accepted:new', '原内容');
    mocks.status.mockResolvedValueOnce({ status: 'accepted', sessionId: 'session-confirmed' });
    const accepted = vi.fn();
    render(
      <SubmissionRecovery submissionKey="reload-accepted:new" busy={false} onAccepted={accepted} />
    );
    await screen.findByRole('button', { name: '打开会话' });
    expect(mocks.submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '打开会话' }));
    expect(accepted).toHaveBeenCalledWith('session-confirmed', '原内容', false);
    expect(mocks.navigate).toHaveBeenCalledWith('/session/session-confirmed');
  });

  it('retries the persisted body once, including its original attachment versions', async () => {
    persist('reload-pending:new', '原请求');
    mocks.status.mockResolvedValueOnce({ status: 'pending' });
    let resolve!: (value: { sessionId: string; inputId: string }) => void;
    mocks.submit.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    render(
      <SubmissionRecovery submissionKey="reload-pending:new" busy={false} onAccepted={vi.fn()} />
    );
    const button = await screen.findByRole('button', { name: '重试原请求' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    expect(mocks.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '原请求',
        submissionToken: 'server-issued-submission-token',
        attachmentVersionIds: ['original-version']
      })
    );
    expect(mocks.draft).not.toHaveBeenCalled();
    resolve({ sessionId: 'recovered', inputId: 'input-confirmed' });
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/session/recovered'));
  });
});
