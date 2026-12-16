import { useLoginDevicePresence } from './useLoginDevicePresence';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useEffect, useMemo, useState } from 'react';
import { authApi } from '../api/endpoints';
import { ApiError, apiProblemCode } from '../api/errors';
import { hostCapability } from '../host/hostCapabilities';
import {
  clearSessionHint,
  announceSessionActivation,
  getSessionFlag,
  getSessionGeneration,
  markSessionAbsent,
  markSessionPresent,
  onSessionChange
} from '../api/session';
import type { LoginResponse, LoginSurface, MeResponse } from '../api/types';
import { queryKeys } from '../hooks/queryKeys';
import type { RoleCode } from '../domain';
import { clearLoginContexts } from './loginFlow';

export interface AuthUser {
  kind?: 'account' | 'local-owner';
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

async function confirmActivatedSession(refreshUser: () => Promise<AuthUser | null>): Promise<void> {
  try {
    await refreshUser();
    return;
  } catch (error) {
    if (!isTemporaryAuthFailure(error)) throw error;
  }

  // Activation has already consumed its one-time cookie. Retry only the
  // idempotent session probe; if the development proxy briefly drops both
  // probes, the full-page navigation below will bootstrap /me again.
  try {
    await refreshUser();
  } catch (error) {
    if (!isTemporaryAuthFailure(error)) throw error;
  }
}

function isTemporaryAuthFailure(error: unknown): boolean {
  return error instanceof ApiError && ([0, 408, 429].includes(error.status) || error.status >= 500);
}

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
    queryFn: async () => {
      // Deployment posture is authoritative; managed login failure never
      // triggers local identity fallback. Bootstrap is automatic only here.
      const mode = await authApi.getAuthMode();
      if (mode.mode === 'local-host') await authApi.localHost();
      if (mode.mode === 'local-default') await authApi.localDefault();
      return authApi.me({ tolerate401: true });
    },
    enabled: sessionFlag,
    // Native identity lives on the device, including when the WebView is offline.
    networkMode: native ? 'always' : 'online',
    // The native bridge may reject before it can report startup readiness.
    retry: (failures, error) => {
      if (!native || !(error instanceof ApiError)) return false;
      const code = apiProblemCode(error);
      return code === 'mobile_native_runtime_not_ready'
        ? failures < 10
        : code === 'mobile_native_transport_failed' && failures < 2;
    },
    retryDelay: 3000,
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
        const hasSession = getSessionFlag();
        setSessionFlag(hasSession);
        if (peer && hasSession) {
          qc.removeQueries();
          qc.setQueryData(queryKeys.auth.me, null);
          void qc.invalidateQueries({ queryKey: queryKeys.auth.me });
        } else if (!hasSession) {
          qc.removeQueries();
          qc.setQueryData(queryKeys.auth.me, null);
        } else if (!qc.getQueryData(queryKeys.auth.me)) {
          void qc.invalidateQueries({ queryKey: queryKeys.auth.me });
        }
      }),
    [qc]
  );
  useEffect(() => {
    if (!meQuery.error || isTemporaryAuthFailure(meQuery.error)) return;
    markSessionAbsent();
    setSessionFlag(false);
  }, [meQuery.error]);

  const meUser = useMemo<AuthUser | null>(
    () => (meQuery.data ? mapMe(meQuery.data) : null),
    [meQuery.data]
  );

  const user = meUser;
  useLoginDevicePresence(
    sessionFlag &&
      !!meUser &&
      meUser.kind !== 'local-owner' &&
      !meUser.unavailableFeatures?.includes('loginPresence')
  );

  useEffect(() => {
    if (meUser) markSessionPresent();
  }, [meUser]);

  const status: AuthStatus = sessionFlag
    ? (meQuery.isLoading || isTemporaryAuthFailure(meQuery.error)) && !meUser
      ? 'loading'
      : meUser
        ? 'authenticated'
        : 'unauthenticated'
    : 'unauthenticated';

  const refreshUser = useCallback(async () => {
    // A pending bootstrap may still return the previous cookie's 401 after activation.
    const generation = getSessionGeneration();
    await qc.cancelQueries({ queryKey: queryKeys.auth.me, exact: true });
    const me = await authApi.me({ tolerate401: true });
    if (generation !== getSessionGeneration()) return null;
    qc.setQueryData(queryKeys.auth.me, me);
    return me ? mapMe(me) : null;
  }, [qc]);

  const login = useCallback(async (email: string, password: string, rememberMe = false) => {
    const result = await authApi.login({
      email,
      password,
      rememberMe: rememberMe
    });
    return result;
  }, []);

  const activateLogin = useCallback(
    async (surface: LoginSurface, tenantId: string) => {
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
        const existingUser = await refreshUser();
        if (!existingUser || (tenantId && existingUser.tenantId !== tenantId)) throw error;
        markSessionPresent();
        announceSessionActivation();
        setSessionFlag(true);
        return {
          activeSurface: surface,
          tenantId: existingUser.tenantId ?? tenantId,
          passwordChangeRequired: existingUser.passwordChangeRequired
        };
      }
      markSessionPresent();
      setSessionFlag(true);
      await confirmActivatedSession(refreshUser);
      announceSessionActivation();
      return result;
    },
    [refreshUser]
  );

  const completeExternalLogin = useCallback(
    async (result: LoginResponse) => {
      void result;
      markSessionPresent();
      setSessionFlag(true);
      await confirmActivatedSession(refreshUser);
      announceSessionActivation();
    },
    [refreshUser]
  );

  const logout = useCallback(() => {
    // Best-effort: ask the backend to clear the HttpOnly cookie (it can't be
    // cleared from JS). The in-memory flag drops immediately so the UI
    // reverts to unauthenticated regardless of the network result.
    void authApi.logout().catch(() => {});
    clearLoginContexts();
    clearSessionHint();
    markSessionAbsent();
    // Cached query data belongs to the signed-out account; dropping it makes
    // mounted pages fall back to their guest state instead of rendering it
    // until an (already disabled) query would have refetched.
    qc.removeQueries();
    setSessionFlag(false);
  }, [qc]);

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
