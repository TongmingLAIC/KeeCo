import { useLoginDevicePresence } from './useLoginDevicePresence';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useEffect, useMemo, useState } from 'react';
import { authApi } from '../api/endpoints';
import { isMissingTenantContext } from '../api/client';
import { ApiError, apiProblemCode } from '../api/errors';
import { hostCapability } from '../host/hostCapabilities';
import {
  clearSessionHint,
  announceSessionActivation,
  getSessionFlag,
  getSessionGeneration,
  isSessionAttemptPending,
  markSessionAbsent,
  markSessionPresent,
  requestLoginCredentials,
  runSessionAttempt,
  onSessionChange
} from '../api/session';
import type { LoginResponse, LoginSurface, MeResponse } from '../api/types';
import { queryKeys } from '../hooks/queryKeys';
import type { RoleCode } from '../domain';
import { clearLoginContexts } from './loginFlow';

export interface AuthUser {
  kind?: 'account' | 'local-owner';
  defaultEnterpriseOrigin?: string;
  defaultEnterpriseName?: string;
  ownerId?: string;
  deviceId?: string;
  deviceName?: string;
  productSurface?: 'application' | 'web';
  managementAvailable?: boolean;
  unavailableFeatures?: string[];
  accountId?: string;
  id: string;
  name: string;
  email: string;
  roles: RoleCode[];
  passwordChangeRequired?: boolean;
  /** 内部归属/授权范围（来自 /me.tenantId），不是统一账号标识。 */
  tenantId?: string;
  /** 团队作用域，仅 team_owner 等团队角色使用。 */
  teamId?: string;
}

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  user: AuthUser | null;
  status: AuthStatus;
  /** 校验凭据并返回可通过 /api/v1/auth/active 激活的访问上下文。 */
  login: (email: string, password: string, rememberMe?: boolean) => Promise<LoginResponse>;
  activateLogin: (surface: LoginSurface, tenantId: string) => Promise<LoginResponse>;
  completeExternalLogin: (result: LoginResponse) => Promise<void>;
  refreshUser: () => Promise<AuthUser | null>;
  /** 登出：清空共享 session cookie 与本地租户上下文。 */
  logout: () => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

/** Map the /me wire shape into the canonical AuthUser (camelCase). */
function mapMe(me: MeResponse): AuthUser {
  if (me.kind === 'local-owner') {
    return {
      kind: 'local-owner',
      defaultEnterpriseOrigin: me.defaultEnterpriseOrigin,
      defaultEnterpriseName: me.defaultEnterpriseOrigin ? me.defaultEnterpriseName : undefined,
      ownerId: me.ownerId,
      deviceId: me.deviceId,
      deviceName: me.deviceName,
      productSurface: me.productSurface,
      managementAvailable: me.managementAvailable,
      unavailableFeatures: me.unavailableFeatures,
      id: me.scope.userId,
      tenantId: me.scope.tenantId,
      name: '',
      email: '',
      roles: me.roles ?? []
    };
  }
  return {
    kind: 'account',
    ...(me.deviceId ? { deviceId: me.deviceId } : {}),
    ...(me.productSurface ? { productSurface: me.productSurface } : {}),
    ...(me.unavailableFeatures ? { unavailableFeatures: me.unavailableFeatures } : {}),
    ...(me.accountId ? { accountId: me.accountId } : {}),
    id: me.id,
    name: me.displayName,
    email: me.email,
    roles: me.roles,
    passwordChangeRequired: me.passwordChangeRequired,
    tenantId: me.tenantId
  };
}

function requireCurrent(generation: number) {
  if (generation !== getSessionGeneration())
    throw new DOMException('Session changed', 'AbortError');
}

const identity = { queryKey: queryKeys.auth.me, exact: true };

function clearAccountData(qc: QueryClient) {
  // Removing the observed identity query would leave its subscribers
  // bound to the old account when the presence flag stays true.
  const current = qc.getQueryCache().find(identity);
  qc.removeQueries({ predicate: (query) => query !== current });
}

function reconcileIdentity(qc: QueryClient, me: MeResponse) {
  const previous = qc.getQueryData<MeResponse>(queryKeys.auth.me);
  if (!previous) return;
  const before = mapMe(previous);
  const after = mapMe(me);
  if (
    before.kind === after.kind &&
    before.accountId === after.accountId &&
    before.ownerId === after.ownerId &&
    before.tenantId === after.tenantId &&
    before.id === after.id
  )
    return;
  // The cookie can change before a sibling tab's broadcast arrives.
  clearLoginContexts();
  clearAccountData(qc);
  markSessionPresent();
}

