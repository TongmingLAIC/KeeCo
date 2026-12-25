import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConnectionIdentity } from './ConnectionInvitation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, IconButton, Modal } from '@keeco/components/basic';
import { ExternalLink, Info, X } from 'lucide-react';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { ConnectionBrowserButton, useConnectionBrowser } from './ConnectionBrowserButton';
import './DeviceAuthorization.css';

type Pending = { userCode: string; verificationUrl: string };

const TERMINAL_STATES = ['connected', 'expired', 'canceled', 'idle'];
const TRANSIENT_NATIVE_HOST_CODES = new Set([
  'mobile_native_unavailable',
  'mobile_native_transport_failed'
]);

/**
 * Typed transient classifier: ONLY the native transport's two 503 codes,
 * answered whenever its carrier/host is not currently usable. The external
 * authorization browser round trip (host paused) is the COMMON case, not
 * the only one — startup, carrier re-probe and transport failures answer
 * the same codes. These — and only these — are safe to recover
 * automatically, and every automatic recovery stays bounded (at most two
 * retries; one refetch per focus/reconnect event); account, credential and
 * server verdicts keep failing fast with the server's authority untouched.
 */
const isTransientNativeHostUnavailable = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.status === 503 &&
  TRANSIENT_NATIVE_HOST_CODES.has(apiProblemCode(error) ?? '');

/**
 * One gate for BOTH window focus and network reconnect: those events are
 * exactly when a pending challenge may have completed, so the ACTIVE
 * challenge opts back into refetching ('always' — its state may be fresh,
 * loading or transiently errored). Terminal states keep owning the
 * challenge: no refetch, no polling, on either channel (react-query's
 * default refetchOnReconnect would otherwise bypass the focus guard).
 * A non-transient failure stays with the explicit 重新核验 action instead
 * of an automatic one.
 */
const activeChallengeRefetchGate = (query: {
  // Error | null exactly as query.state carries it: `unknown` here would be
  // inferred as the query's TError and widen status.error for the component.
  state: { error: Error | null; data?: { state: string } };
}) => {
  if (TERMINAL_STATES.includes(query.state.data?.state ?? '')) return false;
  if (!query.state.error) return 'always';
  return isTransientNativeHostUnavailable(query.state.error) ? 'always' : false;
};

function EnterpriseIdentity({ name, origin }: { name?: string; origin: string }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <>
      <div className="enterprise-login-name">
        <h2>
          <bdi>{name ?? interfaceCopy('连接企业')}</bdi>
        </h2>
        {name && (
          <IconButton
            label={interfaceCopy('查看服务地址')}
            aria-expanded={expanded}
            aria-controls={id}
            icon={<Info size={17} />}
            onClick={() => setExpanded((value) => !value)}
          />
        )}
      </div>
      <bdi id={id} className="enterprise-login-address" hidden={!!name && !expanded}>
        {origin}
      </bdi>
    </>
  );
}

