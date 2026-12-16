import {
  ApiError,
  IDENTITY_ERROR_CODES,
  type LoginCandidate,
  type LoginResponse,
  type LoginSurface
} from '../api';
import { getClientApp } from '../api/clientApp';
import type { RoleCode } from '../domain';

export const LOGIN_CONTINUE_PATH = '/login/continue';
export const UNIFIED_LOGIN_PATH = '/login';
export const LOGIN_INTENT_QUERY = 'login';
// The app home opens the existing small-window desktop.
export const APP_HOME_PATH = '/';

/** Open the employee home with the login dialog requested. */
export function loginIntentPath(pathname = APP_HOME_PATH): string {
  const [path] = pathname.split('?');
  const next = path && path !== UNIFIED_LOGIN_PATH ? path : APP_HOME_PATH;
  return `${next}?${LOGIN_INTENT_QUERY}=1`;
}

const REMEMBERED_EMAIL_KEY = 'tlaic.rememberedLogin';
const LOGIN_CONTEXTS_KEY = 'tlaic.loginContexts';
const LOGIN_TRANSITION_TTL = 15 * 60 * 1000;

export interface PendingLoginSelection {
  mode: 'selection';
  email: string;
  remember: boolean;
  candidates: LoginCandidate[];
  returnTo?: string;
  createdAt: number;
}

export interface PendingPasswordChange {
  mode: 'password';
  tenantId: string;
  email: string;
  currentPassword?: string;
  surface: LoginSurface;
  returnTo?: string;
  createdAt: number;
}

export type LoginTransitionState = PendingLoginSelection | PendingPasswordChange;
export type LoginTransitionInput = LoginTransitionState extends infer State
  ? State extends { createdAt: number }
    ? Omit<State, 'createdAt'>
    : never
  : never;

let pendingTransition: LoginTransitionState | null = null;

/** Extract the non-secret Feishu organization identifier from an admission error. */
export function feishuTenantKeyFromLoginError(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== 'object') return null;
  if ((error.body as Record<string, unknown>).code !== IDENTITY_ERROR_CODES.feishuOrgNotBound)
    return null;
  return /Tenant Key:\s*([A-Za-z0-9_-]+)/.exec(error.originalMessage)?.[1] ?? null;
}

export function loginActivationCandidates(result: LoginResponse): LoginCandidate[] | null {
  const candidates = result.candidates ?? [];
  return candidates.length ? candidates : null;
}

/** Prefer the app/home context so login never stops on an identity picker. */
export function preferredLoginCandidate(candidates: LoginCandidate[]): LoginCandidate | null {
  if (!candidates.length) return null;
  return candidates.find((candidate) => candidate.surface === 'app') ?? candidates[0];
}

export function loginSurfaceFromPath(pathname: string): LoginSurface {
  if (pathname === '/center' || pathname.startsWith('/center/')) return 'platform';
  if (pathname === '/tenant' || pathname.startsWith('/tenant/')) return 'admin';
  return 'app';
}

export function currentLoginSurface(
  routerPathname: string,
  browserPathname = typeof window === 'undefined' ? routerPathname : window.location.pathname
): LoginSurface {
  return loginSurfaceFromPath(browserPathname);
}

export function loginCandidateKey(candidate: LoginCandidate): string {
  return `${candidate.surface}:${candidate.tenantId || 'platform'}`;
}

export function storeLoginContexts(candidates: LoginCandidate[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      LOGIN_CONTEXTS_KEY,
      JSON.stringify(candidates.filter((candidate) => isLoginCandidate(candidate)))
    );
  } catch {
    /* Context switching remains available until the next full navigation. */
  }
}

export function readLoginContexts(): LoginCandidate[] {
  if (typeof window === 'undefined') return [];
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(LOGIN_CONTEXTS_KEY) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((candidate): candidate is LoginCandidate => isLoginCandidate(candidate));
  } catch {
    return [];
  }
}

export function clearLoginContexts(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(LOGIN_CONTEXTS_KEY);
  } catch {
    /* Storage may be unavailable; logout still clears the server credential. */
  }
}

function isLoginCandidate(value: unknown): value is LoginCandidate {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.tenantId === 'string' &&
    typeof candidate.tenantName === 'string' &&
    typeof candidate.role === 'string' &&
    (candidate.surface === 'platform' ||
      candidate.surface === 'admin' ||
      candidate.surface === 'app')
  );
}

/** Navigation only; the destination still enforces its own identity and resource access. */
export function safeLoginReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return;
  const invalidCharacters = (text: string) =>
    Array.from(text).some(
      (character) =>
        character === '\\' || character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127
    );
  if (invalidCharacters(value)) return;
  try {
    const url = new URL(value, 'https://keeco.invalid');
    if (url.origin !== 'https://keeco.invalid') return;
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('//') || invalidCharacters(pathname)) return;
    if (/^\/(?:auth|login|api)(?:\/|$)/i.test(pathname)) return;
    url.searchParams.delete(LOGIN_INTENT_QUERY);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return;
  }
}

export function loginLandingPath(roles: RoleCode[] = [], returnTo?: unknown): string {
  void roles;
  return safeLoginReturnPath(returnTo) ?? APP_HOME_PATH;
}

export function unauthenticatedLoginRedirect(): { external: boolean; to: string } {
  if (getClientApp() === 'app') {
    return { external: false, to: loginIntentPath() };
  }
  return { external: true, to: UNIFIED_LOGIN_PATH };
}

export function setLoginTransitionState(state: LoginTransitionInput): void {
  pendingTransition = {
    ...state,
    createdAt: Date.now()
  } as LoginTransitionState;
}

export function readLoginTransitionState(): LoginTransitionState | null {
  if (!pendingTransition) return null;
  if (Date.now() - pendingTransition.createdAt > LOGIN_TRANSITION_TTL) {
    pendingTransition = null;
    return null;
  }
  return pendingTransition;
}

export function clearLoginTransitionState(): void {
  pendingTransition = null;
}

export function readRememberedEmail(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(REMEMBERED_EMAIL_KEY) ?? '';
  } catch {
    return '';
  }
}

export function syncRememberedEmail(email: string, remember: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (remember) {
      window.localStorage.setItem(REMEMBERED_EMAIL_KEY, email);
    } else {
      window.localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    }
  } catch {
    /* Private browsing can make storage unavailable; login itself still proceeds. */
  }
}
