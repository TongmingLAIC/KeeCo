/**
 * Versioned ABI for the KeeCo trusted engine (phase 3, 2026-10-22; pinned in
 * apps/mobile/TRUSTED-ABI.md).
 *
 * This module is the shared vocabulary of the seam between a native shell
 * (Android trusted engine, iOS JavaScriptCore) and the CLOSED trusted bundle
 * produced by `scripts/build-trusted.mjs`. It is deliberately pure: no Node
 * builtin, no DOM, no import of the bundle itself — both sides (native
 * adaptation layers and tests) can validate shapes with exactly these
 * helpers, so the wire contract has one definition site.
 *
 * Shape of the seam (see the ABI doc for the full prose):
 *
 *   1. native evaluates ONLY the closed bundle (dist-trusted/*.js, IIFE
 *      that assigns exactly one global, `keecoTrusted`);
 *   2. the bundle's `install(host)` receives a host sink object whose ONLY
 *      member is `settle(callId, envelope)` — ENTRY INVOCATION results
 *      arrive there as validated envelopes; lifecycle methods
 *      (initialize/suspend/resume/drain/close) return Promises to the
 *      native caller directly and never travel the sink;
 *   3. native drives the returned engine: initialize → invoke/cancel →
 *      suspend/resume → drain → close, on the native-owned serial queue.
 *
 * The engine's entries use real Promises internally; settlements are
 * delivered when the Promise actually settles (or when a recorded local
 * cancellation supersedes it). No Promise is serialized, awaited
 * synchronously or cast to a synchronous result.
 */

/** ABI major; a mismatch refuses installation on both ends. */
export const KEECO_TRUSTED_ABI_MAJOR = 1;
/** ABI minor; additive evolution, backwards compatible within a major. */
export const KEECO_TRUSTED_ABI_MINOR = 0;

/** Global export name the IIFE bundle writes (the ONLY global it writes). */
export const KEECO_TRUSTED_BUNDLE_GLOBAL = 'keecoTrusted';

/** Bounded pending-call correlation: beyond this, invoke fails typed. */
export const KEECO_TRUSTED_MAX_PENDING_CALLS = 64;

/**
 * Settlement envelopes must be bounded plain JSON: no functions, BigInt,
 * NaN/Infinity, undefined, symbols, accessors, cycles or foreign prototypes.
 * Bounds: structural depth and node count here, and the serialized size of
 * the COMPLETE envelope (256 KiB, the phase-1 bridge envelope bound)
 * measured in ACTUAL UTF-8 BYTES of its JSON serialization — not UTF-16
 * code units, which under-count multibyte text. JSON is available on every
 * engine host; validated values contain no getters/toJSON overrides by the
 * time the size is measured, so the serialization is faithful.
 */
export const KEECO_TRUSTED_SETTLEMENT_MAX_DEPTH = 16;
export const KEECO_TRUSTED_SETTLEMENT_MAX_NODES = 4096;
export const KEECO_TRUSTED_SETTLEMENT_MAX_BYTES = 256 * 1024;

/** The closed failure vocabulary — `failure.code` must be one of these. */
export const KEECO_TRUSTED_FAILURE_CODES: readonly TrustedFailureCode[] = [
  'trusted_abi_incompatible',
  'trusted_payload_invalid',
  'trusted_not_initialized',
  'trusted_entry_unknown',
  'trusted_admission_suspended',
  'trusted_call_overflow',
  'trusted_cancelled',
  'trusted_entry_failed',
  'trusted_facility_invalid',
  'trusted_already_closed',
  'trusted_engine_fatal'
];

/**
 * Parses an `abiVersion` string STRICTLY as `<uint>.<uint>` — decimal
 * components WITHOUT leading zeros, each a SAFE INTEGER: `'1.0'` passes;
 * `'1.garbage'`, `'1'`, `'01.0'`, `'1.0.0'`, `' 1.0'`, `'-1.0'` and unsafe
 * components (`'9007199254740992.0'`, beyond 2^53-1) all refuse.
 */
