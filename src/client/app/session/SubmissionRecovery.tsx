import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSessionSubmission, useRemoteSession, remoteSessionLink } from './SessionAccess';

/** Recovery is read-only on mount; only the retry gesture submits the saved body. */
export default function SubmissionRecovery({
  submissionKey,
  busy,
  onAccepted,
  onConfirmed,
  embedded = false
}: {
  embedded?: boolean;
  submissionKey: string | null;
  busy: boolean;
  onConfirmed?: () => void;
  onAccepted: (sessionId: string, originalText: string, goalLaunch: boolean) => void;
}) {
  useInterfaceLanguage();
  const remote = useRemoteSession();
  const {
    acknowledgeRecoveredSubmission,
    pendingSessionSubmission,
    recoverSessionSubmission,
    retryPendingSessionSubmission
  } = useSessionSubmission();
  const navigate = useNavigate();
  const [recovery, setRecovery] = useState<{
    text: string;
    goalLaunch?: true;
    goalLaunchFailed?: true;
    sessionId?: string;
    error?: string;
  } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const active = useRef(submissionKey);
  active.current = submissionKey;
  const retryLock = useRef(false);
  const confirmed = useRef(onConfirmed);
  confirmed.current = onConfirmed;

  useEffect(() => {
    setRecovery(null);
    if (!submissionKey || busy) return;
    const pending = pendingSessionSubmission(submissionKey);
    if (!pending) return;
    let cancelled = false;
    setRecovery(pending);
    void recoverSessionSubmission(submissionKey)
      .then((status) => {
        if (cancelled) return;
        if (status?.status === 'accepted' && status.sessionId) {
          confirmed.current?.();
          setRecovery({ ...pending, sessionId: status.sessionId });
        } else {
          setRecovery(pending);
        }
      })
      .catch(() => {
        if (!cancelled)
          setRecovery({ ...pending, error: interfaceCopy('暂时无法确认发送结果，可重试原请求。') });
      });
    return () => {
      cancelled = true;
    };
  }, [submissionKey, busy]);

  if (!recovery || !submissionKey) return null;
  const key = submissionKey;
  const open = (sessionId: string) => {
    if (active.current !== key) return;
    acknowledgeRecoveredSubmission(key, sessionId);
    onAccepted(sessionId, recovery.text, recovery.goalLaunch === true);
    setRecovery(null);
    if (!embedded)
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
      if (active.current === key)
        setRecovery({
          ...recovery,
          error:
            error instanceof Error ? error.message : interfaceCopy('发送结果尚未确认，请稍后重试。')
        });
    } finally {
      retryLock.current = false;
      setRetrying(false);
    }
  };

  return (
    <StatusNotice
      as="div"
      tone="error"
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
          {interfaceCopy('打开会话')}
        </ControlButton>
      )}
      {!recovery.sessionId || recovery.goalLaunch ? (
        <ControlButton htmlType="button" disabled={busy || retrying} onClick={() => void retry()}>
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
