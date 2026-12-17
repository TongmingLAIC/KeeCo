/**
 * Session state — the single source of truth for whether the SPA believes it
 * has an active session.
 *
 * The session token itself is delivered as an HttpOnly, Secure, SameSite=Strict
 * cookie set by the backend at login. It is NOT readable by JS (and thus not
 * exfiltrable by XSS) and is attached to every request automatically via
 * credentials:'include'. The in-memory flag is re-derived from /me or a login
 * event and does not itself grant anything.
 *
 * A non-secret session hint is persisted so a later 401 can distinguish
 * "never signed in" from "had a session that expired".
 */

const SESSION_HINT_KEY = 'tlaic.sessionHint';

let hasSession = false;
let generation = 0;
let loginAttempt = -1;
const peerSession =
  typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('keeco-session-presence')
    : null;
peerSession?.addEventListener('message', (event: MessageEvent<unknown>) => {
  // A sibling's failed probe may predate our login. Revalidate the shared
  // cookie, but only an explicit logout may immediately end this session.
  if (event.data === 'expired') {
    if (hasSession) notifyListeners('expired');
    return;
  }
  if (typeof event.data !== 'boolean') return;
  hasSession = event.data;
  if (hasSession) persistSessionHint();
  else clearSessionHint();
  notifyListeners(true);
});

export type AuthChallengeReason = 'missing' | 'expired';

export function getSessionFlag(): boolean {
  return hasSession;
}

/** Even a second login with the same presence flag supersedes earlier requests. */
export function getSessionGeneration(): number {
  return generation;
}

export function isSessionAttemptPending(): boolean {
  return loginAttempt === generation;
}

export async function runSessionAttempt<T>(work: (attempt: number) => Promise<T>): Promise<T> {
  const attempt = ++generation;
  loginAttempt = attempt;
  let completed = false;
  try {
    const result = await work(attempt);
    completed = true;
    return result;
  } finally {
    // Retire reads made during the cookie change. If it failed, recheck the
    // previous identity unless another login or logout already superseded it.
    if (generation === attempt) {
      generation++;
      if (!completed) notifyListeners('expired');
    }
  }
}

export function requestLoginCredentials<T>(request: () => Promise<T>): Promise<T> {
  return runSessionAttempt(async (attempt) => {
    const result = await request();
    if (generation !== attempt) throw new DOMException('Session changed', 'AbortError');
    return result;
  });
}

export function hasSessionHint(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(SESSION_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function persistSessionHint(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SESSION_HINT_KEY, '1');
  } catch {
    /* Private browsing can make storage unavailable; expiry copy degrades. */
  }
}

export function clearSessionHint(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    /* Storage may be unavailable; logout still clears the in-memory flag. */
  }
}

/** Classify a terminal 401 before the in-memory session flag is cleared. */
export function classifyAuthChallenge(): AuthChallengeReason {
  return hasSession || hasSessionHint() ? 'expired' : 'missing';
}

/** Mark the session as present (called after a successful login response). */
export function markSessionPresent(): void {
  hasSession = true;
  persistSessionHint();
  notifyListeners();
}

/** Mark the session as absent (called on logout or a terminal 401). */
export function markSessionAbsent(reason: 'logout' | 'expired' = 'logout'): void {
  const changed = hasSession;
  hasSession = false;
  if (changed) peerSession?.postMessage(reason === 'logout' ? false : 'expired');
  notifyListeners();
}

/** Explicit login/identity activation invalidates sibling caches; bootstrap reads do not. */
export function announceSessionActivation(): void {
  peerSession?.postMessage(true);
}

type SessionChange = boolean | 'expired';
type Listener = (peer?: SessionChange) => void;
const listeners = new Set<Listener>();

/** Subscribe to session-presence changes (used by AuthProvider). */
export function onSessionChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(peer: SessionChange = false): void {
  if (peer !== 'expired') generation++;
  listeners.forEach((fn) => fn(peer));
}

type AuthChallengeListener = (reason: AuthChallengeReason) => void;
const challengeListeners = new Set<AuthChallengeListener>();

/** Ask the employee shell to open the login dialog after a terminal 401. */
export function requestAuthChallenge(reason: AuthChallengeReason): void {
  challengeListeners.forEach((fn) => fn(reason));
}

export function onAuthChallenge(fn: AuthChallengeListener): () => void {
  challengeListeners.add(fn);
  return () => challengeListeners.delete(fn);
}
