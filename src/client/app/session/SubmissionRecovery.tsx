import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { ApiError } from '@keeco/shared/api';
import { waitForRetry } from '@keeco/shared/api/readRecovery';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Check, Clock3, RotateCw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useSessionSubmission, useRemoteSession, remoteSessionLink } from './SessionAccess';
import { AcceptedSessionSubmissionError } from './submission';

type Recovery = {
  text: string;
  goalLaunch?: true;
  goalLaunchFailed?: true;
  sessionId?: string;
  error?: string;
};

/** Only the retry gesture submits the saved body. */
export default function SubmissionRecovery({
  submissionKey,
  currentSessionId,
  busy,
  mobile = false,
  draftText,
  onAccepted,
  onConfirmed,
  onRefused,
  embedded = false
}: {
  embedded?: boolean;
  submissionKey: string | null;
  currentSessionId?: string | null;
  busy: boolean;
  mobile?: boolean;
  draftText?: string;
  onConfirmed?: () => void;
  onRefused?: (message: string) => void;
  onAccepted: (sessionId: string, originalText: string, goalLaunch: boolean) => void;
}) {
  useInterfaceLanguage();
  const remote = useRemoteSession();
  const {
    acknowledgeRecoveredSubmission,
    pendingSessionSubmission,
    presentSessionSubmissionError,
    recoverSessionSubmission,
    retryPendingSessionSubmission
  } = useSessionSubmission();
  const navigate = useNavigate();
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [retrying, setRetrying] = useState(false);
  const active = useRef(submissionKey);
  active.current = submissionKey;
  const retryLock = useRef(false);
  const accept = (key: string, pending: Recovery, sessionId: string) => {
    acknowledgeRecoveredSubmission(key, sessionId);
    onAccepted(sessionId, pending.text, pending.goalLaunch === true);
    setRecovery(null);
  };
  const confirm = (key: string, pending: Recovery, sessionId: string) => {
    if (active.current !== key) return;
    onConfirmed?.();
    if (sessionId === currentSessionId && !pending.goalLaunch) {
      accept(key, pending, sessionId);
    } else {
      setRecovery({ ...pending, sessionId, error: undefined });
    }
  };
  const confirmReceipt = useEffectEvent(confirm);

  useEffect(() => {
    setRecovery(null);
    if (!submissionKey || busy) return;
    const pending = pendingSessionSubmission(submissionKey);
    if (!pending) return;
    if (pending.sessionId) {
      confirmReceipt(submissionKey, pending, pending.sessionId);
      return;
    }
    setRecovery(pending);
    let received = false;
    const check = async (signal: AbortSignal) => {
      if (received) return;
      // A recovering mobile host and a pending receipt share one read-only retry budget.
      for (const delay of [0, 1000, 3000, 6000]) {
        try {
          if (delay) await waitForRetry(delay, signal);
          if (
            signal.aborted ||
            retryLock.current ||
            (mobile && document.visibilityState === 'hidden')
          )
            return;
          const status = await recoverSessionSubmission(submissionKey);
          if (signal.aborted || retryLock.current) return;
          if (mobile && status?.status === 'pending') continue;
          if (status?.status === 'accepted' && status.sessionId) {
            received = true;
            confirmReceipt(submissionKey, pending, status.sessionId);
          }
        } catch (error) {
          if (mobile && error instanceof ApiError && error.status === 503) continue;
          if (!signal.aborted && !mobile && !retryLock.current)
            setRecovery({
              ...pending,
              error: interfaceCopy('暂时无法确认发送结果，可重试原请求。')
            });
        }
        return;
      }
    };
    if (mobile) return pollWhileVisible(check, undefined, true);
    const controller = new AbortController();
    void check(controller.signal);
    return () => controller.abort();
  }, [submissionKey, busy, mobile, pendingSessionSubmission, recoverSessionSubmission]);

  if (!recovery || !submissionKey) return null;
  const key = submissionKey;
  const open = (sessionId: string) => {
    if (active.current !== key) return;
    if (!recovery.sessionId) onConfirmed?.();
    accept(key, recovery, sessionId);
    if (!embedded && sessionId !== currentSessionId)
      navigate(
        remote
          ? remoteSessionLink({ ...remote, sessionId })
          : `/session/${encodeURIComponent(sessionId)}`
      );
  };
  const retry = async () => {
    if (retryLock.current || busy) return;
    retryLock.current = true;
    setRetrying(true);
    try {
      const result = await retryPendingSessionSubmission(key);
      open(result.sessionId);
    } catch (error) {
      if (active.current !== key) return;
      if (error instanceof AcceptedSessionSubmissionError) {
        confirm(key, recovery, error.sessionId);
      } else if (onRefused && !pendingSessionSubmission(key)) {
        setRecovery(null);
        onRefused(presentSessionSubmissionError(error));
      } else {
        setRecovery({ ...recovery, error: presentSessionSubmissionError(error) });
      }
    } finally {
      retryLock.current = false;
      setRetrying(false);
    }
  };

  if (mobile && !recovery.goalLaunch) {
    const { sessionId, text } = recovery;
    const changed = text && draftText?.trim() !== text.trim();
    return (
      <div className="mobile-recovery-inline">
        <div
          role="status"
          className="mobile-recovery-status"
          aria-label={interfaceCopy('发送恢复')}
        >
          {sessionId ? <Check size={16} aria-hidden /> : <Clock3 size={16} aria-hidden />}
          <div>
            {sessionId
              ? interfaceCopy('已发送')
              : (recovery.error ?? interfaceCopy('暂未确认送达'))}
            {changed && <q>{text}</q>}
          </div>
        </div>
        {sessionId ? (
          <ControlButton type="link" inline htmlType="button" onClick={() => open(sessionId)}>
            {interfaceCopy('打开会话')}
          </ControlButton>
        ) : (
          <ControlButton
            type="link"
            inline
            htmlType="button"
            icon={<RotateCw size={15} aria-hidden />}
            disabled={busy || retrying}
            onClick={() => void retry()}
          >
            {interfaceCopy(retrying ? '正在确认…' : changed ? '重试原消息' : '重试')}
          </ControlButton>
        )}
      </div>
    );
  }

  return (
    <StatusNotice
      as="div"
      tone={recovery.goalLaunchFailed ? 'error' : recovery.sessionId ? 'success' : 'warning'}
      className="sess-notice"
      role="status"
      aria-label={interfaceCopy('发送恢复')}
    >
      <span>
        {recovery.error ??
          (recovery.goalLaunchFailed
            ? interfaceCopy('任务内容已保存，但目标没有启动。')
            : recovery.sessionId
              ? interfaceCopy('上一次内容已发送。')
              : interfaceCopy('有一条发送尚待确认，原内容和附件已保留。'))}
      </span>
      {recovery.sessionId && (
        <ControlButton htmlType="button" onClick={() => open(recovery.sessionId!)}>
          {recovery.sessionId === currentSessionId
            ? interfaceCopy('关闭')
            : interfaceCopy('打开会话')}
        </ControlButton>
      )}
      {!recovery.sessionId || recovery.goalLaunch ? (
        <ControlButton
          type="primary"
          htmlType="button"
          disabled={busy || retrying}
          onClick={() => void retry()}
        >
          {recovery.goalLaunch
            ? retrying
              ? interfaceCopy('正在启动目标…')
              : interfaceCopy('重试启动目标')
            : retrying
              ? interfaceCopy('正在确认…')
              : interfaceCopy('重试原请求')}
        </ControlButton>
      ) : null}
    </StatusNotice>
  );
}
