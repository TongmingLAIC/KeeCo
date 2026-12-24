import { sessionItemsHttpQuerySchema } from '@keeco/contracts/session-events';
import { isSetupLanguageProtocol } from '@keeco/contracts/language-protocol';
import { builtinModelServiceRegistrations } from '@keeco/contracts/omniroute/model-service-setup.generated';
import { mobileNativePersonalResponse } from './mobileNativePersonal';
import { mobileNativeTodoResponse } from './mobileNativeTodos';
import {
  accountLinkViewSchema,
  accountResourceActionSchema,
  accountResourceRequestSchema,
  modelDefaultSaveSchema,
  peerSessionScheduleSchema,
  starmapGroupCommandSchema,
  type AccountLinkView
} from '@keeco/contracts';
import { createClientCorrelationToken } from './idempotency';
import { mobileNativeControlResponse } from './mobileNativeControl';
import { mobileNativeReply } from './mobileNativeReply';
import { deliverSessionPoll } from './sessionPoll';
import { mobileNativeAttachmentResponse } from './mobileNativeAttachments';
import { getSessionGeneration } from './session';
/**
 * Mobile trusted-host API transport (phase 5a, 2026-10-23).
 *
 * The shared UI's ONE seam to the native trusted host: when this app runs
 * inside the verified native container (Android WebView + the KeeCo trusted
 * engine), a bounded set of API paths is answered by REAL native operations
 * over the platform-neutral native bridge carrier
 * (`window.__keecoNativeBridge`, mobile native-bridge protocol v1.x); every
 * path that has no trusted backing yet answers a TYPED 503 unavailability —
 * never an empty fake success, never a localhost fetch that cannot work.
 *
 * Protocol/client reuse, not re-implementation: every envelope, deadline,
 * cancellation and validation rule comes from the ONE shared contract module
 * `@keeco/contracts/mobile-native-bridge` — the same validator and client
 * adapter the mobile workspace's own host seam compiles against (its
 * `apps/mobile/src/native-bridge.ts` is a thin re-export of the same module).
 * This file maps HTTP paths to bridge operations and bridge failures to typed
 * 503 bodies; it owns no wire rules of its own.
 *
 * Activation is capability-derived, not presence-derived: a carrier alone
 * proves nothing. The transport activates only after `host.describe` reports
 * the `verified_mobile_runtime` capability true. Before that (the native
 * lifecycle coordinator is still converging) mapped AND unmapped `/api`
 * requests answer the same typed 503 so the UI honestly shows
 * loading/unavailable and retries — exactly the web behavior for a backend
 * that is temporarily down.
 *
 * Web/Electron default is UNCHANGED: no carrier ⇒ no transport ⇒ every
 * request flows through the original fetch path. Carrier ABSENCE is never
 * cached — it is re-read on every request — so a browser stays on the fetch
 * path and a carrier that appears later is picked up, while a carrier that
 * vanishes mid-session degrades to the honest typed failures below rather
 * than a silent fake fetch.
 *
 * What this module deliberately is NOT:
 * - Not a generic native fetch/SQL/eval proxy. Only the frozen operations
 *   `host.describe`, `owner.bootstrap`, `owner.current`, `session.list`,
 *   `session.create`, `session.history`, `session.draft.create`,
 *   `session.input.submit` (the CANONICAL submission body, verbatim),
 *   `session.submission.status`, `session.control`, `session.detail`,
 *   `session.items`, `session.events`, `runtime.modes`,
 *   `model.settings.get`, `model.settings.save`, `model.provider.save`,
 *   `model.model.save`, `model.catalog`, `model.default.get`,
 *   `model.default.save`, `agent.catalog`, and the phase 5d enterprise
 *   `account.connection.*` family (list / authorization start·status·cancel
 *   / preview·connect / revoke — the shared device-authorization flow core
 *   inside the trusted engine) exist here, each with a strict payload; there
 *   is no pass-through of URLs, paths or arbitrary methods.
 * - Not an account authority. `accountId`, owner user id, tenant, roles all
 *   come from the trusted engine's sanitized view of the REAL identity
 *   record; this module maps shapes only and fabricates nothing. No admin
 *   role or grant is invented here.
 */

import { sessionContextStatisticsSchema } from '@keeco/contracts';
import {
  sessionCreateRequestSchema,
  sessionDeleteRequestSchema,
  sessionListQuery,
  sessionPatchRequestSchema
} from '@keeco/contracts/session';
import { sessionRecoveryRequestSchema } from '@keeco/contracts/session-inputs';
import {
  MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS,
  MobileNativeBridgeError,
  MobileNativeRequestValidationError,
  createMobileNativeBridge,
  readNativeBridgeCarrier,
  mobileFilesPayloads,
  mobileGatewayKeyImportSchema,
  mobileModelStatusSchema,
  mobileNavigationPayloads,
  mobileSessionListSchema,
  mobileSessionFeedbackPayloads,
  mobileReplyFeedbackView,
  mobileSessionGoalPayloads,
  type MobileNativeBridge,
  type MobileNativeBridgeCarrier
} from '@keeco/contracts/mobile-native-bridge';

/** Re-probe an un-ready host at most this often (readiness converges async). */
const REPROBE_INTERVAL_MS = 500;
const PREPARATION_DEADLINE_MS = 35_000;
const isGatewayKeyImport = (route: string) =>
  route === 'POST /api/self/v1/maas/providers/import-gateway-key';

