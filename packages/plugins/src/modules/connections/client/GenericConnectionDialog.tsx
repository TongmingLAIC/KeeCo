import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { ConnectionDialogTitle } from '@keeco/components/basic/ConnectionDialogTitle';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Input,
  Modal,
  PrimaryActionButton,
  Typography
} from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type {
  AuthAttemptView,
  AuthMethodId,
  AuthStepInput,
  ConnectionIndexView
} from '@keeco/contracts';
import {
  beginConnectionAttempt,
  cancelConnectionAttempt,
  continueConnectionAttempt,
  listConnections,
  viewConnectionAttempt
} from './connectionAttempt';
import './GenericConnectionDialog.css';
import { ApiError, apiProblemCode } from '@keeco/shared/api';
import { ProviderAppRecovery } from './ProviderAppRecovery';
import { isIndexedConnection } from './connectionRows';

const confirmationKey = (view: AuthAttemptView) =>
  JSON.stringify([
    view.attemptId,
    view.providerId,
    view.appId,
    view.connectionId,
    view.authMethod,
    [...view.requestedScopes].sort(),
    view.status,
    view.expiresAt,
    view.step?.kind === 'confirm' ? [view.step.title, view.step.description] : null
  ]);

/**
 * 通用连接对话框（2026-10-30 身份、设备与连接器的插件设计 §8）：
 * 按 `AuthStep.kind` 渲染，不按提供方硬编码。设置、插件详情与会话
 * 连接卡片共用这一个组件。
 *
 * 等待可取消、失败可重试、进行中关闭即取消；秘密表单的输入在失败后
 * 保留，不因请求失败丢草稿。
 */