export function parseTrustedAbiVersion(
  raw: unknown
): { ok: true; major: number; minor: number } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'abiVersion must be a string' };
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.exec(raw);
  if (match === null) {
    return {
      ok: false,
      reason: 'abiVersion must be <major>.<minor> decimal digits without leading zeros'
    };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    return { ok: false, reason: 'abiVersion components must be safe integers' };
  }
  return { ok: true, major, minor };
}

/** The physical envelope and logical transfers share one structural validator. */
export { isPlainTransportJsonValue as isPlainTrustedJsonValue } from '@keeco/contracts/plain-transport-json';
import { isPlainTransportJsonValue as isPlainTrustedJsonValue } from '@keeco/contracts/plain-transport-json';

/** Call ids are native-minted opaque correlation strings, never entities. */
const CALL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export type TrustedFailureCode =
  | 'trusted_abi_incompatible'
  | 'trusted_payload_invalid'
  | 'trusted_not_initialized'
  | 'trusted_entry_unknown'
  | 'trusted_admission_suspended'
  | 'trusted_call_overflow'
  | 'trusted_cancelled'
  | 'trusted_entry_failed'
  | 'trusted_facility_invalid'
  | 'trusted_already_closed'
  | 'trusted_engine_fatal';

/** One settlement envelope — the ONLY value that crosses the seam. */
export type TrustedSettlement =
  | { kind: 'completion'; callId: string; ok: true; result: unknown }
  | {
      kind: 'completion';
      callId: string;
      ok: false;
      failure: { code: TrustedFailureCode; detail: string };
    };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isValidTrustedCallId(value: unknown): value is string {
  return typeof value === 'string' && CALL_ID_PATTERN.test(value);
}

/**
 * UTF-8 byte length of a string with WHATWG `TextEncoder` semantics (lone
 * surrogates encode as U+FFFD, 3 bytes) — the same encoding the shared
 * bundle encoder produces, kept dependency-free here so this vocabulary
 * module stays pure on every host. Settlement size bounds are BYTE bounds:
 * `JSON.stringify(text).length` counts UTF-16 code units and would
 * under-count multibyte text by up to 4×.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3; // lone high surrogate → U+FFFD
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 3; // lone low surrogate → U+FFFD
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Structural validation of one settlement as the native side must perform it
 * before trusting anything: shape, typed failure codes and bounded details.
 * Returns the settlement typed, or a fixed reason string (never data).
 *
 * The WHOLE envelope passes the plain-JSON structural check BEFORE any of
 * its properties (not even `kind`/`callId`/`ok`) is read, so a hostile
 * getter at the root is refused without ever executing. Serialization for
 * the size bound runs only after that faithful structural pass, measured in
 * actual UTF-8 bytes, and a hostile serialization throw refuses validation
 * with a fixed reason instead of propagating.
 */
