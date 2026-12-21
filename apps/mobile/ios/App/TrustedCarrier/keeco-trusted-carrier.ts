import { mobileResultTransferSchema } from '@keeco/contracts/mobile-transfer';
/**
 * keecoTrusted carrier — the ONLY iOS-owned TypeScript in the trusted path.
 *
 * This module is bundled by `build-carrier.mjs` (esbuild) together with the
 * SHARED trusted bundle and the SHARED reference host; the generated
 * artifact is evaluated by `KeeTrustedAbiEngine`. It contains NO business
 * logic and NO host logic: every rule, validator, lifecycle transition,
 * admission bound, serialized chain, deadline and callId belongs to the
 * shared modules. The shared `adoptTrustedBundle` reference host is used
 * wholesale — this carrier only adapts its Promise surface to the
 * JSC-callable native seam blocks. The ONE addition (phase 4C2) is the
 * reserved `native.bridge` entry: the WK→shared bridge pipe, served by the
 * SHARED `createMobileNativeBridgeHost` dispatcher imported whole — see
 * `dispatchBridgeRequest` for why that adds no protocol rule here.
 *
 * Correlation discipline: the shared host is the ONLY callId authority.
 * The native invoke token is an opaque request correlation minted by the
 * native adapter; this carrier never predicts, mirrors or pre-mints the
 * shared private call counter. The engine's actual callId is learned from
 * the settlement itself and forwarded together with the envelope ('' when
 * the host refused before minting one).
 *
 * Failure discipline: raw exception objects NEVER cross to native. Only
 * failures typed as the shared error classes are read; codes cross from
 * the shared closed vocabulary, and details cross only when they are one
 * of the sanctioned fixed strings the shared modules author (whitelisted
 * below) — anything else becomes a generic fixed detail. Adopt refusal
 * reasons are fixed strings too (the shared host's own message may
 * interpolate bundle-provided values such as abiVersion).
 */

