import { cloneRealmValue } from './realm-clone.js';
/**
 * Realm standard facilities (phase 5d, 2026-10-23).
 *
 * The trusted realm is deliberately born WITHOUT the web platform: bare
 * QuickJS has no fetch, no timers, no streams, no FormData, no
 * AbortController, no TextDecoder. This module installs exactly the standard
 * surface the model execution closure consumes (model-adapters
 * native-transport.ts + http.ts + sse.ts, the execution pump's interval),
 * built STRICTLY over the injected native facilities — never polyfilled from
 * Node, never a silent JSON stand-in for a throwing clone. Install happens at
 * initialize, BEFORE any store or execution service opens; a host that omits
 * the facilities simply gets no globals, and `agent.catalog` reports the
 * transport gap honestly.
 *
 * Boundary rules this module owns (the native side enforces them again):
 *  - fetch is HTTPS-ONLY and NEVER follows redirects (the 3xx status crosses
 *    to the caller, which fails closed on it); there is no option to relax
 *    either rule from inside the realm;
 *  - one chunk per `read()` — native reads ahead of the consumer by exactly
 *    nothing; backpressure is structural, not advisory;
 *  - request/response bodies are byte-bounded by the facility;
 *  - timers are native-scheduled (setInterval exists only when the facility
 *    does), and the handles expose `unref`/`ref` no-ops so shared code written
 *    for Node timer handles runs unmodified.
 *
 * Honest boundaries: no WebStreams beyond the ReadableStream pull/cancel
 * subset native-transport and sse.ts use, no Request constructor (fetch
 * takes a URL string only), a Response constructor limited to exactly the
 * model closure's consumer paths (stream/bytes/string body, text/json/
 * arrayBuffer reads; clone THROWS — a same-stream clone would be a lie),
 * no WebSocket, no multipart (a FormData request body is REFUSED — never
 * silently re-encoded as urlencoded), and structuredClone is a FAITHFUL deep
 * clone over primitives, arrays, object records, dates, maps, sets, regular
 * expressions, buffers and views — opaque values throw instead of silently changing
 * values the way a JSON round-trip would.
 */
import { createUtf8StreamDecoder } from '@keeco/contracts/utf8';
import type {
  TrustedAsyncEvent,
  TrustedAsyncEventsFacility,
  TrustedHttpFacility,
  TrustedTimerFacility
} from '../src/trusted-abi.js';

// -- TextDecoder (UTF-8 only, streaming, fatal/BOM per WHATWG) ---------------

const BOM_BYTES = [0xef, 0xbb, 0xbf];
const isBomPrefix = (bytes: readonly number[]): boolean =>
  bytes.every((byte, index) => byte === BOM_BYTES[index]);