export function validateTrustedSettlement(
  raw: unknown
): { ok: true; value: TrustedSettlement } | { ok: false; reason: string } {
  // Even the plain-object pre-check is guarded: a revoked proxy throws
  // inside Array.isArray, and a refusal must cross — never the throw. The
  // checked value flows through a TYPED local so the guard's narrowing
  // survives the try/catch (a bare boolean would lose it).
  let checked: Record<string, unknown> | null;
  try {
    checked = isPlainObject(raw) ? raw : null;
  } catch {
    return { ok: false, reason: 'settlement envelope must be bounded plain JSON' };
  }
  if (checked === null) return { ok: false, reason: 'settlement must be an object' };
  const envelope = checked;
  // Whole-envelope structural pass FIRST (accessors refused unexecuted,
  // cycles/depth/nodes bounded, hostile reflection refused internally).
  const budget = {
    nodes: KEECO_TRUSTED_SETTLEMENT_MAX_NODES,
    bytes: KEECO_TRUSTED_SETTLEMENT_MAX_BYTES
  };
  if (!isPlainTrustedJsonValue(raw, 0, budget)) {
    return { ok: false, reason: 'settlement envelope must be bounded plain JSON' };
  }
  // Only now are property reads safe: every own property is a data property.
  if (envelope['kind'] !== 'completion')
    return { ok: false, reason: 'settlement kind must be "completion"' };
  if (!isValidTrustedCallId(envelope['callId']))
    return { ok: false, reason: 'settlement callId is not a valid correlation id' };
  if (envelope['ok'] === true) {
    // Strict completion shape: exactly kind/callId/ok/result.
    if (!('result' in envelope)) {
      return { ok: false, reason: 'successful settlement must carry a result' };
    }
    if (Object.keys(envelope).length !== 4) {
      return {
        ok: false,
        reason: 'successful settlement carries exactly kind, callId, ok and result'
      };
    }
  } else {
    if (envelope['ok'] !== false) return { ok: false, reason: 'settlement ok must be a boolean' };
    const failure = envelope['failure'];
    if (!isPlainObject(failure))
      return { ok: false, reason: 'failed settlement must carry a failure object' };
    if (!KEECO_TRUSTED_FAILURE_CODES.some((code) => code === failure['code'])) {
      return { ok: false, reason: 'settlement failure code is outside the closed vocabulary' };
    }
    const detail = failure['detail'];
    if (typeof detail !== 'string' || detail.length === 0 || detail.length > 256) {
      return { ok: false, reason: 'failure detail must be bounded non-empty string' };
    }
    // Strict completion shape, both branches: exactly kind/callId/ok plus
    // result (success) or failure (code+detail only).
    if (Object.keys(envelope).length !== 4 || Object.keys(failure).length !== 2) {
      return { ok: false, reason: 'settlement carries unexpected extra members' };
    }
  }
  // The structural pass already refused accessors and inherited toJSON, so
  // this serialization is faithful; its SIZE is its actual UTF-8 byte count
  // (string length would count UTF-16 code units). A hostile serialization
  // throw is refused with a fixed reason, never propagated.
  try {
    if (utf8ByteLength(JSON.stringify(envelope)) > KEECO_TRUSTED_SETTLEMENT_MAX_BYTES) {
      return { ok: false, reason: 'settlement envelope exceeds the 256 KiB bound' };
    }
  } catch {
    return { ok: false, reason: 'settlement envelope could not be serialized for the size bound' };
  }
  return { ok: true, value: envelope as TrustedSettlement };
}

/** Facilities the native shell injects at initialize — the engine's whole world. */
export interface TrustedCryptoFacility {
  /** WebCrypto-shaped CSPRNG: fills and returns the given bytes. */
  getRandomValues(bytes: Uint8Array): Uint8Array;
  /** SHA-256 of the UTF-8 bytes of `text`, lowercase hex. */
  sha256Hex(text: string): string;
  /** 32 random bytes as unpadded base64url (43 chars). */
  randomUrlSafeToken(): string;
}

/** The native SQLite edge — exactly the `MobileSqliteBinding` surface. */
export interface TrustedSqliteFacility {
  readonly path: string;
  readonly exclusive: boolean;
  execute(
    sql: string,
    params: readonly (string | number | null | Uint8Array)[]
  ): {
    read: boolean;
    rows: Record<string, string | number | null | Uint8Array>[];
    changes: number;
  };
  executeScript(sql: string): void;
  close(): void;
}

export interface TrustedClockFacility {
  now(): number;
}

/**
 * Write-first secret sealing (phase 5b, 2026-10-23). Native, synchronous,
 * OS-keystore-backed: `seal` returns an OPAQUE reference string; `open`
 * resolves one back. Failure classification is TYPED and never collapses:
 * a reference that simply does not exist answers null; a CORRUPT envelope
 * (tampered/failed authentication tag), an INVALIDATED or UNAVAILABLE
 * keystore key, or a refused operation THROWS — a stored secret that cannot
 * be opened is a facility failure the caller must surface, never a
 * missing-value answer. The master key never leaves the OS keystore and
 * neither value is ever routed to the UI bridge — provider API keys written
 * through `model.provider.save` are sealed here and only the trusted
 * execution domain may `open` them again.
 */