// Side-effect import: pulls the ACTUAL shared trusted bundle (the real
// `keecoTrusted` global, with the pinned uuid browser-RNG path) into this
// artifact. The build entry is the carrier alone, so without this import
// the shared bundle would be absent from the graph and the runtime global
// would never be assigned.
import '../../../host/trusted-entries.js';
import {
  TRUSTED_HOST_ABI,
  TrustedEngineHostError,
  adoptTrustedBundle,
  type TrustedEngineHost,
  type TrustedHostTimer
} from '../../../host/trusted-engine-host.js';
import { TrustedEngineCoreError, TrustedEntryFailure } from '../../../host/trusted-engine-core.js';
// The SHARED native-bridge dispatcher, imported WHOLE (phase 4C2): every
// envelope bound, protocol/payload/afterCursor rule, refusal vocabulary and
// redaction below belongs to it — this carrier adds NO protocol rule of its
// own. Its type-only `MobileEnvironment` import is erased at build time; its
// runtime imports resolve through the same contracts alias the shared build
// pins (see build-carrier.mjs).
import {
  createMobileNativeBridgeHost,
  type MobileNativeHostHandler
} from '../../../host/native-bridge-host.js';
import {
  MOBILE_NATIVE_CAPABILITY_NAMES,
  mobileMeetingPayloads,
  mobileFilesPayloads,
  mobilePersonalPayloads,
  mobileTodoPayloads,
  type MobileNativeCapabilityName,
  type MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';

/** Fixed generic detail when a failure carries no sanctioned detail. */
const GENERIC_DETAIL = 'the operation failed';

/** The shared trusted failure-code vocabulary (closed set). */
const CLOSED_CODES: ReadonlySet<string> = new Set([
  'trusted_entry_failed',
  'trusted_entry_unknown',
  'trusted_entry_conflicting',
  'trusted_payload_invalid',
  'trusted_not_initialized',
  'trusted_already_closed',
  'trusted_admission_suspended',
  'trusted_facility_invalid',
  'trusted_state_invalid',
  'trusted_host_invalid',
  'trusted_abi_incompatible',
  'trusted_bundle_invalid',
  'trusted_cancelled',
  'trusted_call_overflow'
]);

/**
 * Sanctioned fixed details: the exact fixed strings the shared modules
 * author for their own lifecycle failures (trusted-entries.ts /
 * trusted-engine-core.ts / trusted-engine-host.ts). Keep in sync with
 * those sources; the cost of drift is over-redaction (a sanctioned detail
 * crossing as generic), never a leak.
 */
const SANCTIONED_DETAILS: ReadonlySet<string> = new Set([
  // trusted-entries.ts — initialize outcome details (release dispositions).
  'initialization failed and every acquired resource was released',
  'initialization failed; resource release failed and the native binding is retained for the host to retry',
  'initialization failed; resource release failed and the handle is retained for the close retry',
  // trusted-entries.ts — close retry / resume revalidation.
  'the native resource release failed; the handle is retained and close may be retried',
  'the session could not be revalidated on resume',
  // trusted-engine-host.ts — deadline/abandon (fixed, no interpolation).
  'the host deadline elapsed before the engine settled',
  'the engine closed before the call settled; the call outcome is unknown'
]);

/** Adopt refusal reasons: fixed per code, never raw host error text. */
const ADOPT_REASONS: Readonly<Record<string, string>> = {
  trusted_abi_incompatible: 'the trusted bundle does not declare the supported trusted ABI',
  trusted_bundle_invalid: 'the trusted bundle does not provide a conforming engine object',
  trusted_host_invalid: 'the native host did not satisfy the trusted bundle host contract'
};

interface CarrierNativeEdges {
  setTimeout(handler: () => void, ms: number): number;
  clearTimeout(handle: number): void;
  settled(token: string, callId: string, envelopeJson: string): void;
  lifecycle(token: string, ok: boolean, code: string, detail: string): void;
  /**
   * Phase 4C2: the owning runtime's LIVE bridge context (fixed-shape JSON
   * `{"admissible":boolean,"capabilities":{name:boolean}}`), read at
   * dispatch time on the engine queue. Optional only defensively — the
   * native seam always installs it; an absent/invalid context degrades to
   * the handshake-only dispatcher, never to an invented capability.
   */
  bridgeContext?(): string;
  appUpdate?(action: string): string | null;
  /**
   * Phase 4C2R1: the SAME injectable monotonic clock (ms) the engine's own
   * deadline arithmetic uses, exposed as a narrowly scoped synchronous
   * seam so the bridge dispatch derives its ABSOLUTE queue-inclusive
   * budget from the native monotonic authority — never wall time, and
   * never a fresh budget after expiry. Optional only DEFENSIVELY at the
   * type level; since 4C2R2 a dispatch WITHOUT it is a typed refusal
   * (never a Date.now fallback) — production native always installs it.
   */
  monotonic?(): number;
}

/**
 * Reserved entry the WK→shared native bridge pipe travels on (phase 4C2).
 * FIXED, and matched by `KeeTrustedRuntime.nativeBridgeEntry` on the native
 * side: the engine forwards entry names verbatim and the shared host has no
 * such registered entry, so only this carrier's interception ever serves
 * the name — nothing leaks into the shared entry registry.
 */
const BRIDGE_ENTRY = 'native.bridge';

/**
 * The finite actual shared entry allowlist the bridge forwards — exactly the
 * trusted entries the shared owner registered (host/trusted-entries.ts:
 * owner.bootstrap/current; trusted-session-entries.ts: the sessions/model
 * catalog slice). `host.describe` is the dispatcher's OWN built-in handshake
 * and needs no handler; `host.events` is deliberately NOT registered (this
 * host has no event facility), so the dispatcher answers it honestly with
 * `operation_unavailable`.
 */
const BRIDGE_DOMAIN_OPERATIONS: readonly string[] = [
  'owner.bootstrap',
  'owner.current',
  ...Object.keys(mobileTodoPayloads),
  // Connected-account access has its own authority. These are the installed local applications.
  ...Object.keys(mobilePersonalPayloads).filter((name) => name !== 'account.todos'),
  'session.list',
  'session.create',
  'session.edit',
  'session.history',
  'memory.recall.preview',
  'memory.scopes',
  'memory.document.get',
  'memory.document.save',
  'memory.document.history',
  'memory.document.forget',
  'memory.call',
  'permission.activity.list',
  'capability.authorizations.list',
  'capability.mode.set',
  'capability.settings.batch',
  'run.approvals',
  'run.approval.decide',
  'run.approval.mode.get',
  'run.approval.mode.set',
  'office.read',
  ...Object.keys(mobileFilesPayloads),
  'device.execution.status',
  'device.execution.permission.request',
  'device.execution.disconnect',
  'device.execution.query',
  'device.execution.describe',
  'device.execution.open',
  'device.execution.observe',
  'device.execution.act',
  'device.execution.close',
  'device.describe',
  'device.start',
  'device.poll',
  'device.cancel',
  'attachment.begin',
  'attachment.append',
  'attachment.commit',
  'attachment.cancel',
  'attachment.metadata',
  'attachment.read.open',
  'attachment.read',
  'attachment.read.close',
  'speech.models',
  'speech.open',
  'speech.send',
  'speech.poll',
  'speech.finish',
  'speech.close',
  'speech.preference.get',
  'speech.preference.save',
  ...Object.keys(mobileMeetingPayloads),
  'project.list',
  'project.get',
  'project.create',
  'project.update',
  'project.materials',
  'project.assign',
  'project.sessions',
  'project.sessionPages',
  'session.search',
  'session.draft.create',
  'session.input.submit',
  'session.submission.status',
  'session.control',
  'session.detail',
  'session.planReview',
  'session.contextStatistics',
  'session.feedback.get',
  'session.feedback.save',
  'session.recover',
  'session.commands',
  'session.goals.list',
  'session.goals.create',
  'session.goals.control',
  'session.items',
  'session.events',
  'result.read',
  'result.release',
  'runtime.ui.snapshot',
  'feishu.personal',
  'plugin.packages.list',
  'plugin.packages.code-approval',
  'plugin.installations.list',
  'plugin.installations.inspect',
  'plugin.installations.control',
  'runtime.modes',
  'model.settings.get',
  'model.settings.save',
  'model.provider.save',
  'model.provider.importGateway',
  'model.model.save',
  'model.catalog',
  'model.check',
  'model.provider.discover',
  'model.default.get',
  'model.default.save',
  'peer.command',
  'account.connection.list',
  'account.connection.authorization.start',
  'account.connection.authorization.status',
  'account.connection.authorization.cancel',
  'account.connection.preview',
  'account.connection.connect',
  'account.connection.revoke',
  'account.resources',
  'starmap.groups',
  'agent.catalog'
];

interface BridgeContextShape {
  admissible?: unknown;
  capabilities?: unknown;
}

function isBridgeContextObject(value: unknown): value is BridgeContextShape {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The shared host surface this carrier drives (nothing else is touched —
 *  audit-only members like settlements/sinkFailures are NOT carried). */
type HostSurface = Pick<TrustedEngineHost, 'invoke' | 'suspend' | 'resume' | 'drain' | 'close'>;

interface KeeCoCarrier {
  adopt(edges: CarrierNativeEdges): { ok: true } | { ok: false; code: string; reason: string };
  initialize(token: string, payload: unknown): void;
  invoke(entry: string, payloadJson: string, token: string, deadlineMs: number): void;
  suspend(token: string): void;
  resume(token: string): void;
  drain(token: string): void;
  close(token: string): void;
  state(): string;
  utf8(text: string): number[];
}

/**
 * The engine members this carrier actually drives are initialize and state,
 * typed from the ACTUAL reference-host factory return type (the shared
 * host's engine interface is the authority — its `state()` returns the
 * engine's own string vocabulary, which the core instance type narrows).
 * No cast, no shared-interface change.
 */
type EngineSurface = Pick<ReturnType<typeof adoptTrustedBundle>['engine'], 'initialize' | 'state'>;

let native: CarrierNativeEdges | null = null;
let engine: EngineSurface | null = null;
let host: HostSurface | null = null;

function adopt(
  edges: CarrierNativeEdges
): { ok: true } | { ok: false; code: string; reason: string } {
  if (native !== null || engine !== null || host !== null) {
    return { ok: false, code: 'trusted_state_invalid', reason: 'the carrier was already adopted' };
  }
  const bundle = (globalThis as Record<string, unknown>)['keecoTrusted'];
  if (bundle === null || typeof bundle !== 'object') {
    return {
      ok: false,
      code: 'trusted_bundle_invalid',
      reason: 'the trusted bundle global is absent'
    };
  }
  const timer: TrustedHostTimer = {
    setTimeout: (handler, ms) => edges.setTimeout(handler, ms),
    clearTimeout: (handle) => edges.clearTimeout(handle as number)
  };
  try {
    // The shared reference host performs the ABI check, the whole-engine
    // surface check, settlement validation, serialization, admission bounds
    // and the deadline contract. Its timer IS the native seam timer.
    const adopted = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, timer);
    engine = adopted.engine;
    host = adopted.host;
    native = edges;
    return { ok: true };
  } catch (error) {
    const code = error instanceof TrustedEngineHostError ? error.code : 'trusted_bundle_invalid';
    return {
      ok: false,
      code,
      reason: ADOPT_REASONS[code] ?? 'the trusted bundle was refused before installation'
    };
  }
}

/** Sanitized {code, detail}: shared typed errors only, closed vocabulary,
 *  sanctioned details only — arbitrary objects are never read. */
function redacted(error: unknown): { code: string; detail: string } {
  if (
    error instanceof TrustedEntryFailure ||
    error instanceof TrustedEngineCoreError ||
    error instanceof TrustedEngineHostError
  ) {
    const code = CLOSED_CODES.has(error.code) ? error.code : 'trusted_entry_failed';
    const rawDetail = (error as { detail?: unknown }).detail;
    const detail =
      typeof rawDetail === 'string' && SANCTIONED_DETAILS.has(rawDetail)
        ? rawDetail
        : GENERIC_DETAIL;
    return { code, detail };
  }
  return { code: 'trusted_entry_failed', detail: GENERIC_DETAIL };
}

/** Host-side synthetic refusal envelope (native token as its callId). */
function failureEnvelopeJson(token: string, code: string, detail: string): string {
  return JSON.stringify({
    kind: 'completion',
    callId: token,
    ok: false,
    failure: { code, detail }
  });
}

function deliverFailure(token: string, error: unknown): void {
  const edges = native;
  if (edges === null) return;
  const refusal = redacted(error);
  edges.settled(token, '', failureEnvelopeJson(token, refusal.code, refusal.detail));
}

function initialize(token: string, payload: unknown): void {
  const edges = native;
  const active = engine;
  if (edges === null || active === null) {
    edges?.lifecycle(token, false, 'trusted_abi_incompatible', GENERIC_DETAIL);
    return;
  }
  // initialize is not part of the reference host's serialized surface; the
  // engine's own once-only/state rules govern it. Rejections are sanitized.
  active.initialize(payload).then(
    () => edges.lifecycle(token, true, '', ''),
    (error) => {
      const refusal = redacted(error);
      edges.lifecycle(token, false, refusal.code, refusal.detail);
    }
  );
}

function invoke(entry: string, payloadJson: string, token: string, deadlineMs: number): void {
  const edges = native;
  const active = host;
  if (edges === null || active === null) {
    edges?.settled(
      token,
      '',
      failureEnvelopeJson(token, 'trusted_abi_incompatible', GENERIC_DETAIL)
    );
    return;
  }
  if (entry === BRIDGE_ENTRY) {
    dispatchBridgeRequest(payloadJson, token, deadlineMs, active, edges);
    return;
  }
  let payload: unknown = undefined;
  if (payloadJson !== '') {
    try {
      payload = JSON.parse(payloadJson);
    } catch {
      // Refused BEFORE the shared host sees anything; every later call
      // correlates normally (the shared callId authority is untouched).
      edges.settled(
        token,
        '',
        failureEnvelopeJson(
          token,
          'trusted_payload_invalid',
          'the invocation payload is not valid JSON'
        )
      );
      return;
    }
  }
  let answer: ReturnType<HostSurface['invoke']>;
  try {
    answer = active.invoke(entry, payload, { deadlineMs });
  } catch (error) {
    // Synchronous typed host refusals (e.g. an invalid deadlineMs).
    deliverFailure(token, error);
    return;
  }
  answer.then(
    (settlement) => {
      if (native === null) return;
      native.settled(token, settlement.callId, JSON.stringify(settlement));
    },
    (error) => deliverFailure(token, error)
  );
}

/**
 * Serves one reserved-entry bridge dispatch with the SHARED dispatcher
 * (`createMobileNativeBridgeHost`, imported whole): every byte bound,
 * protocol-major/payload/afterCursor rule and refusal vocabulary below is
 * the shared module's own — never restated here. The native context
 * (admissibility + capabilities) is fetched through the `bridgeContext`
 * edge at dispatch time (serialized on the engine queue, i.e. ordered
 * against the runtime's admission linearization — a LATER foreground or
 * background change may still overtake it, and the shared entry's own live
 * revalidation then refuses honestly) and gates only the DOMAIN handlers:
 * the built-in `host.describe` handshake answers even while admission is
 * suspended, reporting the native-derived capabilities truthfully
 * (explicit false values included), while a gated domain operation
 * honestly answers `operation_unavailable` (never a fake empty value,
 * never execution). A failed trusted settlement inside a handler becomes
 * the dispatcher's OWN fixed `mobile_bridge_operation_failed` refusal —
 * no code, token, path or raw detail crosses.
 *
 * The answer travels as a synthetic completion settlement carrying the
 * dispatcher's response envelope as its result — the same single-delivery
 * funnel every other entry uses, so native pending bounds, cancellation
 * and teardown semantics stay the engine's. The budget is an ABSOLUTE due
 * date on the engine's injectable MONOTONIC clock captured as the FIRST
 * dispatch step — BEFORE parsing, context and handler assembly, so that
 * work is inside the budget (the native queue wait was already subtracted
 * by the adapter that passed `deadlineMs` here; there is NO wall-clock
 * fallback when the edge is absent); the carrier-side timer is only the
 * terminal backstop, and a domain handler refuses BEFORE any shared host
 * work once the due date passed — never a fresh minimum budget after expiry.
 */
function dispatchBridgeRequest(
  payloadJson: string,
  token: string,
  deadlineMs: number,
  active: HostSurface,
  edges: CarrierNativeEdges
): void {
  // 4C2R2: the absolute due date is captured FIRST — before JSON parsing,
  // context fetch and capabilities construction — so the budget pays for
  // that work too. There is NO wall-clock fallback: production native
  // always provides the monotonic edge, and its absence (or a non-finite
  // reading) is a typed refusal, never Date.now arithmetic.
  const monotonic = edges.monotonic;
  if (typeof monotonic !== 'function') {
    edges.settled(
      token,
      '',
      failureEnvelopeJson(
        token,
        'trusted_entry_failed',
        'the native monotonic authority is unavailable'
      )
    );
    return;
  }
  const startedAt = monotonic();
  if (!Number.isFinite(startedAt) || startedAt < 0) {
    edges.settled(
      token,
      '',
      failureEnvelopeJson(
        token,
        'trusted_entry_failed',
        'the native monotonic authority is invalid'
      )
    );
    return;
  }
  const dueAt = startedAt + deadlineMs;
  const clockNow = (): number => monotonic();
  let envelope: unknown = undefined;
  if (payloadJson !== '') {
    try {
      envelope = JSON.parse(payloadJson);
    } catch {
      // Native always sends the envelope as one JSON string; a parse
      // failure is a transport contract violation, refused before the
      // dispatcher sees anything.
      edges.settled(
        token,
        '',
        failureEnvelopeJson(
          token,
          'trusted_payload_invalid',
          'the invocation payload is not valid JSON'
        )
      );
      return;
    }
  }
  // Live native context (engine queue): admission + capabilities exactly as
  // the runtime derives them from its nonblocking facts snapshot.
  let context: BridgeContextShape = {};
  try {
    const raw = typeof edges.bridgeContext === 'function' ? edges.bridgeContext() : '';
    const parsed: unknown = raw === '' ? undefined : JSON.parse(raw);
    if (isBridgeContextObject(parsed)) context = parsed;
  } catch {
    context = {}; // no context: handshake-only, never an invented capability
  }
  const admissible = context.admissible === true;
  const capabilities: Partial<Record<MobileNativeCapabilityName, boolean>> = {};
  if (isBridgeContextObject(context.capabilities)) {
    // Only contract-vocabulary names with an explicit BOOLEAN cross —
    // both true and false are preserved (the shared UI reads these as
    // readiness facts), and anything else the native side might send is
    // dropped, never granted.
    const reported = context.capabilities as Record<string, unknown>;
    for (const name of MOBILE_NATIVE_CAPABILITY_NAMES) {
      const value = reported[name];
      if (value === true || value === false) {
        capabilities[name] = value;
      }
    }
  }
  let delivered = false;
  let timerHandle = -1;
  const finish = (
    completion: { ok: true; result: unknown } | { ok: false; code: string; detail: string }
  ): void => {
    if (delivered) return;
    delivered = true;
    if (timerHandle !== -1) edges.clearTimeout(timerHandle);
    if (completion.ok) {
      edges.settled(
        token,
        '',
        JSON.stringify({
          kind: 'completion',
          callId: token,
          ok: true,
          result: completion.result
        })
      );
    } else {
      edges.settled(token, '', failureEnvelopeJson(token, completion.code, completion.detail));
    }
  };
  timerHandle = edges.setTimeout(() => {
    finish({
      ok: false,
      code: 'trusted_entry_failed',
      detail: 'the host deadline elapsed before the engine settled'
    });
  }, deadlineMs);
  const operations: Partial<Record<MobileNativeOperation, MobileNativeHostHandler>> = {};
  if (admissible) {
    const appUpdate = edges.appUpdate;
    if (appUpdate) {
      operations['app.update'] = async (request) => {
        if (delivered || dueAt <= clockNow()) throw new Error('bridge deadline consumed');
        const state = appUpdate((request.payload as { action: string }).action);
        if (!state) throw new Error('app update unavailable');
        return { data: JSON.parse(state) };
      };
    }
    for (const operation of BRIDGE_DOMAIN_OPERATIONS) {
      operations[operation as MobileNativeOperation] = async (request) => {
        // Absolute monotonic due date: only the REMAINING budget reaches
        // the shared entry, and an elapsed budget refuses BEFORE any
        // shared host or SQL work — never a fresh 1ms grant after expiry
        // (a late timer delivery already closed this call: refuse too).
        const remaining = dueAt - clockNow();
        if (delivered || remaining <= 0) {
          throw new Error('bridge deadline consumed');
        }
        const settlement = await active.invoke(
          operation === 'session.events' ? 'session.events.poll' : operation,
          request.payload,
          {
            deadlineMs: Math.ceil(remaining)
          }
        );
        if (
          typeof settlement === 'object' &&
          settlement !== null &&
          (settlement as { ok?: unknown }).ok === true
        ) {
          const result = (settlement as { result?: unknown }).result;
          const descriptor = mobileResultTransferSchema.safeParse(result);
          if (
            descriptor.success &&
            (descriptor.data.sourceCallId !== (settlement as { callId?: unknown }).callId ||
              descriptor.data.sourceEntry !==
                (operation === 'session.events' ? 'session.events.poll' : operation))
          ) {
            throw new Error('bridge transfer binding mismatch');
          }
          if (descriptor.success && (delivered || dueAt <= clockNow())) {
            void active
              .invoke(
                'result.release',
                {
                  transferId: descriptor.data.transferId,
                  sourceCallId: descriptor.data.sourceCallId
                },
                { deadlineMs: 1000 }
              )
              .catch(() => undefined);
            throw new Error('bridge deadline consumed');
          }
          return result === undefined ? null : result;
        }
        // Any typed settlement refusal (or a thrown shared failure) becomes
        // the dispatcher's fixed failure — nothing of it crosses the bridge.
        throw new Error('bridge domain refusal');
      };
    }
  }
  let dispatcher;
  try {
    dispatcher = createMobileNativeBridgeHost({
      capabilities,
      platformLabel: 'ios',
      operations
    });
  } catch {
    finish({ ok: false, code: 'trusted_entry_failed', detail: GENERIC_DETAIL });
    return;
  }
  dispatcher.handle(envelope).then(
    (response) => finish({ ok: true, result: response }),
    () => finish({ ok: false, code: 'trusted_entry_failed', detail: GENERIC_DETAIL })
  );
}

function lifecycleCall(token: string, method: 'suspend' | 'resume' | 'drain' | 'close'): void {
  const edges = native;
  const active = host;
  if (edges === null || active === null) {
    edges?.lifecycle(token, false, 'trusted_abi_incompatible', GENERIC_DETAIL);
    return;
  }
  active[method]().then(
    () => edges.lifecycle(token, true, '', ''),
    (error) => {
      const refusal = redacted(error);
      edges.lifecycle(token, false, refusal.code, refusal.detail);
    }
  );
}

function state(): string {
  // The engine's OWN state vocabulary (constructed/ready/suspended/closed/
  // close_failed), not a native phase.
  return engine === null ? 'uninstalled' : String(engine.state());
}

function utf8(text: string): number[] {
  const encoder = new TextEncoder();
  return Array.from(encoder.encode(text));
}

const carrier: KeeCoCarrier = {
  adopt,
  initialize,
  invoke,
  suspend: (token) => lifecycleCall(token, 'suspend'),
  resume: (token) => lifecycleCall(token, 'resume'),
  drain: (token) => lifecycleCall(token, 'drain'),
  close: (token) => lifecycleCall(token, 'close'),
  state,
  utf8
};

(globalThis as Record<string, unknown>)['keecoCarrier'] = carrier;

export {};
