import type { AccountReview } from '@keeco/shared/pluginUI/workspaceConnections';
import { ConnectionReview } from '@keeco/shared/pluginUI/connectionAccounts';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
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
import { Alert, Button, Checkbox, PrimaryActionButton } from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { createPollSignal, keepUnchangedJson, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ManagedConnection, RemoteRepositoryPage, RepositoryProvider } from '@keeco/contracts';
import { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import {
  officialAuthorizeUrl,
  isRepositoryProvider,
  repositoryProviderName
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
  const [status, setStatus] = useState<Status>();
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState<string | Error>('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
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
  const load = useCallback(
    async (isCurrent?: () => boolean) => {
      const next = await apiGet<Status>(path);
      if (isCurrent && !isCurrent()) return next;
      const presentation = {
        available: next.available,
        title: next.title,
        authorizationEndpoint: next.authorizationEndpoint,
        permissionSummary: next.permissionSummary,
        mode: next.mode,
        installationUrl: next.installationUrl
      };
      if (
        attempt.current &&
        ((next.attemptId && attempt.current !== next.attemptId) ||
          (waiting.current && next.phase === 'idle'))
      ) {
        waiting.current = false;
        const changed: Status = {
          ...presentation,
          phase: 'idle',
          error: '授权请求已变化，请重新授权。'
        };
        if (mounted.current) {
          setStatus((prev) => (prev ? keepUnchangedJson(prev, changed) : changed));
          setError('');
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
    },
    [path, connectionId]
  );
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
      if (mounted.current) setError(cause instanceof Error ? cause : '授权未完成，请重试。');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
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
      if (mounted.current) {
        const next = await load().catch(() => undefined);
        if (next?.phase === 'installation' || (next?.phase === 'failed' && next.error)) return;
      }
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
  async function start(reserved: ReturnType<typeof reserveAuthorizationWindow>) {
    delivered.current = false;
    attempt.current = undefined;
    setRepositoryPage(undefined);
    setSelectedRepositories(new Set());
    popup.current = reserved;
    try {
      const result = await apiCommand<{ authorizeUrl: string; attemptId: string }>(path, {
        action: 'start',
        ...(connectionId ? { connectionId } : {})
      });
      attempt.current = result.attemptId;
      if (!mounted.current) {
        await apiCommand(path, { action: 'cancel', attemptId: result.attemptId });
        return;
      }
      waiting.current = true;
      const target = safeUrl(provider, status?.authorizationEndpoint, result.authorizeUrl);
      if (!target) throw new Error('授权地址无效，请重试。');
      reserved.navigate(target);
      await load();
    } finally {
      reserved.cancel();
      popup.current = null;
    }
  }
  async function cancel() {
    await apiCommand(path, { action: 'cancel', attemptId: attempt.current });
    waiting.current = false;
    setSelectedRepositories(new Set());
    setRepositoryPage(undefined);
    attempt.current = undefined;
    popup.current?.cancel();
    if (review) review.onClose();
    else await load();
  }
  useEffect(() => {
    if (status?.phase !== 'selection') return;
    waiting.current = true;
    void run(() => loadRepositories(1));
  }, [status?.phase]);
  const [retryEpoch, setRetryEpoch] = useState(0);
  const pollSignal = useMemo(() => createPollSignal(), []);
  const installing = status?.phase === 'installation';
  const shouldPoll = Boolean(status && (installing || pollingPhases.includes(status.phase)));
  useEffect(() => {
    if (shouldPoll) waiting.current = true;
  }, [shouldPoll, status?.phase]);
  useIdlePoll({
    enabled: shouldPoll && !disabled,
    immediate: !installing,
    signal: pollSignal,
    resetKey: `${path}:${connectionId ?? ''}:${status?.phase ?? ''}:${retryEpoch}`,
    intervalMs: installing ? 5000 : 1500,
    idleIntervalsMs: installing ? [5000] : [1500, 3000, 6000],
    maxErrorIntervalMs: 15000,
    wakeOnFocus: true,
    poll: async ({ signal }) => {
      const current = attempt.current;
      const isCurrent = () =>
        !signal.aborted &&
        mounted.current &&
        waiting.current &&
        !pending.current &&
        current === attempt.current;
      if (!isCurrent()) return 'active';
      const previous = statusRef.current;
      if (installing) setChecking(true);
      let checkError = interfaceCopy('连接状态暂未更新，正在自动重试。');
      try {
        if (installing) {
          // A failed check can still advance or expire the attempt on the host.
          const result = await apiCommand<{ installed: boolean }>(path, {
            action: 'check-installation',
            attemptId: current
          }).catch((cause: unknown) => {
            if (cause instanceof ApiError) checkError = cause.message;
            return undefined;
          });
          if (!isCurrent()) return 'active';
          if (result?.installed === false) {
            setStatus((value) =>
              value?.phase === 'installation' && value.error ? { ...value, error: '' } : value
            );
            setError('');
            return 'idle';
          }
        }
        const next = await load(isCurrent);
        if (!isCurrent()) return 'active';
        if (installing && next.phase === 'installation' && !next.error) {
          setError(checkError);
          return 'idle';
        }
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
      } catch (cause) {
        if (isCurrent()) setError(installing ? checkError : '无法读取授权状态，请重试。');
        throw cause;
      } finally {
        if (installing && mounted.current) setChecking(false);
      }
    }
  });
  const waitingForConsent = status && pollingPhases.includes(status.phase);
  const selecting = status?.phase === 'selection';
  const installation = githubInstallationUrl(status?.installationUrl);
  const name =
    status?.title ?? (isRepositoryProvider(provider) ? repositoryProviderName(provider) : provider);
  const url = safeUrl(provider, status?.authorizationEndpoint, status?.authorizeUrl);
  const problem =
    (error instanceof Error ? error.message : error) ||
    (status?.error && interfaceCopy(status.error));
  const checkFailed = installing && !!problem;
  const checkTitle = interfaceCopy('暂时无法确认仓库权限');
  const initialWindow = useRef(review?.authorizationWindow);
  useEffect(() => {
    const reserved = initialWindow.current;
    if (!reserved || (!status && !error)) return;
    initialWindow.current = undefined;
    if (!status?.available || disabled || error || checkFailed) return reserved.cancel();
    if (status.phase === 'pending' && url) return reserved.navigate(url);
    if (installing && installation) return reserved.navigate(installation);
    if (waitingForConsent || selecting) return reserved.cancel();
    void run(() => start(reserved));
  }, [status, error, disabled]);
  if (error instanceof ApiError && apiProblemCode(error) === 'plugin_unavailable') {
    const openPlugin = (
      <Link
        to={'/market/plugins?plugin=' + encodeURIComponent('@keeco/plugins/' + provider)}
        onClick={review?.onClose}
      >
        {interfaceCopy('查看插件 {{v0}}', { v0: name })}
      </Link>
    );
    const hint = interfaceCopy('启用插件后可连接账号。');
    if (!review)
      return (
        <StatusNotice tone="warning" role="alert">
          {hint} {openPlugin}
        </StatusNotice>
      );
    return (
      <ConnectionReview
        logo={review.logo}
        title={interfaceCopy('{{v0}} 插件暂不可用', { v0: name })}
        phase="failed"
        domain="KeeCo"
        hint={hint}
        lines={[]}
        actions={
          <>
            <Button type="text" onClick={review.onClose}>
              {interfaceCopy('取消')}
            </Button>
            {openPlugin}
          </>
        }
      />
    );
  }
  const unavailable = status && !status.available && !waitingForConsent;
  const reviewUnavailable = !!review && unavailable && !problem;
  const cancelButton = (
    <Button
      type="text"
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
      loading={busy || checking}
      onClick={() => {
        if (installing) return pollSignal.notify();
        void run(async () => {
          if (selecting && !repositoryPage) await loadRepositories(1);
          else {
            await load();
            setRetryEpoch((value) => value + 1);
          }
        });
      }}
    >
      {interfaceCopy(reviewUnavailable ? '重新检查网页授权' : '重试')}
    </Button>
  );

  const managed = !!status?.mode;
  const problemTitle =
    status?.phase === 'failed' || !!(problem && !waitingForConsent && !selecting && !installing);
  const phase =
    problemTitle || checkFailed ? 'failed' : waitingForConsent || installing ? 'waiting' : 'review';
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
  const reopen = installing ? installation : url;
  const waitingForUser = installing || waitingForConsent;
  const manageRepositories = connectionId && installation && !waitingForUser && (
    <Button
      type="link"
      href={installation}
      target="_blank"
      rel="noreferrer"
      icon={<ArrowUpRight size={14} aria-hidden />}
      iconPlacement="end"
    >
      {interfaceCopy('在 GitHub 选择仓库')}
    </Button>
  );
  const actions = status && (selecting || waitingForUser || status.available) && (
    <div className="repository-authorization-actions">
      {selecting || waitingForUser
        ? cancelButton
        : review && (
            <Button type="text" disabled={busy} onClick={review.onClose}>
              {interfaceCopy('取消')}
            </Button>
          )}
      {selecting ? (
        <PrimaryActionButton
          disabled={disabled || !repositoryPage || !selectedRepositories.size}
          loading={busy}
          onClick={() => void run(() => complete([...selectedRepositories]))}
        >
          {interfaceCopy(review ? '保存选择' : '保存仓库访问权限')}
        </PrimaryActionButton>
      ) : checkFailed ? (
        retry
      ) : waitingForUser ? (
        reopen && (
          <Button
            variant="outlined"
            href={reopen}
            target="_blank"
            rel="noreferrer"
            icon={<ArrowUpRight size={16} aria-hidden />}
            iconPlacement="end"
          >
            {review
              ? interfaceCopy('重新打开')
              : installing
                ? interfaceCopy('在 GitHub 选择仓库')
                : interfaceCopy('打开 {{v0}} 授权', { v0: name })}
          </Button>
        )
      ) : (
        <Button
          type="primary"
          icon={
            review ? <ArrowUpRight size={14} aria-hidden /> : <ExternalLink size={16} aria-hidden />
          }
          iconPlacement={review ? 'end' : 'start'}
          loading={busy}
          disabled={disabled}
          onClick={() => void run(() => start(reserveAuthorizationWindow()))}
        >
          {problemTitle && review
            ? interfaceCopy('重新授权')
            : connectionId
              ? interfaceCopy('重新授权 {{v0}}', { v0: name })
              : interfaceCopy('连接 {{v0}}', { v0: name })}
        </Button>
      )}
    </div>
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
      {!review && installing && !checkFailed && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('在 GitHub 安装 KeeCo 应用时选择仓库。组织仓库可能需要管理员批准。')}
        </StatusNotice>
      )}
      {!review && waitingForConsent && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('等待 {{v0}} 授权', { v0: name })}
        </StatusNotice>
      )}
      {manageRepositories}
      {!review && actions}
      {!(checkFailed && review) && (problem || unavailable) && (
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
          type={problem && !checkFailed ? 'error' : 'warning'}
          title={checkFailed ? checkTitle : problem || interfaceCopy('此服务的网页授权尚未启用。')}
          description={
            checkFailed
              ? problem
              : !problem &&
                interfaceCopy('请在服务端配置 {{v0}} 网页授权，然后重试。', { v0: name })
          }
          action={reviewUnavailable || checkFailed ? undefined : retry}
        />
      )}
    </div>
  );
  if (!review) return content;
  const domain = provider === 'github' ? 'github.com' : 'gitee.com';
  const title = interfaceCopy(
    selecting
      ? '选择 Gitee 仓库'
      : installing
        ? '在 GitHub 选择仓库'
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
      title={checkFailed ? checkTitle : title}
      phase={phase}
      beforeLines={selection}
      hint={
        checkFailed
          ? problem
          : selecting
            ? selectedRepositories.size
              ? interfaceCopy('已选择 {{count}} 个仓库', { count: selectedRepositories.size })
              : interfaceCopy('选择允许 KeeCo 读取的仓库')
            : installing
              ? interfaceCopy('选好仓库后，KeeCo 会自动完成连接。')
              : waitingForConsent
                ? interfaceCopy('等待 {{v0}} 授权', { v0: name })
                : problemTitle
                  ? interfaceCopy('授权未完成，请重试。')
                  : status?.permissionSummary || interfaceCopy('按应用声明请求授权范围。')
      }
      lines={[
        ...(problemTitle && managed
          ? [
              [
                Clock3,
                interfaceCopy('请使用新链接'),
                interfaceCopy('关闭旧网页，重新发起授权。')
              ] as const
            ]
          : managed && !selecting && !installing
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
          {!actions && (
            <Button type="text" disabled={busy} onClick={review.onClose}>
              {interfaceCopy('取消')}
            </Button>
          )}
          {actions}
          {reviewUnavailable && retry}
        </>
      }
    >
      {content}
    </ConnectionReview>
  );
}