export interface TrustedSecretsFacility {
  seal(plaintext: string): string;
  open(ref: string): string | null;
  /**
   * Optional (phase 5d enterprise): the AAD-authenticated face the identity
   * credential owners require (OutboundCredentialSealer). `aad` crosses as a
   * UTF-8 string whose BYTES are GCM-authenticated additional data — the
   * identity call sites pass `TextEncoder.encode(connection.id)`, so the
   * derived bytes are identical on both sides — binding each ciphertext to
   * its row: a blob copied between rows refuses to open. Envelopes are
   * versioned keyring slots (rotation keeps old ciphertexts readable, the
   * slot id travels in the envelope) and `activeKeyId` is a stable slot
   * identifier (sha256 prefix), never key material. When a host omits this
   * face, enterprise credential storage reports honestly unavailable — there
   * is deliberately no binding-less fallback seal.
   */
  sealAad?(plaintext: string, aad: string): string;
  openAad?(ref: string, aad: string): string;
  activeKeyId?(): string;
  sealedByActiveKey?(ref: string, aad: string): boolean;
}

export interface TrustedFacilities {
  sessionChanged?(preview: boolean): void;
  /** OS identity set by the native owner, never by the WebView. */
  platform?: 'ios' | 'android';
  /** Bounded OS scheduling; only the trusted reminder producer supplies content. */
  reminders?: {
    call(
      operation: 'status' | 'request' | 'replace' | 'pending' | 'poll' | 'take',
      payload: string
    ): string;
  };
  /** Optional independently negotiated Android executor; absent on existing hosts and iOS. */
  deviceExecution?: import('./trusted-device-execution.js').TrustedDeviceExecutionFacility;
  device?: import('./trusted-device.js').TrustedDeviceFacility;
  peer?: import('./trusted-peer.js').TrustedPeerFacility;
  socket?: import('./trusted-socket.js').TrustedSocketFacility;
  files?: import('./trusted-files.js').TrustedFileFacility;
  crypto: TrustedCryptoFacility;
  sqlite: TrustedSqliteFacility;
  clock: TrustedClockFacility;
  /**
   * Optional (ABI 1.0 hosts may omit it): provider-credential sealing. When
   * absent, `model.provider.save` refuses a payload carrying `apiKey` typed
   * instead of persisting plaintext anywhere.
   */
  secrets?: TrustedSecretsFacility;
  /**
   * Optional (phase 5d): the bounded native HTTP transport. When present, the
   * bundle installs the realm standard `fetch`/`Response`/`ReadableStream`
   * surface over it (https-only, redirects NEVER followed, byte-capped,
   * one-chunk-per-`read` backpressure); when absent the realm simply has no
   * fetch and model execution is honestly reported unavailable.
   */
  http?: TrustedHttpFacility;
  /**
   * Optional (phase 5d): native-scheduled timers. When present, the bundle
   * installs the realm standard `setTimeout`/`setInterval` family over it
   * (event delivery rides the async event pump); when absent the realm has no
   * timers and interval-driven convergence is honestly skipped.
   */
  timers?: TrustedTimerFacility;
  /**
   * Optional (phase 5d), REQUIRED together with `http`/`timers`: the async
   * event pump registration. The bundle registers ONE sink at initialize;
   * native pushes batches of events (timer fires, HTTP progress) by evaluating
   * the FIXED `__keecoPumpAsync()` expression, which drains
   * `__keecoTakeAsyncEvents()` and forwards to this sink.
   */
  async?: TrustedAsyncEventsFacility;
}

/**
 * One async event native pushes into the realm through the fixed pump. The
 * HTTP grammar is a strict single-reader state machine per job:
 * `http_headers` exactly once first, then any number of `http_chunk`s (each
 * answering exactly one outstanding `read()`), then exactly one terminal
 * `http_end` or `http_error`. `timer` fires once per timeout and repeatedly
 * per interval until cleared.
 *
 * Chunk bytes travel as a BYTE STRING (`b`): code unit `i` of the string IS
 * byte `i` of the chunk (0..255, built with `String.fromCharCode` semantics).
 * This keeps every event inside the wire's node budget — an int array of a
 * 16 KiB chunk would exceed the 4096-node JSON bound by itself.
 */