async function readIdentity(generation: number, signal?: AbortSignal): Promise<MeResponse> {
  requireCurrent(generation);
  signal?.throwIfAborted();
  try {
    return await authApi.me({ tolerate401: true });
  } catch (error) {
    if (
      !signal?.aborted &&
      generation === getSessionGeneration() &&
      error instanceof ApiError &&
      ((error.isUnauthorized && !isMissingTenantContext(error.body)) ||
        (error.status === 403 && apiProblemCode(error) === 'account_unavailable'))
    )
      markSessionAbsent('expired');
    throw error;
  }
}

async function confirmActivatedSession(generation: number): Promise<MeResponse | undefined> {
  try {
    return await readIdentity(generation);
  } catch (error) {
    if (!isTemporaryAuthFailure(error)) throw error;
  }

  // Activation has already consumed its one-time cookie. Retry only the
  // idempotent session probe; if the development proxy briefly drops both
  // probes, the full-page navigation below will bootstrap /me again.
  try {
    return await readIdentity(generation);
  } catch (error) {
    if (!isTemporaryAuthFailure(error)) throw error;
  }
}

function isTemporaryAuthFailure(error: unknown): boolean {
  return error instanceof ApiError && ([0, 408, 429].includes(error.status) || error.status >= 500);
}

// Match the bridge's 500 ms readiness cache for the first 6 s, then back off
// for the remaining 24 s. A transport failure is not a readiness report.
const nativeReadyDelays = [...Array<number>(12).fill(500), ...Array<number>(8).fill(3000)];