/** Sanitized local-owner view received from the trusted host. */
interface NativeOwnerView {
  kind: 'local-owner';
  ownerId: string;
  deviceId: string;
  deviceName: string;
  accountLinks: readonly AccountLinkView[];
  scope: { userId: string; tenantId: string; status: 'active' };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const sessionSchedule = peerSessionScheduleSchema.strip();
const sessionScheduleKeys = Object.keys(sessionSchedule.shape);

function mobileProjectRequest(
  method: string,
  path: string,
  body: unknown
):
  | {
      operation: Exclude<keyof typeof mobileNavigationPayloads, 'session.search'>;
      payload: unknown;
    }
  | undefined {
  if (method === 'GET') {
    if (path === '/api/v1/projects') return { operation: 'project.list', payload: null };
    const match = /^\/api\/v1\/projects\/([^/]+)(?:\/(sessions|materials))?$/u.exec(path);
    if (!match) return;
    const operation =
      match[2] === 'sessions'
        ? 'project.sessions'
        : match[2] === 'materials'
          ? 'project.materials'
          : 'project.get';
    return { operation, payload: { projectId: decodeURIComponent(match[1]!) } };
  }
  if (method !== 'POST') return;
  if (path === '/api/v1/projects') return { operation: 'project.create', payload: body };
  if (path === '/api/v1/projects/session-pages')
    return { operation: 'project.sessionPages', payload: body };
  const update = /^\/api\/v1\/projects\/([^/]+)\/update$/u.exec(path);
  const assign = /^\/api\/v1\/sessions\/([^/]+)\/project$/u.exec(path);
  const id = update?.[1] ?? assign?.[1];
  if (!id) return;
  const key = update ? 'projectId' : 'sessionId';
  return {
    operation: update ? 'project.update' : 'project.assign',
    payload:
      isObject(body) && !Object.hasOwn(body, key)
        ? { ...body, [key]: decodeURIComponent(id) }
        : null
  };
}

// -- activation ------------------------------------------------------------

/**
 * Concurrent callers share the handshake for the same carrier. Both ready
 * and unavailable verdicts expire because the native host can start, resume,
 * or suspend while the document stays mounted.
 */
type TransportReadiness =
  { ready: true; minor: number } | { ready: false; transportFailed: boolean };

interface ReadinessProbe {
  result: Promise<TransportReadiness>;
  until: number;
}
let readinessProbes = new WeakMap<MobileNativeBridgeCarrier, ReadinessProbe>();

function isMobileNativeBridgeError(error: unknown): error is MobileNativeBridgeError {
  return error instanceof MobileNativeBridgeError;
}

/**
 * Caller abort surfacing: rethrown, never converted to a 503 — the shared
 * client keeps fetch abort semantics end to end. Nothing here claims native
 * execution stopped; the bridge's own fixed detail already stated honestly
 * whether the host was asked to cancel.
 */
function callerAborted(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('the mobile native request was aborted', 'AbortError');
  }
  const error = new Error('the mobile native request was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Handshake classification. A carrier that EXISTS but cannot produce a valid
 * `host.describe` answer — foreign protocol major, mismatched/foreign
 * correlation key, garbage envelope, or a carrier that never answers within
 * the deadline — is a TRANSPORT failure, not "not ready": the difference is
 * user-visible honesty (broken vs. still starting) and it must never be
 * silently swallowed into the unavailable state.
 */
async function describeTransport(carrier: MobileNativeBridgeCarrier): Promise<TransportReadiness> {
  const bridge = createMobileNativeBridge({ carrier });
  try {
    const handshake = await bridge.describe({
      timeoutMs: MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS
    });
    const ready = handshake.description.capabilities['verified_mobile_runtime'] === true;
    return ready
      ? { ready: true, minor: handshake.description.protocol.minor }
      : { ready: false, transportFailed: false };
  } catch (error) {
    return {
      ready: false,
      transportFailed:
        !isMobileNativeBridgeError(error) || error.code !== 'mobile_bridge_operation_unavailable'
    };
  }
}

function readTransportReadiness(
  carrier: MobileNativeBridgeCarrier,
  signal: AbortSignal | undefined
): Promise<TransportReadiness> {
  let probe = readinessProbes.get(carrier);
  if (!probe || Date.now() >= probe.until) {
    const current = { result: describeTransport(carrier), until: Infinity };
    void current.result.then(() => {
      current.until = Date.now() + REPROBE_INTERVAL_MS;
    });
    readinessProbes.set(carrier, current);
    probe = current;
  }
  if (!signal) return probe.result;
  // One aborted view must be released without interrupting concurrent reads.
  const result = probe.result;
  return new Promise((resolve, reject) => {
    const abort = () => reject(callerAborted());
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void result.then((verdict) => {
      signal.removeEventListener('abort', abort);
      resolve(verdict);
    });
  });
}

// -- typed responses --------------------------------------------------------

const UNAVAILABLE_STATUS = 503;

function jsonResponse(status: number, body: unknown): Response {
  return new Response([204, 205, 304].includes(status) ? null : JSON.stringify(body), {
    status,
    statusText: status === UNAVAILABLE_STATUS ? 'Mobile Native Unavailable' : 'OK',
    headers: { 'content-type': 'application/json', 'x-keeco-transport': 'mobile-native' }
  });
}

/** Typed unavailability for everything without a trusted backing yet. */
function unavailableResponse(path: string): Response {
  return jsonResponse(UNAVAILABLE_STATUS, {
    error: {
      code: 'mobile_native_unavailable',
      message: '此功能暂不支持在手机上使用。',
      path
    }
  });
}

function runtimeNotReadyResponse(path: string): Response {
  return jsonResponse(UNAVAILABLE_STATUS, {
    error: {
      code: 'mobile_native_runtime_not_ready',
      message: '手机运行服务暂不可用，请稍后重试。',
      path
    }
  });
}

function transportFailureResponse(path: string, beforeDispatch = false): Response {
  if (path === '/api/v1/session-drafts' || (beforeDispatch && path === '/api/v1/session-inputs'))
    return jsonResponse(UNAVAILABLE_STATUS, {
      error: { code: 'mobile_session_prepare_failed', message: '未能连接本机服务，请重试。' }
    });
  return jsonResponse(UNAVAILABLE_STATUS, {
    error: {
      code: 'mobile_native_transport_failed',
      message: '暂时无法完成操作，请稍后重试。',
      path
    }
  });
}

function readOwnerView(raw: unknown): NativeOwnerView | null {
  if (
    !isObject(raw) ||
    raw['kind'] !== 'local-owner' ||
    typeof raw['ownerId'] !== 'string' ||
    !raw['ownerId'] ||
    typeof raw['deviceId'] !== 'string' ||
    !raw['deviceId'] ||
    typeof raw['deviceName'] !== 'string'
  )
    return null;
  const scope = raw['scope'];
  if (
    !isObject(scope) ||
    typeof scope['userId'] !== 'string' ||
    !scope['userId'] ||
    typeof scope['tenantId'] !== 'string' ||
    !scope['tenantId'] ||
    scope['status'] !== 'active'
  )
    return null;
  const links = accountLinkViewSchema.array().safeParse(raw['accountLinks'] ?? []);
  if (!links.success) return null;
  return {
    accountLinks: links.data,
    kind: 'local-owner',
    ownerId: raw['ownerId'],
    deviceId: raw['deviceId'],
    deviceName: raw['deviceName'],
    scope: { userId: scope['userId'], tenantId: scope['tenantId'], status: 'active' }
  };
}

function meResponseFromOwner(view: NativeOwnerView, minor: number): Response {
  const defaultEnterpriseOrigin = import.meta.env.KEECO_DEFAULT_ENTERPRISE_ORIGIN;
  return jsonResponse(200, {
    productSurface: 'application' as const,
    defaultEnterpriseOrigin,
    defaultEnterpriseName: defaultEnterpriseOrigin
      ? import.meta.env.KEECO_DEFAULT_ENTERPRISE_NAME
      : undefined,
    kind: view.kind,
    ownerId: view.ownerId,
    deviceId: view.deviceId,
    deviceName: view.deviceName,
    scope: { tenantId: view.scope.tenantId, userId: view.scope.userId },
    accountLinks: view.accountLinks,
    // The native container serves no webpage presence endpoint (the trusted
    // host is the authority there, same vocabulary as the local server's
    // LOCAL_UNAVAILABLE_FEATURES): report the login-presence heartbeat
    // unavailable so the auth layer never opens a WebSocket from a container
    // document. Removed only when a trusted presence source actually exists.
    unavailableFeatures: [
      ...(minor < 19 ? ['meetingAgenda', 'notifications'] : []),
      'mcpInputs',
      'loginPresence',
      'accountLoginMethods',
      'communityModelHub',
      'communityConnection',
      'publishedPluginResources',
      'pluginUpdates',
      'homeOverview',
      'externalAgents',
      'interactionResources',
      'userTerminals',
      'localPerformance',
      'whiteboards',
      'sessionAuthoring',
      'sessionRecommendations',
      'sessionResourceDeliveries',
      'sessionBranching',
      ...(minor < 32 ? ['sessionReplyFeedback'] : []),
      ...(minor < 26 ? ['sessionPlanReview'] : []),
      ...(minor < 27
        ? [
            'sessionRecovery',
            'sessionGoals',
            'sessionPluginCommands',
            'sessionContextStatistics',
            'modelServiceDirectory',
            'modelStatus'
          ]
        : []),
      'knowledge',
      'matterHistory',
      'workflowCatalog',
      'enterpriseDeviceApproval'
    ]
  });
}

/**
 * Maps a bridge failure on a MAPPED operation to a typed 503. The ladder:
 *  - the operation is honestly not backed right now (host not READY, engine
 *    admission suspended, or the host asked us to wait) → unavailable;
 *  - the caller aborted → rethrow as a DOMException AbortError so the shared
 *    client keeps the exact fetch abort semantics (nothing is claimed about
 *    native execution, which the bridge already reported honestly);
 *  - anything else (transport, protocol, malformed, deadline, oversize,
 *    handler failure) → transport failure.
 */
function bridgeFailureResponse(error: unknown, path: string): Response {
  if (isMobileNativeBridgeError(error) && error.code === 'mobile_bridge_cancelled') {
    throw callerAborted();
  }
  if (isMobileNativeBridgeError(error) && error.code === 'mobile_bridge_operation_unavailable') {
    return runtimeNotReadyResponse(path);
  }
  return transportFailureResponse(path);
}

// -- session stream (SSE semantics over the polled events op) ----------------

const STREAM_PREVIEW_INTERVAL_MS = 240;
const STREAM_POLL_INTERVAL_MS = 1000;
const STREAM_IDLE_INTERVAL_MS = 5000;
// Local hints carry no authority or data; every awakened read still goes through the host.
const sessionStreamWakes = new Map<string, Set<() => void>>();
function wakeSessionStreams(sessionId: string) {
  for (const wake of sessionStreamWakes.get(sessionId) ?? []) wake();
  if (typeof window !== 'undefined')
    window.dispatchEvent(new Event('keeco:mobile-session-changed'));
}
/** Mirrors the desktop stream route: heartbeat every 15s while connected. */
const STREAM_HEARTBEAT_MS = 15_000;
/** Mirrors the desktop route's 2 MiB writable bound: buffered stream bytes. */
const STREAM_BUFFER_BYTES = 2 * 1024 * 1024;

/**
 * The `stream=1` response: a text/event-stream body whose frames are the
 * SAME SessionStreamEnvelope stream the desktop SSE route writes —
 * `id: <cursor>` + `event: session` + `data: <JSON with \n escaped>` — driven
 * by the trusted `session.events` poll (durable cursor page + bounded preview
 * tail in one settlement) instead of a raw socket.
 *
 * Semantics preserved from apps/api/src/session-events.ts: the route proves
 * access BEFORE the stream opens — the pre-poll's null (session gone or
 * foreign to this account) answers the shared 403 the reader's OWN error
 * path maps to SESSION_REVOKED, never a 200 stream that closes and makes
 * the shared reconnect loop spin forever. Then, per frame: an events page
 * is emitted ONLY when it carries events, with its cursor as the SSE id;
 * previews are transient frames with NO id (a reconnect never resumes from
 * a preview); a preview-ring overflow past the poll cursor emits
 * `resync_required` and STILL delivers the contiguous batch and advances the
 * preview cursor — the settlement makes progress, and the skipped deltas are
 * covered by the reader's resync reload, never presented as complete; a
 * heartbeat every 15s; and a session that vanishes MID-stream closes like a
 * socket close (the reader's reload policy owns discovery, as on desktop).
 *
 * Lifecycle: one owned teardown closure is reachable from caller abort
 * (including a signal already aborted before subscription), consumer cancel
 * and any poll failure. Every in-flight poll runs on an OWN AbortController,
 * so cancel aborts it even when the caller supplied no signal — releaseLock
 * is not cancel. Polls are serialized by ONE re-arming timer (a slow poll
 * never queues an unbounded pile of interval followers), and writes respect
 * bounded stream buffering: a consumer that stops draining past the byte
 * budget closes the stream instead of buffering without end.
 */
async function sessionEventsStreamResponse(
  bridge: MobileNativeBridge,
  carrier: MobileNativeBridgeCarrier,
  sessionId: string,
  startCursor: string | undefined,
  fromHead: boolean,
  signal: AbortSignal | undefined,
  path: string
): Promise<Response> {
  const encoder = new TextEncoder();
  let cursor = startCursor;
  let previewSeq = 0;
  let closed = false;
  let quietRounds = 0;
  let activeUntil = 0;
  let expectPreview = false;
  let reading = true;
  let wakePending = false;
  let removeHints: (() => void) | undefined;
  let removeWake = () => {};
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  // Frames staged by the pre-poll, before the stream (and its controller)
  // exists; start() flushes them in order.
  const staged: string[] = [];
  // OWN controller: caller abort, consumer cancel and stream teardown all
  // abort an in-flight poll, even when the caller supplied no signal.
  const ownAbort = new AbortController();
  const close = (): void => {
    if (closed) return;
    closed = true;
    removeWake();
    try {
      removeHints?.();
    } catch {
      // A detached carrier must not prevent cancellation of the read.
    }
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    if (linked) signal?.removeEventListener('abort', forwardAbort);
    ownAbort.abort();
    try {
      controllerRef?.close();
    } catch {
      // The consumer already tore the stream down; nothing to close.
    }
  };
  // The caller's abort closes the stream DIRECTLY — an abort landing between
  // two polls (nothing in flight to fail) must still end the read loop, not
  // wait for a frame that will never come.
  const forwardAbort = (): void => close();
  let linked = false;
  if (signal !== undefined) {
    if (signal.aborted) close();
    else {
      signal.addEventListener('abort', forwardAbort, { once: true });
      linked = true;
    }
  }
  const requestSignal = ownAbort.signal;
  const frame = (envelope: unknown, sseId?: string): string => {
    const id = sseId !== undefined ? `id: ${sseId}\n` : '';
    return `${id}event: session\ndata: ${JSON.stringify(envelope).replace(/\n/g, '\\n')}\n\n`;
  };
  const write = (envelope: unknown, sseId?: string): void => {
    if (closed) return;
    if (controllerRef === null) {
      staged.push(frame(envelope, sseId));
      return;
    }
    // Bounded buffering (the desktop route mirrors it with a 2 MiB
    // writableLength check): a consumer that stops draining closes the
    // stream instead of letting the tail buffer without end.
    if ((controllerRef.desiredSize ?? 1) <= 0) {
      close();
      return;
    }
    controllerRef.enqueue(encoder.encode(frame(envelope, sseId)));
  };
  const applyOutcome = (outcome: Record<string, unknown>): void => {
    const events = Array.isArray(outcome['events']) ? outcome['events'] : [];
    const previews = Array.isArray(outcome['previews']) ? outcome['previews'] : [];
    expectPreview =
      previews.length > 0 ||
      events.some((event) => event?.type === 'run.started' || event?.type === 'input.delivered');
    const changed = events.length > 0 || previews.length > 0 || outcome['resyncRequired'] === true;
    if (changed) {
      quietRounds = 0;
      activeUntil = Date.now() + 30_000;
    } else quietRounds++;
    const pageCursor = outcome['cursor'];
    const policyRevision = outcome['policyRevision'];
    if (typeof pageCursor !== 'string' || typeof policyRevision !== 'number') {
      throw new Error('session.events poll contract violation');
    }
    const resyncRequired = outcome['resyncRequired'] === true;
    const previewsTruncated = outcome['previewsTruncated'] === true;
    if (resyncRequired || previewsTruncated) {
      // Ring overflow past the poll cursor: tell the reader to reload its
      // snapshot. Cursor advancement is reconciled with the repair below —
      // the same settlement still delivers its contiguous batch and moves
      // the preview cursor forward, so a truncated cursor cannot resync
      // forever.
      write({ kind: 'resync_required', reason: 'cursor_expired', policyRevision }, pageCursor);
    }
    deliverSessionPoll(
      events,
      previews,
      (entry) => {
        if (isObject(entry)) write({ kind: 'preview', frame: entry['frame'] });
      },
      () => {
        if (!resyncRequired && events.length > 0) {
          write(
            {
              kind: 'events',
              page: { events, cursor: pageCursor, resyncRequired: false, policyRevision }
            },
            pageCursor
          );
        }
      }
    );
    cursor = pageCursor;
    const nextPreviewSeq = outcome['nextPreviewSeq'];
    if (typeof nextPreviewSeq === 'number' && nextPreviewSeq > previewSeq) {
      previewSeq = nextPreviewSeq;
    }
  };
  const hasBacklog = (outcome: Record<string, unknown>) =>
    outcome['previewPending'] === true || outcome['eventsPending'] === true;
  const pollOnce = async (): Promise<'again' | 'done' | 'stop'> => {
    const outcome = await bridge.request(
      'session.events',
      {
        sessionId,
        ...(cursor !== undefined ? { cursor } : {}),
        previewSeq
      },
      { signal: requestSignal, timeoutMs: MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS }
    );
    if (outcome === null) {
      // Session gone/foreign for this owner MID-stream: close like a socket
      // close — the reader reloads through its own policy, as on desktop.
      return 'stop';
    }
    if (!isObject(outcome) || outcome['ok'] === false) {
      // A contract violation or the entry's own typed verdict: close the
      // stream honestly (never a fake empty success).
      return 'stop';
    }
    applyOutcome(outcome);
    return hasBacklog(outcome) ? 'again' : 'done';
  };
  // Serialized tail: poll bursts and heartbeats keep their sequence.
  let tail: Promise<void> = Promise.resolve();
  let tailBusy = false;
  const run = (step: () => Promise<void> | void): void => {
    if (closed) return;
    tailBusy = true;
    const chain = tail
      .then(async () => {
        if (!closed) await step();
      })
      .catch(() => close())
      .finally(() => {
        if (tail === chain) tailBusy = false;
      });
    tail = chain;
  };
  const pollBurst = async (): Promise<void> => {
    // A preview backlog drains in one tick instead of one bounded batch per
    // second (64 rounds bound a runaway producer inside one tail step).
    for (let rounds = 0; rounds < 64 && !closed; rounds += 1) {
      let verdict: 'again' | 'done' | 'stop';
      try {
        verdict = await pollOnce();
      } catch {
        close();
        return;
      }
      if (verdict === 'stop') {
        close();
        return;
      }
      if (verdict !== 'again') return;
    }
  };
  const nextPollDelay = () => {
    if (removeHints) {
      if (expectPreview || Date.now() < activeUntil) return STREAM_POLL_INTERVAL_MS;
      return STREAM_HEARTBEAT_MS;
    }
    // A quiet read immediately leaves the high-frequency preview cadence.
    if (expectPreview) return STREAM_PREVIEW_INTERVAL_MS;
    if (Date.now() < activeUntil) return STREAM_POLL_INTERVAL_MS;
    return Math.min(STREAM_IDLE_INTERVAL_MS, STREAM_POLL_INTERVAL_MS * Math.max(1, quietRounds));
  };
  const schedulePoll = (delay: number): void => {
    // ONE armed timer at a time, re-armed only after the previous burst
    // settled: a slow or deadline-stalled poll can never accumulate an
    // unbounded queue of interval followers.
    if (closed || pollTimer !== undefined) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      reading = true;
      wakePending = false;
      run(async () => {
        await pollBurst();
        reading = false;
        if (!closed) schedulePoll(wakePending ? 0 : nextPollDelay());
      });
    }, delay);
  };
  // Subscribe before the opening read. A change during a read needs one
  // follow-up from the new cursor, even when the read returned an empty page.
  const wake = () => {
    if (closed || wakePending) return;
    wakePending = true;
    if (reading) return;
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
    schedulePoll(0);
  };
  if (!closed) {
    const localWake = () => {
      quietRounds = 0;
      activeUntil = Date.now() + 30_000;
      wake();
    };
    const listeners = sessionStreamWakes.get(sessionId) ?? new Set<() => void>();
    listeners.add(localWake);
    sessionStreamWakes.set(sessionId, listeners);
    removeWake = () => {
      listeners.delete(localWake);
      if (!listeners.size) sessionStreamWakes.delete(sessionId);
    };
    if (carrier.changeHints === true && carrier.onEvent) {
      try {
        const off = carrier.onEvent((event) => {
          if (event?.kind === 'session.changed' || event?.kind === 'session.preview') wake();
        });
        if (typeof off === 'function') {
          if (closed) off();
          else removeHints = off;
        }
      } catch {
        // Use the original polling cadence if the event channel is unavailable.
      }
    }
  }
  // PRE-POLL: prove the session is readable before a 200 stream exists, the
  // same place the desktop route proves access before streamTail.
  let opening: unknown;
  try {
    opening = await bridge.request(
      'session.events',
      {
        sessionId,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(fromHead && cursor === undefined ? { from: 'head' } : {}),
        previewSeq
      },
      { signal: requestSignal, timeoutMs: MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS }
    );
  } catch (error) {
    close();
    if (signal?.aborted) throw callerAborted();
    return bridgeFailureResponse(error, path);
  }
  if (opening === null) {
    // Defensive wire lane (a settlement that carried nothing): the trusted
    // domain's PRIMARY missing/foreign verdict is the typed refusal mapped
    // below — this keeps an honest 403 even if a host ever settles null.
    close();
    return jsonResponse(403, {
      error: { code: 'permission_denied', message: '无权访问该会话。' }
    });
  }
  if (!isObject(opening)) {
    close();
    return transportFailureResponse(path);
  }
  // The entry's OWN verdict (missing → 404, foreign → 403): the honest status
  // crosses to the shared reader — 403 takes its revoked-stop path directly,
  // 404 mirrors the desktop stream-open behavior.
  const openingRefusal = entryRefusalResponse(opening);
  if (openingRefusal !== null) {
    close();
    return openingRefusal;
  }
  try {
    applyOutcome(opening);
  } catch {
    close();
    return transportFailureResponse(path);
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        // Teardown may already have run (a caller abort between the pre-poll
        // and subscription): the fresh body must still END, never hang its
        // reader on a stream nobody will write to again.
        const endIfClosed = (): void => {
          if (!closed) return;
          try {
            controller.close();
          } catch {
            // Already closed by a concurrent teardown path.
          }
        };
        endIfClosed();
        if (closed) return;
        for (const pending of staged.splice(0)) {
          if (closed) {
            endIfClosed();
            return;
          }
          controller.enqueue(encoder.encode(pending));
        }
        // A caller abort between the pre-poll and subscription is honored
        // here — addEventListener alone would never fire for it.
        if (requestSignal.aborted) {
          close();
          return;
        }
        reading = false;
        schedulePoll(wakePending || hasBacklog(opening) ? 0 : nextPollDelay());
        heartbeatTimer = setInterval(() => {
          // One heartbeat in flight at a time, and never queued behind a
          // busy tail (the poll lane keeps its own re-arming cadence).
          if (closed || tailBusy) return;
          run(() => {
            write({ kind: 'heartbeat', at: new Date().toISOString() });
          });
        }, STREAM_HEARTBEAT_MS);
      },
      cancel() {
        // Consumer teardown (reader.cancel or page unload): stop every timer
        // and abort any in-flight poll through the OWN controller.
        close();
      }
    },
    {
      highWaterMark: STREAM_BUFFER_BYTES,
      size: (chunk: Uint8Array) => chunk.byteLength
    }
  );
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-keeco-transport': 'mobile-native',
      // A head poll can skip commits made after the concurrent item read,
      // even when there are no event frames in its response.
      ...(fromHead && !startCursor && cursor && /^[A-Za-z0-9_-]{1,512}$/.test(cursor)
        ? { 'x-keeco-session-cursor': cursor }
        : {})
    }
  });
}

