import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Input,
  Modal,
  PrimaryActionButton,
  Radio,
  Skeleton,
  TextArea,
  Typography
} from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  AUTH_METHOD_IDS,
  type AuthMethodId,
  type ProviderAppAuthMethodsView
} from '@keeco/contracts';
import {
  listProviderAppAuthMethods,
  savePersonalProviderApp,
  type ProviderAppView,
  type ProviderCatalogEntry
} from './connectionAttempt';
import './ProviderAppSelectionDialog.css';
import { connectionScopes, connectionScopeTitles } from './connectionRows';

/** 登记选项在单选组里的值；不与真实 appId 冲突。 */
const REGISTER_CHOICE = '__register_personal_app__';

import type { OAuthRegistration } from '@keeco/shared/pluginUI/connectionDialog';
export type { OAuthRegistration };
export const methodTitles: Record<AuthMethodId, string> = {
  'device-code': '设备码授权',
  'oauth-pkce': '浏览器授权',
  'client-credentials': '应用身份授权',
  'secret-input': '凭据授权',
  cli: '命令行授权',
  mcp: 'MCP 授权'
};
const methodReasons = {
  'host-unavailable': '此设备暂不支持',
  'app-unavailable': '应用不可用',
  'secret-unavailable': '应用凭据不可用',
  'method-unavailable': '此授权方式不可用',
  'identity-mismatch': '与原连接的身份类型不一致'
};
const supportedMethod = (id: string): id is AuthMethodId =>
  (AUTH_METHOD_IDS as readonly string[]).includes(id);