export function GenericConnectionDialog({
  open,
  onClose,
  providerId,
  providerTitle,
  requestedScopes,
  includeGrantedScopes = false,
  scopeTitles,
  appId,
  authMethod,
  allowedAuthMethods,
  connectionId,
  returnToKind,
  onConnected,
  contentOnly = false,
  preserveDraftOnClose = false,
  onBusyChange,
  fieldHints,
  allowAppSetup = true,
  onAppMissing,
  autoOpenAuthorization = false,
  authorizationWindow,
  renderBrowserStep,
  renderBrowserAlternative,
  renderBrowserFailure
}: {
  open: boolean;
  onClose(): void;
  providerId: string;
  providerTitle?: string;
  requestedScopes: string[];
  includeGrantedScopes?: boolean;
  scopeTitles?: Readonly<Record<string, string>>;
  /** 显式选择的提供方应用；应用切换时旧尝试作废，不串到新应用。 */
  appId?: string | null;
  /** Explicitly selected method; omission preserves server-side default selection. */
  authMethod?: AuthMethodId;
  allowedAuthMethods?: readonly AuthMethodId[];
  /** 重新授权绑定的既有连接（不是新建连接）。 */
  connectionId?: string | null;
  /** 授权完成后前端返回的位置（§6 returnTo）；设置页与插件详情按入口填。 */
  returnToKind?: 'settings' | 'session' | 'plugin-detail';
  onConnected?: (connection: ConnectionIndexView) => void;
  /** Embed the same authorization lifecycle inside an existing form dialog. */
  contentOnly?: boolean;
  /** Retain the in-memory draft only while switching panels in the same dialog. */
  preserveDraftOnClose?: boolean;
  onBusyChange?: (busy: boolean) => void;
  fieldHints?: Readonly<Record<string, { placeholder?: string; help?: string }>>;
  /** Product authorization entries use configured apps without exposing developer setup. */
  allowAppSetup?: boolean;
  /** A provider with browser registration can complete setup without exposing credentials. */
  onAppMissing?: () => void;
  /** Open the provider page once, retaining a manual link for blocked popups. */
  autoOpenAuthorization?: boolean;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | null;
  renderBrowserAlternative?: (url: string) => ReactNode;
  renderBrowserStep?: (url: string | null, userCode?: string, check?: () => void) => ReactNode;
  renderBrowserFailure?:
    ((message: string, retry: () => void, busy: boolean) => ReactNode) | undefined;
}) {
  useInterfaceLanguage();
  const fieldId = useId();
  const [appRecovery, setAppRecovery] = useState<number | null>(null);
  const missingApp = useRef(onAppMissing);
  missingApp.current = onAppMissing;
  const selectedAppRef = useRef<string | undefined>(undefined);
  const selectedMethodRef = useRef<AuthMethodId | undefined>(undefined);
  const selectedScopesRef = useRef<string[] | undefined>(undefined);
  const [attempt, setAttempt] = useState<AuthAttemptView | null>(null);
  const latestAttemptRef = useRef<AuthAttemptView | null>(null);
  const continuingRef = useRef<{ attemptId: string; epoch: number } | null>(null);
  // 完成事实：continue 直接给连接视图；轮询发现完成时从真实列表行取，
  // 取不到时退回尝试自身的事实，不编造凭据或范围。
  const [completedFacts, setCompletedFacts] = useState<{
    providerId: string;
    expiresAt: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completionPending, setCompletionPending] = useState<AuthAttemptView | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  const [values, setValues] = useState<Record<string, string>>({});
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef<string | null>(null);
  // 一次打开只自动发起一次；失败后的重试只能来自用户的“重试”，
  // 不随 busy 翻转自动重启（否则失败会变成静默循环重试）。
  const startedRef = useRef(false);
  // 当前尝试绑定的 provider/app/connection；打开中途变化时旧尝试作废。
  const bindingRef = useRef('');
  // 在途 begin/continue 的代次：关闭、换绑定或卸载即作废。迟到的
  // begin 用返回的真实 attemptId 取消，不落状态不轮询；迟到的
  // continue 不上报完成、不改写新绑定的状态。
  const epochRef = useRef(0);
  const completedCallbackRef = useRef<{ attemptId: string; epoch: number } | null>(null);
  const reportConnected = useCallback(
    (attemptId: string, connection: ConnectionIndexView) => {
      if (!onConnected) return;
      const epoch = epochRef.current;
      if (
        completedCallbackRef.current?.attemptId === attemptId &&
        completedCallbackRef.current.epoch === epoch
      )
        return;
      completedCallbackRef.current = { attemptId, epoch };
      onConnected(connection);
    },
    [onConnected]
  );
  const recoveryIsCurrent = useCallback(
    () => appRecovery !== null && epochRef.current === appRecovery,
    [appRecovery]
  );

  const stopPolling = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const finishFromPoll = useCallback(
    async (view: AuthAttemptView) => {
      stopPolling();
      let row: ConnectionIndexView | null = null;
      if (view.connectionId) {
        try {
          const list = await listConnections();
          row =
            list.connections.find(
              (candidate): candidate is ConnectionIndexView =>
                isIndexedConnection(candidate) && candidate.connectionId === view.connectionId
            ) ?? null;
        } catch {
          row = null; // 列表读失败不阻塞完成反馈；完成事实退回尝试视图。
        }
      }
      if (
        attemptRef.current !== view.attemptId ||
        (completedCallbackRef.current?.attemptId === view.attemptId &&
          completedCallbackRef.current.epoch === epochRef.current)
      )
        return;
      setCompletionPending(!row && onConnected ? view : null);
      setCompletedFacts(
        row
          ? { providerId: row.providerId, expiresAt: row.expiresAt }
          : { providerId: view.providerId, expiresAt: view.expiresAt }
      );
      if (row) reportConnected(view.attemptId, row);
    },
    [reportConnected, stopPolling, onConnected]
  );

  const schedulePoll = useCallback(
    (attemptId: string, intervalSec: number, immediate = false) => {
      stopPolling();
      timerRef.current = setTimeout(
        async () => {
          timerRef.current = null;
          if (attemptRef.current !== attemptId) return;
          try {
            const next = await viewConnectionAttempt(attemptId);
            if (attemptRef.current !== attemptId) return;
            latestAttemptRef.current = next;
            setAttempt(next);
            if (next.status === 'pending') {
              schedulePoll(
                attemptId,
                next.step?.kind === 'show-code' ? next.step.intervalSec : intervalSec
              );
            } else if (next.status === 'completed') {
              // 回调在服务端完成（如验证码页授权成功）：轮询发现完成，
              // 不能当成失败渲染。
              await finishFromPoll(next);
            }
          } catch {
            // 轮询失败保持当前状态；下一轮再试（等待不因一次网络抖动中断）。
            if (attemptRef.current === attemptId) schedulePoll(attemptId, intervalSec);
          }
        },
        immediate ? 0 : Math.max(1, intervalSec) * 1000
      );
    },
    [finishFromPoll, stopPolling]
  );

  const begin = useCallback(async () => {
    const epoch = epochRef.current;
    setBusy(true);
    setError(null);
    setCompletedFacts(null);
    setCompletionPending(null);
    try {
      const selectedAppId = selectedAppRef.current ?? appId;
      const selectedMethod = selectedMethodRef.current ?? authMethod;
      const begun = await beginConnectionAttempt({
        providerId,
        requestedScopes: selectedScopesRef.current ?? requestedScopes,
        ...(includeGrantedScopes && { includeGrantedScopes: true }),
        ...(selectedMethod !== undefined ? { authMethod: selectedMethod } : {}),
        ...(selectedAppId !== undefined && selectedAppId !== null ? { appId: selectedAppId } : {}),
        ...(connectionId !== undefined && connectionId !== null ? { connectionId } : {}),
        ...(returnToKind ? { returnTo: { kind: returnToKind } } : {})
      });
      // 关闭/换绑定/卸载后的迟到 begin：不落旧尝试、不轮询、不覆盖新
      // 绑定的状态，用返回的真实 attemptId 取消这次发起。
      if (epochRef.current !== epoch) {
        void cancelConnectionAttempt(begun.attemptId).catch(() => undefined);
        return;
      }
      attemptRef.current = begun.attemptId;
      latestAttemptRef.current = begun;
      setAttempt(begun);
      if (begun.status === 'pending') {
        const interval = begun.step?.kind === 'show-code' ? begun.step.intervalSec : 3;
        schedulePoll(begun.attemptId, interval);
      } else if (begun.status === 'completed') {
        await finishFromPoll(begun);
      }
    } catch (cause) {
      if (epochRef.current !== epoch) return;
      const code = cause instanceof ApiError ? apiProblemCode(cause) : undefined;
      if (
        code === 'app_missing' &&
        !connectionId &&
        !appId &&
        !selectedAppRef.current &&
        missingApp.current
      ) {
        missingApp.current();
      } else if (
        code === 'app_choice_required' &&
        !connectionId &&
        !appId &&
        allowedAuthMethods?.length
      ) {
        setAppRecovery(epoch);
      } else if (
        !allowAppSetup &&
        (code === 'app_missing' ||
          code === 'app_choice_required' ||
          code === 'app_secret_required' ||
          code === 'auth_method_unavailable')
      ) {
        setError(interfaceCopy('授权服务尚未配置可用应用，暂时无法授权。'));
      } else if (
        !connectionId &&
        !appId &&
        (code === 'app_missing' || code === 'app_choice_required')
      ) {
        selectedAppRef.current = undefined;
        selectedMethodRef.current = undefined;
        selectedScopesRef.current = undefined;
        setAppRecovery(epoch);
      } else setError(cause instanceof Error ? cause.message : String(cause));
      setAttempt(null);
      attemptRef.current = null;
    } finally {
      // 迟到失败不得清掉新绑定刚设置的 busy。
      if (epochRef.current === epoch) setBusy(false);
    }
  }, [
    providerId,
    requestedScopes,
    includeGrantedScopes,
    appId,
    authMethod,
    connectionId,
    returnToKind,
    schedulePoll,
    finishFromPoll,
    allowAppSetup,
    allowedAuthMethods
  ]);

  useEffect(() => {
    if (!open) {
      setAppRecovery(null);
      selectedAppRef.current = undefined;
      selectedMethodRef.current = undefined;
      selectedScopesRef.current = undefined;
      epochRef.current += 1;
      startedRef.current = false;
      bindingRef.current = '';
      stopPolling();
      const pending = attemptRef.current;
      attemptRef.current = null;
      setAttempt(null);
      setCompletedFacts(null);
      setError(null);
      if (!preserveDraftOnClose) setValues({});
      setBusy(false);
      if (pending) void cancelConnectionAttempt(pending).catch(() => undefined);
      return;
    }
    const binding = JSON.stringify([
      providerId,
      appId ?? null,
      authMethod ?? null,
      connectionId ?? null,
      includeGrantedScopes,
      [...new Set(requestedScopes)].sort()
    ]);
    if (!startedRef.current) {
      startedRef.current = true;
      bindingRef.current = binding;
      void begin();
      return;
    }
    if (bindingRef.current !== binding) {
      // 打开中途切换应用、认证方式、连接或授权范围：取消旧尝试并按新绑定重新发起，
      // 不把旧尝试或已输入的秘密带到新应用。作废旧代次：尚未返回的
      // begin/continue 迟到后不得落入新绑定。
      epochRef.current += 1;
      bindingRef.current = binding;
      setValues({});
      setAppRecovery(null);
      selectedAppRef.current = undefined;
      selectedMethodRef.current = undefined;
      selectedScopesRef.current = undefined;
      const pending = attemptRef.current;
      attemptRef.current = null;
      setAttempt(null);
      stopPolling();
      if (pending) void cancelConnectionAttempt(pending).catch(() => undefined);
      void begin();
    }
  }, [
    open,
    providerId,
    appId,
    authMethod,
    connectionId,
    requestedScopes,
    includeGrantedScopes,
    begin,
    stopPolling,
    preserveDraftOnClose
  ]);

  // 卸载：作废全部在途请求并取消已知尝试；attemptId 尚未返回的
  // begin 无从取消，靠代次校验在返回后自行取消。
  useEffect(() => {
    return () => {
      epochRef.current += 1;
      stopPolling();
      const pending = attemptRef.current;
      attemptRef.current = null;
      if (pending) void cancelConnectionAttempt(pending).catch(() => undefined);
    };
  }, [stopPolling]);

  const submitContinue = useCallback(
    async (input: AuthStepInput, confirmed?: AuthAttemptView) => {
      const attemptId = attemptRef.current;
      if (!attemptId || (confirmed && confirmed.attemptId !== attemptId)) return;
      const epoch = epochRef.current;
      if (continuingRef.current?.attemptId === attemptId && continuingRef.current.epoch === epoch)
        return;
      if (
        input.kind === 'confirm' &&
        (!confirmed ||
          !latestAttemptRef.current ||
          latestAttemptRef.current.status !== 'pending' ||
          latestAttemptRef.current.step?.kind !== 'confirm' ||
          confirmationKey(confirmed) !== confirmationKey(latestAttemptRef.current))
      ) {
        setError(interfaceCopy('授权信息已变化，请核对后再确认。'));
        return;
      }
      const pending = { attemptId, epoch };
      continuingRef.current = pending;
      setBusy(true);
      setError(null);
      try {
        const next = await continueConnectionAttempt(attemptId, input);
        // 迟到 continue：不按完成上报、不落状态、不影响新绑定。
        if (epochRef.current !== epoch || attemptRef.current !== attemptId) return;
        if ('completed' in next) {
          latestAttemptRef.current = null;
          stopPolling();
          setCompletedFacts({
            providerId: next.connection.providerId,
            expiresAt: next.connection.expiresAt
          });
          reportConnected(attemptId, next.connection);
        } else {
          latestAttemptRef.current = next;
          setAttempt(next);
          if (next.status === 'pending') {
            const interval = next.step?.kind === 'show-code' ? next.step.intervalSec : 3;
            schedulePoll(attemptId, interval);
          }
        }
      } catch (cause) {
        // 失败保留已输入的值（秘密表单不丢草稿）；迟到失败不碰新状态。
        if (epochRef.current === epoch && attemptRef.current === attemptId)
          setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (continuingRef.current === pending) continuingRef.current = null;
        if (epochRef.current === epoch && attemptRef.current === attemptId) setBusy(false);
      }
    },
    [reportConnected, schedulePoll, stopPolling]
  );

  const retry = useCallback(async () => {
    const previous = attemptRef.current;
    attemptRef.current = null;
    if (previous) void cancelConnectionAttempt(previous).catch(() => undefined);
    stopPolling();
    await begin();
  }, [begin, stopPolling]);

  const title = providerTitle
    ? interfaceCopy('连接 {{v0}}', { v0: providerTitle })
    : interfaceCopy('连接服务');
  const step = attempt?.status === 'pending' ? attempt.step : null;
  const openedAuthorizationRef = useRef<string | null>(null);
  const authorizationUrl =
    step?.kind === 'open-url' ? step.url : step?.kind === 'show-code' ? step.verificationUri : null;
  useEffect(() => {
    if (error) authorizationWindow?.cancel();
  }, [error, authorizationWindow]);
  useEffect(() => {
    if (!open || !attempt) {
      openedAuthorizationRef.current = null;
      return;
    }
    if (!autoOpenAuthorization || !authorizationUrl) return;
    const key = `${attempt.attemptId}:${authorizationUrl}`;
    if (openedAuthorizationRef.current === key) return;
    openedAuthorizationRef.current = key;
    if (authorizationWindow) authorizationWindow.navigate(authorizationUrl);
    else window.open(authorizationUrl, '_blank', 'noopener');
  }, [open, attempt, authorizationUrl, autoOpenAuthorization, authorizationWindow]);
  const displayedScopes = attempt?.requestedScopes ?? selectedScopesRef.current ?? requestedScopes;
  const browserStatus =
    open && appRecovery === null && !completedFacts && !error && (!attempt || authorizationUrl)
      ? renderBrowserStep?.(
          authorizationUrl,
          step?.kind === 'show-code' ? step.userCode : undefined,
          attempt?.status === 'pending'
            ? () => {
                // Advance the existing timer without creating a second poll in parallel.
                if (timerRef.current !== null && attemptRef.current === attempt.attemptId)
                  schedulePoll(
                    attempt.attemptId,
                    step?.kind === 'show-code' ? step.intervalSec : 3,
                    true
                  );
              }
            : undefined
        )
      : null;
  const failureCopy: Record<string, string> = {
    failed: interfaceCopy('连接未完成'),
    cancelled: interfaceCopy('已取消连接'),
    expired: interfaceCopy('授权已过期')
  };

  const terminal = attempt && ['failed', 'cancelled', 'expired'].includes(attempt.status);
  const failure = terminal
    ? (failureCopy[attempt.status] ?? interfaceCopy('连接未完成'))
    : !attempt
      ? error
      : null;
  const browserFailure =
    open && appRecovery === null && !completedFacts && failure
      ? renderBrowserFailure?.(failure, () => void retry(), busy)
      : null;

  const content = (
    <div className="generic-connection-content">
      {appRecovery === null &&
      !completedFacts &&
      !renderBrowserStep &&
      displayedScopes.length > 0 ? (
        <section className="generic-connection-scopes" aria-label={interfaceCopy('授权范围')}>
          <span>{interfaceCopy('授权范围')}</span>
          <ul>
            {displayedScopes.map((scope) => (
              <li key={scope}>{scopeTitles?.[scope] ?? scope}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {open && appRecovery !== null ? (
        <ProviderAppRecovery
          {...(allowedAuthMethods && { allowedAuthMethods })}
          allowRegistration={allowAppSetup}
          key={providerId}
          providerId={providerId}
          requestedScopes={requestedScopes}
          isCurrent={recoveryIsCurrent}
          onClose={onClose}
          onConnect={(selectedAppId, selectedMethod, selectedScopes) => {
            if (!recoveryIsCurrent()) return;
            setValues({});
            selectedAppRef.current = selectedAppId;
            selectedMethodRef.current = selectedMethod;
            selectedScopesRef.current = selectedScopes;
            setAppRecovery(null);
            void begin();
          }}
        />
      ) : completedFacts ? (
        <div className="generic-connection-dialog">
          <StatusNotice
            as="p"
            tone={completionPending ? 'warning' : 'info'}
            className="generic-connection-result"
            role="status"
          >
            {interfaceCopy(completionPending ? '授权已完成，暂时无法读取账号。' : '已连接')}
          </StatusNotice>
          {completedFacts.expiresAt ? (
            <p className="generic-connection-meta">
              {interfaceCopy('有效期至')} {new Date(completedFacts.expiresAt).toLocaleString()}
            </p>
          ) : null}
          <div className="keeco-decision-actions">
            {completionPending ? (
              <>
                <Button className="keeco-decision-cancel" onClick={onClose}>
                  {interfaceCopy('关闭')}
                </Button>
                <PrimaryActionButton
                  disabled={busy}
                  loading={busy}
                  onClick={async () => {
                    const epoch = epochRef.current;
                    setBusy(true);
                    try {
                      await finishFromPoll(completionPending);
                    } finally {
                      if (epochRef.current === epoch) setBusy(false);
                    }
                  }}
                >
                  {interfaceCopy('重试读取')}
                </PrimaryActionButton>
              </>
            ) : (
              <PrimaryActionButton onClick={onClose}>{interfaceCopy('完成')}</PrimaryActionButton>
            )}
          </div>
        </div>
      ) : browserFailure ? (
        browserFailure
      ) : terminal ? (
        <div className="generic-connection-dialog">
          <Alert type="error" title={failureCopy[attempt.status] ?? interfaceCopy('连接未完成')} />
          {attempt.failureCode ? (
            <StatusNotice as="p" tone="info" className="generic-connection-meta">
              {attempt.failureCode}
            </StatusNotice>
          ) : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('关闭')}
            </Button>
            <PrimaryActionButton disabled={busy} onClick={() => void retry()}>
              {interfaceCopy('重试')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : error && !attempt ? (
        <div className="generic-connection-dialog">
          <Alert type="error" title={error} />
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('关闭')}
            </Button>
            <PrimaryActionButton disabled={busy} onClick={() => void begin()}>
              {interfaceCopy('重试')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : browserStatus ? (
        browserStatus
      ) : !step ? (
        <div className="generic-connection-dialog">
          <StatusNotice as="p" tone="loading" role="status">
            {busy ? interfaceCopy('正在发起授权…') : interfaceCopy('正在等待…')}
          </StatusNotice>
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
          </div>
        </div>
      ) : step.kind === 'confirm' ? (
        <div className="generic-connection-dialog">
          <strong>{step.title}</strong>
          <p>{step.description}</p>
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <PrimaryActionButton
              loading={busy}
              disabled={busy}
              onClick={() => {
                if (attempt) void submitContinue({ kind: 'confirm' }, attempt);
              }}
            >
              {interfaceCopy('确认授权')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : step.kind === 'show-code' ? (
        <div className="generic-connection-dialog">
          <p>
            {interfaceCopy(
              autoOpenAuthorization
                ? '请在服务方网页确认授权。如需验证码，使用下方代码。'
                : '在打开的页面中输入以下验证码完成授权。'
            )}
          </p>
          {renderBrowserAlternative?.(step.verificationUri)}
          <Typography.Text copyable={{ text: step.userCode }}>
            <span className="generic-connection-code">{step.userCode}</span>
          </Typography.Text>
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <PrimaryActionButton
              onClick={() => {
                window.open(step.verificationUri, '_blank', 'noopener');
              }}
            >
              {interfaceCopy('打开验证页面')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : step.kind === 'open-url' ? (
        <div className="generic-connection-dialog">
          <p>{interfaceCopy('在打开的页面中完成授权后返回这里。')}</p>
          {renderBrowserAlternative?.(step.url)}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <PrimaryActionButton
              onClick={() => {
                window.open(step.url, '_blank', 'noopener');
              }}
            >
              {interfaceCopy('打开授权页面')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : step.kind === 'secret-form' ? (
        <form
          className="generic-connection-dialog"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && step.fields.every((field) => values[field.name]?.trim()))
              void submitContinue({ kind: 'secrets', values });
          }}
        >
          {step.fields.map((field) => (
            <label key={field.name} className="generic-connection-field">
              <span>{field.label}</span>
              <Input
                aria-label={field.label}
                aria-describedby={
                  fieldHints?.[field.name]?.help ? `${fieldId}-${field.name}-help` : undefined
                }
                type={field.secret ? 'password' : 'text'}
                value={values[field.name] ?? ''}
                autoComplete={field.secret ? 'new-password' : 'off'}
                disabled={busy}
                placeholder={fieldHints?.[field.name]?.placeholder}
                onChange={(event) => {
                  setValues((current) => ({ ...current, [field.name]: event.target.value }));
                }}
              />
              {fieldHints?.[field.name]?.help && (
                <span
                  id={`${fieldId}-${field.name}-help`}
                  className="generic-connection-field-help"
                >
                  {interfaceCopy(fieldHints[field.name]!.help!)}
                </span>
              )}
            </label>
          ))}
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <PrimaryActionButton
              htmlType="submit"
              loading={busy}
              disabled={busy || step.fields.some((field) => !values[field.name]?.trim())}
            >
              {interfaceCopy('连接')}
            </PrimaryActionButton>
          </div>
        </form>
      ) : step.kind === 'run-cli' ? (
        <div className="generic-connection-dialog">
          <p>{interfaceCopy('在本机终端完成登录后，点击“已完成”。')}</p>
          <Typography.Text copyable={{ text: step.command }}>
            <code className="generic-connection-command">{step.command}</code>
          </Typography.Text>
          <StatusNotice as="p" tone="info" role="status">
            {step.status === 'running'
              ? interfaceCopy('命令运行中…')
              : interfaceCopy('等待命令执行')}
          </StatusNotice>
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <PrimaryActionButton
              disabled={busy}
              onClick={() => {
                void submitContinue({ kind: 'cli-completed' });
              }}
            >
              {interfaceCopy('已完成')}
            </PrimaryActionButton>
          </div>
        </div>
      ) : (
        <div className="generic-connection-dialog">
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在等待提供方响应…')}
          </StatusNotice>
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
  if (contentOnly) return open ? content : null;
  return (
    <Modal
      forceRender
      title={<ConnectionDialogTitle>{title}</ConnectionDialogTitle>}
      open={open}
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
    >
      {content}
    </Modal>
  );
}