/**
 * A trusted entry's typed refusal crossed as a successful result envelope
 * (`{ ok: false, code, status, message }` — the service's OWN verdict). Maps
 * to the shared error wire shape with the service's status code; the code
 * and message cross verbatim, never softened into a success.
 */
function entryRefusalResponse(result: Record<string, unknown>): Response | null {
  if (result['ok'] !== false) return null;
  const status = typeof result['status'] === 'number' ? result['status'] : 409;
  const code = typeof result['code'] === 'string' ? result['code'] : 'session_refused';
  const message = typeof result['message'] === 'string' ? result['message'] : '暂时无法完成操作。';
  return jsonResponse(status, { error: { code, message } });
}

/**
 * A trusted read answered null (session gone, tombstoned or foreign to this
 * account): the SAME 404 wire verdict the desktop session routes answer from
 * `readRole`, so the shared reader takes its revoked-stop path instead of
 * retrying a generic transport failure forever.
 */
function notFoundSessionResponse(): Response {
  return jsonResponse(404, { error: { code: 'session_not_found', message: '会话不存在。' } });
}

// -- the transport seam -----------------------------------------------------

/**
 * Answers one shared-API request from the native trusted host, or null when
 * this context has no carrier and the request must flow through the original
 * fetch path (the web/desktop default). Carrier presence is re-read on EVERY
 * call — absence is never cached, so the web default stays byte-for-byte and
 * a carrier injected later is honored.
 *
 * Mapped paths (finite, each backed by a real trusted operation):
 *  - GET  /api/public/v1/auth-mode      → the honest posture of this host
 *  - POST /api/v1/auth/local-default    → trusted `owner.bootstrap`
 *  - GET  /api/center/v1/me | /api/v1/me → trusted `owner.current`
 *  - GET  /api/v1/sessions              → trusted `session.list` (durable rows
 *    from the SAME SqliteSessionStore the desktop composition owns)
 *  - POST /api/v1/sessions              → trusted `session.create` (authorized,
 *    idempotent creation including optional project membership)
 *  - GET  /api/v1/sessions/:id          → trusted `session.detail` (the
 *    authoritative page useSessionView loads first: owner role, live run,
 *    pending inputs, event head — the SAME store/admission owners)
 *  - GET  /api/v1/sessions/:id/items    → trusted `session.items` (the
 *    semantic timeline: projection advanced BEFORE the read, resumable cursor)
 *  - GET  /api/v1/sessions/:id/events   → trusted `session.events` (durable
 *    cursor page + bounded preview tail in ONE settlement; `stream=1`
 *    emulates the SSE envelope stream over a 1s poll — same SessionStream
 *    envelopes: events/preview/resync_required/heartbeat, `from=head` mints
 *    the cursor at the durable head exactly like the desktop stream route)
 *  - POST /api/v1/sessions/:id/controls → trusted `session.control`
 *  - POST /api/v1/session-drafts        → trusted `session.draft.create`
 *  - POST /api/v1/session-inputs        → trusted `session.input.submit` (the
 *    canonical body forwarded VERBATIM — no field is dropped here; the
 *    trusted entry parses the same zod contract and the REAL preflight
 *    authority refuses unsupported selections typed)
 *  - GET  /api/v1/session-submissions/:token → trusted `session.submission.status`
 *  - GET  /api/runtime/v1/runtime-modes | /api/v1/runtime-modes → trusted
 *    `runtime.modes` (the composer's catalog; availability computed from the
 *    live composition, never asserted)
 *  - GET  /api/self/v1/models | /api/v1/models/available → trusted
 *    `model.catalog` (the authorized execution catalog the shared model
 *    selector lists, with the connected enterprise rows merged under the
 *    desktop route's condition and the route's own list envelope)
 *  - GET  /api/self/v1/models/default   → trusted `model.default.get`
 *  - POST /api/self/v1/models/default   → trusted `model.default.save`
 *    (the desktop route's split: connected/ identifiers to the shared
 *    connected-models registrar, personal identifiers to the personal
 *    preference; the entry reloads the same view dispatch consumes)
 *  - GET/POST /api/self/v1/maas/providers[/update] → trusted
 *    `model.settings.get` (list) / `model.provider.save` (create/update; the
 *    apiKey stays write-only — sealed in the OS keystore by the engine)
 *  - GET/POST /api/self/v1/maas/models  → trusted `model.settings.get` /
 *    `model.model.save`
 *  - GET  /api/self/v1/agent-center/agents → trusted `agent.catalog` (the ONE
 *    built-in native agent, listed never-selectable: the trusted composition
 *    resolves no agentId submission, so the row's status stays disabled;
 *    external agents stay desktop-only)
 *  - GET  /api/v1/account/connection → trusted `account.connection.list`
 *    (the SAME AccountConnections/device-trust owners and flow core the
 *    desktop route delegates to; the shared ProfileUnifiedConnection view)
 *  - POST /api/v1/account/connection/authorization/{start,status,cancel} →
 *    trusted `account.connection.authorization.*` (LocalDeviceAuthorization)
 *  - POST /api/v1/account/connection/{preview,connect} → trusted
 *    `account.connection.preview|connect` (the keeco-connect: code lane)
 *  - POST /api/v1/account/connection/:id/revoke → trusted
 *    `account.connection.revoke` (durable cancellation proof; 202 pending)
 * Every other `/api/*` path answers the typed 503 above.
 */
