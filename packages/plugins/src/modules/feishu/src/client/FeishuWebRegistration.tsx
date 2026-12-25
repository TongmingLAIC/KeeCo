import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { FeishuPhoneAuthorization, phoneAuthorizationUrl } from './FeishuPhoneAuthorization';
import { FeishuProgressReview } from './FeishuConsentReview';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { FeishuWebRegistration as Registration } from '@keeco/contracts';
import { Button, PrimaryActionButton } from '@keeco/components/basic';
import { apiResponse, apiErrorFromResponse } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { feishuAuthorizationUrl } from '@keeco/plugins/feishu/authorization-url';

export function FeishuAuthorizationStatus({
  message,
  account,
  scopes,
  url,
  onCancel,
  onRetry
}: {
  message: string;
  account?: string | undefined;
  scopes?: string[];
  url?: string | null | undefined;
  onCancel: () => void;
  onRetry?: (() => void) | undefined;
}) {
  return (
    <div className="plugin-registration-status">
      <StatusNotice as="p" tone={onRetry ? 'error' : 'info'} role={onRetry ? 'alert' : 'status'}>
        {message}
      </StatusNotice>
      {account && <strong>{account}</strong>}
      {scopes?.length ? (
        <div className="feishu-pending-scopes">
          {scopes.map((scope) => (
            <span key={scope}>{scope === 'offline_access' ? copy('保持飞书授权') : scope}</span>
          ))}
        </div>
      ) : null}
      {url && !onRetry && <FeishuPhoneAuthorization url={url} />}
      <div className="plugin-registration-actions">
        {onRetry && <PrimaryActionButton onClick={onRetry}>{copy('重试')}</PrimaryActionButton>}
        {url && !onRetry && (
          <Button
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            icon={<ExternalLink size={16} aria-hidden />}
            iconPlacement="end"
          >
            {copy('打开飞书授权网页')}
          </Button>
        )}
        <Button variant="outlined" onClick={onCancel}>
          {copy('取消')}
        </Button>
      </div>
    </div>
  );
}

export function FeishuWebRegistration({
  installationId,
  review,
  authorizationWindow,
  onCancel,
  onReady
}: {
  installationId: string;
  review?: boolean;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | null;
  onCancel: () => void;
  onReady: (appId: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const callback = useRef(onReady);
  callback.current = onReady;
  const opened = useRef('');
  const advance = useRef<(() => void) | null>(null);
  const mobile = useMobileForm();
  useLayoutEffect(() => {
    if (!mobile || !url || error || !phoneAuthorizationUrl(url, mobile)) return;
    const resume = () => {
      if (document.visibilityState === 'visible') advance.current?.();
    };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [mobile, url, error]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const abort = new AbortController();
    async function check(attemptId?: string) {
      try {
        const response = await apiResponse(
          '/api/v1/standard-plugins/installations/' +
            encodeURIComponent(installationId) +
            '/feishu-personal-app',
          {
            method: 'POST',
            body: attemptId ? { action: 'poll', attemptId } : { action: 'start' },
            signal: abort.signal
          }
        );
        if (response.status !== 200) throw await apiErrorFromResponse(response);
        const result: Registration = await response.json();
        if (!active) return;
        if (result.phase === 'ready') {
          callback.current(result.appId);
          return;
        }
        if (result.phase === 'starting') {
          timer = setTimeout(() => void check(result.attemptId), result.intervalMs);
          return;
        }
        if (result.phase !== 'waiting') throw Error(copy('飞书网页登记未完成，请重新授权。'));
        const address = feishuAuthorizationUrl(result.url);
        setUrl(address);
        if (opened.current !== result.attemptId) {
          opened.current = result.attemptId;
          authorizationWindow?.navigate(address);
        }
        const poll = () => {
          if (!active || advance.current !== poll) return;
          clearTimeout(timer);
          advance.current = null;
          void check(result.attemptId);
        };
        advance.current = poll;
        timer = setTimeout(poll, result.intervalMs);
      } catch (cause) {
        if (active) authorizationWindow?.cancel();
        if (active)
          setError(
            cause instanceof Error ? cause.message : copy('飞书网页登记未完成，请重新授权。')
          );
      }
    }
    setUrl('');
    setError('');
    void check();
    return () => {
      active = false;
      advance.current = null;
      abort.abort();
      clearTimeout(timer);
    };
  }, [installationId, retry, authorizationWindow]);
  const View = review ? FeishuProgressReview : FeishuAuthorizationStatus;
  return (
    <View
      message={
        error || copy(url ? '请先在飞书完成应用登记，再返回此处授权账号。' : '正在发起授权…')
      }
      url={error ? undefined : url}
      onCheck={url && !error ? () => advance.current?.() : undefined}
      onCancel={onCancel}
      onRetry={error ? () => setRetry((n) => n + 1) : undefined}
    />
  );
}
