import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Alert, Button, Flex, Tag, Typography } from '@keeco/components/basic';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';
import { ConnectionManager } from '@keeco/shared/sandbox';

const { Text, Paragraph } = Typography;

type WorkspaceAuthorizedStreamProps = {
  title: string;
  surface: ResolvedExperienceSurface;
  launchTargetUrl: string;
  desiredRunning: boolean;
  onActivity?: () => void | Promise<unknown>;
  onRetry?: () => void;
};

type StreamPhase = 'connecting' | 'open' | 'closed';

/** Keeps the newest output while bounding memory on a long-running stream. */
const maxRetainedLines = 500;

/**
 * Terminal / logs stream surface: opens WebSocket only through the unified
 * ConnectionManager + authorized ServiceRoute root. No product URL constants.
 */
export function WorkspaceAuthorizedStream({
  title,
  surface,
  launchTargetUrl,
  desiredRunning,
  onActivity,
  onRetry
}: WorkspaceAuthorizedStreamProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<StreamPhase>('connecting');
  const [lines, setLines] = useState<string[]>([]);
  const managerRef = useRef<ConnectionManager | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    const manager = new ConnectionManager({
      maxAttempts: 5,
      baseDelayMs: 250,
      maxDelayMs: 8_000
    });
    managerRef.current = manager;
    setError(null);
    setPhase('connecting');
    setLines([]);
    const result = manager.connectAuthorizedStream({
      launchTargetUrl,
      surface,
      pageOrigin: window.location.origin,
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning
    });
    if (!result.ok) {
      setError(result.message);
      setPhase('closed');
      return () => {
        manager.dispose();
        managerRef.current = null;
      };
    }
    const { socket } = result.value;
    // Success is the socket opening, not the URL resolving. Recording it any
    // earlier makes the breaker count failed connections as successes, so it
    // never opens and the retry storm never stops.
    let opened = false;
    const handleOpen = () => {
      opened = true;
      manager.recordSuccess();
      setPhase('open');
      void onActivity?.();
    };
    const handleMessage = (event: Event) => {
      const data = (event as MessageEvent).data;
      if (typeof data !== 'string') return;
      setLines((current) => {
        const next = current.concat(data.split('\n'));
        return next.length > maxRetainedLines ? next.slice(-maxRetainedLines) : next;
      });
    };
    const handleClose = () => {
      // A close before open is a failed attempt and must feed the breaker.
      if (!opened) {
        manager.recordFailure();
        setError(`${title} 流连接在建立前被关闭`);
      }
      setPhase('closed');
    };
    const handleError = () => {
      if (!opened) manager.recordFailure();
      setError(`${title} 流连接出错`);
      setPhase('closed');
    };
    socket.addEventListener('open', handleOpen);
    socket.addEventListener('message', handleMessage);
    socket.addEventListener('close', handleClose);
    socket.addEventListener('error', handleError);
    return () => {
      socket.removeEventListener('open', handleOpen);
      socket.removeEventListener('message', handleMessage);
      socket.removeEventListener('close', handleClose);
      socket.removeEventListener('error', handleError);
      manager.dispose();
      managerRef.current = null;
    };
  }, [desiredRunning, launchTargetUrl, onActivity, surface, title]);

  const scrollToLatest = useCallback(() => {
    const element = outputRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);

  useEffect(scrollToLatest, [lines, scrollToLatest]);

  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        role="alert"
        title={interfaceCopy('{{v0}} 流连接不可用', { v0: title })}
        description={error}
        action={
          onRetry ? (
            <Button size="small" onClick={onRetry}>
              {interfaceCopy('重试')}
            </Button>
          ) : null
        }
      />
    );
  }

  return (
    <Flex
      vertical
      gap="small"
      role="region"
      aria-label={`${title}（${surface.presentation}）`}
      tabIndex={0}
      data-workspace-stream-root="true"
      style={{ width: '100%', minWidth: 0 }}
    >
      <Flex align="center" gap="small" wrap>
        <Text strong>{title}</Text>
        <Tag color={phase === 'open' ? 'green' : 'default'}>
          {phase === 'open'
            ? interfaceCopy('已连接')
            : phase === 'connecting'
              ? interfaceCopy('连接中')
              : interfaceCopy('已断开')}
        </Tag>
        <Text type="secondary">
          ServiceRoute <Text code>{surface.serviceName}</Text>
        </Text>
      </Flex>
      <pre
        ref={outputRef}
        role="log"
        aria-label={interfaceCopy('{{v0}} 输出', { v0: title })}
        aria-live="polite"
        data-workspace-stream-output="true"
        style={{
          margin: 0,
          maxHeight: 360,
          minHeight: 120,
          overflow: 'auto',
          padding: 12,
          borderRadius: 8,
          background: '#11141a',
          color: '#e6e6e6',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
          fontSize: 'calc(12px * var(--keeco-font-size-scale, 1))',
          lineHeight: 1.6,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word'
        }}
      >
        {lines.length > 0 ? lines.join('\n') : interfaceCopy('等待输出…')}
      </pre>
      {phase !== 'open' && lines.length === 0 ? (
        <Paragraph type="secondary" style={{ margin: 0 }}>
          {interfaceCopy('尚未收到输出。连接建立后此处显示实时内容。')}
        </Paragraph>
      ) : null}
    </Flex>
  );
}