export async function handleMobileNativeApiRequest(
  method: string,
  path: string,
  signal?: AbortSignal,
  body?: unknown,
  headers?: HeadersInit
): Promise<Response | null> {
  const session = getSessionGeneration();
  const response = await dispatchMobileNativeRequest(method, path, signal, body, headers);
  if (!response || response.status !== 503) return response;
  const resumeHistory =
    method === 'GET' &&
    path.startsWith('/api/v1/sessions?') &&
    new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('historyOnly') === 'true';
  const resumeDraftRead =
    method === 'GET' &&
    (path.startsWith('/api/self/v1/agent-attachments/detail?') ||
      path === '/api/self/v1/models/default');
  const prepareRequest =
    method === 'POST' &&
    (path.startsWith('/api/v1/connectors/devices/') ||
      isGatewayKeyImport(`${method} ${path}`) ||
      path === '/api/v1/session-inputs' ||
      path === '/api/v1/session-drafts');
  if (!resumeHistory && !resumeDraftRead && !prepareRequest) return response;
  // Opening the camera or returning from a system dialog can suspend the local
  // host. Retry only an explicit pre-dispatch readiness refusal. A lost receipt
  // or a domain refusal must always go back to the original caller.
  const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  let current = response;
  const until = Date.now() + 5000;
  while (current.status === 503 && Date.now() < until && visible()) {
    const problem = await current
      .clone()
      .json()
      .catch(() => null);
    if (problem?.error?.code !== 'mobile_native_runtime_not_ready') break;
    await new Promise<void>((resolve) => setTimeout(resolve, REPROBE_INTERVAL_MS));
    if (signal?.aborted) throw callerAborted();
    if (session !== getSessionGeneration() || !visible()) return current;
    const next = await dispatchMobileNativeRequest(method, path, signal, body, headers);
    if (!next) return current;
    current = next;
  }
  return current;
}