/** The same app-specific choice is used for creation and original-connection reauthorization. */
export function ProviderAuthMethodSelection({
  providerId,
  appId,
  connectionId,
  requestedScopes = [],
  allowedAuthMethods,
  scopeTitles = {},
  onSelect,
  onClose
}: {
  providerId: string;
  appId: string;
  connectionId?: string;
  requestedScopes?: readonly string[];
  allowedAuthMethods?: readonly AuthMethodId[];
  scopeTitles?: Readonly<Record<string, string>>;
  onSelect(method: AuthMethodId, requestedScopes: string[]): void;
  onClose(): void;
}) {
  const binding = JSON.stringify([
    providerId,
    appId,
    connectionId,
    allowedAuthMethods,
    [...new Set(requestedScopes)].sort()
  ]);
  const requestedScopeCount = requestedScopes.length;
  const [reload, setReload] = useState(0);
  const [choice, setChoice] = useState('');
  const [state, setState] = useState<{
    binding: string;
    data?: ProviderAppAuthMethodsView;
    error?: string;
  }>({ binding });
  const callback = useRef(onSelect);
  callback.current = onSelect;
  const liveBinding = useRef(binding);
  liveBinding.current = binding;
  const currentData = useRef<ProviderAppAuthMethodsView | null>(null);
  const delivered = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    delivered.current = false;
    currentData.current = null;
    setChoice('');
    setState({ binding });
    void listProviderAppAuthMethods(providerId, appId, { connectionId, signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted || liveBinding.current !== binding) return;
        const data = allowedAuthMethods
          ? {
              ...result,
              methods: result.methods.filter(
                (method) => supportedMethod(method.id) && allowedAuthMethods.includes(method.id)
              )
            }
          : result;
        currentData.current = data;
        const available = data.methods.filter((method) => method.available);
        setState({ binding, data });
        // Empty requests can continue directly; nonempty scopes must be reviewed before begin.
        if (available.length === 1 && supportedMethod(available[0]!.id)) {
          setChoice(available[0]!.id);
          if (available[0]!.requiredScopes.length === 0 && requestedScopeCount === 0) {
            delivered.current = true;
            callback.current(available[0]!.id, []);
          }
        }
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted && liveBinding.current === binding)
          setState({
            binding,
            error: cause instanceof Error ? cause.message : interfaceCopy('授权方式读取失败。')
          });
      });
    return () => {
      currentData.current = null;
      abort.abort();
    };
  }, [providerId, appId, connectionId, binding, reload, requestedScopeCount, allowedAuthMethods]);
  const current = state.binding === binding ? state : undefined;
  const selected = current?.data?.methods.find(
    (method) => method.id === choice && method.available && supportedMethod(method.id)
  );
  const combinedScopes = [...new Set([...(selected?.requiredScopes ?? []), ...requestedScopes])];
  return (
    <div className="provider-app-selection">
      {!current?.data && !current?.error ? (
        <Skeleton active />
      ) : current.error ? (
        <Alert type="error" title={current.error} />
      ) : (
        <>
          <Radio.Group
            aria-label={interfaceCopy('授权方式')}
            className="provider-app-selection-options"
            value={choice}
            onChange={(event) => setChoice(event.target.value as string)}
          >
            {current?.data?.methods.map((method) => (
              <Radio
                key={method.id}
                value={method.id}
                disabled={!method.available || !supportedMethod(method.id)}
              >
                {interfaceCopy(
                  supportedMethod(method.id) ? methodTitles[method.id] : '不支持的授权方式'
                )}
                {method.reason && (
                  <span className="provider-app-selection-meta">
                    {interfaceCopy(methodReasons[method.reason])}
                  </span>
                )}
              </Radio>
            ))}
          </Radio.Group>
          {!current?.data?.methods.some(
            (method) => method.available && supportedMethod(method.id)
          ) && (
            <StatusNotice as="p" tone="neutral" role="status">
              {interfaceCopy('暂无可用授权方式。')}
            </StatusNotice>
          )}
          {selected && combinedScopes.length > 0 && (
            <section aria-label={interfaceCopy('授权范围')}>
              <span>{interfaceCopy('授权范围')}</span>
              <ul>
                {combinedScopes.map((scope) => (
                  <li key={scope}>{scopeTitles[scope] ?? scope}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <div className="keeco-decision-actions">
        <Button className="keeco-decision-cancel" onClick={onClose}>
          {interfaceCopy('取消')}
        </Button>
        {current?.error ? (
          <PrimaryActionButton onClick={() => setReload((value) => value + 1)}>
            {interfaceCopy('重试读取')}
          </PrimaryActionButton>
        ) : current?.data ? (
          <>
            <Button
              type="text"
              onClick={() => {
                currentData.current = null;
                setReload((value) => value + 1);
              }}
            >
              {interfaceCopy('刷新')}
            </Button>
            <PrimaryActionButton
              disabled={!selected}
              onClick={() => {
                if (
                  !delivered.current &&
                  currentData.current === current?.data &&
                  selected &&
                  supportedMethod(selected.id)
                ) {
                  delivered.current = true;
                  onSelect(selected.id, combinedScopes);
                }
              }}
            >
              {interfaceCopy('继续授权')}
            </PrimaryActionButton>
          </>
        ) : null}
      </div>
    </div>
  );
}

const clientTypeCopy: Record<string, string> = {
  public: interfaceCopy('公共客户端'),
  confidential: interfaceCopy('机密客户端')
};
const clientTypeLabel = (type: string) => clientTypeCopy[type] ?? '其他客户端类型';

function defaultClientType(
  allowed: readonly ('public' | 'confidential')[]
): 'public' | 'confidential' {
  return allowed.includes('public') ? 'public' : (allowed[0] ?? 'public');
}

/**
 * 连接发起前的应用选择（2026-10-30 个人提供方应用所有者模型）：
 * 从真实应用目录显式选择，或在目录允许时登记自己的个人应用；真实
 * 保存成功后才把新 appId 交给连接对话框。登记失败保留草稿；秘密只
 * 在失败重试期间存在，关闭、换提供方或保存成功后立即清空，不回填。
 */
export function ProviderAppSelectionDialog({
  open,
  contentOnly = false,
  allowRegistration = true,
  registration,
  onClose,
  provider,
  apps,
  appsLoading,
  appsError,
  requestedScopes,
  allowedAuthMethods,
  onRetryApps,
  onConnect,
  onAppSaved
}: {
  open: boolean;
  /** Reuse the same form inside an already open shared connection modal. */
  contentOnly?: boolean;
  allowRegistration?: boolean;
  registration?: OAuthRegistration;
  onClose(): void;
  provider: ProviderCatalogEntry;
  /** 本主体可见的应用（服务端已过滤）；重新打开时从 API 重新加载。 */
  apps: readonly ProviderAppView[];
  appsLoading: boolean;
  /** 目录读取失败：不能当成空目录进入登记，提供明确重试。 */
  appsError?: boolean | string;
  /** Explicit business scopes for recovery; otherwise use this provider's declared operations. */
  requestedScopes?: readonly string[];
  allowedAuthMethods?: readonly AuthMethodId[];
  onRetryApps?(): void;
  /** 显式选择或登记成功后进入通用连接对话框；总是携带真实 appId。 */
  onConnect(appId: string, authMethod: AuthMethodId, requestedScopes: string[]): void;
  onAppSaved?(app: ProviderAppView): void;
}) {
  useInterfaceLanguage();
  // 字段缺席（旧宿主）或为空 = 该宿主不提供个人应用登记，不能猜。
  const allowedTypes = provider.personalAppClientTypes ?? [];
  const [choice, setChoice] = useState<string>('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUris, setRedirectUris] = useState('');
  const [clientType, setClientType] = useState<'public' | 'confidential'>(
    defaultClientType(allowedTypes)
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [authTarget, setAuthTarget] = useState<ProviderAppView | null>(null);
  const savedApp = useRef<ProviderAppView | null>(null);
  // 在途保存的代次：关闭弹窗或换提供方即作废，迟到响应不得自动
  // 打开旧提供方的连接，也不得改写重开后的表单状态。
  const epochRef = useRef(0);
  const providerRef = useRef(provider.providerId);

  const activeApps = apps.filter((app) => app.status === 'active');
  const registerable = allowRegistration && allowedTypes.length > 0;
  // OAuth 授权码方式要求应用登记回调地址；设备码等方式可空。提供方
  // 声明了该方式就收集回调——`available` 依赖已就绪的应用（首次登记
  // 前恒为 false），不能据此隐藏必需字段。不替提供方编造已登记地址。
  const usesRedirectUris = provider.authMethods.some((method) => method.id === 'oauth-pkce');
  // 只有一个可用应用时直接选中；多个应用必须显式选择；目录为空且可
  // 登记时直接进入登记表单。
  const effectiveChoice =
    choice ||
    (activeApps.length === 1
      ? activeApps[0]!.appId
      : apps.length === 0 && registerable
        ? REGISTER_CHOICE
        : '');
  const registerNow = effectiveChoice === REGISTER_CHOICE;
  const redirectLines = (registration?.redirectUri ?? redirectUris)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const redirectInvalid =
    registerNow &&
    usesRedirectUris &&
    redirectLines.some((line) => {
      try {
        new URL(line);
        return false;
      } catch {
        return true;
      }
    });
  const missingRegisterInput =
    registerNow &&
    (clientId.trim().length === 0 ||
      (clientType === 'confidential' && clientSecret.trim().length === 0));

  // 关闭或换提供方：作废在途保存、清秘密；非秘密草稿保留以便失败恢复。
  useEffect(() => {
    epochRef.current += 1;
    setClientSecret('');
    setError(null);
    setBusy(false);
    setAuthTarget(null);
    if (providerRef.current !== provider.providerId) {
      providerRef.current = provider.providerId;
      setClientId('');
      setRedirectUris('');
      setChoice('');
      setClientType(defaultClientType(provider.personalAppClientTypes ?? []));
      savedApp.current = null;
    }
    if (open) setChoice(activeApps.length === 1 ? activeApps[0]!.appId : '');
  }, [open, provider.providerId]);

  useEffect(
    () => () => {
      epochRef.current += 1;
    },
    []
  );

  const submit = async () => {
    if (busy) return;
    if (redirectInvalid) {
      setError(interfaceCopy('回调地址格式无效。'));
      return;
    }
    if (!registerNow) {
      // 目录可能在保存间隙变化：陈旧选择不发起，重新显式选择。
      const chosen = activeApps.find((app) => app.appId === effectiveChoice);
      if (!chosen) return;
      setAuthTarget(chosen);
      return;
    }
    const epoch = epochRef.current;
    setBusy(true);
    setError(null);
    try {
      const { app } = await savePersonalProviderApp({
        providerId: provider.providerId,
        clientType,
        clientId: clientId.trim(),
        redirectUris: redirectLines,
        // 公共客户端没有客户端秘密可提交；机密客户端秘密只在请求里出现一次。
        ...(clientType === 'confidential' ? { clientSecret: clientSecret.trim() } : {})
      });
      // 关闭/换提供方后的迟到响应：不触碰当前表单状态、不回调、不自动连接。
      if (epochRef.current !== epoch) return;
      setClientId('');
      setClientSecret('');
      setRedirectUris('');
      onAppSaved?.(app);
      savedApp.current = app;
      setAuthTarget(app);
    } catch (cause) {
      if (epochRef.current === epoch)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (epochRef.current === epoch) setBusy(false);
    }
  };

  const appsFailed = appsError !== undefined && appsError !== false && !appsLoading;
  if (
    open &&
    !appsLoading &&
    !appsFailed &&
    !authTarget &&
    !activeApps.length &&
    !choice &&
    registration?.renderUnavailable
  ) {
    return registration.renderUnavailable(
      registerable ? () => setChoice(REGISTER_CHOICE) : undefined
    );
  }
  const nothingSelectable = !appsLoading && !appsFailed && apps.length === 0 && !registerable;
  const content = (
    <form
      className="provider-app-selection"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {appsLoading ? (
        <Skeleton loading active>
          <p />
        </Skeleton>
      ) : appsFailed ? (
        <>
          <Alert
            type="error"
            title={
              typeof appsError === 'string' && appsError
                ? appsError
                : interfaceCopy('应用目录加载失败。')
            }
          />
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            {onRetryApps ? (
              <PrimaryActionButton onClick={onRetryApps}>
                {interfaceCopy('重试')}
              </PrimaryActionButton>
            ) : null}
          </div>
        </>
      ) : (
        <>
          {apps.length > 0 ? (
            <div
              className="provider-app-selection-group"
              role="group"
              aria-label={interfaceCopy('选择应用')}
            >
              <Radio.Group
                className="provider-app-selection-options"
                value={effectiveChoice}
                onChange={(event) => {
                  setChoice(event.target.value as string);
                  setError(null);
                }}
              >
                {apps.map((app) => (
                  <Radio key={app.appId} value={app.appId} disabled={app.status !== 'active'}>
                    <span className="provider-app-selection-app">{app.clientId}</span>
                    <span className="provider-app-selection-meta">
                      {clientTypeLabel(app.clientType)}
                      {app.status !== 'active' ? ` · ${interfaceCopy('已停用')}` : ''}
                    </span>
                  </Radio>
                ))}
                {registerable ? (
                  <Radio value={REGISTER_CHOICE}>{interfaceCopy('登记个人应用')}</Radio>
                ) : null}
              </Radio.Group>
            </div>
          ) : registerable ? null : (
            <StatusNotice as="p" tone="neutral" className="provider-app-selection-hint">
              {interfaceCopy('暂无可用应用。')}
            </StatusNotice>
          )}
          {registerNow ? (
            <div className="provider-app-selection-fields">
              {usesRedirectUris && registration && (
                <>
                  <p className="provider-app-selection-hint">
                    <a href={registration.url} target="_blank" rel="noopener noreferrer">
                      {registration.label}
                    </a>{' '}
                    {registration.help}
                  </p>
                  <div className="provider-app-selection-field">
                    <span>{interfaceCopy('回调地址')}</span>
                    <Typography.Text copyable={{ text: registration.redirectUri }}>
                      {registration.redirectUri}
                    </Typography.Text>
                  </div>
                </>
              )}
              {allowedTypes.length > 1 ? (
                <div className="provider-app-selection-field">
                  <span>{interfaceCopy('客户端类型')}</span>
                  <Radio.Group
                    className="provider-app-selection-client-types"
                    value={clientType}
                    onChange={(event) => {
                      setClientType(event.target.value as 'public' | 'confidential');
                    }}
                  >
                    {allowedTypes.map((type) => (
                      <Radio key={type} value={type}>
                        {clientTypeLabel(type)}
                      </Radio>
                    ))}
                  </Radio.Group>
                </div>
              ) : null}
              <label className="provider-app-selection-field">
                <span>{interfaceCopy('客户端 ID')}</span>
                <Input
                  value={clientId}
                  autoComplete="off"
                  autoFocus
                  onChange={(event) => {
                    setClientId(event.target.value);
                  }}
                />
              </label>
              {usesRedirectUris && !registration ? (
                <label className="provider-app-selection-field">
                  <span>{interfaceCopy('回调地址（OAuth 用，每行一个）')}</span>
                  <TextArea
                    value={redirectUris}
                    rows={2}
                    autoComplete="off"
                    onChange={(event) => {
                      setRedirectUris(event.target.value);
                    }}
                  />
                </label>
              ) : null}
              {clientType === 'confidential' ? (
                <label className="provider-app-selection-field">
                  <span>{interfaceCopy('客户端秘密')}</span>
                  <Input
                    type="password"
                    value={clientSecret}
                    autoComplete="new-password"
                    onChange={(event) => {
                      setClientSecret(event.target.value);
                    }}
                  />
                </label>
              ) : null}
            </div>
          ) : null}
          {error ? <Alert type="error" title={error} /> : null}
          <div className="keeco-decision-actions">
            <Button className="keeco-decision-cancel" onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            {nothingSelectable ? null : (
              <PrimaryActionButton
                htmlType="submit"
                disabled={busy || missingRegisterInput || (!registerNow && !effectiveChoice)}
              >
                {busy && registerNow
                  ? interfaceCopy('正在保存…')
                  : registerNow
                    ? interfaceCopy('保存并连接')
                    : interfaceCopy('连接')}
              </PrimaryActionButton>
            )}
          </div>
        </>
      )}
    </form>
  );
  const authTargetValid =
    authTarget &&
    authTarget.providerId === provider.providerId &&
    (activeApps.some((app) => app.appId === authTarget.appId) ||
      (savedApp.current === authTarget &&
        !apps.some((app) => app.appId === authTarget.appId && app.status !== 'active')));
  const displayed =
    open && authTargetValid ? (
      <ProviderAuthMethodSelection
        {...(allowedAuthMethods && { allowedAuthMethods })}
        key={authTarget.appId}
        providerId={provider.providerId}
        appId={authTarget.appId}
        requestedScopes={requestedScopes ?? connectionScopes(provider, [], [], [])}
        scopeTitles={connectionScopeTitles(provider)}
        onClose={onClose}
        onSelect={(method, scopes) => onConnect(authTarget.appId, method, scopes)}
      />
    ) : (
      content
    );
  return contentOnly ? (
    displayed
  ) : (
    <Modal
      title={interfaceCopy('连接 {{v0}}', { v0: provider.title })}
      open={open}
      overlaySize="compact"
      footer={null}
      onCancel={onClose}
    >
      {displayed}
    </Modal>
  );
}