class RealmTextDecoder {
  private readonly fatal: boolean;
  private readonly ignoreBom: boolean;
  private decoder: ReturnType<typeof createUtf8StreamDecoder>;
  /** Bytes held while they may still be a BOM split across chunks. */
  private bom: number[] = [];
  private bomChecked = false;
  constructor(label?: unknown, options?: { fatal?: boolean; ignoreBOM?: boolean }) {
    if (label !== undefined && !/^utf-?8$/iu.test(String(label))) {
      throw new RangeError('this realm decodes UTF-8 only');
    }
    this.fatal = options?.fatal === true;
    this.ignoreBom = options?.ignoreBOM === true;
    this.decoder = createUtf8StreamDecoder({ fatal: this.fatal });
  }
  decode(input?: ArrayBuffer | ArrayBufferView, options?: { stream?: boolean }): string {
    let bytes: Uint8Array =
      input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input ?? new ArrayBuffer(0));
    // The BOM check runs over the START of the current STREAM, not per
    // chunk: while streaming, a BOM split across chunks (or an empty first
    // chunk) must still strip, a NON-BOM byte sequence is released
    // untouched the moment it can no longer be a BOM, and once THIS stream
    // has started the opportunity is spent until the stream ends.
    // `ignoreBOM: true` keeps the mark as content throughout.
    if (!this.bomChecked && !this.ignoreBom) {
      if (this.bom.length) {
        const joined = new Uint8Array(this.bom.length + bytes.length);
        joined.set(this.bom);
        joined.set(bytes, this.bom.length);
        bytes = joined;
        this.bom = [];
      }
      const held = Array.from(bytes.subarray(0, 3));
      if (held.length < 3 && isBomPrefix(held)) {
        if (options?.stream === true) {
          this.bom = held;
          return '';
        }
        // Final call: an incomplete BOM prefix is CONTENT bytes (0xef alone
        // is a truncated sequence, not a mark) — decode them and finish.
        this.bomChecked = true;
      } else {
        this.bomChecked = true;
        if (held.length === 3 && isBomPrefix(held)) bytes = bytes.subarray(3);
      }
    }
    if (options?.stream === true) return this.decoder.push(bytes);
    // A NON-stream call closes ITS stream: the next decode starts a fresh
    // stream — new decoder state (same fatal option) AND a new BOM
    // opportunity, exactly like the host TextDecoder, which strips a BOM at
    // the start of each independent final decode. The reset runs even when
    // the final decode THROWS (fatal mode): recovery is part of the
    // contract, and no partial sequence or buffered text may leak into a
    // later call.
    try {
      return this.decoder.push(bytes) + this.decoder.finish();
    } finally {
      this.decoder = createUtf8StreamDecoder({ fatal: this.fatal });
      this.bomChecked = false;
      this.bom = [];
    }
  }
}
/** Offline Bundle import and network streams use the same UTF-8 semantics. */
export function installRealmTextDecoder() {
  const realm = globalThis as { TextDecoder?: unknown };
  if (typeof realm.TextDecoder !== 'function') realm.TextDecoder = RealmTextDecoder;
}

/** The facility triple the standard surface is built on (validated by the ABI). */
export interface RealmStandardFacilities {
  readonly http: TrustedHttpFacility;
  readonly timers: TrustedTimerFacility;
  readonly async: TrustedAsyncEventsFacility;
}

/** What initialize gets back: the dispose hook for engine close. */
export interface RealmStandardHandle {
  /** Clears every timer, cancels every live job, wakes every waiter. */
  dispose(): void;
}