async function dispatchMobileNativeRequest(
  method: string,
  path: string,
  signal?: AbortSignal,
  body?: unknown,
  headers?: HeadersInit
): Promise<Response | null> {
  if (!path.startsWith('/api/')) return null;
  // Abort semantics match fetch: an already-aborted caller never reaches the
  // carrier at all (and a mid-flight abort is propagated from the handshake
  // and the request paths below, never converted into a 503 verdict).
  if (signal?.aborted) throw callerAborted();
  const querySeparator = path.indexOf('?');
  const barePath = querySeparator >= 0 ? path.slice(0, querySeparator) : path;
  const route = `${method} ${barePath}`;
  const importsGatewayKey = isGatewayKeyImport(route);
  // A transfer ticket must never fall through to the web API if the carrier disappears.
  const carrier = readNativeBridgeCarrier(globalThis);
  if (carrier === null) return importsGatewayKey ? unavailableResponse(barePath) : null;

  const readiness = await readTransportReadiness(carrier, signal);
  if (signal?.aborted) throw callerAborted();
  if (!readiness.ready) {
    return readiness.transportFailed
      ? transportFailureResponse(path, true)
      : runtimeNotReadyResponse(path);
  }

  const bridge = createMobileNativeBridge({ carrier });
  const options = {
    ...(signal !== undefined ? { signal } : {}),
    timeoutMs: MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS
  };
  const query = new URLSearchParams(querySeparator >= 0 ? path.slice(querySeparator + 1) : '');
  // A project folder binds the desktop host's filesystem. The native document
  // picker selects individual attachments and cannot supply that binding.
  if (route === 'GET /api/v1/session-folders') return jsonResponse(200, { available: false });
  if (barePath.startsWith('/api/v1/standard-plugins/')) {
    try {
      const answered = async (
        operation:
          | 'plugin.packages.list'
          | 'plugin.installations.list'
          | 'plugin.installations.control'
          | 'plugin.packages.code-approval'
          | 'plugin.installations.inspect',
        payload: Record<string, unknown> | null,
        timeoutMs = MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS
      ) => {
        const reply = mobileNativeReply(
          await bridge.request(
            operation,
            payload as import('@keeco/contracts/mobile-native-bridge').MobileNativePayload | null,
            { ...options, timeoutMs }
          )
        );
        return jsonResponse(reply.status, reply.body);
      };
      if (route === 'GET /api/v1/standard-plugins/cordis')
        return await answered('plugin.packages.list', { inventory: 'cordis' });
      if (route === 'GET /api/v1/standard-plugins/runtime-capabilities')
        return await answered('plugin.packages.list', { inventory: 'runtime-capabilities' });
      if (route === 'GET /api/v1/standard-plugins/capabilities')
        return jsonResponse(200, { import: false, catalog: true });
      if (route === 'GET /api/v1/standard-plugins/packages')
        return await answered('plugin.packages.list', null, PREPARATION_DEADLINE_MS);
      if (route === 'GET /api/v1/standard-plugins/installations')
        return await answered('plugin.installations.list', null, PREPARATION_DEADLINE_MS);
      const install = /^\/api\/v1\/standard-plugins\/builtins\/([^/]+)\/install$/u.exec(barePath);
      if (method === 'POST' && install)
        return await answered(
          'plugin.installations.control',
          {
            ...(isObject(body) ? body : {}),
            action: 'install',
            builtin: install[1]
          },
          PREPARATION_DEADLINE_MS
        );
      const control =
        /^\/api\/v1\/standard-plugins\/installations\/([^/]+)\/(enable|disable|revoke|upgrade)$/u.exec(
          barePath
        );
      const inspect = /^\/api\/v1\/standard-plugins\/installations\/([^/]+)$/u.exec(barePath);
      const trust = /^\/api\/v1\/standard-plugins\/packages\/([^/]+)\/code-approval$/u.exec(
        barePath
      );
      if (method === 'POST' && control)
        return await answered('plugin.installations.control', {
          ...(isObject(body) ? body : {}),
          id: control[1],
          action: control[2]
        });
      if (method === 'POST' && trust)
        return await answered('plugin.packages.code-approval', {
          ...(isObject(body) ? body : {}),
          id: trust[1]
        });
      if (method === 'GET' && inspect)
        return await answered('plugin.installations.inspect', { id: inspect[1] });
      return jsonResponse(501, {
        error: { code: 'plugin_operation_unavailable', message: '当前设备尚不支持此插件操作。' }
      });
    } catch (error) {
      return bridgeFailureResponse(error, path);
    }
  }
  if (route === 'GET /api/v1/ui-plugins') {
    try {
      const state = mobileNativeReply(await bridge.request('runtime.ui.snapshot', null, options));
      return jsonResponse(state.status, state.body);
    } catch (error) {
      return bridgeFailureResponse(error, path);
    }
  }
  const personalResponse = await mobileNativePersonalResponse(
    bridge,
    method,
    barePath,
    query,
    body,
    signal
  );
  if (personalResponse) return personalResponse;
  const todoResponse = await mobileNativeTodoResponse(
    bridge,
    method,
    barePath,
    query,
    body,
    signal
  );
  if (todoResponse) return todoResponse;
  const controlResponse = await mobileNativeControlResponse(
    bridge,
    method,
    barePath,
    body,
    signal,
    query
  );
  if (controlResponse) return controlResponse;
  const attachmentResponse = await mobileNativeAttachmentResponse(
    bridge,
    method,
    barePath,
    query,
    body,
    signal
  );
  if (attachmentResponse) return attachmentResponse;
  const speechOperation =
    route === 'GET /api/self/v1/asr-models'
      ? 'speech.models'
      : route === 'GET /api/self/v1/asr-preference'
        ? 'speech.preference.get'
        : route === 'POST /api/self/v1/asr-preference/update'
          ? 'speech.preference.save'
          : null;
  if (speechOperation) {
    try {
      const result = await bridge.request(
        speechOperation,
        speechOperation === 'speech.preference.save' && isObject(body) ? body : {},
        options
      );
      if (!isObject(result)) return transportFailureResponse(path);
      return entryRefusalResponse(result) ?? jsonResponse(200, result);
    } catch (error) {
      if (signal?.aborted) throw error;
      return transportFailureResponse(path);
    }
  }

  if (
    method === 'POST' &&
    (barePath.startsWith('/api/v1/connectors/devices/lan/') ||
      barePath === '/api/v1/connectors/devices/discovery/interfaces' ||
      barePath === '/api/v1/connectors/devices/discovery/scan')
  ) {
    const action = barePath.endsWith('/discovery/interfaces')
      ? 'interfaces'
      : barePath.endsWith('/discovery/scan')
        ? 'discovery-scan'
        : barePath.slice('/api/v1/connectors/devices/lan/'.length);
    if (
      readiness.minor < 28 &&
      (action.startsWith('remote-') ||
        (action === 'preview' && isObject(body) && 'connectionId' in body))
    )
      return unavailableResponse(path);
    try {
      const outcome = await bridge.request(
        'peer.command',
        { action, input: body ?? {} },
        barePath === '/api/v1/connectors/devices/lan/sessions-request' &&
          isObject(body) &&
          body.method === 'POST' &&
          body.path === '/api/v1/session-inputs' &&
          isObject(body.body) &&
          typeof body.body.submissionToken === 'string' &&
          body.body.submissionToken.length > 0
          ? { ...options, timeoutMs: 135_000 }
          : options
      );
      if (!isObject(outcome)) return transportFailureResponse(path);
      return (
        entryRefusalResponse(outcome) ??
        jsonResponse(
          200,
          action === 'status' && readiness.minor < 28 && outcome.remoteAvailable
            ? { ...outcome, remoteAvailable: false }
            : outcome
        )
      );
    } catch (error) {
      return bridgeFailureResponse(error, path);
    }
  }
  try {
    const starmap = /^\/api\/v1\/starmap\/agent-groups(?:\/([^/]+)(\/remove)?)?$/.exec(barePath);
    if (starmap) {
      if (readiness.minor < 24) return unavailableResponse(path);
      const [, id, remove] = starmap;
      let command: unknown;
      if (!id && method === 'GET') command = { action: 'list' };
      else if (!id && method === 'POST') command = { action: 'create', input: body };
      else if (id && !remove && method === 'PATCH') command = { action: 'update', id, input: body };
      else if (id && remove && method === 'POST') command = { action: 'remove', id, input: body };
      else return jsonResponse(404, { error: { code: 'not_found' } });
      const parsed = starmapGroupCommandSchema.safeParse(command);
      if (!parsed.success) return jsonResponse(400, { error: { code: 'starmap_group_invalid' } });
      const reply = mobileNativeReply(await bridge.request('starmap.groups', parsed.data, options));
      return jsonResponse(reply.status, reply.body);
    }
    if (
      route === 'GET /api/v1/files' ||
      route === 'GET /api/v1/files/entry' ||
      route === 'GET /api/v1/files/version'
    ) {
      const operation = route.endsWith('/version')
        ? 'files.version'
        : route.endsWith('/entry')
          ? 'files.get'
          : 'files.list';
      if (readiness.minor < (operation === 'files.version' ? 30 : 23))
        return unavailableResponse(path);
      const parsed = mobileFilesPayloads[operation].safeParse(
        operation === 'files.version'
          ? {}
          : operation === 'files.get'
            ? { kind: query.get('kind'), id: query.get('id') }
            : {
                parentId: query.get('parentId') ?? undefined,
                view: query.get('view') ?? undefined,
                type: query.get('type') ?? undefined,
                query: query.get('query') ?? undefined,
                offset: Number(query.get('offset') ?? 0)
              }
      );
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'file_operation_failed', message: '目录或文件参数无效' }
        });
      const result = await bridge.request(operation, parsed.data, options);
      if (!isObject(result)) return transportFailureResponse(path);
      const reply = mobileNativeReply(result);
      return jsonResponse(reply.status, reply.body);
    }
    if (route === 'POST /api/v1/search/query') {
      const input = isObject(body) ? { ...body } : {};
      delete input['language'];
      const parsed = mobileNavigationPayloads['session.search'].safeParse(input);
      if (!parsed.success)
        return jsonResponse(400, { error: { code: 'search_invalid', message: '搜索条件无效' } });
      const { category, ...page } = parsed.data;
      if (readiness.minor < 25 && (category === 'projects' || category === 'files'))
        return unavailableResponse(path);
      const payload =
        readiness.minor >= 25 && category && category !== 'sessions' ? { ...page, category } : page;
      const result = await bridge.request('session.search', payload, options);
      if (!isObject(result)) return transportFailureResponse(path);
      const reply = mobileNativeReply(result);
      return jsonResponse(reply.status, reply.body);
    }
    const projectRequest = mobileProjectRequest(method, barePath, body);
    if (projectRequest) {
      const { operation, payload } = projectRequest;
      if (
        readiness.minor < 26 &&
        (operation === 'project.update' ||
          operation === 'project.materials' ||
          operation === 'project.assign')
      )
        return unavailableResponse(path);
      const parsed = mobileNavigationPayloads[operation].safeParse(payload);
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'project_invalid', message: '请检查请求内容。' }
        });
      const result = await bridge.request(operation, parsed.data, options);
      if (!isObject(result)) return transportFailureResponse(path);
      const reply = mobileNativeReply(result);
      return jsonResponse(reply.status, reply.body);
    }
    if (route === 'GET /api/public/v1/auth-mode') {
      // The trusted host owns the installation identity.
      return jsonResponse(200, { mode: 'local-host' });
    }
    if (route === 'POST /api/v1/auth/local-host' || route === 'POST /api/v1/auth/local-default') {
      const view = readOwnerView(await bridge.request('owner.bootstrap', null, options));
      if (view === null) return transportFailureResponse(path);
      return jsonResponse(200, {
        kind: view.kind,
        ownerId: view.ownerId,
        deviceId: view.deviceId,
        deviceName: view.deviceName,
        accountLinks: view.accountLinks
      });
    }
    if (route === 'GET /api/center/v1/me' || route === 'GET /api/v1/me') {
      const result = await bridge.request('owner.current', null, options);
      if (result === null) {
        // No live session in the trusted host: an honest 401, the same wire
        // verdict an expired cookie produces on the web.
        return jsonResponse(401, { error: { code: 'unauthenticated', message: '没有有效会话' } });
      }
      const view = readOwnerView(result);
      if (view === null) return transportFailureResponse(path);
      const me = meResponseFromOwner(view, readiness.minor);
      return me ?? runtimeNotReadyResponse(path);
    }
    if (route === 'POST /api/v1/sessions') {
      const parsed = sessionCreateRequestSchema.safeParse(body);
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '会话创建参数无效。' }
        });
      const result = await bridge.request('session.create', parsed.data, options);
      if (!isObject(result)) return transportFailureResponse(path);
      const refusal = entryRefusalResponse(result);
      if (refusal) return refusal;
      if (typeof result['sessionId'] !== 'string') return transportFailureResponse(path);
      return jsonResponse(201, { sessionId: result['sessionId'] });
    }
    if (route === 'GET /api/v1/sessions') {
      const requested = sessionListQuery(Object.fromEntries(query));
      const parsed = mobileSessionListSchema.safeParse({
        ...requested,
        ...(requested.limit ? { limit: Math.min(100, requested.limit) } : {})
      });
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '会话列表参数无效。' }
        });
      const runningOnly = parsed.data.runningOnly;
      const page = await bridge.request(
        'session.list',
        Object.keys(parsed.data).length ? parsed.data : null,
        options
      );
      if (isObject(page)) {
        const refusal = entryRefusalResponse(page);
        if (refusal) return refusal;
      }
      if (!isObject(page) || !Array.isArray(page['sessions'])) {
        return transportFailureResponse(path);
      }
      const sessions = page['sessions'].map((raw) => {
        if (!isObject(raw)) return null;
        const id = raw['sessionId'];
        const title = raw['title'];
        const preview = raw['preview'];
        const inputPreview = raw['inputPreview'];
        const lifecycle = raw['lifecycle'];
        const revision = raw['revision'];
        const mainRunId = raw['mainRunId'];
        const createdAt = raw['createdAt'];
        const updatedAt = raw['updatedAt'];
        if (
          typeof id !== 'string' ||
          typeof title !== 'string' ||
          (preview !== undefined && typeof preview !== 'string') ||
          (inputPreview !== undefined && typeof inputPreview !== 'string') ||
          typeof lifecycle !== 'string' ||
          typeof revision !== 'number' ||
          (mainRunId !== null && typeof mainRunId !== 'string') ||
          typeof createdAt !== 'string' ||
          typeof updatedAt !== 'string'
        ) {
          return null;
        }
        const run = raw['liveRun'];
        if (
          runningOnly &&
          run != null &&
          (!isObject(run) || typeof run['runId'] !== 'string' || typeof run['status'] !== 'string')
        )
          return null;
        const schedule = sessionScheduleKeys.some((key) => key in raw)
          ? sessionSchedule.safeParse(raw)
          : undefined;
        if (schedule && !schedule.success) return null;
        return {
          id,
          ...schedule?.data,
          ...(runningOnly
            ? { liveRun: isObject(run) ? { runId: run['runId'], status: run['status'] } : null }
            : {}),
          projectId: typeof raw['projectId'] === 'string' ? raw['projectId'] : null,
          title,
          ...(preview ? { preview } : {}),
          ...(inputPreview ? { inputPreview } : {}),
          lifecycle,
          revision,
          mainRunId,
          createdAt,
          updatedAt
        };
      });
      // A malformed row is a TRANSPORT failure, not a silently dropped
      // session — the trusted entry's contract is exact, so anything else
      // means the seam itself is broken and must be reported.
      if (sessions.some((session) => session === null)) {
        return transportFailureResponse(path);
      }
      const nextCursor = page['nextCursor'];
      return jsonResponse(200, {
        sessions,
        ...(typeof nextCursor === 'string' ? { nextCursor } : {})
      });
    }
    // The REAL conversation slice the shared session UI drives (useSessionView
    // → sessionApi): detail page, item timeline, the events stream, controls,
    // drafts, canonical submit and submission recovery.
    const segments = barePath.split('/').filter((segment) => segment.length > 0);
    if (
      method === 'POST' &&
      segments.length === 7 &&
      segments.slice(0, 4).join('/') === 'api/self/v1/plugins' &&
      decodeURIComponent(segments[4]!) === 'deployment:keeco.office.office' &&
      segments[5] === 'tools'
    ) {
      const operation = decodeURIComponent(segments[6]!);
      if (!['capabilities', 'open', 'inspect', 'render', 'export'].includes(operation))
        return jsonResponse(403, {
          error: { code: 'office_read_only', message: '手机端只支持阅读、预览和导出。' }
        });
      if (!isObject(body) || !isObject(body.input))
        return jsonResponse(400, { error: 'invalid_office_request' });
      const result = await bridge.request(
        'office.read',
        {
          operation,
          input: body.input,
          requestKey: new Headers(headers).get('Idempotency-Key') ?? createClientCorrelationToken()
        },
        options
      );
      if (!isObject(result)) return transportFailureResponse(path);
      return entryRefusalResponse(result) ?? jsonResponse(200, result);
    }

    if (barePath === '/api/v1/meetings' && method === 'GET') {
      const payload = Object.fromEntries(
        ['after', 'projectId', 'from', 'until']
          .filter((key) => query.has(key))
          .map((key) => [key, query.get(key)])
      );
      const result = await bridge.request('meeting.list', payload, options);
      if (!isObject(result)) return transportFailureResponse(path);
      return entryRefusalResponse(result) ?? jsonResponse(200, result);
    }
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'sessions' &&
      segments[4] === 'meeting' &&
      (method === 'GET' || method === 'POST')
    ) {
      if (method === 'POST' && !isObject(body))
        return jsonResponse(400, { error: 'invalid_meeting_command' });
      const result = await bridge.request(
        method === 'GET' ? 'meeting.get' : 'meeting.command',
        {
          sessionId: segments[3]!,
          ...(query.has('afterSource') ? { afterSource: query.get('afterSource') } : {}),
          ...(query.has('meetingId') ? { meetingId: query.get('meetingId') } : {}),
          ...(method === 'GET' ? { history: query.get('history') === '1' } : { command: body })
        },
        options
      );
      if (!isObject(result)) return transportFailureResponse(path);
      const refusal = entryRefusalResponse(result);
      return refusal ?? jsonResponse(200, result);
    }

    if (
      (method === 'PATCH' || method === 'DELETE') &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'sessions'
    ) {
      const parsed = (
        method === 'DELETE' ? sessionDeleteRequestSchema : sessionPatchRequestSchema
      ).safeParse(body);
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '请求内容不合法。' }
        });
      const action =
        method === 'DELETE' ? 'delete' : 'archive' in parsed.data ? 'archive' : 'rename';
      const result = await bridge.request(
        'session.edit',
        { ...parsed.data, action, sessionId: segments[3] },
        options
      );
      if (!isObject(result)) return transportFailureResponse(path);
      const refusal = entryRefusalResponse(result);
      if (refusal) return refusal;
      if (
        !Number.isSafeInteger(result['revision']) ||
        typeof result[action === 'rename' ? 'title' : 'lifecycle'] !== 'string'
      )
        return transportFailureResponse(path);
      return jsonResponse(200, result);
    }

    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'sessions' &&
      segments[3]!.length > 0
    ) {
      const sessionId = segments[3]!;
      const afterInputSeq = query.get('afterInputSeq');
      const limit = query.get('limit');
      const pendingOnly = query.get('pendingOnly');
      const detail = await bridge.request(
        'session.detail',
        {
          sessionId,
          ...(afterInputSeq !== null && /^\d+$/u.test(afterInputSeq)
            ? { afterInputSeq: Number(afterInputSeq) }
            : {}),
          ...(limit !== null && /^\d+$/u.test(limit) ? { limit: Number(limit) } : {}),
          ...(pendingOnly !== null ? { pendingOnly: pendingOnly === 'true' } : {})
        },
        options
      );
      // The trusted domain's OWN typed verdict for a missing/foreign session
      // (desktop readRole parity) crosses as the entry's result: map the
      // honest status/code before anything else — never a 200 carrying a
      // refusal, never a generic 503 the shared reader would retry forever.
      if (isObject(detail)) {
        const refusal = entryRefusalResponse(detail);
        if (refusal !== null) return refusal;
      }
      // null is the defensive wire lane (a settlement that carried nothing):
      // the honest 404, same as the verdict.
      if (detail === null) {
        return notFoundSessionResponse();
      }
      if (!isObject(detail)) return transportFailureResponse(path);
      return jsonResponse(200, detail);
    }
    if (
      method === 'GET' &&
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'sessions' &&
      (segments[4] === 'items' ||
        segments[4] === 'events' ||
        segments[4] === 'plan-review' ||
        segments[4] === 'context-statistics')
    ) {
      const sessionId = segments[3]!;
      if (segments[4] === 'context-statistics') {
        if (readiness.minor < 27) return unavailableResponse(path);
        const result = await bridge.request('session.contextStatistics', { sessionId }, options);
        if (!isObject(result)) return transportFailureResponse(path);
        const refusal = entryRefusalResponse(result);
        if (refusal) return refusal;
        const parsed = sessionContextStatisticsSchema.safeParse(result);
        return parsed.success ? jsonResponse(200, parsed.data) : transportFailureResponse(path);
      }
      if (segments[4] === 'plan-review') {
        if (readiness.minor < 26) return unavailableResponse(path);
        const result = await bridge.request('session.planReview', { sessionId }, options);
        if (!isObject(result)) return transportFailureResponse(path);
        return (
          entryRefusalResponse(result) ??
          (result.plan === null || isObject(result.plan)
            ? jsonResponse(200, result)
            : transportFailureResponse(path))
        );
      }
      if (segments[4] === 'items') {
        const parsed = sessionItemsHttpQuerySchema.safeParse(Object.fromEntries(query));
        if (!parsed.success)
          return jsonResponse(400, {
            error: { code: 'invalid_query', message: '会话时间线查询参数无效。' }
          });
        const { after, before, limit, ...flags } = parsed.data;
        const page = await bridge.request(
          'session.items',
          {
            sessionId,
            ...(after != null ? { after } : {}),
            ...(before != null ? { before } : {}),
            ...(limit != null ? { limit } : {}),
            ...(readiness.minor >= 29 ? flags : {})
          },
          options
        );
        if (isObject(page)) {
          const refusal = entryRefusalResponse(page);
          if (refusal !== null) return refusal;
        }
        if (page === null) return notFoundSessionResponse();
        if (!isObject(page)) return transportFailureResponse(path);
        return jsonResponse(200, page);
      }
      // events: stream=1 emulates the SSE tail; otherwise one durable page.
      const streamCursor = query.get('cursor');
      const fromHead = query.get('from') === 'head';
      if (query.get('stream') === '1') {
        return await sessionEventsStreamResponse(
          bridge,
          carrier,
          sessionId,
          streamCursor !== null && streamCursor.length > 0 ? streamCursor : undefined,
          fromHead,
          signal,
          path
        );
      }
      const outcome = await bridge.request(
        'session.events',
        {
          sessionId,
          ...(streamCursor !== null && streamCursor.length > 0 ? { cursor: streamCursor } : {})
        },
        options
      );
      if (isObject(outcome)) {
        const refusal = entryRefusalResponse(outcome);
        if (refusal !== null) return refusal;
      }
      if (outcome === null) return notFoundSessionResponse();
      if (!isObject(outcome) || typeof outcome['cursor'] !== 'string') {
        return transportFailureResponse(path);
      }
      return jsonResponse(200, {
        events: Array.isArray(outcome['events']) ? outcome['events'] : [],
        cursor: outcome['cursor'],
        resyncRequired: outcome['resyncRequired'] === true,
        policyRevision:
          typeof outcome['policyRevision'] === 'number' ? outcome['policyRevision'] : 0
      });
    }
    if (
      method === 'POST' &&
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'sessions' &&
      (segments[4] === 'controls' || segments[4] === 'recovery')
    ) {
      const sessionId = segments[3]!;
      if (segments[4] === 'recovery') {
        if (readiness.minor < 27) return unavailableResponse(path);
        const input = sessionRecoveryRequestSchema.safeParse(body);
        if (!input.success)
          return jsonResponse(400, {
            error: { code: 'invalid_request', message: '检查点请求不合法。' }
          });
        const result = await bridge.request(
          'session.recover',
          { ...input.data, sessionId },
          options
        );
        if (!isObject(result)) return transportFailureResponse(path);
        const refusal = entryRefusalResponse(result);
        if (refusal) return refusal;
        if (
          typeof result.id !== 'string' ||
          result.inputSeq !== input.data.inputSeq ||
          !isObject(result.draft)
        )
          return transportFailureResponse(path);
        wakeSessionStreams(sessionId);
        return jsonResponse(200, result);
      }
      if (!isObject(body) || 'sessionId' in body) {
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '缺少控制指令。' }
        });
      }
      const control = mobileNativeReply(
        await bridge.request('session.control', { ...body, sessionId }, options)
      );
      if (control.status < 400) wakeSessionStreams(segments[3]!);
      return jsonResponse(control.status, control.body);
    }
    const feedback = /^\/api\/v1\/sessions\/([^/]+)\/items\/([^/]+)\/feedback$/u.exec(barePath);
    if (feedback && (method === 'GET' || method === 'POST')) {
      if (readiness.minor < 32) return unavailableResponse(path);
      const operation = method === 'GET' ? 'session.feedback.get' : 'session.feedback.save';
      const payload = mobileSessionFeedbackPayloads[operation].safeParse({
        sessionId: decodeURIComponent(feedback[1]!),
        itemId: decodeURIComponent(feedback[2]!),
        ...(method === 'POST' ? { input: body } : {})
      });
      if (!payload.success)
        return jsonResponse(400, { error: { code: 'invalid_request', message: '反馈内容无效。' } });
      const result = await bridge.request(operation, payload.data, options);
      if (!isObject(result)) return transportFailureResponse(path);
      const refusal = entryRefusalResponse(result);
      if (refusal) return refusal;
      if (method === 'GET' && result.feedback === null)
        return jsonResponse(200, { feedback: null });
      const saved = mobileReplyFeedbackView.safeParse(result.feedback);
      return saved.success
        ? jsonResponse(200, { feedback: saved.data })
        : transportFailureResponse(path);
    }
    if (route === 'GET /api/v1/session-commands/standard') {
      if (readiness.minor < 27) return unavailableResponse(path);
      const result = await bridge.request('session.commands', null, options);
      if (!isObject(result)) return transportFailureResponse(path);
      return (
        entryRefusalResponse(result) ??
        (Array.isArray(result.commands) && Array.isArray(result.reservedCommands)
          ? jsonResponse(200, result)
          : transportFailureResponse(path))
      );
    }
    const goals = /^\/api\/v1\/sessions\/([^/]+)\/goals(?:\/([^/]+)\/control)?$/u.exec(barePath);
    if (goals && (method === 'POST' || (method === 'GET' && !goals[2]))) {
      if (readiness.minor < 27) return unavailableResponse(path);
      const sessionId = decodeURIComponent(goals[1]!);
      const goalId = goals[2] ? decodeURIComponent(goals[2]) : undefined;
      const operation = goalId
        ? 'session.goals.control'
        : method === 'POST'
          ? 'session.goals.create'
          : 'session.goals.list';
      const input = method === 'GET' ? {} : body;
      if (!isObject(input) || 'sessionId' in input || 'goalId' in input)
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '目标配置不合法。' }
        });
      const parsed = mobileSessionGoalPayloads[operation].safeParse({
        ...input,
        sessionId,
        ...(goalId ? { goalId } : {})
      });
      if (!parsed.success)
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '目标配置不合法。' }
        });
      const result = await bridge.request(operation, parsed.data, options);
      const reply = mobileNativeReply(result);
      if (reply.status >= 400) return jsonResponse(reply.status, reply.body);
      if (!isObject(reply.body)) return transportFailureResponse(path);
      const matches = (item: unknown) =>
        isObject(item) &&
        item.sessionId === sessionId &&
        typeof item.id === 'string' &&
        (!goalId || item.id === goalId);
      if (
        operation === 'session.goals.list'
          ? !Array.isArray(reply.body.goals) || !reply.body.goals.every(matches)
          : !matches(reply.body.goal)
      )
        return transportFailureResponse(path);
      if (method === 'POST') wakeSessionStreams(sessionId);
      return jsonResponse(reply.status, reply.body);
    }
    if (route === 'POST /api/v1/session-drafts') {
      const draft = mobileNativeReply(await bridge.request('session.draft.create', null, options));
      return jsonResponse(draft.status, draft.body);
    }
    if (route === 'POST /api/v1/session-inputs') {
      if (!isObject(body)) {
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '提交内容不合法。' }
        });
      }
      if (
        readiness.minor < 27 &&
        typeof body.text === 'string' &&
        /^\s*\/goal(?:\s|$)/u.test(body.text)
      )
        return unavailableResponse(path);
      // The canonical submission body forwards VERBATIM — the shared zod
      // contract (validated in the trusted entry) and the REAL preflight
      // authority decide support; nothing is stripped at this seam.
      let accepted: unknown;
      try {
        accepted = await bridge.request('session.input.submit', body, options);
      } catch (error) {
        if (!(error instanceof MobileNativeRequestValidationError)) throw error;
        return error.code === 'mobile_bridge_envelope_too_large'
          ? jsonResponse(413, {
              error: { code: 'mobile_session_input_too_large', message: '消息过长，请分段发送。' }
            })
          : jsonResponse(400, {
              error: { code: 'mobile_session_input_invalid', message: '请检查消息内容和所选项。' }
            });
      }
      if (!isObject(accepted)) return transportFailureResponse(path);
      const refusal = entryRefusalResponse(accepted);
      if (refusal !== null) return refusal;
      const inputId = accepted['inputId'];
      const sessionIdResult = accepted['sessionId'];
      const inputSeq = accepted['inputSeq'];
      const disposition = accepted['disposition'];
      const eventCursor = accepted['cursor'];
      if (
        typeof inputId !== 'string' ||
        typeof sessionIdResult !== 'string' ||
        typeof inputSeq !== 'number' ||
        typeof disposition !== 'string' ||
        typeof eventCursor !== 'string'
      ) {
        return transportFailureResponse(path);
      }
      wakeSessionStreams(sessionIdResult);
      return jsonResponse(disposition === 'scheduled' ? 202 : 200, {
        status: 'accepted',
        commandReceiptId: inputId,
        sessionId: sessionIdResult,
        inputId,
        inputSeq,
        disposition,
        ...(typeof accepted.goalId === 'string' ? { goalId: accepted.goalId } : {}),
        eventCursor
      });
    }
    if (method === 'GET' && barePath.startsWith('/api/v1/session-submissions/')) {
      const token = decodeURIComponent(barePath.slice('/api/v1/session-submissions/'.length));
      if (token.length === 0 || token.includes('/')) {
        return jsonResponse(400, {
          error: { code: 'invalid_request', message: '提交凭据无效。' }
        });
      }
      const status = mobileNativeReply(
        await bridge.request('session.submission.status', { token }, options)
      );
      return jsonResponse(status.status, status.body);
    }
    if (route === 'GET /api/runtime/v1/runtime-modes' || route === 'GET /api/v1/runtime-modes') {
      // The composer's catalog, verbatim from the trusted composition's own
      // projection — availability is computed from live facts there.
      const catalog = await bridge.request('runtime.modes', null, options);
      if (!isObject(catalog)) return transportFailureResponse(path);
      const reply = mobileNativeReply(catalog);
      return jsonResponse(reply.status, reply.body);
    }
    // -- account connection / device authorization (phase 5d enterprise) ----
    // The SAME wire the desktop account-connection routes answer, driven by
    // the trusted account.connection.* entries (the shared device-
    // authorization flow core over AccountConnections/
    // SqliteDeviceTrustStore). The entry's OWN typed refusal verdicts cross
    // with the desktop status codes; successes cross verbatim.
    if (route === 'GET /api/v1/account/connection') {
      const view = await bridge.request('account.connection.list', null, options);
      if (isObject(view)) {
        const refusal = entryRefusalResponse(view);
        if (refusal !== null) return refusal;
      }
      if (!isObject(view)) return transportFailureResponse(path);
      return jsonResponse(200, view);
    }
    if (method === 'POST' && /^\/api\/v1\/account\/resources\/[^/]+$/u.test(barePath)) {
      const action = accountResourceActionSchema.safeParse(segments[4]);
      if (action.success) {
        const resource = accountResourceRequestSchema.safeParse(body);
        if (!resource.success)
          return jsonResponse(400, {
            error: { code: 'invalid_resource_request', message: '资源请求格式无效。' }
          });
        const result = await bridge.request(
          'account.resources',
          { action: action.data, ...resource.data },
          { ...options, timeoutMs: action.data === 'model' ? 130_000 : 40_000 }
        );
        if (!isObject(result)) return transportFailureResponse(path);
        const reply = mobileNativeReply(result);
        const response = jsonResponse(reply.status, reply.body);
        response.headers.set('cache-control', 'private, no-store');
        return response;
      }
    }
    if (
      method === 'POST' &&
      segments.length === 6 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'account' &&
      segments[3] === 'connection' &&
      segments[4] === 'authorization' &&
      (segments[5] === 'start' || segments[5] === 'status' || segments[5] === 'cancel')
    ) {
      const action = segments[5];
      let payload: Record<string, unknown> | null = null;
      if (action === 'start') {
        const origin = isObject(body) ? body['origin'] : undefined;
        if (typeof origin !== 'string' || origin.length === 0 || origin.length > 2048) {
          return jsonResponse(409, {
            error: {
              code: 'device_authorization_not_completed',
              message: '授权响应无效，请重新发起。'
            }
          });
        }
        payload = { origin };
      }
      const outcome = await bridge.request(
        `account.connection.authorization.${action}`,
        payload,
        options
      );
      if (isObject(outcome)) {
        const refusal = entryRefusalResponse(outcome);
        if (refusal !== null) return refusal;
      }
      if (!isObject(outcome)) return transportFailureResponse(path);
      return jsonResponse(200, outcome);
    }
    if (
      method === 'POST' &&
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'account' &&
      segments[3] === 'connection' &&
      (segments[4] === 'preview' || segments[4] === 'connect')
    ) {
      const authorizationCode = isObject(body) ? body['authorizationCode'] : undefined;
      if (typeof authorizationCode !== 'string' || authorizationCode.length === 0) {
        return jsonResponse(400, {
          error: { code: 'invalid_authorization', message: '授权码格式无效。' }
        });
      }
      const confirmAccountId = isObject(body) ? body['confirmAccountId'] : undefined;
      const outcome = await bridge.request(
        `account.connection.${segments[4]}`,
        {
          authorizationCode,
          ...(typeof confirmAccountId === 'string' ? { confirmAccountId } : {})
        },
        options
      );
      if (isObject(outcome)) {
        const refusal = entryRefusalResponse(outcome);
        if (refusal !== null) return refusal;
      }
      if (!isObject(outcome)) return transportFailureResponse(path);
      return jsonResponse(200, outcome);
    }
    if (
      method === 'POST' &&
      segments.length === 6 &&
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'account' &&
      segments[3] === 'connection' &&
      segments[4] !== 'authorization' &&
      segments[4]!.length > 0 &&
      segments[5] === 'revoke'
    ) {
      const outcome = await bridge.request(
        'account.connection.revoke',
        { connectionId: segments[4]! },
        options
      );
      if (isObject(outcome)) {
        const refusal = entryRefusalResponse(outcome);
        if (refusal !== null) return refusal;
      }
      if (!isObject(outcome)) return transportFailureResponse(path);
      const reply = mobileNativeReply(outcome);
      return jsonResponse(reply.status, reply.body);
    }
    if (route === 'GET /api/self/v1/models' || route === 'GET /api/v1/models/available') {
      // Desktop `onGETModelsAvailable` semantics over the trusted
      // composition's OWN authorized catalog: the catalog service's
      // listModelsForUser rows plus the connected enterprise rows under the
      // route's exact merge condition (the entry owns that), in the route's
      // own list envelope — bare {data} without paging params, else the
      // z.coerce pagination slice. The query vocabulary is the route's: only
      // a recognized view/operation crosses; anything else drops to the
      // route's default exactly as the desktop zod schema defaults it.
      const viewParam = query.get('view');
      const operationParam = query.get('operation');
      const catalogPayload: Record<string, unknown> = {};
      if (viewParam === 'authoring' || viewParam === 'execution') {
        catalogPayload['view'] = viewParam;
      }
      if (operationParam === 'embedding' || operationParam === 'all') {
        catalogPayload['operation'] = operationParam;
      }
      const reply = mobileNativeReply(
        await bridge.request(
          'model.catalog',
          Object.keys(catalogPayload).length > 0 ? catalogPayload : null,
          options
        )
      );
      if (reply.status !== 200) return jsonResponse(reply.status, reply.body);
      const rows = isObject(reply.body) ? reply.body['data'] : undefined;
      if (!Array.isArray(rows) || rows.some((row) => !isObject(row)))
        return transportFailureResponse(path);
      // Page parameters have no place in the bridge payload; the route's own
      // envelope rule is applied to its unpaged answer.
      const currentParam = query.get('current');
      const pageSizeParam = query.get('pageSize');
      if (currentParam !== null || pageSizeParam !== null) {
        // paginationQuery's own coercion semantics: Number(raw) then the
        // integer/min/max bounds; an invalid PROVIDED value fails the parse
        // and the desktop route answers the bare envelope — same rule here.
        const current = currentParam === null ? 1 : Number(currentParam);
        const pageSize = pageSizeParam === null ? 20 : Number(pageSizeParam);
        if (
          Number.isSafeInteger(current) &&
          current >= 1 &&
          Number.isSafeInteger(pageSize) &&
          pageSize >= 1 &&
          pageSize <= 100
        ) {
          const start = (current - 1) * pageSize;
          return jsonResponse(200, {
            data: rows.slice(start, start + pageSize),
            pagination: { current, pageSize, total: rows.length }
          });
        }
      }
      return jsonResponse(200, { data: rows });
    }
    if (route === 'POST /api/v1/models/check') {
      if (
        body != null &&
        (!isObject(body) ||
          Object.keys(body).some((key) => key !== 'modelId') ||
          (body['modelId'] !== undefined &&
            (typeof body['modelId'] !== 'string' ||
              !body['modelId'].trim() ||
              body['modelId'].length > 256)))
      ) {
        return jsonResponse(400, {
          error: { code: 'modelhub_invalid_request', message: 'Request body failed validation' }
        });
      }
      const modelId =
        isObject(body) && typeof body['modelId'] === 'string' ? body['modelId'] : undefined;
      const reply = mobileNativeReply(
        await bridge.request('model.check', modelId ? { modelId } : {}, {
          ...options,
          timeoutMs: PREPARATION_DEADLINE_MS
        })
      );
      if (
        reply.status === 200 &&
        (!isObject(reply.body) ||
          !['empty', 'available', 'unavailable'].includes(String(reply.body['status'])))
      )
        return transportFailureResponse(path);
      return jsonResponse(reply.status, reply.body);
    }
    const invalidModelRequest = (message = 'Request body failed validation') =>
      jsonResponse(400, { error: { code: 'modelhub_invalid_request', message } });
    const routed = async (
      operation:
        | 'model.default.get'
        | 'model.default.save'
        | 'model.settings.get'
        | 'model.provider.save'
        | 'model.provider.importGateway'
        | 'model.model.save'
        | 'model.provider.discover',
      payload: import('@keeco/contracts/mobile-native-bridge').MobileNativePayload | null,
      timeoutMs = MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS
    ) => {
      const result = await bridge.request(operation, payload, { ...options, timeoutMs });
      if (!isObject(result)) return transportFailureResponse(path);
      const reply = mobileNativeReply(result);
      return jsonResponse(reply.status, reply.body);
    };
    if (route === 'GET /api/self/v1/models/default') return routed('model.default.get', null);
    if (route === 'POST /api/self/v1/models/default') {
      const parsed = modelDefaultSaveSchema.safeParse(body);
      return parsed.success ? routed('model.default.save', parsed.data) : invalidModelRequest();
    }
    if (route === 'GET /api/self/v1/maas/model-services') {
      if (readiness.minor < 27) return unavailableResponse(path);
      const reply = mobileNativeReply(
        await bridge.request('model.settings.get', { view: 'services' }, options)
      );
      if (reply.status !== 200) return jsonResponse(reply.status, reply.body);
      const data = isObject(reply.body) ? reply.body['data'] : undefined;
      if (!isObject(data) || !Array.isArray(data.installed) || !Array.isArray(data.disabled))
        return transportFailureResponse(path);
      // Older hosts return full registrations. Never substitute a local default for a missing pin.
      if (!('builtinRefs' in data))
        return Array.isArray(data.builtin)
          ? jsonResponse(200, reply.body)
          : transportFailureResponse(path);
      const { builtinRefs, ...policy } = data;
      if (!Array.isArray(builtinRefs) || 'builtin' in policy) return transportFailureResponse(path);
      const shipped = new Map(
        builtinModelServiceRegistrations.map((item) => [item.service.id, item])
      );
      const builtin = [];
      for (const ref of builtinRefs) {
        if (!isObject(ref) || typeof ref.id !== 'string') return transportFailureResponse(path);
        const match = shipped.get(ref.id);
        if (!match || match.service.digest !== ref.digest) return transportFailureResponse(path);
        shipped.delete(ref.id);
        builtin.push(match);
      }
      return jsonResponse(200, { data: { ...policy, builtin } });
    }
    if (route === 'GET /api/self/v1/maas/providers' || route === 'GET /api/self/v1/maas/models') {
      // One trusted read carries both list routes' answers.
      const settings = await bridge.request('model.settings.get', null, options);
      const answer = isObject(settings)
        ? settings[route.endsWith('/providers') ? 'providers' : 'models']
        : undefined;
      if (!isObject(answer)) return transportFailureResponse(path);
      const reply = mobileNativeReply(answer);
      return jsonResponse(reply.status, reply.body);
    }
    // The bridge payloads are frozen to the device setup fields; a field outside
    // them is not forwarded.
    const fields = (names: readonly string[]) => {
      const payload: Record<string, unknown> = {};
      if (isObject(body))
        for (const name of names) if (body[name] != null) payload[name] = body[name];
      return payload as import('@keeco/contracts/mobile-native-bridge').MobileNativePayload;
    };
    if (importsGatewayKey) {
      if (readiness.minor < 33) return unavailableResponse(barePath);
      const parsed = mobileGatewayKeyImportSchema.safeParse(body);
      if (querySeparator >= 0 || !parsed.success) return invalidModelRequest();
      return await routed('model.provider.importGateway', parsed.data, PREPARATION_DEADLINE_MS);
    }
    if (route === 'POST /api/self/v1/maas/providers') {
      if (!isObject(body)) return invalidModelRequest();
      return routed(
        'model.provider.save',
        fields(['providerKey', 'name', 'alias', 'baseUrl', 'apiKey', 'status'])
      );
    }
    if (route === 'POST /api/self/v1/maas/providers/update') {
      const id = query.get('id');
      if (!id) return invalidModelRequest('Missing required query parameter: id');
      if (!isObject(body)) return invalidModelRequest();
      return routed('model.provider.save', {
        providerId: id,
        ...fields(['name', 'alias', 'baseUrl', 'apiKey', 'status'])
      });
    }
    if (route === 'POST /api/self/v1/maas/providers/discover-models') {
      if (
        !isObject(body) ||
        typeof body['providerId'] !== 'string' ||
        !body['providerId'] ||
        (body['protocol'] !== undefined && !isSetupLanguageProtocol(body['protocol']))
      )
        return invalidModelRequest();
      return routed(
        'model.provider.discover',
        fields(['providerId', 'protocol']),
        PREPARATION_DEADLINE_MS
      );
    }
    if (
      route === 'POST /api/self/v1/maas/models' ||
      route === 'POST /api/self/v1/maas/models/update'
    ) {
      if (!isObject(body)) return invalidModelRequest();
      const updating = route.endsWith('/update');
      const id = query.get('id');
      if (updating && !id) return invalidModelRequest('Missing required query parameter: id');
      if ('status' in body) {
        if (!updating || Object.keys(body).length !== 1) return invalidModelRequest();
        const parsed = mobileModelStatusSchema.safeParse({ id, status: body['status'] });
        if (!parsed.success) return invalidModelRequest();
        return readiness.minor >= 27
          ? routed('model.model.save', parsed.data)
          : unavailableResponse(path);
      }
      return routed('model.model.save', {
        ...fields([
          'providerId',
          'modelId',
          'upstreamModelId',
          'protocol',
          'displayName',
          'contextLength',
          'maxOutputTokens'
        ]),
        ...(body['name'] !== undefined ? { displayName: body['name'] } : {}),
        ...(updating ? { id } : {})
      } as import('@keeco/contracts/mobile-native-bridge').MobileNativePayload);
    }
    if (route === 'GET /api/self/v1/agent-center/agents') {
      const catalog = await bridge.request('agent.catalog', null, options);
      if (!isObject(catalog) || !Array.isArray(catalog['agents'])) {
        return transportFailureResponse(path);
      }
      // Presentation-only completion of the shared AgentCatalogView: the
      // trusted entry owns the IDENTITY facts (id/name/description/builtIn
      // and the honest executionAvailable/missing report of the NATIVE chat
      // lane); this mapping owns only the cosmetic catalog fields the shared
      // card renderer requires. The card's `status` is NEVER 'enabled': the
      // trusted composition resolves no agentId submission (the session run
      // port refuses it with `agent_selection_unavailable`), so presenting
      // this row as a selectable launch would advertise a capability no
      // submit path has. It stays listed-but-disabled with its honest
      // readiness report; the real default native chat lane is what the
      // composer runs. launchQuery carries no agentId — a launch that cannot
      // honor one must not mint one.
      const agents = catalog['agents'].map((raw) => {
        if (!isObject(raw)) return null;
        const id = raw['id'];
        const name = raw['name'];
        const description = raw['description'];
        const executionAvailable = raw['executionAvailable'];
        if (
          typeof id !== 'string' ||
          typeof name !== 'string' ||
          typeof description !== 'string' ||
          typeof executionAvailable !== 'boolean'
        ) {
          return null;
        }
        return {
          enterpriseProvided: false,
          id,
          key: id,
          name,
          executionAvailable,
          missing: Array.isArray(raw['missing'])
            ? raw['missing'].filter((gap) => typeof gap === 'string')
            : [],
          subtitle: '内置智能体',
          description,
          plugin: 'builtin',
          department: 'personal',
          tags: [],
          listTags: [],
          icon: 'sparkles',
          accent: '#3b82f6',
          // Neutral presentation defaults required by the shared view
          // shape; no user-facing rating or usage claim exists natively.
          rating: 0,
          usageCount: 0,
          launchMode: 'session',
          launchRoute: '/session',
          launchQuery: {},
          status: 'disabled',
          source: 'builtin'
        };
      });
      // Same rule as sessions: one malformed row fails the whole response
      // typed instead of shrinking the catalog behind the user's back.
      if (agents.some((agent) => agent === null)) {
        return transportFailureResponse(path);
      }
      return jsonResponse(200, { data: agents, total: agents.length, hasMore: false });
    }
  } catch (error) {
    return bridgeFailureResponse(error, path);
  }
  return unavailableResponse(path);
}

/**
 * True when a native bridge carrier object exists in this context,
 * regardless of readiness. The collaboration runtime uses this to NEVER open
 * its localhost WebSocket inside the native container — the channel has no
 * server there and would only produce an endless reconnect loop; the honest
 * state is a typed refusal until a trusted stream source exists.
 */
export function hasMobileNativeCarrier(): boolean {
  return readNativeBridgeCarrier(globalThis) !== null;
}

/** Test seam: resets the readiness cache so a fresh probe runs. */
export function resetMobileNativeTransportForTest(): void {
  readinessProbes = new WeakMap();
}
