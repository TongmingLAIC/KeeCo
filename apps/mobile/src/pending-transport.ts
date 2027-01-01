/**
 * M1 pending-queue transport adapters (A05, design E/07).
 *
 * `pending-queue.ts` owns ordering, identity, bounds and refusal classes; it
 * deliberately knows nothing about HTTP. These two adapters are the missing
 * other half a real M1 host needs:
 *
 * - `createMobileHttpPendingWriter` — the `MobilePendingWriter` the queue
 *   drains through. It maps an opaque queue target label to an endpoint the
 *   HOST configured (the queue never parses labels), sends the stored body
 *   byte-for-byte with the entry's idempotency key, and classifies every
 *   outcome into the queue's two failure kinds.
 * - `createMobileConnectivityProbe` — the `online: () => boolean` the queue
 *   evaluates at drain time. It never assumes connectivity: the initial state
 *   is offline and only an observed HTTP response flips it, so a cold start
 *   cannot drain writes into a network that is not there.
 *
 * Classification rules, each with a reason:
 *
 * - 2xx resolves: the server committed the write. The queue removes the entry
 *   only after this. The response body is discarded, never parsed into state.
 * - 401 is TRANSIENT (`mobile_send_unauthorized`): a re-authentication can
 *   make the SAME entry sendable, and quarantining a user's write over an
 *   expired session would demand a manual decision for a recoverable case.
 * - 403 is TERMINAL (`mobile_send_forbidden`): a revoked credential or denied
 *   scope cannot fix itself, and the queue's rule is that only an explicit
 *   human `retry`/`discard` resumes it.
 * - 408/425/429 and every 5xx are TRANSIENT: the request may succeed later.
 * - Other 4xx (400/404/410/413/415/422/…) are TERMINAL: validation and gone
 *   answers do not improve by repeating the same bytes. 409 is TERMINAL too
 *   and gets its own code (`mobile_send_conflict`) because the row is a
 *   different operational problem from a bare refusal.
 * - 3xx is TERMINAL (`mobile_send_redirect_refused`): following a redirect
 *   would let a stale endpoint send the body — and its idempotency key — to an
 *   origin the host never configured. The writer enforces this with
 *   `redirect: 'manual'`; a runtime that reports the redirect as opaque
 *   (`status 0`, type `opaqueredirect`) gets the same terminal refusal.
 * - A transport throw/timeout is TRANSIENT (`mobile_send_unreachable` /
 *   `mobile_send_timeout`). An unclassified error is never promoted to
 *   terminal: only an explicit HTTP/typed answer may stop a user's write.
 * - An unknown or invalid target route is TERMINAL
 *   (`mobile_send_target_unresolved` / `mobile_send_target_invalid`): the host
 *   must fix its configuration and re-queue, but the queue must surface it
 *   instead of retrying forever against a target that does not exist.
 *
 * A server-sent error code (`{error:{code}}` or `{code}`, bounded and
 * sanitized) is kept verbatim as the refusal code so a quarantined row shows
 * the authority's own word rather than a client guess.
 *
 * Browser-safe: no `node:*`, no DOM globals beyond the standard `fetch`
 * surface the host injects (defaults to the global). No credential is stored
 * here: authorization is a per-request callback, exactly like the delegation
 * transport, so a rotated or revoked credential lands on the next call.
 */

import {
  MobileSendFailure,
  type MobilePendingWrite,
  type MobilePendingWriter,
  type MobileSendFailureKind
} from './pending-queue.js';

