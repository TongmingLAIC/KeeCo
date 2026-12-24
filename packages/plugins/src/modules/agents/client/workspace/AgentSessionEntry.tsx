import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState, useRef } from 'react';
import { Button, ContentState } from '@keeco/components/basic';
import { Link, Navigate } from 'react-router-dom';
import { apiCommand } from '@keeco/shared/api';

/** Installed applications enter the ordinary Session page, including its
 * approvals, questions, history, tools, cancellation and recovery. */
export function AgentSessionEntry({
  runtimeSessionId,
  title
}: {
  runtimeSessionId: string;
  title: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [result, setResult] = useState<{ key: string; sessionId: string; agentId: string }>();
  const [error, setError] = useState<{ key: string; message: string; retryable: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    pending.current = true;
    setError(undefined);
    void apiCommand<{ sessionId: string; agentId: string }>(
      '/api/v1/agent-executions/conversation',
      { runtimeSessionId }
    )
      .then((value) => {
        if (active) setResult({ ...value, key: runtimeSessionId });
      })
      .catch((cause: unknown) => {
        const status =
          typeof cause === 'object' && cause !== null && 'status' in cause
            ? cause.status
            : undefined;
        const retryable = ![400, 401, 403, 404, 410].includes(Number(status));
        if (active)
          setError({
            key: runtimeSessionId,
            retryable,
            message:
              status === 401 || status === 403
                ? '当前无权打开此会话。'
                : status === 404 || status === 410
                  ? '此会话已不可用。'
                  : '暂时无法打开会话。'
          });
      })
      .finally(() => {
        if (active) pending.current = false;
      });
    return () => {
      active = false;
    };
  }, [runtimeSessionId, attempt]);
  if (error?.key === runtimeSessionId)
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy(error.message)}
        actions={
          <>
            {error.retryable ? (
              <Button
                type="primary"
                onClick={() => {
                  if (pending.current) return;
                  pending.current = true;
                  setError(undefined);
                  setAttempt((value) => value + 1);
                }}
              >
                {interfaceCopy('重试')}
              </Button>
            ) : null}
            <Link to="/">{interfaceCopy('返回首页')}</Link>
          </>
        }
      />
    );
  if (result?.key !== runtimeSessionId)
    return <ContentState layout="fill" busy title={interfaceCopy('正在打开会话…')} />;
  return (
    <Navigate
      to={`/session/${encodeURIComponent(result.sessionId)}`}
      replace
      state={{ mentionAgent: { id: result.agentId, name: title } }}
    />
  );
}