export type TrustedAsyncEvent =
  | { readonly kind: 'timer'; readonly id: number }
  | {
      readonly kind: 'http_headers';
      readonly jobId: number;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'http_chunk'; readonly jobId: number; readonly b: string }
  | { readonly kind: 'http_end'; readonly jobId: number }
  | { readonly kind: 'http_error'; readonly jobId: number; readonly code: string };

/** The closed native HTTP failure vocabulary (`http_error.code`). */
export const KEECO_TRUSTED_HTTP_ERROR_CODES: readonly string[] = [
  'cancelled',
  'timeout',
  'connect',
  'network',
  'tls',
  'protocol',
  'too_large',
  'invalid',
  'busy'
];

/** The closed synchronous facility refusal vocabulary (`__error__`). */
export const KEECO_TRUSTED_FACILITY_REFUSAL_CODES: readonly string[] = [
  'invalid',
  'too_large',
  'busy'
];

/** One bounded outbound request — the whole surface the realm may ask for. */
export interface TrustedHttpOpenRequest {
  /** Absolute https URL (native refuses every other scheme, fail-closed). */
  readonly url: string;
  /** Uppercase HTTP method token. */
  readonly method: string;
  /** Bounded header map (native refuses hop-by-hop headers). */
  readonly headers: Readonly<Record<string, string>>;
  /** UTF-8 request body, or null for none. */
  readonly body: string | null;
  /** Connect/read budget in ms (native clamps to its own bounds). */
  readonly timeoutMs: number;
}

export interface TrustedHttpFacility {
  /** Starts the job; headers (or the typed failure) arrive as events. */
  open(request: TrustedHttpOpenRequest): { jobId: number };
  /** Asks for the NEXT chunk; exactly one chunk/end/error event answers it. */
  read(jobId: number): void;
  /** Aborts the job (disconnects the socket) and settles any pending read. */
  cancel(jobId: number): void;
}

export interface TrustedTimerFacility {
  /** Schedules a timeout (fires once) or interval (fires until cleared). */
  start(kind: 'timeout' | 'interval', delayMs: number): number;
  clear(id: number): void;
}

export interface TrustedAsyncEventsFacility {
  setSink(sink: (events: readonly TrustedAsyncEvent[]) => void): void;
  /** Native fail-closed lane; no error text or payload crosses this boundary. */
  fail?(reason: 'unhandled_rejection'): void;
}

export interface TrustedEngineSettings {
  /** Live session lifetime in ms (positive safe integer). */
  sessionTtlMs: number;
  /** Remember-me lifetime in ms (>= sessionTtlMs). */
  rememberMeTtlMs: number;
}

/** `initialize` payload: facilities plus the identity lifetimes. */
export interface TrustedInitializePayload {
  facilities: TrustedFacilities;
  settings: TrustedEngineSettings;
}

/**
 * Composition-time structural check of the initialize payload (shape only —
 * behavioral conformance of crypto/sqlite is the native side's own gate).
 */