export interface MobilePendingTargetRoute {
  /** Absolute http(s) endpoint the entry body is sent to. */
  readonly url: string;
  /** Default POST. The queue itself has no method opinion. */
  readonly method?: 'POST' | 'PUT' | 'PATCH';
  /** Extra per-target headers; the writer never invents credentials here. */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Maps a queue target label to its endpoint. Returning `null` means the host
 * has no route for that label right now — a terminal refusal, not a retry.
 */
export type MobilePendingTargetResolver = (target: string) => MobilePendingTargetRoute | null;

export type MobileAuthorizationOutcome =
  | { readonly kind: 'ok'; readonly value: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface MobileHttpPendingWriterOptions {
  readonly resolveTarget: MobilePendingTargetResolver;
  /**
   * Asked before EVERY send, never cached. `unavailable` fails the entry
   * transiently: after a re-login the same queued write can go out.
   */
  readonly authorization?: () => Promise<MobileAuthorizationOutcome> | MobileAuthorizationOutcome;
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout (default 30 s, the delegation transport's default). */
  readonly timeoutMs?: number;
  /** Bytes read from an error body when extracting the server code. Default 8192. */
  readonly maxErrorBodyBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ERROR_BODY_BYTES = 8 * 1024;
const SERVER_CODE = /^[A-Za-z0-9_.:-]{1,80}$/u;

const invalidTarget = (detail: string): MobileSendFailure =>
  new MobileSendFailure('terminal', 'mobile_send_target_invalid', detail);

const parseRouteUrl = (route: MobilePendingTargetRoute): URL => {
  let url: URL;
  try {
    url = new URL(route.url);
  } catch {
    throw invalidTarget(`target route is not an absolute URL: ${route.url}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidTarget(`target route must be http(s), got ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    // Embedding credentials in a route would put a secret in configuration and
    // defeat per-request authorization; the host must use `authorization`.
    throw invalidTarget('target route must not carry userinfo; use the authorization callback');
  }
  return url;
};

/** Status-only classification; the server code (when valid) replaces the default code. */
const classifyStatus = (
  status: number,
  serverCode: string | null
): { kind: MobileSendFailureKind; code: string } | null => {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) {
    return { kind: 'terminal', code: 'mobile_send_redirect_refused' };
  }
  if (status === 403) {
    return { kind: 'terminal', code: serverCode ?? 'mobile_send_forbidden' };
  }
  if (status === 409) {
    // A conflict is terminal — repeating the bytes cannot help — and the
    // named code distinguishes it from an unclassified refusal.
    return { kind: 'terminal', code: serverCode ?? 'mobile_send_conflict' };
  }
  if (status === 408) {
    return { kind: 'transient', code: serverCode ?? 'mobile_send_timeout' };
  }
  if (status === 401 || status === 425 || status === 429 || status >= 500) {
    const fallback =
      status === 401
        ? 'mobile_send_unauthorized'
        : status === 425
          ? 'mobile_send_too_early'
          : status === 429
            ? 'mobile_send_rate_limited'
            : 'mobile_send_server_error';
    return { kind: 'transient', code: serverCode ?? fallback };
  }
  return { kind: 'terminal', code: serverCode ?? `mobile_send_http_${status}` };
};

/** Reads at most `limit` bytes so a broken error body cannot exhaust memory. */
const readBoundedText = async (response: Response, limit: number): Promise<string> => {
  if (limit <= 0 || response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const take = Math.min(value.byteLength, limit - bytes);
      const slice = take === value.byteLength ? value : value.subarray(0, take);
      bytes += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // The status is the authority; a truncated error body is not worth a throw.
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return text;
};

const serverCodeOf = (text: string): string | null => {
  if (text.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as { code?: unknown; error?: unknown };
  const nested =
    typeof record.error === 'object' && record.error !== null
      ? (record.error as { code?: unknown }).code
      : undefined;
  const candidate = typeof nested === 'string' ? nested : record.code;
  return typeof candidate === 'string' && SERVER_CODE.test(candidate) ? candidate : null;
};

/**
 * Builds the queue's sender. Resolution means the server committed the write
 * under `entry.key`; every other outcome throws a classified
 * `MobileSendFailure` the queue stores or acts on.
 */
export function createMobileHttpPendingWriter(
  options: MobileHttpPendingWriterOptions
): MobilePendingWriter {
  if (typeof options.resolveTarget !== 'function') {
    throw new TypeError('createMobileHttpPendingWriter 需要 resolveTarget()。');
  }
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxErrorBodyBytes = Math.max(
    0,
    Math.floor(options.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES)
  );

  const send = async (entry: MobilePendingWrite): Promise<void> => {
    const route = options.resolveTarget(entry.target);
    if (route === null) {
      throw new MobileSendFailure(
        'terminal',
        'mobile_send_target_unresolved',
        `no route is configured for queue target ${entry.target}`
      );
    }
    const url = parseRouteUrl(route);
    const headers = new Headers(route.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    // The queue owns write identity; a route header must not fork it.
    headers.set('idempotency-key', entry.key);
    if (options.authorization !== undefined) {
      let outcome: MobileAuthorizationOutcome;
      try {
        outcome = await options.authorization();
      } catch (error) {
        throw new MobileSendFailure(
          'transient',
          'mobile_auth_unavailable',
          `authorization lookup failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (outcome.kind !== 'ok') {
        throw new MobileSendFailure(
          'transient',
          'mobile_auth_unavailable',
          `no usable mobile credential: ${outcome.reason}`
        );
      }
      headers.set('authorization', `Bearer ${outcome.value}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await doFetch(url.toString(), {
        method: route.method ?? 'POST',
        headers,
        body: entry.body,
        // `redirect: 'manual'` is load-bearing, not decoration: the default
        // `follow` would let the runtime replay a 307/308 — body, headers and
        // the queue's idempotency key — to an origin the host never
        // configured, and the terminal classification below would never see a
        // 3xx. With `manual`, the redirect is surfaced instead of followed;
        // browsers report it as an opaque redirect (`status === 0`), so the
        // classification checks `type` as well as the status range.
        redirect: 'manual',
        signal: controller.signal
      });
    } catch (error) {
      if (error instanceof MobileSendFailure) throw error;
      const aborted =
        typeof error === 'object' &&
        error !== null &&
        (error as { name?: unknown }).name === 'AbortError';
      throw new MobileSendFailure(
        'transient',
        aborted ? 'mobile_send_timeout' : 'mobile_send_unreachable',
        aborted
          ? `send timed out after ${timeoutMs} ms`
          : `send failed: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      clearTimeout(timer);
    }
    // Browsers surface `redirect: 'manual'` as an opaque redirect (status 0,
    // type 'opaqueredirect'); Node's undici surfaces the real 3xx status.
    // Both mean "the runtime was told not to follow", so both are the same
    // terminal refusal rather than `mobile_send_http_0`.
    const opaqueRedirect = response.type === 'opaqueredirect';
    const failure = opaqueRedirect
      ? { kind: 'terminal' as const, code: 'mobile_send_redirect_refused' }
      : classifyStatus(response.status, null);
    if (failure === null) {
      // The write is committed; drop the body without turning it into state.
      if (response.body !== null) {
        try {
          await response.body.cancel();
        } catch {
          // A body that cannot be cancelled is the runtime's concern, not ours.
        }
      }
      return;
    }
    // Only failure paths read the body: an error code is worth surfacing and
    // the read is bounded.
    const code = opaqueRedirect
      ? null
      : serverCodeOf(await readBoundedText(response, maxErrorBodyBytes));
    const classified = opaqueRedirect
      ? failure
      : (classifyStatus(response.status, code) ?? failure);
    throw new MobileSendFailure(
      classified.kind,
      classified.code,
      `target answered ${response.status} for ${entry.target}`
    );
  };

  return { send };
}

export interface MobileConnectivityProbeOptions {
  /**
   * An absolute http(s) URL that answers without authentication (typically the
   * gateway's health endpoint). Any HTTP response proves connectivity; the
   * status itself is not interpreted.
   */
  readonly url: string;
  readonly fetchImpl?: typeof fetch;
  /** Probe timeout (default 5 s). */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface MobileConnectivityProbe {
  /** Current belief; false until an observed response says otherwise. */
  online(): boolean;
  /** Runs one probe (single-flight) and returns the observed belief. */
  refresh(): Promise<boolean>;
  /** Epoch ms of the last completed probe, or null before the first one. */
  lastCheckedAt(): number | null;
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

/**
 * Builds the queue's connectivity belief. Deliberately not `navigator.onLine`:
 * a device can be associated with Wi-Fi while the gateway is unreachable, and
 * this probe reports what the queue actually cares about — whether the server
 * answered. The host decides when to refresh (app foreground, network change,
 * before a drain); the queue re-reads `online()` on every drain.
 */
export function createMobileConnectivityProbe(
  options: MobileConnectivityProbeOptions
): MobileConnectivityProbe {
  const url = parseRouteUrl({ url: options.url });
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const now = options.now ?? (() => Date.now());
  let online = false;
  let checkedAt: number | null = null;
  let run: Promise<boolean> | undefined;

  const probeOnce = async (): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let reachable: boolean;
    try {
      // `manual` keeps the probe on the configured origin; an opaque redirect
      // (browser) or the real 3xx (Node) still proves the server answered.
      await doFetch(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal
      });
      // Any HTTP response — including 401/500 — proves the network reached the
      // server. Whether the write then succeeds is the writer's classification.
      reachable = true;
    } catch {
      reachable = false;
    } finally {
      clearTimeout(timer);
      checkedAt = now();
    }
    online = reachable;
    return online;
  };

  return {
    online: () => online,
    refresh() {
      run ??= probeOnce().finally(() => {
        run = undefined;
      });
      return run;
    },
    lastCheckedAt: () => checkedAt
  };
}