export function LocalDeviceAuthorization({
  open,
  initialOrigin,
  enterpriseCode,
  enterpriseName,
  checking = false,
  onUseInvitation,
  autoStart = !onUseInvitation,
  onClose,
  onConnected
}: {
  open: boolean;
  initialOrigin: string;
  enterpriseCode?: string;
  enterpriseName?: string;
  checking?: boolean;
  autoStart?: boolean;
  onUseInvitation?(): void;
  onClose(): void;
  onConnected(): void;
}) {
  useInterfaceLanguage();
  const browser = useConnectionBrowser();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const started = useRef(false);
  const working = useRef(false);
  const request = <T,>(action: string, body?: unknown) =>
    apiRequest<T>(`/api/v1/account/connection/authorization/${action}`, {
      method: 'POST',
      ...(body ? { body } : {})
    });
  const status = useQuery({
    queryKey: ['device-authorization-status', pending?.userCode],
    queryFn: () => request<{ state: string }>('status'),
    enabled: open && !!pending,
    // Bounded, TYPED recovery for transient native-host unavailability only
    // (the browser round trip is the common case, not the only one): at
    // most two retries, and the bound holds regardless of how often the
    // transient codes repeat. Everything else fails fast on first response.
    retry: (attempt, error) => attempt < 2 && isTransientNativeHostUnavailable(error),
    refetchOnWindowFocus: activeChallengeRefetchGate,
    refetchOnReconnect: activeChallengeRefetchGate,
    refetchInterval: (query) =>
      query.state.error || TERMINAL_STATES.includes(query.state.data?.state ?? '') ? false : 3000
  });
  const completedChallenge = useRef<string | null>(null);
  useEffect(() => {
    if (
      open &&
      pending &&
      status.data?.state === 'connected' &&
      completedChallenge.current !== pending.userCode
    ) {
      // Complete each challenge at most once: the effect re-runs on every
      // parent re-render (inline onConnected identity) and the focus refetch
      // can re-observe an already-connected state — neither may re-notify
      // (or re-consume anything on) a challenge that already completed.
      completedChallenge.current = pending.userCode;
      setPending(null);
      onConnected();
    }
  }, [open, pending, status.data?.state, onConnected]);
  const run = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作未完成，请重试。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const close = () =>
    void run(async () => {
      if (pending && status.data?.state !== 'connected') await request('cancel');
      setPending(null);
      setError('');
      onClose();
    });
  const verificationUrl = (challenge: Pending) =>
    `${challenge.verificationUrl}#${new URLSearchParams({ code: challenge.userCode, ...(enterpriseCode ? { enterprise: enterpriseCode } : {}) })}`;
  const start = () =>
    void run(async () => {
      // The existing host start action cancels any previous challenge before
      // issuing a new one. Keep the old state visible if the request fails.
      const challenge = await request<Pending>('start', { origin: initialOrigin });
      setPending(challenge);
      if (!autoStart) void browser.openBrowser(verificationUrl(challenge));
    });
  useEffect(() => {
    if (open && autoStart && !started.current) {
      started.current = true;
      start();
    }
  }, [open, autoStart]);
  const expired = ['expired', 'canceled', 'idle'].includes(status.data?.state ?? '');
  return (
    <Modal
      {...(onUseInvitation && {
        headerHidden: true,
        rootClassName: 'enterprise-login-root keeco-startup-brand',
        className: 'enterprise-login keeco-mobile-confirm',
        classNames: {
          mask: 'enterprise-login-mask',
          container: 'enterprise-login-surface',
          close: 'enterprise-login-close',
          footer: 'enterprise-login-footer'
        },
        closeIcon: <X size={20} strokeWidth={1.8} />
      })}
      title={
        <span className="connection-flow-title">
          {interfaceCopy(
            onUseInvitation ? '连接企业' : enterpriseCode ? '加入企业' : '连接 KeeCo 账号'
          )}
        </span>
      }
      open={open}
      overlaySize="compact"
      footer={
        onUseInvitation && !expired ? (
          <div className="local-device-enterprise-actions">
            <Button
              type="primary"
              presentation="medium-text"
              mobileAction="primary"
              block
              disabled={checking || (busy && !!pending)}
              loading={checking ? { delay: 200 } : browser.opening || (busy && !pending)}
              onClick={pending ? () => void browser.openBrowser(verificationUrl(pending)) : start}
            >
              {interfaceCopy(pending ? '重新打开浏览器' : error ? '重试' : '登录并确认')}
            </Button>
            {pending ? (
              <Button type="text" loading={busy} onClick={close}>
                {interfaceCopy('取消本次授权')}
              </Button>
            ) : (
              <Button type="text" disabled={busy} onClick={onUseInvitation}>
                {interfaceCopy('使用已有邀请')}
              </Button>
            )}
          </div>
        ) : pending ? (
          <Button
            type={expired ? 'primary' : 'default'}
            className={expired ? undefined : 'keeco-decision-cancel'}
            loading={busy}
            onClick={expired ? start : close}
          >
            {expired ? interfaceCopy('重新发起授权') : interfaceCopy('取消本次授权')}
          </Button>
        ) : !autoStart || error ? (
          <Button type="primary" loading={busy} onClick={start}>
            {interfaceCopy(error ? '重试' : '连接此站点')}
          </Button>
        ) : null
      }
      onCancel={() => {
        if (!busy) close();
      }}
      destroyOnHidden
    >
      <div className="local-device-authorization">
        {onUseInvitation ? (
          <EnterpriseIdentity name={enterpriseName} origin={initialOrigin} />
        ) : (
          <ConnectionIdentity
            kind={enterpriseCode ? 'enterprise' : 'account'}
            label={interfaceCopy('站点')}
            name={initialOrigin}
          />
        )}
        {onUseInvitation && !pending && !busy && (
          <p className="local-device-guide">
            {interfaceCopy('在浏览器中完成授权后，请返回 KeeCo。')}
          </p>
        )}
        {error && <Alert type="error" title={error} />}
        {!pending ? (
          busy && (
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy('正在准备设备授权…')}
            </StatusNotice>
          )
        ) : (
          <>
            {!expired && browser.error && (
              <Alert type="error" title={interfaceCopy(browser.error)} />
            )}
            {!expired && !onUseInvitation && (
              <div className="local-device-actions">
                <ConnectionBrowserButton
                  url={verificationUrl(pending)}
                  icon={<ExternalLink size={16} />}
                >
                  {interfaceCopy('登录并确认')}
                </ConnectionBrowserButton>
              </div>
            )}
            {expired ? (
              <Alert
                type="warning"
                title={
                  status.data?.state === 'expired'
                    ? interfaceCopy('设备授权请求已过期')
                    : interfaceCopy('本次设备连接已结束')
                }
              />
            ) : status.isError ? (
              <Alert
                type="warning"
                title={interfaceCopy('暂时无法确认连接状态')}
                description={status.error.message}
                action={
                  <Button
                    variant="outlined"
                    loading={status.isFetching}
                    onClick={() => void status.refetch()}
                  >
                    {interfaceCopy('重新核验')}
                  </Button>
                }
              />
            ) : (
              <StatusNotice as="p" tone="loading" role="status">
                {interfaceCopy('等待授权确认…')}
              </StatusNotice>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