const TIMER_DELAY_MAX_MS = 2_147_483_647;
const HTTP_TIMEOUT_MS = 120_000;
const MAX_HEADERS = 64;
const MAX_HEADER_NAME = 256;
const MAX_HEADER_VALUE = 8_192;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function abortError(message = 'the operation was aborted'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

// -- the async event pump ----------------------------------------------------

interface HttpJob {
  headers: {
    resolve: (value: { status: number; headers: [string, string][] }) => void;
    reject: (error: Error) => void;
  } | null;
  read: {
    resolve: (outcome: { done: true } | { done: false; bytes: Uint8Array }) => void;
    reject: (error: Error) => void;
  } | null;
}

/**
 * Installs the standard surface. Exactly one sink is registered with the
 * async facility; native pumps event batches to it through the FIXED
 * `__keecoPumpAsync()` expression. Unknown job ids and malformed events are
 * ignored, never thrown: a cancelled job's terminal event may legitimately
 * race the pump after the realm already forgot the job.
 */
export function installRealmStandardFacilities(
  facilities: RealmStandardFacilities
): RealmStandardHandle {
  installRealmTextDecoder();
  const timers = new Map<number, { kind: 'timeout' | 'interval'; fire: () => void }>();
  const jobs = new Map<number, HttpJob>();
  let disposed = false;

  const httpError = (code: string): Error =>
    code === 'cancelled'
      ? abortError('the http job was cancelled')
      : new TypeError(`keeco http facility failed: ${code}`);

  const onHttpEvent = (event: TrustedAsyncEvent): void => {
    if (event.kind === 'http_headers') {
      const job = jobs.get(event.jobId);
      const waiter = job?.headers;
      if (job && waiter) {
        job.headers = null;
        const headers: [string, string][] = [];
        for (const [name, value] of Object.entries(event.headers)) {
          headers.push([name, String(value)]);
        }
        waiter.resolve({ status: event.status, headers });
      }
      return;
    }
    if (event.kind === 'http_chunk') {
      const waiter = jobs.get(event.jobId)?.read;
      if (waiter) {
        // Byte string → Uint8Array (code unit i is byte i, per the wire).
        const bytes = new Uint8Array(event.b.length);
        for (let index = 0; index < event.b.length; index += 1) {
          bytes[index] = event.b.charCodeAt(index) & 0xff;
        }
        waiter.resolve({ done: false, bytes });
      }
      return;
    }
    if (event.kind === 'http_end') {
      const job = jobs.get(event.jobId);
      if (job) {
        jobs.delete(event.jobId);
        job.read?.resolve({ done: true });
      }
      return;
    }
    if (event.kind === 'http_error') {
      const job = jobs.get(event.jobId);
      if (job) {
        jobs.delete(event.jobId);
        const error = httpError(event.code);
        job.headers?.reject(error);
        job.read?.reject(error);
      }
    }
  };

  facilities.async.setSink((events) => {
    if (disposed || !Array.isArray(events)) return;
    for (const event of events) {
      if (!isObject(event)) continue;
      if (event['kind'] === 'timer') {
        const entry = timers.get(Number(event['id']));
        if (entry) {
          if (entry.kind === 'timeout') timers.delete(Number(event['id']));
          entry.fire();
        }
      } else {
        onHttpEvent(event as TrustedAsyncEvent);
      }
    }
  });

  // -- timers ---------------------------------------------------------------

  const timerIdOf = (handle: unknown): number | null => {
    if (typeof handle === 'number') return handle;
    if (isObject(handle) && typeof handle['timerId'] === 'number') return handle['timerId'];
    return null;
  };
  const schedule = (
    kind: 'timeout' | 'interval',
    handler: (...args: unknown[]) => void,
    delay: unknown,
    args: unknown[]
  ): { timerId: number; unref(): void; ref(): void } => {
    if (typeof handler !== 'function') {
      throw new TypeError('timer handlers must be functions');
    }
    const rawDelay = typeof delay === 'number' ? delay : 0;
    if (!Number.isFinite(rawDelay) || rawDelay < 0) {
      throw new TypeError('timer delay must be a non-negative finite number');
    }
    if (disposed) {
      // The realm is torn down: no NEW native handle may be armed. Throwing
      // (like fetch already does) REJECTS the caller's pending retry/delay
      // promise — an inert never-firing handle would strand it forever. The
      // honest failure belongs to the closing realm, never a silent dead
      // deadline.
      throw new TypeError('the realm is closing');
    }
    const timerId = facilities.timers.start(
      kind,
      Math.min(Math.floor(rawDelay), TIMER_DELAY_MAX_MS)
    );
    timers.set(timerId, {
      kind,
      fire: () => {
        if (disposed) return;
        try {
          handler(...args);
        } catch {
          // A throwing timer callback must not kill the pump; the realm has
          // no diagnostics sink, so the failure is contained here.
        }
      }
    });
    return {
      timerId,
      // Node-shaped no-ops: native schedules own the handles; the shared pump
      // code calls `timer.unref()` when allowed and this realm cannot detach.
      unref: () => undefined,
      ref: () => undefined
    };
  };
  const realm = globalThis as {
    setTimeout?: unknown;
    clearTimeout?: unknown;
    setInterval?: unknown;
    clearInterval?: unknown;
    fetch?: unknown;
    FormData?: unknown;
    Response?: unknown;
    performance?: { now(): number };
    structuredClone?: unknown;
    AbortController?: unknown;
    ReadableStream?: unknown;
  };
  if (typeof realm.performance?.now !== 'function') {
    const origin = Date.now();
    let elapsed = 0;
    realm.performance = {
      now: () => (elapsed = Math.max(elapsed, Date.now() - origin))
    };
  }
  realm.setTimeout = (handler: unknown, delay: unknown, ...args: unknown[]) =>
    schedule('timeout', handler as (...args: unknown[]) => void, delay, args);
  realm.clearTimeout = (handle: unknown) => {
    const timerId = timerIdOf(handle);
    if (timerId !== null && timers.get(timerId)?.kind === 'timeout') {
      timers.delete(timerId);
      facilities.timers.clear(timerId);
    }
  };
  realm.setInterval = (handler: unknown, delay: unknown, ...args: unknown[]) =>
    schedule('interval', handler as (...args: unknown[]) => void, delay, args);
  realm.clearInterval = (handle: unknown) => {
    const timerId = timerIdOf(handle);
    if (timerId !== null && timers.get(timerId)?.kind === 'interval') {
      timers.delete(timerId);
      facilities.timers.clear(timerId);
    }
  };

  // -- FormData (string fields; multipart is NOT implemented) ------------------

  class RealmFormData {
    private fields: [string, string][] = [];
    append(name: unknown, value: unknown): void {
      this.fields.push([String(name), String(value)]);
    }
    set(name: unknown, value: unknown): void {
      const key = String(name);
      this.fields = this.fields.filter(([existing]) => existing !== key);
      this.fields.push([key, String(value)]);
    }
    get(name: unknown): string | null {
      const key = String(name);
      return this.fields.find(([existing]) => existing === key)?.[1] ?? null;
    }
    has(name: unknown): boolean {
      const key = String(name);
      return this.fields.some(([existing]) => existing === key);
    }
    *entries(): IterableIterator<[string, string]> {
      yield* [...this.fields];
    }
    [Symbol.iterator](): IterableIterator<[string, string]> {
      return this.entries();
    }
  }
  realm.FormData = RealmFormData;

  realm.structuredClone = cloneRealmValue;

  // -- AbortController / AbortSignal ------------------------------------------

  interface AbortListener {
    once: boolean;
    fire: () => void;
  }

  class RealmAbortSignal {
    aborted = false;
    reason: unknown = undefined;
    private listeners = new Map<() => void, AbortListener>();
    addEventListener(type: unknown, listener: unknown, options?: { once?: boolean }): void {
      if (type !== 'abort' || typeof listener !== 'function') return;
      const key = listener as () => void;
      this.listeners.set(key, {
        once: options?.once === true,
        fire: key
      });
    }
    removeEventListener(type: unknown, listener: unknown): void {
      if (type !== 'abort') return;
      this.listeners.delete(listener as () => void);
    }
    throwIfAborted(): void {
      if (this.aborted) {
        throw this.reason === undefined ? abortError() : this.reason;
      }
    }
    /** Internal: fires once; listeners are contained (a throwing listener
     * cannot abort the abort machinery for the others). */
    abortInternal(reason: unknown): void {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason === undefined ? abortError() : reason;
      const listeners = [...this.listeners.values()];
      this.listeners.clear();
      for (const listener of listeners) {
        try {
          listener.fire();
        } catch {
          // contained, same rule as timers
        }
      }
    }
  }

  class RealmAbortController {
    readonly signal = new RealmAbortSignal();
    abort(reason?: unknown): void {
      this.signal.abortInternal(reason);
    }
  }

  const anySignal = (sources: readonly unknown[]): RealmAbortSignal => {
    if (!Array.isArray(sources)) {
      throw new TypeError('AbortSignal.any expects an array of signals');
    }
    for (const source of sources) {
      if (!(source instanceof RealmAbortSignal))
        throw new TypeError('AbortSignal.any expects AbortSignal members');
    }
    const composite = new RealmAbortSignal();
    const detach: (() => void)[] = [];
    for (const source of sources) {
      if (!(source instanceof RealmAbortSignal)) {
        throw new TypeError('AbortSignal.any expects AbortSignal members');
      }
      if (source.aborted) {
        for (const remove of detach) remove();
        composite.abortInternal(source.reason);
        break;
      }
      const forward = (): void => {
        for (const remove of detach) remove();
        composite.abortInternal(source.reason);
      };
      source.addEventListener('abort', forward, { once: true });
      detach.push(() => source.removeEventListener('abort', forward));
    }
    return composite;
  };
  const AbortSignalRealm = RealmAbortSignal as unknown as {
    new (): RealmAbortSignal;
    any(sources: readonly unknown[]): RealmAbortSignal;
    timeout(ms: number): RealmAbortSignal;
  };
  AbortSignalRealm.any = anySignal;
  // The platform-standard timeout factory, over the NATIVE timer schedule:
  // the shared enterprise owners (device-authorization remote calls) bound
  // every remote with AbortSignal.timeout exactly as the desktop host does.
  // The handle fires once into the signal — settled or not — and is never
  // cancellable, matching the platform member it stands in for.
  AbortSignalRealm.timeout = (ms: unknown): RealmAbortSignal => {
    const delay = typeof ms === 'number' ? ms : Number(ms);
    if (!Number.isFinite(delay) || delay < 0) {
      throw new RangeError('AbortSignal.timeout expects a non-negative finite delay');
    }
    const signal = new RealmAbortSignal();
    const timeoutError = (): Error => {
      const error = new Error('the operation timed out');
      error.name = 'TimeoutError';
      return error;
    };
    schedule('timeout', () => signal.abortInternal(timeoutError()), delay, []);
    return signal;
  };
  realm.AbortController = RealmAbortController;
  (realm as { AbortSignal?: unknown }).AbortSignal = AbortSignalRealm;

  // -- ReadableStream (pull/cancel subset) -------------------------------------

  interface StreamWaiter {
    resolve: (outcome: { done: true } | { done: false; value: Uint8Array }) => void;
    reject: (error: Error) => void;
  }

  class RealmReadableStream {
    private reader: {
      read(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
      cancel(): Promise<void>;
      releaseLock(): void;
    } | null = null;
    private queue: Uint8Array[] = [];
    private waiters: StreamWaiter[] = [];
    private closed = false;
    private errored: Error | null = null;
    private canceling = false;
    // Pull serialization: one underlying pull in flight at a time. A read()
    // arriving while a pull is running only marks pullAgain — concurrent
    // demand can never overwrite the source's single pending read waiter.
    private pulling = false;
    private pullAgain = false;

    constructor(underlying?: {
      pull?: (controller: {
        enqueue(value: Uint8Array): void;
        close(): void;
        error(error: Error): void;
      }) => void | Promise<void>;
      cancel?: () => void | Promise<void>;
    }) {
      const pull = underlying?.pull;
      const cancel = underlying?.cancel;
      const controller = {
        enqueue: (value: Uint8Array): void => {
          if (this.closed || this.errored) return;
          const waiter = this.waiters.shift();
          if (waiter) {
            waiter.resolve({ done: false, value });
            return;
          }
          this.queue.push(value);
        },
        close: (): void => {
          if (this.closed || this.errored) return;
          this.closed = true;
          // Cancellation discards every queued chunk — the consumer asked for
          // the stream to END, not to drain what it no longer wants.
          this.queue = [];
          for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true });
        },
        error: (error: Error): void => {
          if (this.closed || this.errored) return;
          this.errored = error;
          this.queue = [];
          for (const waiter of this.waiters.splice(0)) waiter.reject(error);
        }
      };
      const demand = (): void => {
        if (this.closed || this.errored || this.canceling) return;
        if (this.pulling) {
          this.pullAgain = true;
          return;
        }
        if (this.queue.length > 0 || this.waiters.length === 0) return;
        this.pulling = true;
        void Promise.resolve(pull?.(controller)).then(
          () => {
            this.pulling = false;
            if (this.pullAgain) {
              this.pullAgain = false;
              demand();
            }
          },
          (error: unknown) => {
            this.pulling = false;
            this.pullAgain = false;
            controller.error(error instanceof Error ? error : new Error('pull failed'));
          }
        );
      };
      this.pullDemand = demand;
      this.cancelImpl = async (): Promise<void> => {
        if (this.canceling) return;
        this.canceling = true;
        try {
          await cancel?.();
        } finally {
          controller.close();
        }
      };
    }

    private pullDemand: () => void = () => undefined;
    private cancelImpl: () => Promise<void> = () => Promise.resolve();

    get locked(): boolean {
      return this.reader !== null;
    }

    getReader(): {
      read(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
      cancel(): Promise<void>;
      releaseLock(): void;
    } {
      if (this.reader !== null) throw new TypeError('the stream is locked to a reader');
      this.reader = {
        read: () =>
          new Promise<{ done: true } | { done: false; value: Uint8Array }>((resolve, reject) => {
            const queued = this.queue.shift();
            if (queued !== undefined) {
              resolve({ done: false, value: queued });
              return;
            }
            if (this.errored) {
              reject(this.errored);
              return;
            }
            if (this.closed) {
              resolve({ done: true });
              return;
            }
            this.waiters.push({ resolve, reject });
            this.pullDemand();
          }),
        cancel: () => this.cancelImpl(),
        releaseLock: (): void => {
          if (this.reader === null) return;
          this.reader = null;
          // Standard release semantics: outstanding read requests are errored,
          // never left pending forever holding the lock's waiters.
          const released = new TypeError('the reader was released');
          for (const waiter of this.waiters.splice(0)) waiter.reject(released);
        }
      };
      return this.reader;
    }

    cancel(): Promise<void> {
      return this.cancelImpl();
    }
  }
  realm.ReadableStream = RealmReadableStream;

  // -- fetch over the bounded native transport --------------------------------

  // HTTPS-ONLY, and the authority is a bare host[:port]: NO embedded URL
  // credentials (`user:pass@host` — the '@' is rejected), no fragments, no
  // whitespace, no non-ASCII. The path/query stay printable-ASCII bounded.
  const HTTPS_URL =
    /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::\d{1,5})?(?:\/[!-~]*)?(?:\?[!-~]*)?$/u;

  const readStringMap = (headers: unknown): Record<string, string> => {
    if (headers === undefined || headers === null) return {};
    if (!isObject(headers)) throw new TypeError('fetch headers must be a plain object');
    const out: Record<string, string> = {};
    const keys = Object.keys(headers);
    if (keys.length > MAX_HEADERS) throw new TypeError('fetch headers exceed the bound');
    for (const key of keys) {
      if (key.length === 0 || key.length > MAX_HEADER_NAME) {
        throw new TypeError('fetch header names are bounded');
      }
      const value = headers[key];
      if (typeof value !== 'string') throw new TypeError('fetch header values must be strings');
      if (value.length > MAX_HEADER_VALUE) {
        throw new TypeError('fetch header values exceed the bound');
      }
      out[key] = value;
    }
    return out;
  };

  // -- Response (the constructor consumers in the model closure use) ----------

  /**
   * The Response subset this realm's model closure constructs:
   * `new Response(bytes).body` (the content-policy re-release path),
   * `new Response(stream).json()` / `.arrayBuffer()` (embedding and
   * session-model-operations reads). No clone (nothing in the closure
   * clones — and a same-stream clone would be a lie): `clone()` throws.
   */
  class RealmResponse {
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    readonly url: string;
    readonly headers: { get(name: string): string | null };
    readonly body: RealmReadableStream | null;

    constructor(
      body?: RealmReadableStream | Uint8Array | string | null,
      init?: { status?: unknown; statusText?: unknown; headers?: unknown; url?: unknown }
    ) {
      const status =
        init?.status === undefined || init?.status === null ? 200 : Number(init.status);
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        throw new RangeError('Response status must be an integer in 200..599');
      }
      this.status = status;
      this.ok = status >= 200 && status < 300;
      this.statusText = init?.statusText === undefined ? '' : String(init.statusText);
      this.url = init?.url === undefined || init?.url === null ? '' : String(init.url);
      const initHeaders = readStringMap(init?.headers);
      const headerPairs = Object.entries(initHeaders).map(
        ([name, value]) => [name.toLowerCase(), value] as [string, string]
      );
      this.headers = {
        get: (name: string): string | null =>
          headerPairs.find(([key]) => key === name.toLowerCase())?.[1] ?? null
      };
      if (body === null || body === undefined) {
        this.body = null;
      } else if (body instanceof RealmReadableStream) {
        this.body = body;
      } else if (typeof body === 'string' || ArrayBuffer.isView(body)) {
        const bytes = typeof body === 'string' ? utf8Encode(body) : (body as Uint8Array);
        // A one-pull stream over the fixed payload: first read delivers the
        // whole body, the next sees it closed.
        this.body = new RealmReadableStream({
          pull: (controller) => {
            if (bytes.length > 0) controller.enqueue(bytes);
            controller.close();
          }
        });
      } else {
        throw new TypeError('Response bodies must be a stream, bytes, a string or null');
      }
    }

    async text(): Promise<string> {
      return new RealmTextDecoder().decode(await readResponseBody(this.body));
    }

    async json(): Promise<unknown> {
      return JSON.parse(await this.text());
    }

    async arrayBuffer(): Promise<ArrayBuffer> {
      return (await readResponseBody(this.body)).buffer as ArrayBuffer;
    }

    clone(): never {
      throw new TypeError('Response.clone is not available in this realm');
    }
  }
  realm.Response = RealmResponse;

  /** WHATWG UTF-8 encode (lone surrogates → U+FFFD), realm-intrinsic only. */
  const utf8Encode = (text: string): Uint8Array => {
    const out: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
      let code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          index += 1;
        } else code = 0xfffd;
      } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if (code < 0x10000)
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      else
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
    }
    return Uint8Array.from(out);
  };

  const readResponseBody = async (body: RealmReadableStream | null): Promise<Uint8Array> => {
    if (body === null) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const outcome = await reader.read();
      if (outcome.done) break;
      total += outcome.value.byteLength;
      if (total > MAX_TEXT_BYTES) {
        await reader.cancel();
        throw new TypeError('the response exceeded the text bound');
      }
      chunks.push(outcome.value);
    }
    const all = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      all.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return all;
  };

  realm.fetch = async (
    input: unknown,
    init?: {
      method?: unknown;
      headers?: unknown;
      body?: unknown;
      redirect?: unknown;
      signal?: unknown;
    }
  ): Promise<InstanceType<typeof RealmResponse>> => {
    if (disposed) throw new TypeError('the realm is closing');
    if (typeof input !== 'string') {
      throw new TypeError('this realm fetches URL strings only');
    }
    // HTTPS-ONLY, fail-closed: no other scheme, no embedded credentials,
    // fragments, whitespace or non-ASCII anywhere in the target.
    if (!HTTPS_URL.test(input)) {
      // The refusal never echoes the full secret-bearing URL.
      throw new TypeError(
        input.startsWith('https://')
          ? 'fetch refused the https URL: the authority must be a bare host[:port] with no credentials or fragment'
          : 'fetch refused a non-https URL'
      );
    }
    if (init?.redirect === 'follow') {
      // This realm NEVER follows redirects — the option itself is refused so
      // no caller can silently relax the fail-closed boundary.
      throw new TypeError('redirect: "follow" is not available in this realm');
    }
    const method =
      init?.method === undefined || init?.method === null ? 'GET' : String(init.method);
    if (!/^[A-Z]{1,16}$/u.test(method)) {
      throw new TypeError('fetch method must be an uppercase HTTP token');
    }
    const headers = readStringMap(init?.headers);
    let body: string | null = null;
    if (typeof init?.body === 'string') {
      body = init.body;
    } else if (init?.body instanceof RealmFormData) {
      // HONEST refusal, never a silent protocol substitution: a real FormData
      // body is multipart, and this realm does not implement multipart. The
      // caller learns the protocol is unsupported on THIS transport.
      throw new TypeError('multipart FormData request bodies are not supported in this realm');
    } else if (init?.body !== undefined && init?.body !== null) {
      throw new TypeError('fetch bodies must be strings in this realm');
    }
    const signal =
      init?.signal instanceof RealmAbortSignal ? (init.signal as RealmAbortSignal) : null;
    if (signal?.aborted) throw signal.reason;

    const { jobId } = facilities.http.open({
      url: input,
      method,
      headers,
      body,
      timeoutMs: HTTP_TIMEOUT_MS
    });
    const job: HttpJob = {
      headers: null,
      read: null
    };
    jobs.set(jobId, job);
    const onAbort = (): void => {
      // SYNCHRONOUS JS-side settlement FIRST: the pending header/read waiters
      // reject immediately, so a caller awaiting fetch (or a lifecycle
      // awaiting the caller) never blocks on native delivery of the cancel
      // confirmation. The native disconnect still follows, best-effort.
      if (jobs.delete(jobId)) {
        const error = abortError('the http job was aborted');
        job.headers?.reject(error);
        job.read?.reject(error);
        try {
          facilities.http.cancel(jobId);
        } catch {
          // native already forgot the job
        }
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const headersOutcome = await new Promise<{ status: number; headers: [string, string][] }>(
      (resolve, reject) => {
        job.headers = { resolve, reject };
        // Placeholder until the stream owns reads: an early failure settles
        // either waiter, and no chunk can precede headers by contract.
        job.read = { resolve: () => undefined, reject };
      }
    );
    if (!jobs.has(jobId)) {
      // The job already terminated (cancelled/errored while headers were
      // pending) — the rejection came through the read waiter.
      throw abortError('the http job ended before headers');
    }
    const lowerHeaders: [string, string][] = headersOutcome.headers.map(([name, value]) => [
      name.toLowerCase(),
      value
    ]);

    const stream = new RealmReadableStream({
      pull: (controller) => {
        if (!jobs.has(jobId)) return;
        // iOS may deliver a buffered chunk or EOF synchronously inside read().
        job.read = {
          resolve: (outcome) => {
            if (outcome.done) {
              jobs.delete(jobId);
              signal?.removeEventListener('abort', onAbort);
              controller.close();
            } else {
              controller.enqueue(outcome.bytes);
            }
          },
          reject: (error: Error) => {
            jobs.delete(jobId);
            signal?.removeEventListener('abort', onAbort);
            controller.error(error);
          }
        };
        facilities.http.read(jobId);
      },
      cancel: () => {
        if (jobs.delete(jobId)) facilities.http.cancel(jobId);
        signal?.removeEventListener('abort', onAbort);
      }
    });

    const headerObject: Record<string, string> = {};
    for (const [name, value] of lowerHeaders) headerObject[name] = value;
    return new RealmResponse(stream, {
      status: headersOutcome.status,
      headers: headerObject,
      url: input
    });
  };

  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const timerId of [...timers.keys()]) {
        timers.delete(timerId);
        try {
          facilities.timers.clear(timerId);
        } catch {
          // native teardown races are native's to report; disposal continues
        }
      }
      for (const [jobId, job] of [...jobs.entries()]) {
        jobs.delete(jobId);
        const error = abortError('the realm is closing');
        job.headers?.reject(error);
        job.read?.reject(error);
        try {
          facilities.http.cancel(jobId);
        } catch {
          // same containment rule
        }
      }
    }
  };
}
