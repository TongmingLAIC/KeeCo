import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type ReactNode
} from 'react';
import { Button, ContentState } from '@keeco/components/basic/index';
import {
  ManagementScopeContext,
  ManagementToolbarContext
} from '@keeco/shared/auth/ManagementScopeContext';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientContext, QueryClientProvider } from '@tanstack/react-query';
import { createReadCache, refetchFailedReadsOnRecovery } from '@keeco/shared/hooks/querySupport';
import { AuthContext, type AuthUser } from '@keeco/shared/auth/AuthContext';
import { apiRequest } from '@keeco/shared/api/client';
import { getSessionGeneration } from '@keeco/shared/api/session';
import { ApiError } from '@keeco/shared/api/errors';
import {
  MANAGEMENT_SESSION_EXPIRED,
  getManagementGeneration,
  beginManagementCredentialSelection
} from '@keeco/shared/api/credentialAudience';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import {
  listenForScopeChanges,
  scopesChanged,
  useManagementScopes,
  type ManagementStatus,
  type ManagementScope
} from '@keeco/shared/auth/useManagementScopes';
import { ManagementScopePrompt } from './ManagementScopePrompt';
import type { ManagementDraftActions } from '@keeco/shared/auth/managementDrafts';
import '@keeco/components/advanced/auth/ManagementCredentialBoundary.css';

type Scope = ManagementScope;
type Status = ManagementStatus & { active: Scope | null };
const endpoint = '/api/v1/auth/management-session';

type BoundaryProps = {
  children: ReactNode;
  scope?: 'tenant' | 'platform';
  toolbarInShell?: boolean;
  requestedTenant?: string;
  marketPackageKey?: string;
  entryBackdrop?: ReactNode;
  inlinePrompt?: boolean;
  chooseManagementScope?: boolean;
  onCancel?: () => void;
};

function ScopedQueries({ children, tenantId }: { children: ReactNode; tenantId: string }) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const release = beginManagementCredentialSelection(tenantId);
    setReady(true);
    return release;
  }, [tenantId]);
  const parent = useContext(QueryClientContext);
  const [client] = useState(
    () =>
      new QueryClient({
        queryCache: createReadCache(),
        defaultOptions: parent?.getDefaultOptions() ?? {}
      })
  );
  useEffect(() => {
    const release = refetchFailedReadsOnRecovery(client);
    return () => {
      release();
      client.clear();
    };
  }, [client]);
  return <QueryClientProvider client={client}>{ready && children}</QueryClientProvider>;
}

/** Identity changes always invalidate the subtree, including pending issuance. */
export function ManagementCredentialBoundary(props: BoundaryProps) {
  const auth = useContext(AuthContext);
  return (
    <ManagementRequest
      key={JSON.stringify([auth?.user?.accountId, auth?.user?.ownerId, props.scope])}
      {...props}
    />
  );
}

function ManagementRequest(props: BoundaryProps) {
  const verifiedTenant = useRef<string | undefined>(undefined);
  const [binding, setBinding] = useState({ request: props.requestedTenant, generation: 0 });
  if (binding.request !== props.requestedTenant) {
    // Adding/removing the already verified tenant in an ordinary URL keeps its tabs and drafts.
    const sameGrant =
      verifiedTenant.current !== undefined &&
      (props.requestedTenant === undefined || props.requestedTenant === verifiedTenant.current);
    setBinding({
      request: props.requestedTenant,
      generation: binding.generation + (sameGrant ? 0 : 1)
    });
  }
  return <ManagementEntry key={binding.generation} verifiedTenant={verifiedTenant} {...props} />;
}