export function validateTrustedInitializePayload(
  raw: unknown
): { ok: true; value: TrustedInitializePayload } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'initialize payload must be an object' };
  const facilities = raw['facilities'];
  if (!isPlainObject(facilities))
    return { ok: false, reason: 'initialize payload must carry a facilities object' };
  if (
    facilities['platform'] !== undefined &&
    facilities['platform'] !== 'ios' &&
    facilities['platform'] !== 'android'
  )
    return { ok: false, reason: 'native platform must be ios or android' };
  const crypto = facilities['crypto'];
  if (
    facilities['sessionChanged'] !== undefined &&
    typeof facilities['sessionChanged'] !== 'function'
  )
    return { ok: false, reason: 'sessionChanged must be a function' };
  if (
    !isPlainObject(crypto) ||
    typeof crypto['getRandomValues'] !== 'function' ||
    typeof crypto['sha256Hex'] !== 'function' ||
    typeof crypto['randomUrlSafeToken'] !== 'function'
  ) {
    return {
      ok: false,
      reason: 'crypto facility must provide getRandomValues, sha256Hex and randomUrlSafeToken'
    };
  }
  const sqlite = facilities['sqlite'];
  if (
    !isPlainObject(sqlite) ||
    typeof sqlite['path'] !== 'string' ||
    sqlite['exclusive'] !== true ||
    typeof sqlite['execute'] !== 'function' ||
    typeof sqlite['executeScript'] !== 'function' ||
    typeof sqlite['close'] !== 'function'
  ) {
    return { ok: false, reason: 'sqlite facility must be an exclusive MobileSqliteBinding' };
  }
  const clock = facilities['clock'];
  if (!isPlainObject(clock) || typeof clock['now'] !== 'function') {
    return { ok: false, reason: 'clock facility must provide now()' };
  }
  const secrets = facilities['secrets'];
  if (secrets !== undefined && secrets !== null) {
    if (
      !isPlainObject(secrets) ||
      typeof secrets['seal'] !== 'function' ||
      typeof secrets['open'] !== 'function'
    ) {
      return { ok: false, reason: 'secrets facility must provide seal() and open()' };
    }
  }
  const http = facilities['http'];
  const files = facilities['files'];
  if (
    files !== undefined &&
    files !== null &&
    (!isPlainObject(files) || typeof files['call'] !== 'function')
  )
    return { ok: false, reason: 'files facility must provide call()' };
  const socket = facilities['socket'];
  if (
    socket !== undefined &&
    socket !== null &&
    (!isPlainObject(socket) || typeof socket['call'] !== 'function')
  )
    return { ok: false, reason: 'socket facility must provide call()' };
  const peer = facilities['peer'];
  if (
    peer !== undefined &&
    peer !== null &&
    (!isPlainObject(peer) || typeof peer['call'] !== 'function')
  ) {
    return { ok: false, reason: 'peer facility must provide call()' };
  }
  if (http !== undefined && http !== null) {
    if (
      !isPlainObject(http) ||
      typeof http['open'] !== 'function' ||
      typeof http['read'] !== 'function' ||
      typeof http['cancel'] !== 'function'
    ) {
      return { ok: false, reason: 'http facility must provide open(), read() and cancel()' };
    }
  }
  const timers = facilities['timers'];
  if (timers !== undefined && timers !== null) {
    if (
      !isPlainObject(timers) ||
      typeof timers['start'] !== 'function' ||
      typeof timers['clear'] !== 'function'
    ) {
      return { ok: false, reason: 'timers facility must provide start() and clear()' };
    }
  }
  const asyncEvents = facilities['async'];
  if (asyncEvents !== undefined && asyncEvents !== null) {
    if (!isPlainObject(asyncEvents) || typeof asyncEvents['setSink'] !== 'function') {
      return { ok: false, reason: 'async facility must provide setSink()' };
    }
    if (asyncEvents['fail'] !== undefined && typeof asyncEvents['fail'] !== 'function') {
      return { ok: false, reason: 'async failure facility must be a function' };
    }
  }
  // The async event pump is the delivery lane for BOTH facility families: an
  // http or timers facility without it can never deliver an event, so the
  // combination is refused at composition time, not discovered mid-flight.
  if (
    ((http !== undefined && http !== null) || (timers !== undefined && timers !== null)) &&
    (asyncEvents === undefined || asyncEvents === null)
  ) {
    return {
      ok: false,
      reason: 'http/timers facilities require the async event pump facility'
    };
  }
  const settings = raw['settings'];
  if (!isPlainObject(settings)) {
    return { ok: false, reason: 'initialize payload must carry a settings object' };
  }
  const sessionTtlMs = settings['sessionTtlMs'];
  const rememberMeTtlMs = settings['rememberMeTtlMs'];
  if (
    typeof sessionTtlMs !== 'number' ||
    !Number.isSafeInteger(sessionTtlMs) ||
    sessionTtlMs <= 0 ||
    typeof rememberMeTtlMs !== 'number' ||
    !Number.isSafeInteger(rememberMeTtlMs) ||
    rememberMeTtlMs < sessionTtlMs
  ) {
    return {
      ok: false,
      reason: 'settings must be positive integer TTLs with rememberMe >= session'
    };
  }
  // Every member was checked above; the double cast is the single
  // post-validation trust step from the checked plain object to the payload
  // type (no data is invented or coerced here).
  return { ok: true, value: raw as unknown as TrustedInitializePayload };
}