export function useAuthSession() {
  const qc = useQueryClient();
  // The session token lives in an HttpOnly cookie the SPA cannot read, so we
  // can't peek at localStorage to decide whether to bootstrap. Instead probe
  // /me on mount: 200 → authenticated, 401 → unauthenticated (tolerate401 so
  // the probe surfaces cleanly rather than being treated as a hard error).
  // `sessionFlag` is the optimistic in-memory flag toggled by login/logout.
  const [sessionFlag, setSessionFlag] = useState<boolean>(true);

  // Bootstrap /me when a session might be present. tolerate401 so an expired
  // cookie during bootstrap surfaces as unauthenticated rather than thrashing.
  const native = hostCapability('mobileRuntime');
  const meQuery = useQuery({
    queryKey: queryKeys.auth.me,
    queryFn: async ({ signal }) => {
      if (isSessionAttemptPending()) throw new DOMException('Login in progress', 'AbortError');
      const generation = getSessionGeneration();
      // Deployment posture is authoritative; managed login failure never
      // triggers local identity fallback. Bootstrap is automatic only here.
      const mode = await authApi.getAuthMode();
      signal.throwIfAborted();
      if (mode.mode === 'local-host') await authApi.localHost();
      if (mode.mode === 'local-default') await authApi.localDefault();
      const me = await readIdentity(generation, signal);
      signal.throwIfAborted();
      requireCurrent(generation);
      reconcileIdentity(qc, me);
      return me;
    },
    enabled: sessionFlag,
    // Native identity lives on the device, including when the WebView is offline.
    networkMode: native ? 'always' : 'online',
    // The native bridge may reject before it can report startup readiness.
    retry: (failures, error) => {
      if (!native || !(error instanceof ApiError)) return false;
      const code = apiProblemCode(error);
      return code === 'mobile_native_runtime_not_ready'
        ? failures < nativeReadyDelays.length
        : code === 'mobile_native_transport_failed' && failures < 2;
    },
    retryDelay: (failures, error) =>
      error instanceof ApiError && apiProblemCode(error) === 'mobile_native_runtime_not_ready'
        ? (nativeReadyDelays[failures] ?? 3000)
        : 3000,
    // A development restart or upstream outage says nothing about the cookie.
    // Keep checking identity without replaying password login or activation.
    refetchInterval: (query) =>
      (!native || query.state.data) && isTemporaryAuthFailure(query.state.error) ? 3000 : false,
    staleTime: 60_000
  });

  // Keep sessionFlag in sync with login/logout events emitted by session.ts
  // and with the /me probe result. A 401 from /me means no valid session.
  useEffect(
    () =>
      onSessionChange((peer) => {
        if (peer === 'expired') {
          if (!isSessionAttemptPending()) void qc.invalidateQueries(identity);
          return;
        }
        const hasSession = getSessionFlag();
        setSessionFlag(hasSession);
        if (peer || !hasSession) {
          if (peer) clearLoginContexts();
          clearAccountData(qc);
          if (hasSession) void qc.resetQueries(identity);
          else {
            void qc.cancelQueries(identity);
            qc.setQueryData(queryKeys.auth.me, null);
          }
        } else if (!qc.getQueryData(queryKeys.auth.me)) {
          void qc.invalidateQueries({ queryKey: queryKeys.auth.me });
        }
      }),
    [qc]
  );

  const meUser = useMemo<AuthUser | null>(
    () => (meQuery.data ? mapMe(meQuery.data) : null),
    [meQuery.data]
  );

  const user = sessionFlag ? meUser : null;
  useLoginDevicePresence(
    sessionFlag &&
      !!meUser &&
      meUser.kind !== 'local-owner' &&
      !meUser.unavailableFeatures?.includes('loginPresence'),
    user?.accountId
  );

  useEffect(() => {
    if (
      user &&
      !getSessionFlag() &&
      !isSessionAttemptPending() &&
      qc.getQueryData(queryKeys.auth.me) === meQuery.data
    )
      markSessionPresent();
  }, [user, qc, meQuery.data]);

  const status: AuthStatus = sessionFlag
    ? (meQuery.isLoading || isTemporaryAuthFailure(meQuery.error)) && !meUser
      ? 'loading'
      : meUser
        ? 'authenticated'
        : 'unauthenticated'
    : 'unauthenticated';

  const refreshUser = useCallback(async () => {
    if (isSessionAttemptPending()) return null;
    // A pending bootstrap may still return the previous cookie's 401 after activation.
    const generation = getSessionGeneration();
    await qc.cancelQueries(identity);
    if (generation !== getSessionGeneration()) return null;
    const me = await readIdentity(generation);
    if (generation !== getSessionGeneration()) return null;
    reconcileIdentity(qc, me);
    qc.setQueryData(queryKeys.auth.me, me);
    return me ? mapMe(me) : null;
  }, [qc]);

  const runLogin = useCallback(
    <T,>(work: (generation: number) => Promise<T>) => {
      void qc.cancelQueries(identity);
      return runSessionAttempt(work);
    },
    [qc]
  );

  const login = useCallback(
    (email: string, password: string, rememberMe = false) => {
      void qc.cancelQueries(identity);
      return requestLoginCredentials(() => authApi.login({ email, password, rememberMe }));
    },
    [qc]
  );

  const finishLogin = useCallback(
    async (generation: number, existing?: MeResponse) => {
      requireCurrent(generation);
      const me = existing ?? (await confirmActivatedSession(generation));
      requireCurrent(generation);
      clearAccountData(qc);
      qc.setQueryData(queryKeys.auth.me, me ?? null);
      markSessionPresent();
      announceSessionActivation();
    },
    [qc]
  );

  const activateLogin = useCallback(
    (surface: LoginSurface, tenantId: string) =>
      runLogin(async (generation) => {
        let result: LoginResponse;
        try {
          result = await authApi.activate({
            surface,
            ...(tenantId ? { tenantId: tenantId } : {})
          });
        } catch (error) {
          if (!(error instanceof ApiError) || !error.isUnauthorized) throw error;

          // A browser refresh can revisit /auth/processing after activation has
          // already consumed the one-time cookie. If the surface session minted
          // by that successful activation is valid, resume instead of showing a
          // misleading terminal activation error.
          const existing = await readIdentity(generation);
          const existingUser = mapMe(existing);
          if (tenantId && existingUser.tenantId !== tenantId) throw error;
          await finishLogin(generation, existing);
          return {
            activeSurface: surface,
            tenantId: existingUser.tenantId ?? tenantId,
            passwordChangeRequired: existingUser.passwordChangeRequired
          };
        }
        await finishLogin(generation);
        return result;
      }),
    [runLogin, finishLogin]
  );

  const completeExternalLogin = useCallback(() => runLogin(finishLogin), [runLogin, finishLogin]);

  const logout = useCallback(() => {
    // Best-effort: ask the backend to clear the HttpOnly cookie (it can't be
    // cleared from JS). The in-memory flag drops immediately so the UI
    // reverts to unauthenticated regardless of the network result.
    void authApi.logout().catch(() => {});
    clearLoginContexts();
    clearSessionHint();
    markSessionAbsent();
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ user, status, login, activateLogin, completeExternalLogin, refreshUser, logout }),
    [user, status, login, activateLogin, completeExternalLogin, refreshUser, logout]
  );

  const retryStartup =
    native && sessionFlag && !meUser && isTemporaryAuthFailure(meQuery.error)
      ? meQuery.refetch
      : undefined;
  return { value, retryStartup, startingNativeHost: native && status === 'loading' };
}
