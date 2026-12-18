import type { AccountReview } from '../../connections/client/ConnectServiceForm';
import { ConnectionReview } from '../../connections/client/ConnectionReview';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Clock3,
  ExternalLink,
  GitBranch,
  KeyRound,
  LockKeyhole,
  ShieldCheck,
  RefreshCw
} from 'lucide-react';
import './RepositoryAuthorization.css';
import {
  Alert,
  Button,
  Checkbox,
  IconButton,
  Input,
  PrimaryActionButton
} from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { createPollSignal, keepUnchangedJson, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ManagedConnection, RemoteRepositoryPage, RepositoryProvider } from '@keeco/contracts';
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
  mode?: 'github-app' | 'gitee-selection';
  installationUrl?: string;
  phase:
    | 'idle'
    | 'pending'
    | 'exchanging'
    | 'installation'
    | 'selection'
    | 'ready'
    | 'saving'
    | 'connected'
    | 'failed';
  connectionId?: string;
  attemptId?: string;
  authorizeUrl?: string;
  connection?: ManagedConnection;
  error?: string;
};
const pollingPhases = ['pending', 'exchanging', 'ready', 'saving'];
function githubInstallationUrl(value: string | undefined) {
  return value &&
    /^https:\/\/github\.com\/apps\/[a-z0-9][a-z0-9-]{0,99}\/installations\/new$/.test(value)
    ? value
    : undefined;
}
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
  review,
  connectionId,
  disabled,
  onConnected,
  onBusyChange
}: {
  provider: RepositoryProvider;
  review?: AccountReview | undefined;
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
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // 令牌只保存在当前表单，成功后立即清空。
  const [token, setToken] = useState('');
  const [tokenError, setTokenError] = useState('');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [preferToken, setPreferToken] = useState(false);
  const [repositoryPage, setRepositoryPage] = useState<RemoteRepositoryPage>();
  const [selectedRepositories, setSelectedRepositories] = useState<ReadonlySet<string>>(new Set());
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
      permissionSummary: next.permissionSummary,
      mode: next.mode,
      installationUrl: next.installationUrl
    };
    if (attempt.current && next.attemptId && attempt.current !== next.attemptId) {
      waiting.current = false;
      const changed: Status = {
        ...presentation,
        phase: 'idle',
        error: '授权请求已变化，请重新授权。'
      };
      if (mounted.current) {
        setStatus((prev) => (prev ? keepUnchangedJson(prev, changed) : changed));
        setSelectedRepositories(new Set());
        setRepositoryPage(undefined);
      }
      return changed;
    }
    if (!attempt.current && (next.connectionId ?? null) === (connectionId ?? null))
      attempt.current = next.attemptId;
    const current =
      (next.connectionId ?? null) === (connectionId ?? null)
        ? next
        : { ...presentation, phase: 'idle' as const };
    if (mounted.current) {
      setStatus((prev) => (prev ? keepUnchangedJson(prev, current) : current));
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
    if (pending.current || disabled || !tokenReady || status?.mode) return;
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
  async function complete(repositoryIds?: readonly string[]) {
    let result: { connection: ManagedConnection };
    try {
      result = await apiCommand(path, {
        action: 'complete',
        attemptId: attempt.current,
        ...(repositoryIds && { repositoryIds })
      });
    } catch (error) {
      if (mounted.current) await load().catch(() => undefined);
      throw error;
    }
    waiting.current = false;
    if (mounted.current && !delivered.current) {
      delivered.current = true;
      await callbacks.current.onConnected(result.connection);
    }
    if (mounted.current) await load();
  }
  async function loadRepositories(page: number) {
    const next = await apiCommand<RemoteRepositoryPage>(path, {
      action: 'repository-page',
      attemptId: attempt.current,
      page
    });
    if (!mounted.current) return;
    setRepositoryPage((previous) =>
      !previous || page === 1
        ? next
        : {
            ...next,
            repositories: [
              ...new Map(
                [...previous.repositories, ...next.repositories].map((repo) => [
                  repo.externalId,
                  repo
                ])
              ).values()
            ]
          }
    );
  }
  async function checkInstallation() {
    const result = await apiCommand<{ installed: boolean }>(path, {
      action: 'check-installation',
      attemptId: attempt.current
    });
    const next = await load();
    if (!result.installed && next.phase === 'installation')
      setError(interfaceCopy('请在 GitHub 安装应用并选择至少一个仓库。'));
  }
  async function cancel() {
    await apiCommand(path, { action: 'cancel', attemptId: attempt.current });
    waiting.current = false;
    setSelectedRepositories(new Set());
    setRepositoryPage(undefined);
    attempt.current = undefined;
    popup.current?.cancel();
    await load();
  }
  useEffect(() => {
    if (status?.phase !== 'selection') return;
    waiting.current = true;
    void run(() => loadRepositories(1));
  }, [status?.phase]);
  useEffect(() => {
    if (status?.phase !== 'installation') return;
    waiting.current = true;
    const refocus = () => {
      if (!pending.current && mounted.current) void run(checkInstallation);
    };
    window.addEventListener('focus', refocus);
    return () => window.removeEventListener('focus', refocus);
  }, [status?.phase]);
  const [retryEpoch, setRetryEpoch] = useState(0);
  const pollSignal = useMemo(() => createPollSignal(), []);
  const shouldPoll = Boolean(status && pollingPhases.includes(status.phase));
  useEffect(() => {
    if (shouldPoll) waiting.current = true;
  }, [shouldPoll]);
  useIdlePoll({
    enabled: shouldPoll,
    signal: pollSignal,
    resetKey: `${path}:${connectionId ?? ''}:${status?.phase ?? ''}:${Boolean(disabled)}:${retryEpoch}`,
    intervalMs: 1500,
    idleIntervalsMs: [1500, 3000, 6000],
    maxErrorIntervalMs: 15000,
    wakeOnFocus: true,
    onError: () => {
      if (mounted.current) setError('无法读取授权状态，请重试。');
    },
    poll: async ({ signal }) => {
      if (pending.current || !mounted.current) return 'active';
      const previous = statusRef.current;
      const next = await load();
      if (signal.aborted || !mounted.current) return 'stop';
      if (next.phase === 'ready') {
        await run(() => complete());
        if (delivered.current || statusRef.current?.phase !== 'ready') return 'stop';
        return 'idle';
      }
      if (next.phase === 'connected' && next.connection && !delivered.current) {
        waiting.current = false;
        delivered.current = true;
        await callbacks.current.onConnected(next.connection);
        return 'stop';
      }
      if (next.phase === 'failed' || next.phase === 'idle') {
        waiting.current = false;
        return 'stop';
      }
      return previous && keepUnchangedJson(previous, next) === previous ? 'idle' : 'active';
    }
  });
  const waitingForConsent = status && pollingPhases.includes(status.phase);
  const selecting = status?.phase === 'selection';
  const installing = status?.phase === 'installation';
  const installation = githubInstallationUrl(status?.installationUrl);
  const name = status?.title ?? descriptor?.title ?? provider;
  const url = safeUrl(provider, status?.authorizationEndpoint, status?.authorizeUrl);
  const problem = error || status?.error;
  const unavailable = status && !status.available && !waitingForConsent;
  const reviewTokenFallback = !!review && unavailable && !status.mode;
  const showTokenForm =
    status && !status.mode && !waitingForConsent && (preferToken || (unavailable && !review));
  const cancelButton = (
    <Button
      type={review ? 'default' : 'text'}
      disabled={busy || disabled || status?.phase === 'saving'}
      onClick={() => void run(cancel)}
    >
      {interfaceCopy(review ? '取消' : '取消授权')}
    </Button>
  );
  const retry = (
    <Button
      variant="outlined"
      icon={<RefreshCw size={15} aria-hidden />}
      disabled={disabled}
      loading={busy}
      onClick={() =>
        void run(async () => {
          if (selecting && !repositoryPage) await loadRepositories(1);
          else {
            await load();
            setRetryEpoch((value) => value + 1);
          }
        })
      }
    >
      {interfaceCopy('重试')}
    </Button>
  );

  const managed = !!status?.mode;
  const problemTitle =
    status?.phase === 'failed' || !!(problem && !waitingForConsent && !selecting && !installing);
  const phase = problemTitle ? 'failed' : waitingForConsent || installing ? 'waiting' : 'review';
  const selection = selecting && (
    <>
      {repositoryPage ? (
        <fieldset
          className="repository-authorization-selection"
          disabled={busy || disabled}
          aria-label={interfaceCopy('选择要授权的仓库')}
        >
          {!review && <legend>{interfaceCopy('选择要授权的仓库')}</legend>}
          {repositoryPage.repositories.length ? (
            <div className="repository-authorization-repositories">
              {repositoryPage.repositories.map((repo) => (
                <Checkbox
                  key={repo.externalId}
                  aria-label={repo.fullName}
                  checked={selectedRepositories.has(repo.externalId)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelectedRepositories((previous) => {
                      const next = new Set(previous);
                      if (checked) next.add(repo.externalId);
                      else next.delete(repo.externalId);
                      return next;
                    });
                  }}
                >
                  {review ? (
                    <span className="repository-choice">
                      <bdi>{repo.fullName}</bdi>
                      <small>
                        {interfaceCopy(
                          selectedRepositories.has(repo.externalId)
                            ? '已选择，点击取消'
                            : '点击选择此仓库'
                        )}
                      </small>
                    </span>
                  ) : (
                    repo.fullName
                  )}
                </Checkbox>
              ))}
            </div>
          ) : (
            <p>{interfaceCopy('这个账号没有可选择的仓库。')}</p>
          )}
          {repositoryPage.hasMore && (
            <Button
              type="text"
              onClick={() => void run(() => loadRepositories(repositoryPage.page + 1))}
            >
              {interfaceCopy('加载更多仓库')}
            </Button>
          )}
        </fieldset>
      ) : (
        busy && <ContentState busy title={interfaceCopy('正在读取仓库…')} />
      )}
    </>
  );
  const actions = status && (
    <>
      {selecting ? (
        <>
          <div className="repository-authorization-actions">
            {cancelButton}
            <PrimaryActionButton
              disabled={disabled || !repositoryPage || !selectedRepositories.size}
              loading={busy}
              onClick={() => void run(() => complete([...selectedRepositories]))}
            >
              {interfaceCopy(review ? '保存选择' : '保存仓库访问权限')}
            </PrimaryActionButton>
          </div>
        </>
      ) : installing ? (
        <>
          <div className="repository-authorization-actions">
            {cancelButton}
            <Button disabled={disabled} loading={busy} onClick={() => void run(checkInstallation)}>
              {interfaceCopy('检查仓库访问权限')}
            </Button>
            {installation && (
              <Button
                type="primary"
                href={installation}
                target="_blank"
                rel="noreferrer"
                icon={<ExternalLink size={16} aria-hidden />}
              >
                {interfaceCopy('在 GitHub 选择仓库')}
              </Button>
            )}
          </div>
        </>
      ) : waitingForConsent ? (
        <>
          <div className="repository-authorization-actions">
            {cancelButton}
            {review && (
              <Button
                type={url ? 'default' : 'primary'}
                disabled={busy || disabled}
                onClick={() => pollSignal.notify()}
              >
                {interfaceCopy('检查状态')}
              </Button>
            )}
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
            {connectionId && installation && (
              <Button href={installation} target="_blank" rel="noreferrer">
                {interfaceCopy('在 GitHub 选择仓库')}
              </Button>
            )}
            {!status.mode && (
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
            )}
            <Button
              type="primary"
              icon={
                review ? (
                  <ArrowUpRight size={14} aria-hidden />
                ) : (
                  <ExternalLink size={16} aria-hidden />
                )
              }
              iconPlacement={review ? 'end' : 'start'}
              loading={busy}
              disabled={disabled}
              onClick={() =>
                void run(async () => {
                  delivered.current = false;
                  attempt.current = undefined;
                  setRepositoryPage(undefined);
                  setSelectedRepositories(new Set());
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
              {problemTitle && review
                ? interfaceCopy('重新授权')
                : connectionId
                  ? interfaceCopy('重新授权 {{v0}}', { v0: name })
                  : review && status.mode === 'github-app'
                    ? interfaceCopy('选择仓库')
                    : interfaceCopy('连接 {{v0}}', { v0: name })}
            </Button>
          </div>
        )
      )}
    </>
  );
  const permissions = (
    <dl className="repository-authorization-permissions">
      <div>
        <dt>
          <KeyRound size={18} aria-hidden />
          {interfaceCopy('{{v0}} 授权范围', { v0: name })}
        </dt>
        <dd>{status?.permissionSummary ?? interfaceCopy('按应用声明请求授权范围。')}</dd>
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
  );
  const content = (
    <div className="repository-authorization">
      {!status && !error && <ContentState busy title={interfaceCopy('正在读取授权状态…')} />}
      {status && !selecting && !installing && !review && permissions}
      {!review && selection}
      {!review && installing && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('在 GitHub 安装 KeeCo 应用时选择仓库。组织仓库可能需要管理员批准。')}
        </StatusNotice>
      )}
      {!review && waitingForConsent && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('等待 {{v0}} 授权', { v0: name })}
        </StatusNotice>
      )}
      {!review && actions}
      {(problem || (unavailable && !reviewTokenFallback)) && (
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
            !status?.mode &&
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
          id={fieldId}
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
          {!reviewTokenFallback && (
            <div className="repository-authorization-actions">
              {status?.available && preferToken && (
                <Button
                  type="text"
                  disabled={disabled || tokenBusy}
                  onClick={() => {
                    setPreferToken(false);
                    setToken('');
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
          )}
        </form>
      )}
    </div>
  );
  if (!review) return content;
  const domain = provider === 'github' ? 'github.com' : 'gitee.com';
  const title = interfaceCopy(
    selecting
      ? '选择 Gitee 仓库'
      : problemTitle
        ? '{{v0}} 授权未完成'
        : phase === 'waiting'
          ? '正在连接 {{v0}}'
          : connectionId
            ? '重新授权 {{v0}}'
            : '连接 {{v0}}',
    { v0: name }
  );
  return (
    <ConnectionReview
      logo={review.logo}
      domain={domain}
      title={title}
      phase={phase}
      beforeLines={selection}
      hint={
        selecting ? (
          selectedRepositories.size ? (
            interfaceCopy('已选择 {{count}} 个仓库', { count: selectedRepositories.size })
          ) : (
            interfaceCopy('选择允许 KeeCo 读取的仓库')
          )
        ) : waitingForConsent ? (
          interfaceCopy('等待 {{v0}} 授权', { v0: name })
        ) : problemTitle ? (
          interfaceCopy('授权未完成，请重试。')
        ) : reviewTokenFallback ? (
          <>
            {interfaceCopy('此服务的网页授权尚未启用。')}
            {!preferToken && (
              <IconButton
                label={interfaceCopy('重新检查网页授权')}
                type="text"
                size="small"
                icon={<RefreshCw size={14} aria-hidden />}
                disabled={disabled}
                loading={busy}
                onClick={() =>
                  void run(async () => {
                    await load();
                  })
                }
              />
            )}
          </>
        ) : (
          status?.permissionSummary || interfaceCopy('按应用声明请求授权范围。')
        )
      }
      lines={[
        ...(reviewTokenFallback && !preferToken
          ? [
              [
                KeyRound,
                interfaceCopy('{{v0}} 个人访问令牌', { v0: name }),
                status.permissionSummary || interfaceCopy('按应用声明请求授权范围。')
              ] as const
            ]
          : []),
        ...(problemTitle && managed
          ? [
              [
                Clock3,
                interfaceCopy('请使用新链接'),
                interfaceCopy('关闭旧网页，重新发起授权。')
              ] as const
            ]
          : managed && !selecting
            ? [
                [
                  GitBranch,
                  interfaceCopy(
                    status.mode === 'github-app' ? '在 GitHub 安装应用并选择仓库' : '选择仓库'
                  ),
                  interfaceCopy(
                    status.mode === 'github-app'
                      ? '组织仓库可能需要管理员批准。'
                      : '完成账号授权后，选择允许 KeeCo 读取的仓库。'
                  )
                ] as const
              ]
            : []),
        [
          ShieldCheck,
          interfaceCopy(selecting ? '只读仓库与分支' : 'KeeCo 使用的权限'),
          interfaceCopy(
            connectionId
              ? '沿用此连接已授权的操作。'
              : selecting
                ? '仅对选中的仓库生效。'
                : '初次连接仅启用仓库和分支读取。'
          )
        ],
        [
          LockKeyhole,
          interfaceCopy('写入前单独确认'),
          interfaceCopy('推送或创建拉取请求前，由你审阅。')
        ]
      ]}
      actions={
        <>
          {!waitingForConsent && !selecting && !installing && (
            <Button variant="outlined" disabled={busy || tokenBusy} onClick={review.onClose}>
              {interfaceCopy('取消')}
            </Button>
          )}
          {actions}
          {reviewTokenFallback &&
            (preferToken ? (
              <PrimaryActionButton
                form={fieldId}
                htmlType="submit"
                loading={tokenBusy}
                disabled={disabled || !tokenReady}
              >
                {interfaceCopy('使用令牌连接')}
              </PrimaryActionButton>
            ) : (
              <Button
                type="primary"
                disabled={disabled || busy}
                onClick={() => setPreferToken(true)}
              >
                {interfaceCopy('使用访问令牌')}
              </Button>
            ))}
        </>
      }
    >
      {content}
    </ConnectionReview>
  );
}
