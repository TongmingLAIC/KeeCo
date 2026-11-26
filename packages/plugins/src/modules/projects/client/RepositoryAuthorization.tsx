import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, KeyRound, ShieldCheck, RefreshCw } from 'lucide-react';
import './RepositoryAuthorization.css';
import { Alert, Button, Input, PrimaryActionButton } from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ManagedConnection, RepositoryProvider } from '@keeco/contracts';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import {
  officialAuthorizeUrl,
  isRepositoryProvider,
  repositoryProviderDescriptor
} from '@keeco/shared/repositoryProviders';

type Status = {
  title?: string;
  authorizationEndpoint?: string;
  permissionSummary?: string;
  available: boolean;
  phase: 'idle' | 'pending' | 'exchanging' | 'ready' | 'saving' | 'connected' | 'failed';
  connectionId?: string;
  attemptId?: string;
  authorizeUrl?: string;
  connection?: ManagedConnection;
  error?: string;
};
const safeUrl = (provider: RepositoryProvider, endpoint: string | undefined, value?: string) => {
  if (isRepositoryProvider(provider)) {
    const official = officialAuthorizeUrl(provider, value);
    if (!official || !endpoint) return official;
  }
  try {
    const url = new URL(value ?? '');
    const expected = new URL(endpoint ?? '');
    return url.protocol === 'https:' &&
      url.origin === expected.origin &&
      url.pathname === expected.pathname &&
      !url.username &&
      !url.password &&
      !url.hash
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};
export function RepositoryAuthorization({
  provider,
  connectionId,
  disabled,
  onConnected,
  onBusyChange
}: {
  provider: RepositoryProvider;
  connectionId?: string;
  disabled?: boolean | undefined;
  onConnected: (connection: ManagedConnection) => unknown | Promise<unknown>;
  onBusyChange?: ((busy: boolean) => void) | undefined;
}) {
  useInterfaceLanguage();
  const path = `/api/v1/connectors/${provider}/authorization`;
  const descriptor = isRepositoryProvider(provider)
    ? repositoryProviderDescriptor(provider)
    : undefined;
  const fieldId = useId();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // 访问令牌通道：网页授权未启用时自动展示，也允许用户在网页授权可用时
  // 主动改用令牌（例如偏爱细粒度 PAT、不想授予全仓库 OAuth 范围）。
  // 后端 POST /api/v1/connections 早已支持 account.accessToken，这里只补
  // 上用户可见的入口，不新增协议。令牌只存在组件状态里，成功后立即清空。
  const [token, setToken] = useState('');
  const [tokenError, setTokenError] = useState('');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [preferToken, setPreferToken] = useState(false);
  const pending = useRef(false),
    mounted = useRef(false),
    waiting = useRef(false),
    delivered = useRef(false);
  const attempt = useRef<string | undefined>(undefined);
  const popup = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const callbacks = useRef({ onConnected, onBusyChange });
  callbacks.current = { onConnected, onBusyChange };
  const load = useCallback(async () => {
    const next = await apiGet<Status>(path);
    const presentation = {
      available: next.available,
      title: next.title,
      authorizationEndpoint: next.authorizationEndpoint,
      permissionSummary: next.permissionSummary
    };
    if (attempt.current && next.attemptId && attempt.current !== next.attemptId) {
      waiting.current = false;
      const changed: Status = {
        ...presentation,
        phase: 'idle',
        error: '授权请求已变化，请重新授权。'
      };
      if (mounted.current) setStatus(changed);
      return changed;
    }
    if (!attempt.current && (next.connectionId ?? null) === (connectionId ?? null))
      attempt.current = next.attemptId;
    const current =
      (next.connectionId ?? null) === (connectionId ?? null)
        ? next
        : { ...presentation, phase: 'idle' as const };
    if (mounted.current) {
      setStatus(current);
      setError('');
    }
    return current;
  }, [path, connectionId]);
  useEffect(() => {
    mounted.current = true;
    void load().catch(() => {
      if (mounted.current) setError('无法读取授权状态，请重试。');
    });
    return () => {
      mounted.current = false;
      popup.current?.cancel();
      if (waiting.current)
        void apiCommand(path, { action: 'cancel', attemptId: attempt.current }).catch(() => {});
    };
  }, [load, path]);
  async function run(action: () => Promise<void>) {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setError('');
    callbacks.current.onBusyChange?.(true);
    try {
      await action();
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : '授权未完成，请重试。');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
      callbacks.current.onBusyChange?.(false);
    }
  }
  const accessToken = token.trim();
  const tokenReady = !disabled && accessToken.length >= 8 && !/\s/.test(accessToken);
  async function submitToken() {
    if (pending.current || disabled || !tokenReady) return;
    pending.current = true;
    setTokenBusy(true);
    setTokenError('');
    callbacks.current.onBusyChange?.(true);
    try {
      const result = connectionId
        ? await apiCommand<{ connection: ManagedConnection }>(
            `/api/v1/connections/${connectionId}/credential`,
            { accessToken }
          )
        : await apiCommand<{ connection: ManagedConnection }>('/api/v1/connections', {
            connectorId: provider,
            visibility: 'personal',
            account: {
              accessToken,
              operations: ['repositories', 'repository', 'branches']
            }
          });
      setToken('');
      if (mounted.current) await callbacks.current.onConnected(result.connection);
    } catch (cause) {
      if (mounted.current)
        setTokenError(cause instanceof Error ? cause.message : '连接失败，请检查令牌后重试。');
    } finally {
      pending.current = false;
      if (mounted.current) setTokenBusy(false);
      callbacks.current.onBusyChange?.(false);
    }
  }
  useEffect(() => {
    if (!status || !['pending', 'exchanging', 'ready', 'saving'].includes(status.phase)) return;
    waiting.current = true;
    let polling = false;
    const poll = async () => {
      if (polling || pending.current || !mounted.current) return;
      polling = true;
      try {
        const next = await load();
        if (!mounted.current) return;
        if (next.phase === 'ready') {
          await run(async () => {
            const result = await apiCommand<{ connection: ManagedConnection }>(path, {
              action: 'complete',
              attemptId: attempt.current
            });
            waiting.current = false;
            if (mounted.current && !delivered.current) {
              delivered.current = true;
              await callbacks.current.onConnected(result.connection);
            }
            if (mounted.current) await load();
          });
        } else if (next.phase === 'connected' && next.connection && !delivered.current) {
          waiting.current = false;
          delivered.current = true;
          await callbacks.current.onConnected(next.connection);
        } else if (next.phase === 'failed' || next.phase === 'idle') waiting.current = false;
      } catch {
        if (mounted.current) setError('无法读取授权状态，请重试。');
      } finally {
        polling = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 1500);
    return () => window.clearInterval(timer);
  }, [status?.phase, load, path, disabled]);
  const waitingForConsent =
    status && ['pending', 'exchanging', 'ready', 'saving'].includes(status.phase);
  const name = status?.title ?? descriptor?.title ?? provider;
  const url = safeUrl(provider, status?.authorizationEndpoint, status?.authorizeUrl);
  const problem = error || status?.error;
  const unavailable = status && !status.available && !waitingForConsent;
  // 令牌表单可见：网页授权不可用时强制展示，或用户在可用时主动切换。
  const showTokenForm = !waitingForConsent && (unavailable || (status?.available && preferToken));
  const retry = (
    <Button
      variant="outlined"
      icon={<RefreshCw size={15} aria-hidden />}
      disabled={disabled}
      loading={busy}
      onClick={() =>
        void run(async () => {
          await load();
        })
      }
    >
      {interfaceCopy('重试')}
    </Button>
  );

  return (
    <div className="repository-authorization">
      {!status && !error && (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在读取授权状态…')}
        </StatusNotice>
      )}
      {status && (
        <>
          <dl className="repository-authorization-permissions">
            <div>
              <dt>
                <KeyRound size={18} aria-hidden />
                {interfaceCopy('{{v0}} 授权范围', { v0: name })}
              </dt>
              <dd>{status.permissionSummary ?? interfaceCopy('按应用声明请求授权范围。')}</dd>
            </div>
            <div>
              <dt>
                <ShieldCheck size={18} aria-hidden />
                {interfaceCopy('KeeCo 使用的权限')}
              </dt>
              <dd>
                {connectionId
                  ? interfaceCopy('沿用此连接已授权的操作。')
                  : interfaceCopy('初次连接仅启用仓库和分支读取。')}
              </dd>
            </div>
          </dl>
          {waitingForConsent ? (
            <>
              <StatusNotice as="p" tone="info" role="status">
                {interfaceCopy('等待 {{v0}} 授权', { v0: name })}
              </StatusNotice>
              <div className="repository-authorization-actions">
                <Button
                  type="text"
                  disabled={busy || disabled || status.phase === 'saving'}
                  onClick={() =>
                    void run(async () => {
                      await apiCommand(path, { action: 'cancel', attemptId: attempt.current });
                      waiting.current = false;
                      attempt.current = undefined;
                      popup.current?.cancel();
                      await load();
                    })
                  }
                >
                  {interfaceCopy('取消授权')}
                </Button>
                {url && (
                  <Button
                    type="primary"
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    icon={<ExternalLink size={16} aria-hidden />}
                  >
                    {interfaceCopy('打开 {{v0}} 授权', { v0: name })}
                  </Button>
                )}
              </div>
            </>
          ) : (
            status.available &&
            !preferToken && (
              <div className="repository-authorization-actions">
                <Button
                  type="text"
                  disabled={disabled}
                  onClick={() => {
                    setTokenError('');
                    setPreferToken(true);
                  }}
                >
                  {interfaceCopy('改用个人访问令牌')}
                </Button>
                <Button
                  type="primary"
                  icon={<ExternalLink size={16} aria-hidden />}
                  loading={busy}
                  disabled={disabled}
                  onClick={() =>
                    void run(async () => {
                      delivered.current = false;
                      attempt.current = undefined;
                      popup.current = reserveAuthorizationWindow();
                      try {
                        const result = await apiCommand<{
                          authorizeUrl: string;
                          attemptId: string;
                        }>(path, {
                          action: 'start',
                          ...(connectionId ? { connectionId } : {})
                        });
                        attempt.current = result.attemptId;
                        if (!mounted.current) {
                          popup.current?.cancel();
                          await apiCommand(path, { action: 'cancel', attemptId: result.attemptId });
                          return;
                        }
                        waiting.current = true;
                        const target = safeUrl(
                          provider,
                          status.authorizationEndpoint,
                          result.authorizeUrl
                        );
                        if (!target) throw new Error('授权地址无效，请重试。');
                        popup.current.navigate(target);
                        popup.current = null;
                        await load();
                      } catch (cause) {
                        popup.current?.cancel();
                        popup.current = null;
                        throw cause;
                      }
                    })
                  }
                >
                  {connectionId
                    ? interfaceCopy('重新授权 {{v0}}', { v0: name })
                    : interfaceCopy('连接 {{v0}}', { v0: name })}
                </Button>
              </div>
            )
          )}
        </>
      )}
      {(problem || unavailable) && (
        <Alert
          className={
            problem
              ? 'repository-authorization-notice'
              : 'repository-authorization-notice repository-authorization-notice-with-description'
          }
          classNames={{
            icon: 'repository-notice-icon',
            title: 'repository-notice-title',
            description: 'repository-notice-description',
            actions: 'repository-notice-actions'
          }}
          showIcon
          type={problem ? 'error' : 'warning'}
          title={problem || interfaceCopy('此服务的网页授权尚未启用。')}
          description={
            !problem &&
            interfaceCopy(
              '可改用个人访问令牌连接，或请管理员在服务端配置 {{v0}} 网页授权后重试。',
              { v0: name }
            )
          }
          action={retry}
        />
      )}
      {showTokenForm && (
        <form
          className="repository-authorization-token"
          onSubmit={(event) => {
            event.preventDefault();
            void submitToken();
          }}
        >
          <label htmlFor={`${fieldId}-token`}>
            {interfaceCopy('{{v0}} 个人访问令牌', { v0: name })}
          </label>
          <Input.Password
            id={`${fieldId}-token`}
            aria-label={interfaceCopy('{{v0}} 个人访问令牌', { v0: name })}
            name="repository-access-token"
            autoComplete="new-password"
            value={token}
            maxLength={4096}
            onChange={(event) => setToken(event.target.value)}
            disabled={disabled || tokenBusy}
          />
          {descriptor && (
            <p className="repository-authorization-token-hint">
              {interfaceCopy(descriptor.tokenHint)}
            </p>
          )}
          {/\s/.test(accessToken) && (
            <StatusNotice as="p" tone="error">
              {interfaceCopy('访问令牌不能包含空白字符。')}
            </StatusNotice>
          )}
          {tokenError && (
            <StatusNotice as="p" tone="error" className="repository-authorization-token-error">
              {tokenError}
            </StatusNotice>
          )}
          <div className="repository-authorization-actions">
            {status?.available && preferToken && (
              <Button
                type="text"
                disabled={disabled || tokenBusy}
                onClick={() => {
                  setPreferToken(false);
                  setTokenError('');
                }}
              >
                {interfaceCopy('返回网页授权')}
              </Button>
            )}
            <PrimaryActionButton
              htmlType="submit"
              loading={tokenBusy}
              disabled={disabled || !tokenReady}
            >
              {interfaceCopy('使用令牌连接')}
            </PrimaryActionButton>
          </div>
        </form>
      )}
    </div>
  );
}