function ManagementEntry({
  children,
  scope,
  requestedTenant,
  marketPackageKey,
  verifiedTenant,
  toolbarInShell = false,
  entryBackdrop,
  inlinePrompt,
  chooseManagementScope,
  onCancel
}: BoundaryProps & { verifiedTenant: RefObject<string | undefined> }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const auth = useContext(AuthContext);
  const foreground = useDesktopWindow()?.foreground !== false;
  const [status, setStatus] = useState<
    (Status & { hasPlatform: boolean; hasEnterprise: boolean }) | null
  >(null);
  const [switching, setSwitching] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const autoEnter = useRef(
    !chooseManagementScope && location.state?.chooseManagementScope !== true
  );
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const activeGrant = useRef<Scope | null>(null);
  const changing = useRef(false);
  const retryEntry = useCallback(() => setRetry((value) => value + 1), []);
  const allowed = useCallback(
    (item: Scope) => {
      if (scope === 'platform') return !item.tenantId;
      if (scope !== 'tenant') return true;
      return (
        Boolean(item.tenantId) &&
        (requestedTenant === undefined || item.tenantId === requestedTenant)
      );
    },
    [scope, requestedTenant]
  );
  const previousRequest = useRef(requestedTenant);
  useEffect(() => {
    let live = true;
    let generation = 0;
    if (!foreground) return;
    let pending = false;
    let invalidated = false;
    const load = (background = false) => {
      if (background && (pending || changing.current)) return;
      const previous = activeGrant.current;
      const current = ++generation;
      pending = true;
      let received = false;
      if (!background) {
        setError('');
        setSwitching(false);
        setBusy(false);
        setStatus(null);
      }
      void apiRequest<Status>(endpoint)
        .then(async (result) => {
          if (!live || current !== generation || invalidated) return;
          received = true;
          const scopes = result.scopes.filter(allowed);
          const matches = (item: Scope, grant: Scope | null) =>
            item.userId === grant?.userId && item.tenantId === grant.tenantId;
          const verified = result.active && scopes.some((item) => matches(item, result.active));
          let active =
            verified &&
            result.active &&
            (previous ? matches(result.active, previous) : autoEnter.current)
              ? result.active
              : null;
          // Refresh only the previously verified principal. Revocation must not select another enterprise.
          const target = previous
            ? scopes.find((item) => matches(item, previous))
            : !background && scopes.length === 1
              ? scopes[0]
              : undefined;
          if (!active && target && autoEnter.current) {
            setStatus(null);
            setBusy(true);
            const issued = await apiRequest<{ active: Scope }>(endpoint, {
              method: 'POST',
              body: { tenantId: target.tenantId }
            });
            if (!live || current !== generation || invalidated) return;
            if (!matches(target, issued.active))
              throw new Error('Issued scope differs from requested grant');
            active = issued.active;
          }
          setRefreshFailed(false);
          setError('');
          setBusy(false);
          if (!active) setSwitching(false);
          setStatus({
            ...result,
            scopes,
            active,
            hasPlatform: result.scopes.some((item) => !item.tenantId),
            hasEnterprise: result.scopes.some((item) => !!item.tenantId)
          });
        })
        .catch((cause) => {
          if (!live || current !== generation) return;
          setBusy(false);
          if (
            background &&
            previous &&
            !received &&
            !(cause instanceof ApiError && cause.status >= 400 && cause.status < 500)
          ) {
            setRefreshFailed(true);
            return;
          }
          setStatus(null);
          setError('暂时无法读取管理授权，请重试。');
        })
        .finally(() => {
          if (!live || current !== generation) return;
          pending = false;
          if (invalidated) {
            invalidated = false;
            load(background);
          }
        });
    };
    const expire = () => load();
    const refresh = () => {
      if (pending) invalidated = true;
      else load(true);
    };
    const resume = () => {
      if (document.visibilityState !== 'hidden') load(true);
    };
    const sameActiveRequest =
      previousRequest.current !== requestedTenant &&
      verifiedTenant.current !== undefined &&
      (requestedTenant === undefined || requestedTenant === verifiedTenant.current);
    previousRequest.current = requestedTenant;
    if (!sameActiveRequest) load();
    window.addEventListener(MANAGEMENT_SESSION_EXPIRED, expire);
    const unsubscribe = listenForScopeChanges(refresh);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      live = false;
      window.removeEventListener(MANAGEMENT_SESSION_EXPIRED, expire);
      unsubscribe();
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [
    auth?.user?.ownerId,
    auth?.user?.accountId,
    allowed,
    foreground,
    retry,
    requestedTenant,
    verifiedTenant
  ]);
  const active = status?.active;
  useLayoutEffect(() => {
    activeGrant.current = active ?? null;
    verifiedTenant.current = active?.tenantId;
    return () => {
      verifiedTenant.current = undefined;
    };
  }, [active, verifiedTenant]);

  async function unlock(selected: Scope) {
    if (busy || changing.current) return;
    changing.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await apiRequest<{ active: Scope }>(endpoint, {
        method: 'POST',
        body: { tenantId: selected.tenantId }
      });
      if (result.active.tenantId !== selected.tenantId || result.active.userId !== selected.userId)
        throw new Error('Issued scope differs from selected grant');
      setStatus((current) =>
        current && current === status ? { ...current, active: result.active } : current
      );
    } catch {
      setError('暂时无法进入管理，请重试；若授权已变更，请联系企业管理员。');
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }
  const draftGuard = useRef<ManagementDraftActions | null>(null);
  async function leaveManagement() {
    if (changing.current) return;
    const account = getSessionGeneration();
    const selection = getManagementGeneration();
    changing.current = true;
    try {
      setBusy(true);
      await apiRequest(endpoint, { method: 'DELETE' });
      if (account !== getSessionGeneration() || selection !== getManagementGeneration()) return;
      autoEnter.current = false;
      window.dispatchEvent(new Event(MANAGEMENT_SESSION_EXPIRED));
    } catch {
      setError('暂时无法退出管理，请重试。');
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }
  if (!foreground) return null;
  if (active && allowed(active) && auth?.user) {
    const choose = async (next: Scope) => {
      setSwitching(false);
      const drafts = draftGuard.current;
      if (drafts && !(await drafts.confirm('scope'))) return;
      const enter = () =>
        navigate(
          next.tenantId ? '/tenant?' + new URLSearchParams({ tid: next.tenantId }) : '/center',
          { replace: true }
        );
      if (drafts) drafts.navigate(enter);
      else enter();
      if (next.tenantId === active.tenantId)
        window.dispatchEvent(new Event(MANAGEMENT_SESSION_EXPIRED));
    };

    // Projection is restricted to the management subtree; the user's account
    // and ordinary use context are unchanged outside this boundary.
    const user: AuthUser = {
      ...auth.user,
      id: active.userId,
      tenantId: active.tenantId,
      roles: active.roles as AuthUser['roles']
    };
    const toolbar = (
      <div className="management-credential-toolbar" aria-label={interfaceCopy('当前管理范围')}>
        <span>{active.name}</span>
        <Button type="text" loading={busy} onClick={() => void leaveManagement()}>
          {interfaceCopy('退出管理 / 切换范围')}
        </Button>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    );
    return (
      <AuthContext.Provider value={{ ...auth, user }}>
        <ManagementToolbarContext.Provider
          value={
            toolbarInShell
              ? {
                  name: active.name,
                  tenantId: active.tenantId,
                  draftGuard,
                  busy,
                  chooseScope: () => setSwitching(true),
                  chooseEnterprise: active.tenantId
                    ? (next) => {
                        if (next.tenantId && next.tenantId !== active.tenantId) void choose(next);
                      }
                    : undefined
                }
              : null
          }
        >
          <div className="management-credential-content">
            {refreshFailed && (
              <StatusNotice tone="warning" role="status">
                {interfaceCopy('暂时无法核实管理权限，已保留当前页面。')}
                <Button type="link" onClick={() => window.dispatchEvent(new Event(scopesChanged))}>
                  {interfaceCopy('重新读取授权')}
                </Button>
              </StatusNotice>
            )}
            {!toolbarInShell && toolbar}
            <ManagementScopeContext.Provider
              value={{
                tenantId: active.tenantId,
                clientModule: active.clientModule,
                reload: retryEntry,
                kind: active.kind,
                hasPlatform: status.hasPlatform,
                hasEnterprise: status.hasEnterprise
              }}
            >
              <ScopedQueries
                tenantId={active.tenantId}
                key={JSON.stringify([
                  active.userId,
                  active.tenantId,
                  active.kind,
                  [...active.roles].sort(),
                  active.clientModule?.installationId,
                  active.clientModule?.generation
                ])}
              >
                <div className="management-credential-body">{children}</div>
              </ScopedQueries>
            </ManagementScopeContext.Provider>
          </div>
        </ManagementToolbarContext.Provider>
        {switching && (
          <ManagementScopeSwitch
            current={active}
            user={auth.user}
            onChoose={choose}
            onClose={() => setSwitching(false)}
          />
        )}
      </AuthContext.Provider>
    );
  }
  const scopeName = scope === 'platform' ? '平台管理' : scope === 'tenant' ? '企业管理' : '管理';
  const installer = status?.consolePlugins?.find(
    (plugin) => plugin.installationScope === (scope === 'platform' ? 'deployment' : 'enterprise')
  );
  const packageKey = marketPackageKey ?? installer?.packageKey;
  const installations = status?.consoleInstallations?.filter((item) =>
    scope === 'platform'
      ? item.tenantId === ''
      : scope === 'tenant' &&
        !!item.tenantId &&
        (requestedTenant === undefined || item.tenantId === requestedTenant)
  );
  const unavailable =
    !status || status.scopes.length
      ? undefined
      : installations?.some((item) => item.unavailable)
        ? '已安装的控制台版本暂不可用。请在插件市场检查版本或联系管理员。'
        : installations?.length && installations.every((item) => !item.installed)
          ? scope === 'platform'
            ? '此部署尚未安装平台管理。可在插件市场安装。'
            : '此空间尚未安装控制台。可在插件市场安装。'
          : undefined;
  if (!status && !error && autoEnter.current && !retry)
    return (
      <ContentState
        busy
        title={interfaceCopy('正在读取{{v0}}授权', { v0: interfaceCopy(scopeName) })}
      />
    );
  return (
    <>
      {entryBackdrop}
      <ManagementScopePrompt
        scopeName={scopeName}
        unavailable={unavailable}
        scopes={status?.scopes}
        error={error}
        busy={busy}
        inline={inlinePrompt}
        onCancel={onCancel ?? (() => navigate('/', { replace: true }))}
        onChoose={(item) => void unlock(item)}
        onRetry={retryEntry}
        recovery={
          (scope === 'tenant' || scope === 'platform') && (
            <>
              {packageKey && (
                <Link
                  to={capabilityHref(
                    new URLSearchParams(),
                    { plugin: packageKey },
                    '/market/plugins'
                  )}
                  replace
                >
                  {interfaceCopy('前往插件市场')}
                </Link>
              )}
              {requestedTenant !== undefined && status?.hasEnterprise && (
                <Link to="/console" replace state={{ chooseManagementScope: true }}>
                  {interfaceCopy('选择其他企业')}
                </Link>
              )}
              {scope !== 'platform' && status?.hasPlatform && (
                <Link to="/platform" replace>
                  {interfaceCopy('返回平台管理')}
                </Link>
              )}
            </>
          )
        }
      />
    </>
  );
}

function ManagementScopeSwitch({
  current,
  user,
  onChoose,
  onClose
}: {
  current: Scope;
  user: AuthUser;
  onChoose: (next: Scope) => void;
  onClose: () => void;
}) {
  const grants = useManagementScopes(user, true);
  return (
    <ManagementScopePrompt
      current={current}
      scopeName="管理"
      scopes={grants.loading ? undefined : grants.scopes}
      error={grants.error ? '暂时无法读取管理授权，请重试。' : undefined}
      busy={false}
      onCancel={onClose}
      onChoose={onChoose}
      onRetry={grants.reload}
    />
  );
}
