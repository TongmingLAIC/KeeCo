import { readFileSync } from 'node:fs';
import {
  sessionControlActionSchema,
  sessionControlRequestSchema,
  sessionSubmissionRequestSchema
} from '@keeco/contracts';
import { mobilePeerCommandSchema } from '@keeco/contracts/mobile-peer';
import { describe, expect, it } from 'vitest';

import {
  MOBILE_NATIVE_BRIDGE_MAX_EARLY_EVENTS,
  MOBILE_NATIVE_BRIDGE_MAX_REMEMBERED_CURSORS,
  MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
  MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR,
  MobileNativeBridgeError,
  createMobileNativeBridge,
  readNativeBridgeCarrier,
  validateMobileNativeOperationPayload,
  type MobileNativeBridgeCarrier,
  type MobileNativeCarrierEvent,
  type MobileNativeEventEnvelope,
  type MobileNativeFailureEnvelope,
  type MobileNativeRequestEnvelope,
  type MobileNativeResultEnvelope,
  type MobileNativeOperation
} from '../apps/mobile/src/native-bridge.js';
import { resolveMobileTier } from '../apps/mobile/src/entry.js';
import {
  MobileNativeBridgeHostError,
  createMobileNativeBridgeHost,
  mobileEnvironmentFromNativeDescription,
  type MobileNativeHostFailureCode,
  type MobileNativeHostHandler,
  type MobileNativeStreamContext
} from '../apps/mobile/host/native-bridge-host.js';

/**
 * Platform-neutral native bridge contract (A05, design E/07; unified platform
 * host design §7). One seam both native shells (Android WebView, iOS
 * WKWebView) bind to; these tests pin its refusal and settlement behavior:
 *
 * 1. no carrier object exists in a browser/desktop build, so every call fails
 *    `mobile_bridge_unavailable` and no capability is ever claimed;
 * 2. the loopback handshake (client adapter ⇄ trusted host dispatcher) answers
 *    `host.describe` with the negotiated protocol and the vocabulary-checked
 *    capability report — and a foreign protocol major is refused on both ends;
 * 3. malformed responses (non-object, wrong kind, foreign correlation key,
 *    untyped failure, oversized or unserializable body) are refused
 *    client-side before any payload is trusted;
 * 4. cancellation, deadlines and cleanup are deterministic: abort-before-send,
 *    synchronous abort DURING dispatch, a carrier that never answers, throwing
 *    `cancel`/`unsubscribe`/consumer callbacks, and synchronous listener
 *    invocation during registration all settle typed with no unhandled
 *    rejection and no leak of native/carrier Error text;
 * 5. streams are ACCEPTANCE-FIRST: nothing is delivered — and `done` never
 *    settles — until the request response validates (compatible protocol,
 *    successful result carrying a fresh host channel generation). Early events
 *    are buffered (bounded), flushed only after acceptance, discarded on a
 *    failure/incompatible response, and a pre-acceptance flood fails typed and
 *    cancels the request. Post-acceptance, each cursor delivers once (recent
 *    replays deduplicated, resume cursor pre-seeded, window bounded), events
 *    for other keys or STALE channel generations are dropped, and a malformed
 *    event claiming THIS stream terminates it typed instead of hanging;
 * 6. strict per-operation payload schemas: `host.describe` takes no payload,
 *    `host.events` takes at most `{ topic }`; stream operations cannot ride
 *    `request()` and non-stream operations cannot ride `stream()`;
 * 7. a vocabulary operation with no native handler answers
 *    `mobile_bridge_operation_unavailable` (the honest "not implemented yet");
 *    the host dispatcher alone mints the `nbc-` channel generation binding an
 *    acceptance to its instance and protocol (handlers cannot forge one), and
 *    a failing handler degrades to a fixed-detail `operation_failed` that
 *    never quotes the handler's Error message;
 * 8. a validated `host.describe` result maps into the `MobileEnvironment` that
 *    tier admission consumes — `secure_context` cannot be claimed over the
 *    bridge, `localBackend` stays false, and only a description reporting the
 *    full requirement set unlocks M1/M2.
 *
 * Correlation-key, shape and channel checks here are INTEGRITY checks, not
 * authentication; native frame/origin/packaged-source verification stays
 * mandatory on the native side and is out of scope for a JS module.
 *
 * WRITTEN, NOT RUN: development freeze. The supervisor runs it during unified
 * isolated verification.
 */

/**
 * The CURRENT contract version, imported (not restated): when the contract
 * minor advances these expectations follow it, while the explicit
 * older-host (minor 1) / ahead-host (minor 5) compatibility tests below pin
 * the negotiation rules against fixed literals.
 */
const PROTOCOL = {
  major: MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
  minor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR
};
const KEY = `nb-${'1'.repeat(32)}`;
const FOREIGN_KEY = `nb-${'9'.repeat(32)}`;
const CHANNEL = `nbc-${'ab'.repeat(16)}`;
const FOREIGN_CHANNEL = `nbc-${'cd'.repeat(16)}`;

const keyFactory = (): string => {
  keyCounter += 1;
  return `nb-${keyCounter.toString(16).padStart(32, '0')}`;
};
let keyCounter = 0;

/** Client and trusted dispatcher wired together, recording every crossing. */
class LoopbackCarrier implements MobileNativeBridgeCarrier {
  readonly requests: MobileNativeRequestEnvelope[] = [];
  readonly cancelled: string[] = [];
  // The carrier's event vocabulary includes host pushes (navigation.back,
  // ime.visibility), not only stream envelopes — same union the contract's
  // carrier.onEvent now types.
  private readonly listeners = new Set<(event: MobileNativeCarrierEvent) => void>();

  constructor(
    private readonly dispatch: (envelope: MobileNativeRequestEnvelope) => Promise<unknown>
  ) {}

  async request(envelope: MobileNativeRequestEnvelope): Promise<unknown> {
    this.requests.push(envelope);
    return this.dispatch(envelope);
  }

  cancel(requestKey: string): void {
    this.cancelled.push(requestKey);
  }

  onEvent(listener: (event: MobileNativeCarrierEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: MobileNativeEventEnvelope): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

/** A stream carrier whose acceptance and events the test resolves by hand. */
class ScriptedStreamCarrier implements MobileNativeBridgeCarrier {
  readonly requests: MobileNativeRequestEnvelope[] = [];
  readonly cancelled: string[] = [];
  afterCursorSeen: string | null | undefined;
  private unsubscribeCount = 0;
  private lastKey = KEY;
  private resolveRequest: ((response: unknown) => void) | null = null;
  private readonly listeners = new Set<(event: MobileNativeCarrierEvent) => void>();

  request(envelope: MobileNativeRequestEnvelope): Promise<unknown> {
    this.requests.push(envelope);
    this.lastKey = envelope.key;
    this.afterCursorSeen = envelope.afterCursor ?? null;
    return new Promise<unknown>((resolve) => {
      this.resolveRequest = resolve;
    });
  }

  cancel(requestKey: string): void {
    this.cancelled.push(requestKey);
  }

  onEvent(listener: (event: MobileNativeCarrierEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.unsubscribeCount += 1;
      this.listeners.delete(listener);
    };
  }

  unsubscribeCalls(): number {
    return this.unsubscribeCount;
  }

  /** Resolves the request with a valid acceptance carrying CHANNEL. */
  accept(): void {
    this.resolveRequest?.({
      kind: 'result',
      protocol: PROTOCOL,
      key: this.lastKey,
      result: { channel: CHANNEL }
    });
  }

  fail(code: MobileNativeFailureEnvelope['failure']['code'], detail?: string): void {
    this.resolveRequest?.({
      kind: 'failure',
      protocol: PROTOCOL,
      key: this.lastKey,
      failure: { code, ...(detail === undefined ? {} : { detail }) }
    });
  }

  /** Emits a well-formed event; defaults bind it to this stream and CHANNEL. */
  emit(
    event: Omit<MobileNativeEventEnvelope, 'kind' | 'key' | 'channel'> & {
      key?: string;
      channel?: string;
    }
  ): void {
    const envelope: MobileNativeEventEnvelope = {
      kind: 'event',
      key: event.key ?? this.lastKey,
      channel: event.channel ?? CHANNEL,
      cursor: event.cursor,
      done: event.done,
      event: event.event
    };
    for (const listener of [...this.listeners]) listener(envelope);
  }

  /** Emits a raw (possibly malformed) value straight to the listeners. */
  emitRaw(raw: unknown): void {
    for (const listener of [...this.listeners]) listener(raw as MobileNativeEventEnvelope);
  }
}

/** A carrier that never answers, for mid-flight abort and deadline tests. */
class SilentCarrier implements MobileNativeBridgeCarrier {
  readonly requests: MobileNativeRequestEnvelope[] = [];
  readonly cancelled: string[] = [];
  abortDuringDispatch: (() => void) | null = null;

  request(envelope: MobileNativeRequestEnvelope): Promise<unknown> {
    this.requests.push(envelope);
    // Synchronous abort DURING dispatch: the guard must already be listening.
    this.abortDuringDispatch?.();
    return new Promise<unknown>(() => {});
  }

  cancel(requestKey: string): void {
    this.cancelled.push(requestKey);
  }
}

const failureOf = async (promise: Promise<unknown>): Promise<{ code: string; detail?: string }> => {
  const failure = await promise.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(MobileNativeBridgeError);
      return (error as MobileNativeBridgeError).failure;
    }
  );
  return {
    code: failure.code,
    ...(failure.detail === undefined ? {} : { detail: failure.detail })
  };
};

const hostErrorCode = (run: () => unknown): MobileNativeHostFailureCode => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MobileNativeBridgeHostError);
    return (error as MobileNativeBridgeHostError).code;
  }
  throw new Error('expected host assembly to fail');
};

const fullHost = () =>
  createMobileNativeBridgeHost({
    capabilities: {
      verified_mobile_runtime: true,
      local_sqlite: true,
      private_files: true,
      os_secure_storage: true,
      offline_pending_queue: true,
      local_execution: true
    },
    platformLabel: 'android-test'
  });

const loopback = () => {
  const host = fullHost();
  const carrier = new LoopbackCarrier((envelope) => host.handle(envelope));
  return { host, carrier, bridge: createMobileNativeBridge({ carrier, newKey: keyFactory }) };
};

describe('native bridge client adapter', () => {
  it('dispatches the same session mode operations to the trusted host on both phones', () => {
    const android = readFileSync(
      new URL(
        '../apps/mobile/android/app/src/main/java/ac/cn/tlaic/keeco/KeecoNativeBridge.kt',
        import.meta.url
      ),
      'utf8'
    );
    const ios = readFileSync(
      new URL('../apps/mobile/ios/App/TrustedCarrier/keeco-trusted-carrier.ts', import.meta.url),
      'utf8'
    );
    expect(android).toContain('PROTOCOL_MINOR = ' + MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR + 'L');
    for (const operation of [
      'session.commands',
      'session.feedback.get',
      'session.feedback.save',
      'session.recover',
      'session.goals.list',
      'session.goals.create',
      'session.goals.control',
      'run.approval.mode.get',
      'run.approval.mode.set'
    ]) {
      expect(android).toContain(`"${operation}" to "${operation}"`);
      expect(ios).toContain(`'${operation}'`);
    }
  });

  it('keeps the Android peer command allowlist in sync with the trusted payload contract', () => {
    const source = readFileSync(
      new URL(
        '../apps/mobile/android/app/src/main/java/ac/cn/tlaic/keeco/KeecoNativeBridge.kt',
        import.meta.url
      ),
      'utf8'
    );
    const peerBranch = source.match(/"peer\.command"\s*->\s*\{\s*val actions = setOf\(([^)]*)\)/u);
    expect(peerBranch).not.toBeNull();
    const admitted = Array.from(peerBranch![1]!.matchAll(/"([^"]+)"/gu), (match) => match[1]);
    const declared = mobilePeerCommandSchema.options.flatMap(({ shape: { action } }) =>
      'options' in action ? [...action.options] : [...action.values]
    );
    expect(admitted.sort()).toEqual(declared.sort());
  });

  it('keeps Android session submissions and controls in step with the shared contract', () => {
    const source = readFileSync(
      new URL(
        '../apps/mobile/android/app/src/main/java/ac/cn/tlaic/keeco/KeecoNativeBridge.kt',
        import.meta.url
      ),
      'utf8'
    );
    const validator = source.match(
      /private fun validSessionControlPayload[\s\S]*?\n {4}\}\n/u
    )?.[0];
    expect(validator).toBeDefined();
    const quoted = (block: string) =>
      Array.from(block.matchAll(/"([^"]+)"/gu), (match) => match[1]);
    const submitFields = source.match(/val SUBMIT_FIELDS = setOf\(([^)]*)\)/u)![1]!;
    expect(quoted(submitFields).sort()).toEqual(
      Object.keys(sessionSubmissionRequestSchema.shape).sort()
    );
    // Every control field the contract defines crosses the bridge, and no other does.
    const fields = validator!.match(/val allowed = setOf\(([^)]*)\)/u)![1]!;
    expect(quoted(fields).sort()).toEqual(
      ['sessionId', ...Object.keys(sessionControlRequestSchema.shape)].sort()
    );
    const actions = validator!.match(/action !in setOf\(([^)]*)\)/u)![1]!;
    expect(quoted(actions).sort()).toEqual([...sessionControlActionSchema.options].sort());
  });

  it('reads only a shaped carrier, so a browser keeps the bridge unavailable', () => {
    expect(readNativeBridgeCarrier({})).toBeNull();
    expect(readNativeBridgeCarrier('window')).toBeNull();
    expect(readNativeBridgeCarrier({ __keecoNativeBridge: {} })).toBeNull();
    expect(
      readNativeBridgeCarrier({ __keecoNativeBridge: { request: 'not-a-function' } })
    ).toBeNull();
    const shaped = { request: async () => null };
    expect(readNativeBridgeCarrier({ __keecoNativeBridge: shaped })).toBe(shaped);
  });

  it('fails every call with mobile_bridge_unavailable when no carrier exists', async () => {
    const bridge = createMobileNativeBridge({ carrier: null, newKey: keyFactory });
    expect(bridge.available).toBe(false);
    expect(bridge.protocolMajor).toBe(1);
    await expect(failureOf(bridge.describe())).resolves.toMatchObject({
      code: 'mobile_bridge_unavailable'
    });
    await expect(failureOf(bridge.request('host.describe', null))).resolves.toMatchObject({
      code: 'mobile_bridge_unavailable'
    });
  });

  it('answers host.describe over the loopback with the negotiated protocol and report', async () => {
    const { bridge } = loopback();
    const handshake = await bridge.describe();
    expect(handshake.protocol).toEqual(PROTOCOL);
    expect(handshake.description.platformLabel).toBe('android-test');
    expect(handshake.description.capabilities).toEqual({
      verified_mobile_runtime: true,
      local_sqlite: true,
      private_files: true,
      os_secure_storage: true,
      offline_pending_queue: true,
      local_execution: true
    });
    // A host speaking a higher additive minor still negotiates to the client's.
    const ahead = createMobileNativeBridgeHost({
      capabilities: {},
      protocol: { major: 1, minor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR + 1 }
    });
    const aheadCarrier = new LoopbackCarrier((envelope) => ahead.handle(envelope));
    const aheadBridge = createMobileNativeBridge({ carrier: aheadCarrier, newKey: keyFactory });
    await expect(aheadBridge.describe()).resolves.toMatchObject({ protocol: PROTOCOL });
    // EXPLICIT older-host compatibility: a same-major host still on minor 1 is
    // accepted and the session negotiates DOWN to the shared older minor —
    // additive v1.2 operations ride `request()` per-operation availability,
    // not protocol rejection. Only a foreign MAJOR is refused (test below).
    const older = createMobileNativeBridgeHost({
      capabilities: {},
      protocol: { major: 1, minor: 1 }
    });
    const olderCarrier = new LoopbackCarrier((envelope) => older.handle(envelope));
    const olderBridge = createMobileNativeBridge({ carrier: olderCarrier, newKey: keyFactory });
    await expect(olderBridge.describe()).resolves.toMatchObject({
      protocol: { major: 1, minor: 1 }
    });
  });

  it('refuses a host that speaks a different protocol major', async () => {
    const incompatible = createMobileNativeBridgeHost({
      capabilities: {},
      protocol: { major: 2, minor: 0 }
    });
    const carrier = new LoopbackCarrier((envelope) => incompatible.handle(envelope));
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    await expect(failureOf(bridge.describe())).resolves.toMatchObject({
      code: 'mobile_bridge_protocol_incompatible'
    });
  });

  it('refuses malformed, oversized and unserializable responses before trusting any payload', async () => {
    const cases: readonly { response: (key: string) => unknown; code: string }[] = [
      { response: () => 'string', code: 'mobile_bridge_response_invalid' },
      { response: () => null, code: 'mobile_bridge_response_invalid' },
      {
        // Structurally valid envelope whose payload contradicts the typed
        // operation: `request('host.describe')` must not hand back a
        // non-description result, so the response SHAPE is enforced per
        // operation and the call refuses typed.
        response: (key) => ({ kind: 'result', protocol: PROTOCOL, key, result: {} }),
        code: 'mobile_bridge_response_invalid'
      },
      {
        response: () => ({ kind: 'result', protocol: PROTOCOL, key: FOREIGN_KEY, result: {} }),
        code: 'mobile_bridge_response_invalid'
      },
      {
        response: (key) => ({ kind: 'result', protocol: PROTOCOL, key }),
        code: 'mobile_bridge_response_invalid'
      },
      {
        response: (key) => ({
          kind: 'failure',
          protocol: PROTOCOL,
          key,
          failure: { code: 'not-a-code' }
        }),
        code: 'mobile_bridge_response_invalid'
      },
      {
        // Structurally valid but over the inbound byte bound.
        response: (key) => ({
          kind: 'result',
          protocol: PROTOCOL,
          key,
          result: { blob: 'x'.repeat(280_000) }
        }),
        code: 'mobile_bridge_response_invalid'
      }
    ];
    for (const { response, code } of cases) {
      const carrier: MobileNativeBridgeCarrier = {
        request: async (envelope) => response(envelope.key)
      };
      const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
      await expect(failureOf(bridge.request('host.describe'))).resolves.toMatchObject({ code });
    }
    // The typed-answer rule, precisely: a structurally valid describe result
    // that is not a host description refuses with the operation-specific
    // explanation instead of being returned to the caller.
    const wrongShape: MobileNativeBridgeCarrier = {
      request: async (envelope) => ({
        kind: 'result',
        protocol: PROTOCOL,
        key: envelope.key,
        result: {}
      })
    };
    const wrongShapeBridge = createMobileNativeBridge({ carrier: wrongShape, newKey: keyFactory });
    await expect(failureOf(wrongShapeBridge.request('host.describe'))).resolves.toMatchObject({
      code: 'mobile_bridge_response_invalid',
      detail: 'the host.describe result is not a valid host description'
    });
    // Unserializable response body (cycle): typed refusal, not a raw exception.
    // The ENVELOPE is structurally valid (kind/protocol/key/result all
    // present and correct) so structural validation passes and the refusal
    // genuinely comes from serialization measurement of the cyclic result.
    const cyclicCarrier: MobileNativeBridgeCarrier = {
      request: async (envelope) => {
        const result: Record<string, unknown> = { nested: true };
        result['self'] = result;
        return { kind: 'result', protocol: PROTOCOL, key: envelope.key, result };
      }
    };
    const cyclicBridge = createMobileNativeBridge({ carrier: cyclicCarrier, newKey: keyFactory });
    await expect(failureOf(cyclicBridge.request('host.describe'))).resolves.toMatchObject({
      code: 'mobile_bridge_response_invalid',
      detail: 'the response envelope is not serializable JSON'
    });
    // A well-formed failure envelope crosses as-is: the host's typed verdict wins.
    const honest: MobileNativeBridgeCarrier = {
      request: async (envelope) => ({
        kind: 'failure',
        protocol: PROTOCOL,
        key: envelope.key,
        failure: { code: 'mobile_bridge_operation_failed', detail: 'native handler failed' }
      })
    };
    const failing = createMobileNativeBridge({ carrier: honest, newKey: keyFactory });
    await expect(failureOf(failing.request('host.describe'))).resolves.toMatchObject({
      code: 'mobile_bridge_operation_failed',
      detail: 'native handler failed'
    });
  });

  it('never leaks carrier error text through transport failures', async () => {
    const carrier: MobileNativeBridgeCarrier = {
      request: async () => {
        throw new Error('ETIMEDOUT connecting /Users/secret/keystore token=abc123');
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const failure = await failureOf(bridge.request('host.describe'));
    expect(failure.code).toBe('mobile_bridge_transport_failed');
    expect(failure.detail).toBe('the native carrier failed to answer the request');
    expect(failure.detail).not.toContain('/Users');
    expect(failure.detail).not.toContain('abc123');
  });

  it('admits only update actions and rejects page-supplied installer details before dispatch', async () => {
    const { carrier, bridge } = loopback();
    for (const action of ['status', 'check', 'download', 'install']) {
      expect(validateMobileNativeOperationPayload('app.update', { action })).toEqual({
        ok: true,
        value: { action }
      });
    }
    for (const payload of [
      null,
      {},
      { action: 'open' },
      { action: 'check', channel: 'beta' },
      { action: 'download', url: 'https://example.com/app.apk' },
      { action: 'install', path: '/other.apk' }
    ]) {
      await expect(failureOf(bridge.request('app.update', payload))).resolves.toMatchObject({
        code: 'mobile_bridge_malformed_envelope'
      });
    }
    expect(carrier.requests).toHaveLength(0);
  });

  it('enforces the strict per-operation payload schemas before anything is sent', async () => {
    const { carrier, bridge } = loopback();
    await expect(
      failureOf(bridge.request('host.describe', { sql: 'select 1' }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'host.describe takes no payload'
    });
    await expect(
      failureOf(bridge.stream('host.events', { sql: 'select 1' }, { onEvent: () => {} }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'host.events payload accepts at most a topic field'
    });
    await expect(
      failureOf(bridge.stream('host.events', { topic: '' }, { onEvent: () => {} }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'topic must be a string of 1 to 128 characters'
    });
    // Stream operations cannot ride request(); non-stream operations cannot ride stream().
    await expect(failureOf(bridge.request('host.events', null))).resolves.toMatchObject({
      code: 'mobile_bridge_operation_unavailable',
      detail: 'host.events is a stream operation; subscribe with stream()'
    });
    // Deliberate invalid fixture: `stream()` only accepts stream operations,
    // so 'host.describe' is cast through unknown purely to exercise the
    // RUNTIME refusal below — it makes no type-level claim.
    await expect(
      failureOf(
        bridge.stream('host.describe' as unknown as 'host.events', null, { onEvent: () => {} })
      )
    ).resolves.toMatchObject({
      code: 'mobile_bridge_operation_unavailable',
      detail: 'host.describe is not a stream operation'
    });
    expect(carrier.requests).toHaveLength(0);

    expect(validateMobileNativeOperationPayload('host.describe', null)).toEqual({
      ok: true,
      value: null
    });
    expect(validateMobileNativeOperationPayload('host.events', null).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('host.events', { topic: 'runs' }).ok).toBe(true);
    expect(
      validateMobileNativeOperationPayload('host.events', { topic: 'runs', extra: 1 }).ok
    ).toBe(false);
  });

  it('owner operations carry strict payloads (no passthrough)', () => {
    // owner.current takes NO payload, not even an empty object.
    expect(validateMobileNativeOperationPayload('owner.current', null)).toEqual({
      ok: true,
      value: null
    });
    expect(validateMobileNativeOperationPayload('owner.current', {}).ok).toBe(false);
    // owner.bootstrap: null, {} (the same call — no audit metadata), or a
    // bounded userAgent field only; the Kotlin mirror accepts {} identically.
    expect(validateMobileNativeOperationPayload('owner.bootstrap', null).ok).toBe(true);
    expect(
      validateMobileNativeOperationPayload('owner.bootstrap', { userAgent: 'app/1.0' }).ok
    ).toBe(true);
    expect(validateMobileNativeOperationPayload('owner.bootstrap', {})).toEqual({
      ok: true,
      value: null
    });
    expect(
      validateMobileNativeOperationPayload('owner.bootstrap', {
        userAgent: 'x'.repeat(257)
      }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('owner.bootstrap', {
        userAgent: 'app/1.0',
        token: 'acs_x'
      }).ok
    ).toBe(false);
  });

  it('refuses a mangled resume cursor and a bad key factory before the wire', async () => {
    const { carrier, bridge } = loopback();
    await expect(
      failureOf(bridge.stream('host.events', null, { afterCursor: '../escape', onEvent: () => {} }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'afterCursor must be a host-issued cursor string'
    });
    const brokenKey = createMobileNativeBridge({ carrier, newKey: () => 'not-a-key' });
    await expect(failureOf(brokenKey.describe())).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'the request key factory produced an invalid correlation key'
    });
    expect(carrier.requests).toHaveLength(0);
  });

  it('reports an abort before send without involving the host', async () => {
    const { carrier, bridge } = loopback();
    const controller = new AbortController();
    controller.abort();
    const failure = await failureOf(
      bridge.request('host.describe', null, { signal: controller.signal })
    );
    expect(failure.code).toBe('mobile_bridge_cancelled');
    expect(failure.detail).toBe('aborted before send');
    expect(carrier.requests).toHaveLength(0);
    expect(carrier.cancelled).toHaveLength(0);
  });

  it('catches an abort fired synchronously during request dispatch', async () => {
    const carrier = new SilentCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const controller = new AbortController();
    carrier.abortDuringDispatch = () => controller.abort();
    const failure = await failureOf(
      bridge.request('host.describe', null, { signal: controller.signal })
    );
    expect(failure.code).toBe('mobile_bridge_cancelled');
    expect(failure.detail).toContain('asked to cancel');
    expect(carrier.cancelled).toEqual([carrier.requests[0]?.key]);
  });

  it('notifies the host when a mid-flight request is aborted over a cancel channel', async () => {
    const carrier = new SilentCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const controller = new AbortController();
    const pending = bridge.request('host.describe', null, { signal: controller.signal });
    expect(carrier.requests).toHaveLength(1);
    controller.abort();
    const failure = await failureOf(pending);
    expect(failure.code).toBe('mobile_bridge_cancelled');
    expect(failure.detail).toContain('asked to cancel');
    expect(carrier.cancelled).toEqual([carrier.requests[0]?.key]);
  });

  it('settles typed even when the carrier cancel channel throws', async () => {
    const carrier: MobileNativeBridgeCarrier = {
      request: () => new Promise<unknown>(() => {}),
      cancel: () => {
        throw new Error('cancel channel exploded /Users/secret');
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const controller = new AbortController();
    const pending = bridge.request('host.describe', null, { signal: controller.signal });
    controller.abort();
    const failure = await failureOf(pending);
    expect(failure.code).toBe('mobile_bridge_cancelled');
    // The ask threw, so the host was NOT reliably notified — never claimed.
    expect(failure.detail).toContain('no cancel channel');
  });

  it('stays honest about a local-only abort when the carrier has no cancel channel', async () => {
    const carrier: MobileNativeBridgeCarrier = {
      request: () => new Promise<unknown>(() => {})
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const controller = new AbortController();
    const pending = bridge.request('host.describe', null, { signal: controller.signal });
    controller.abort();
    const failure = await failureOf(pending);
    expect(failure.code).toBe('mobile_bridge_cancelled');
    expect(failure.detail).toContain('no cancel channel');
  });

  it('fails typed when a carrier never answers within the deadline', async () => {
    const carrier = new SilentCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const failure = await failureOf(bridge.request('host.describe', null, { timeoutMs: 25 }));
    expect(failure.code).toBe('mobile_bridge_deadline_exceeded');
    expect(failure.detail).toContain('asked to cancel');
    expect(carrier.cancelled).toEqual([carrier.requests[0]?.key]);
  });

  it('refuses an invalid timeoutMs instead of arming a broken deadline', async () => {
    const { carrier, bridge } = loopback();
    for (const timeoutMs of [0, -5, 1.5]) {
      await expect(
        failureOf(bridge.request('host.describe', null, { timeoutMs }))
      ).resolves.toMatchObject({
        code: 'mobile_bridge_malformed_envelope',
        detail: 'timeoutMs must be a positive integer (or Infinity to disable the deadline)'
      });
    }
    expect(carrier.requests).toHaveLength(0);
  });
});

describe('native bridge stream semantics', () => {
  it('refuses streams on a carrier without an event channel', async () => {
    const carrier: MobileNativeBridgeCarrier = { request: async () => null };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    await expect(
      failureOf(bridge.stream('host.events', null, { onEvent: () => {} }))
    ).resolves.toMatchObject({ code: 'mobile_bridge_operation_unavailable' });
  });

  it('refuses an event channel that rejects the subscription or returns no unsubscribe', async () => {
    const throwing: MobileNativeBridgeCarrier = {
      request: async () => null,
      onEvent: () => {
        throw new Error('no slots left');
      }
    };
    const throwingBridge = createMobileNativeBridge({ carrier: throwing, newKey: keyFactory });
    await expect(
      failureOf(throwingBridge.stream('host.events', null, { onEvent: () => {} }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_transport_failed',
      detail: 'the event channel rejected the subscription'
    });
    const handleless: MobileNativeBridgeCarrier = {
      request: async () => null,
      onEvent: () => 'not-a-function' as unknown as () => void
    };
    const handlelessBridge = createMobileNativeBridge({ carrier: handleless, newKey: keyFactory });
    await expect(
      failureOf(handlelessBridge.stream('host.events', null, { onEvent: () => {} }))
    ).resolves.toMatchObject({
      code: 'mobile_bridge_transport_failed',
      detail: 'the event channel returned no unsubscribe function'
    });
  });

  it('buffers a synchronous done at registration until acceptance arrives', async () => {
    const delivered: unknown[] = [];
    // Sound deferred holder: a property read keeps its declared union type at
    // the call site (a bare `let` assigned inside the executor closure is
    // control-flow-narrowed to null and cannot be invoked soundly).
    const acceptance: { resolve: (() => void) | null } = { resolve: null };
    let unsubscribed = false;
    const carrier: MobileNativeBridgeCarrier = {
      request: (envelope) =>
        new Promise<unknown>((resolve) => {
          acceptance.resolve = () =>
            resolve({
              kind: 'result',
              protocol: PROTOCOL,
              key: envelope.key,
              result: { channel: CHANNEL }
            });
        }),
      onEvent: (listener) => {
        // A full done event fired synchronously BEFORE registration returns.
        listener({
          kind: 'event',
          key: KEY,
          channel: CHANNEL,
          cursor: 'c1',
          done: true,
          event: null
        });
        return () => {
          unsubscribed = true;
        };
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: () => KEY });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    let settledEarly = false;
    void pending.then(
      () => {
        settledEarly = true;
      },
      () => {
        settledEarly = true;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The buffered done settled nothing and delivered nothing: acceptance has
    // not answered yet, so success is not exposed.
    expect(settledEarly).toBe(false);
    expect(delivered).toEqual([]);
    acceptance.resolve?.();
    await expect(pending).resolves.toEqual({ lastCursor: 'c1' });
    expect(delivered).toEqual([]); // done settles the stream, the consumer sees it only via lastCursor
    expect(unsubscribed).toBe(true);
  });

  it('delivers nothing when an emitted event precedes a foreign-protocol response', async () => {
    const delivered: unknown[] = [];
    let emitNow: ((event: MobileNativeEventEnvelope) => void) | null = null;
    const carrier: MobileNativeBridgeCarrier = {
      request: (envelope) => {
        // The carrier delivers an event DURING the request turn, then answers
        // with an incompatible protocol major.
        emitNow?.({
          kind: 'event',
          key: envelope.key,
          channel: CHANNEL,
          cursor: 'c1',
          done: false,
          event: { n: 1 }
        });
        return Promise.resolve({
          kind: 'result',
          protocol: { major: 2, minor: 0 },
          key: envelope.key,
          result: { channel: CHANNEL }
        });
      },
      onEvent: (listener) => {
        emitNow = listener;
        return () => {};
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_protocol_incompatible'
    });
    expect(delivered).toEqual([]);
  });

  it('discards early events when the stream request is refused', async () => {
    const delivered: unknown[] = [];
    let emitNow: ((event: MobileNativeEventEnvelope) => void) | null = null;
    const carrier: MobileNativeBridgeCarrier = {
      request: (envelope) => {
        emitNow?.({
          kind: 'event',
          key: envelope.key,
          channel: CHANNEL,
          cursor: 'c1',
          done: false,
          event: { n: 1 }
        });
        return Promise.resolve({
          kind: 'failure',
          protocol: PROTOCOL,
          key: envelope.key,
          failure: { code: 'mobile_bridge_cursor_invalid', detail: 'cursor expired' }
        });
      },
      onEvent: (listener) => {
        emitNow = listener;
        return () => {};
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_cursor_invalid',
      detail: 'cursor expired'
    });
    expect(delivered).toEqual([]);
  });

  it('rejects typed when the acceptance carries no channel generation', async () => {
    const delivered: unknown[] = [];
    let emitNow: ((event: MobileNativeEventEnvelope) => void) | null = null;
    const carrier: MobileNativeBridgeCarrier = {
      request: (envelope) => {
        emitNow?.({
          kind: 'event',
          key: envelope.key,
          channel: CHANNEL,
          cursor: 'c1',
          done: false,
          event: { n: 1 }
        });
        return Promise.resolve({
          kind: 'result',
          protocol: PROTOCOL,
          key: envelope.key,
          result: { subscription: true } // no channel: not a valid acceptance
        });
      },
      onEvent: (listener) => {
        emitNow = listener;
        return () => {};
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_response_invalid',
      detail: 'the stream acceptance carries no valid channel generation'
    });
    expect(delivered).toEqual([]);
  });

  it('fails typed and cancels the request when the pre-acceptance buffer overflows', async () => {
    const delivered: unknown[] = [];
    const cancelled: string[] = [];
    let unsubscribed = false;
    const carrier: MobileNativeBridgeCarrier = {
      request: () => new Promise<unknown>(() => {}), // never answers
      cancel: (requestKey) => {
        cancelled.push(requestKey);
      },
      onEvent: (listener) => {
        const total = MOBILE_NATIVE_BRIDGE_MAX_EARLY_EVENTS + 1;
        for (let index = 0; index < total; index += 1) {
          listener({
            kind: 'event',
            key: KEY,
            channel: CHANNEL,
            cursor: `k-${index}`,
            done: false,
            event: { index }
          });
        }
        return () => {
          unsubscribed = true;
        };
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: () => KEY });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_transport_failed',
      detail: 'the event channel delivered more events before acceptance than the bridge buffers'
    });
    expect(delivered).toEqual([]);
    expect(cancelled).toEqual([KEY]);
    expect(unsubscribed).toBe(true);
  });

  it('rejects promptly when a single pre-acceptance event exceeds the envelope bound', async () => {
    const delivered: unknown[] = [];
    const cancelled: string[] = [];
    let unsubscribed = false;
    const carrier: MobileNativeBridgeCarrier = {
      request: () => new Promise<unknown>(() => {}), // never answers
      cancel: (requestKey) => {
        cancelled.push(requestKey);
      },
      onEvent: (listener) => {
        listener({
          kind: 'event',
          key: KEY,
          channel: CHANNEL,
          cursor: 'c1',
          done: false,
          event: { blob: 'x'.repeat(280_000) }
        });
        return () => {
          unsubscribed = true;
        };
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: () => KEY });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    // Prompt: the rejection does not wait for the (never-arriving) acceptance
    // or the idle deadline.
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_envelope_too_large',
      detail: 'an event exceeded the envelope bound'
    });
    expect(delivered).toEqual([]);
    expect(cancelled).toEqual([KEY]);
    expect(unsubscribed).toBe(true);
  });

  it('bounds the pre-acceptance buffer by aggregate bytes, not only by count', async () => {
    const delivered: unknown[] = [];
    const cancelled: string[] = [];
    const carrier: MobileNativeBridgeCarrier = {
      request: () => new Promise<unknown>(() => {}), // never answers
      cancel: (requestKey) => {
        cancelled.push(requestKey);
      },
      onEvent: (listener) => {
        // Two events, each under the per-envelope bound, together over the
        // aggregate bound: the second must breach it.
        listener({
          kind: 'event',
          key: KEY,
          channel: CHANNEL,
          cursor: 'c1',
          done: false,
          event: { blob: 'y'.repeat(200_000) }
        });
        listener({
          kind: 'event',
          key: KEY,
          channel: CHANNEL,
          cursor: 'c2',
          done: false,
          event: { blob: 'y'.repeat(200_000) }
        });
        return () => {};
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: () => KEY });
    const pending = bridge.stream('host.events', null, {
      onEvent: (event) => delivered.push(event)
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_transport_failed',
      detail: 'the event channel delivered more events before acceptance than the bridge buffers'
    });
    expect(delivered).toEqual([]);
    expect(cancelled).toEqual([KEY]);
  });

  it('runs a real host stream handler end to end with the trusted channel context', async () => {
    let seenContext: MobileNativeStreamContext | undefined;
    const carrier = new LoopbackCarrier((envelope) => {
      if (dispatcher === null) throw new Error('host not assembled');
      return dispatcher.handle(envelope);
    });
    const dispatcher = createMobileNativeBridgeHost({
      capabilities: {},
      platformLabel: 'android-test',
      operations: {
        'host.events': async (request, context) => {
          if (context === undefined) throw new Error('stream context missing');
          seenContext = context;
          // A real handler emitting an event SYNCHRONOUSLY, before its own
          // acceptance resolves, bound to the dispatcher-minted generation it
          // received in its context — not a handcrafted envelope.
          carrier.emit({
            kind: 'event',
            key: request.key,
            channel: context.channel,
            cursor: 'c1',
            done: false,
            event: { hello: 1 }
          });
          return { subscribed: true };
        }
      }
    });
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const pending = bridge.stream(
      'host.events',
      { topic: 'runs' },
      { onEvent: (event) => events.push(event) }
    );
    // Acceptance runs on a microtask; the early event flushes only after it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([{ hello: 1 }]);
    expect(seenContext?.protocol).toEqual(PROTOCOL);
    expect(seenContext?.channel).toMatch(/^nbc-[0-9a-f]{8,64}$/u);
    const channel = seenContext?.channel;
    const requestKey = carrier.requests[0]?.key;
    if (channel === undefined || requestKey === undefined) {
      throw new Error('acceptance context missing');
    }
    // Completion on the same generation settles the stream.
    carrier.emit({
      kind: 'event',
      key: requestKey,
      channel,
      cursor: 'c2',
      done: true,
      event: null
    });
    await expect(pending).resolves.toEqual({ lastCursor: 'c2' });
    expect(events).toEqual([{ hello: 1 }]);
  });

  it('delivers each cursor once, deduplicates replays, and settles on done', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const pending = bridge.stream(
      'host.events',
      { topic: 'runs' },
      { onEvent: (event) => events.push(event) }
    );
    expect(carrier.requests).toHaveLength(1);
    expect(carrier.afterCursorSeen).toBeNull();
    carrier.accept();
    // Emitted synchronously before the acceptance microtask runs: buffered,
    // then flushed through the live path in order.
    carrier.emit({ cursor: 'c1', done: false, event: { n: 1 } });
    carrier.emit({ cursor: 'c1', done: false, event: { n: 1, replay: true } });
    carrier.emit({ cursor: 'c2', done: true, event: { n: 2 } });
    await expect(pending).resolves.toEqual({ lastCursor: 'c2' });
    expect(events).toEqual([{ n: 1 }]);
    expect(carrier.unsubscribeCalls()).toBe(1);
    // After done the subscription is gone: a late event is never delivered.
    carrier.emit({ cursor: 'c3', done: false, event: { n: 3 } });
    expect(events).toEqual([{ n: 1 }]);
  });

  it('settles cleanly when the unsubscribe callback throws', async () => {
    const listeners = new Set<(event: MobileNativeEventEnvelope) => void>();
    let requestKey = KEY;
    const carrier: MobileNativeBridgeCarrier = {
      request: async (envelope) => {
        requestKey = envelope.key;
        return {
          kind: 'result',
          protocol: PROTOCOL,
          key: envelope.key,
          result: { channel: CHANNEL }
        };
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          throw new Error('unsubscribe exploded');
        };
      }
    };
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, { onEvent: () => {} });
    const [listener] = [...listeners];
    // Buffered pre-acceptance (the acceptance microtask has not run yet);
    // flushed to done after it.
    listener?.({
      kind: 'event',
      key: requestKey,
      channel: CHANNEL,
      cursor: 'c1',
      done: true,
      event: null
    });
    await expect(pending).resolves.toEqual({ lastCursor: 'c1' });
  });

  it('treats a throwing consumer callback as a terminal typed failure', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, {
      onEvent: () => {
        throw new Error('consumer exploded /Users/secret');
      }
    });
    carrier.accept();
    carrier.emit({ cursor: 'c1', done: false, event: { n: 1 } });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_operation_failed',
      detail: 'the stream consumer callback threw'
    });
    expect(carrier.unsubscribeCalls()).toBe(1);
  });

  it('passes afterCursor through and drops a re-delivered boundary cursor on resume', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const pending = bridge.stream('host.events', null, {
      afterCursor: 'c2',
      onEvent: (event) => events.push(event)
    });
    expect(carrier.afterCursorSeen).toBe('c2');
    carrier.accept();
    carrier.emit({ cursor: 'c2', done: false, event: { n: 2, replay: true } });
    expect(events).toEqual([]);
    carrier.emit({ cursor: 'c3', done: false, event: { n: 3 } });
    carrier.emit({ cursor: 'c4', done: true, event: null });
    await expect(pending).resolves.toEqual({ lastCursor: 'c4' });
    expect(events).toEqual([{ n: 3 }]);
  });

  it('drops foreign-key and stale-generation events, terminates on malformed events claiming this stream', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const pending = bridge.stream('host.events', null, { onEvent: (event) => events.push(event) });
    carrier.accept();
    // Foreign key: another stream on the same channel — dropped, not terminal.
    carrier.emit({ key: FOREIGN_KEY, cursor: 'c1', done: true, event: { forged: true } });
    // Unreadable key: channel noise — dropped, not terminal.
    carrier.emit({ key: 'garbage', cursor: 'c1', done: true, event: null });
    // Stale channel generation: an old-instance event cannot ride our key.
    carrier.emit({ channel: FOREIGN_CHANNEL, cursor: 'c9', done: true, event: { stale: true } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([]);
    // Malformed but claiming THIS stream and generation: terminal typed
    // failure, never a hang.
    carrier.emitRaw({
      kind: 'event',
      key: carrier.requests[0]?.key ?? KEY,
      channel: CHANNEL,
      cursor: 'c1',
      done: 'yes',
      event: null
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'a malformed event arrived for this stream'
    });
    expect(events).toEqual([]);
  });

  it('treats an event without a channel claiming this stream as malformed', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, { onEvent: () => {} });
    carrier.accept();
    await new Promise((resolve) => setTimeout(resolve, 0));
    carrier.emitRaw({
      kind: 'event',
      key: carrier.requests[0]?.key ?? KEY,
      cursor: 'c1',
      done: true,
      event: null
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_malformed_envelope',
      detail: 'a malformed event arrived for this stream'
    });
  });

  it('terminates typed on an event exceeding the envelope bound', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, { onEvent: () => {} });
    carrier.accept();
    carrier.emit({
      cursor: 'c1',
      done: false,
      event: { blob: 'x'.repeat(280_000) }
    });
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_envelope_too_large',
      detail: 'an event exceeded the envelope bound'
    });
  });

  it('bounds replay dedup: recent cursors deduplicate, evicted ones may re-deliver', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const pending = bridge.stream('host.events', null, { onEvent: (event) => events.push(event) });
    carrier.accept();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const total = MOBILE_NATIVE_BRIDGE_MAX_REMEMBERED_CURSORS + 50;
    for (let index = 0; index < total; index += 1) {
      carrier.emit({ cursor: `k-${index}`, done: false, event: { index } });
    }
    expect(events).toHaveLength(total);
    // A cursor still inside the dedup window replays silently.
    carrier.emit({ cursor: `k-${total - 1}`, done: false, event: { index: total - 1 } });
    expect(events).toHaveLength(total);
    // A cursor evicted from the bounded window is re-delivered: at-least-once
    // beyond the window, consumers stay idempotent.
    carrier.emit({ cursor: 'k-0', done: false, event: { index: 0, replay: true } });
    expect(events).toHaveLength(total + 1);
    carrier.emit({ cursor: 'k-end', done: true, event: null });
    await expect(pending).resolves.toEqual({ lastCursor: 'k-end' });
  });

  it('aborts a stream, notifies the host, and delivers nothing buffered', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const events: unknown[] = [];
    const controller = new AbortController();
    const pending = bridge.stream('host.events', null, {
      signal: controller.signal,
      onEvent: (event) => events.push(event)
    });
    carrier.accept();
    // Emitted pre-acceptance (the acceptance microtask has not run yet) and
    // aborted in the same tick: the buffered event is discarded, not leaked.
    carrier.emit({ cursor: 'c1', done: false, event: { n: 1 } });
    controller.abort();
    const failure = await failureOf(pending);
    expect(failure.code).toBe('mobile_bridge_cancelled');
    expect(failure.detail).toContain('asked to cancel');
    expect(carrier.cancelled).toEqual([carrier.requests[0]?.key]);
    expect(events).toEqual([]);
    carrier.emit({ cursor: 'c2', done: true, event: { n: 2 } });
    expect(events).toEqual([]);
  });

  it('fails a stream typed when delivery goes idle past the deadline', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, { timeoutMs: 25, onEvent: () => {} });
    carrier.accept();
    carrier.emit({ cursor: 'c1', done: false, event: { n: 1 } });
    // Then silence: the idle window must close the subscription typed.
    const failure = await failureOf(pending);
    expect(failure.code).toBe('mobile_bridge_deadline_exceeded');
    expect(carrier.unsubscribeCalls()).toBe(1);
    expect(carrier.cancelled).toEqual([carrier.requests[0]?.key]);
  });

  it('settles with the host failure envelope when a stream request is refused', async () => {
    const carrier = new ScriptedStreamCarrier();
    const bridge = createMobileNativeBridge({ carrier, newKey: keyFactory });
    const pending = bridge.stream('host.events', null, { onEvent: () => {} });
    carrier.fail('mobile_bridge_cursor_invalid', 'cursor expired');
    await expect(failureOf(pending)).resolves.toMatchObject({
      code: 'mobile_bridge_cursor_invalid',
      detail: 'cursor expired'
    });
  });

  it('answers operation_unavailable for a vocabulary operation with no native handler', async () => {
    const { bridge } = loopback(); // host registers nothing for host.events yet
    await expect(
      failureOf(bridge.stream('host.events', null, { onEvent: () => {} }))
    ).resolves.toMatchObject({ code: 'mobile_bridge_operation_unavailable' });
    await expect(failureOf(bridge.request('host.events', null))).resolves.toMatchObject({
      code: 'mobile_bridge_operation_unavailable'
    });
  });
});

describe('native bridge trusted host seam', () => {
  it('refuses assembly-time lies: invented capabilities and handshake hijacks', () => {
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({ capabilities: 'yes' as unknown as Record<string, unknown> })
      )
    ).toBe('mobile_native_host_capability_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: { quantum_bridge: true } as unknown as Record<string, boolean>
        })
      )
    ).toBe('mobile_native_host_capability_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: { secure_context: true } as unknown as Record<string, boolean>
        })
      )
    ).toBe('mobile_native_host_capability_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: { local_sqlite: 'truthy' as unknown as boolean }
        })
      )
    ).toBe('mobile_native_host_capability_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: {},
          operations: { 'host.describe': async () => null }
        })
      )
    ).toBe('mobile_native_host_handler_conflicting');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: {},
          operations: {
            'shell.exec': async () => null
          } as unknown as Partial<Record<MobileNativeOperation, MobileNativeHostHandler>>
        })
      )
    ).toBe('mobile_native_host_operation_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: {},
          operations: { 'host.events': 'not-a-handler' as unknown as () => Promise<unknown> }
        })
      )
    ).toBe('mobile_native_host_operation_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({ capabilities: {}, protocol: { major: 0, minor: 0 } })
      )
    ).toBe('mobile_native_host_protocol_invalid');
    expect(
      hostErrorCode(() =>
        createMobileNativeBridgeHost({
          capabilities: {},
          newChannel: 'not-a-function' as unknown as () => string
        })
      )
    ).toBe('mobile_native_host_options_invalid');
  });

  it('refuses malformed, oversized, unserializable and schema-violating requests before handlers run', async () => {
    const host = fullHost();
    const malformed = await host.handle('nonsense');
    expect(malformed).toMatchObject({
      kind: 'failure',
      key: null,
      failure: { code: 'mobile_bridge_malformed_envelope' }
    });
    const badKey = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: 'not-a-key',
      operation: 'host.events',
      payload: null
    });
    expect(badKey).toMatchObject({
      kind: 'failure',
      key: null,
      failure: { code: 'mobile_bridge_malformed_envelope' }
    });
    const oversized = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: { topic: 'runs' },
      afterCursor: 'c'.repeat(280_000)
    });
    expect(oversized).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: { code: 'mobile_bridge_envelope_too_large' }
    });
    const cyclic: Record<string, unknown> = {
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.describe',
      payload: null
    };
    cyclic['self'] = cyclic;
    const unserializable = await host.handle(cyclic);
    expect(unserializable).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_malformed_envelope',
        detail: 'request envelope is not serializable JSON'
      }
    });
    for (const operation of [
      'shell.exec',
      'agenda.snapshot',
      'contact.list',
      'todo.list',
      'account.todos'
    ]) {
      const unknown = await host.handle({
        kind: 'request',
        protocol: PROTOCOL,
        key: KEY,
        operation,
        payload: null
      });
      expect(unknown, operation).toMatchObject({
        kind: 'failure',
        key: KEY,
        failure: { code: 'mobile_bridge_unknown_operation' }
      });
    }
    const incompatible = await host.handle({
      kind: 'request',
      protocol: { major: 2, minor: 0 },
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(incompatible).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: { code: 'mobile_bridge_protocol_incompatible' }
    });
    const schema = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.describe',
      payload: { sql: 'select 1' }
    });
    expect(schema).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_malformed_envelope',
        detail: 'host.describe takes no payload'
      }
    });
    const cursorOnDescribe = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.describe',
      payload: null,
      afterCursor: 'c1'
    });
    expect(cursorOnDescribe).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_malformed_envelope',
        detail: 'host.describe does not accept afterCursor'
      }
    });
  });

  it('answers describe, runs registered handlers, and never quotes handler errors', async () => {
    const host = createMobileNativeBridgeHost({
      capabilities: { local_sqlite: false },
      platformLabel: 'android-test',
      operations: {
        'host.events': async (request) => ({ resumed: request.afterCursor ?? null })
      }
    });
    const describe = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.describe',
      payload: null
    });
    expect(describe).toMatchObject({
      kind: 'result',
      key: KEY,
      result: {
        protocol: PROTOCOL,
        capabilities: { local_sqlite: false },
        platformLabel: 'android-test'
      }
    });
    const resumed = await host.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null,
      afterCursor: 'c9'
    });
    expect(resumed).toMatchObject({ kind: 'result', key: KEY, result: { resumed: 'c9' } });
    const resumedResult = (resumed as MobileNativeResultEnvelope).result as Record<string, unknown>;
    // The dispatcher minted the channel generation, not the handler.
    expect(resumedResult['channel']).toMatch(/^nbc-[0-9a-f]{8,64}$/u);

    const throwing = createMobileNativeBridgeHost({
      capabilities: {},
      operations: {
        'host.events': async () => {
          throw new Error('sqlite locked /Users/example/secret keystore-token-xyz');
        }
      }
    });
    const failed = await throwing.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(failed).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: { code: 'mobile_bridge_operation_failed' }
    });
    const failure = (failed as MobileNativeFailureEnvelope).failure;
    expect(failure.detail).toBe('the native handler for host.events failed');
    expect(failure.detail).not.toContain('/Users');
    expect(failure.detail).not.toContain('token');

    const chatty = createMobileNativeBridgeHost({
      capabilities: {},
      operations: {
        'host.events': async () => ({ blob: 'z'.repeat(280_000) })
      }
    });
    const tooBig = await chatty.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(tooBig).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: { code: 'mobile_bridge_operation_failed' }
    });
    expect((tooBig as MobileNativeFailureEnvelope).failure.detail).toContain('envelope bound');

    const cyclicResult = createMobileNativeBridgeHost({
      capabilities: {},
      operations: {
        'host.events': async () => {
          const value: Record<string, unknown> = { nested: true };
          value['self'] = value;
          return value;
        }
      }
    });
    const unserializable = await cyclicResult.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(unserializable).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_operation_failed',
        detail: 'the native handler result for host.events is not serializable JSON'
      }
    });
  });

  it('alone mints acceptance channels: deterministic factory, no handler forgery, valid shape', async () => {
    const fixedChannel = `nbc-${'ef'.repeat(16)}`;
    const deterministic = createMobileNativeBridgeHost({
      capabilities: {},
      operations: { 'host.events': async () => ({ resumed: null }) },
      newChannel: () => fixedChannel
    });
    const accepted = await deterministic.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(accepted).toMatchObject({
      kind: 'result',
      key: KEY,
      result: { channel: fixedChannel, resumed: null }
    });

    const forging = createMobileNativeBridgeHost({
      capabilities: {},
      operations: {
        'host.events': async () => ({ channel: `nbc-${'01'.repeat(16)}` })
      }
    });
    const forged = await forging.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(forged).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_operation_failed',
        detail: 'the native handler for host.events must not mint its own channel'
      }
    });

    const scalar = createMobileNativeBridgeHost({
      capabilities: {},
      operations: { 'host.events': async () => 'nope' }
    });
    const scalared = await scalar.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(scalared).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_operation_failed',
        detail: 'the native handler result for host.events must be null or an object'
      }
    });

    const brokenFactory = createMobileNativeBridgeHost({
      capabilities: {},
      operations: { 'host.events': async () => null },
      newChannel: () => 'not-a-channel'
    });
    const broken = await brokenFactory.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    expect(broken).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_operation_failed',
        detail: 'the host channel factory produced an invalid channel generation'
      }
    });
  });

  it('answers a typed failure envelope, never rejects, when the channel factory throws', async () => {
    let handlerRan = false;
    const hostile = createMobileNativeBridgeHost({
      capabilities: {},
      // The supervisor's reproduction: a factory that throws.
      newChannel: () => {
        throw new Error('synthetic factory failure /Users/secret token=abc');
      },
      operations: {
        'host.events': async () => {
          handlerRan = true;
          return null;
        }
      }
    });
    const answer = await hostile.handle({
      kind: 'request',
      protocol: PROTOCOL,
      key: KEY,
      operation: 'host.events',
      payload: null
    });
    // handle() resolves with a typed failure: no rejection, no handler
    // execution, and a fixed redacted detail — no raw message or cause.
    expect(handlerRan).toBe(false);
    expect(answer).toMatchObject({
      kind: 'failure',
      key: KEY,
      failure: {
        code: 'mobile_bridge_operation_failed',
        detail: 'the host channel factory failed to mint a channel generation'
      }
    });
    const failure = (answer as MobileNativeFailureEnvelope).failure;
    expect(failure.detail).not.toContain('synthetic');
    expect(failure.detail).not.toContain('/Users');
    expect(failure.detail).not.toContain('abc');
  });
});

describe('native bridge environment mapping', () => {
  const description = (capabilities: Record<string, boolean>) => ({
    protocol: PROTOCOL,
    capabilities
  });

  it('maps a validated description into a native MobileEnvironment', () => {
    const partial = mobileEnvironmentFromNativeDescription(
      description({ local_sqlite: true, private_files: true }),
      { secureContext: true, online: true }
    );
    expect(partial).toEqual({
      secureContext: true,
      online: true,
      shell: 'native',
      localBackend: false,
      native: { local_sqlite: true, private_files: true }
    });
    const keychain = mobileEnvironmentFromNativeDescription(
      description({ os_secure_storage: true }),
      { secureContext: false }
    );
    expect(keychain.keychainAvailable).toBe(true);
    expect(keychain.online).toBe(false);
  });

  it('refuses descriptions that never validated, including claimed secure_context', () => {
    expect(() => mobileEnvironmentFromNativeDescription(null, { secureContext: true })).toThrow(
      MobileNativeBridgeError
    );
    expect(() =>
      mobileEnvironmentFromNativeDescription(description({ secure_context: true }), {
        secureContext: true
      })
    ).toThrow(MobileNativeBridgeError);
    expect(() =>
      mobileEnvironmentFromNativeDescription(
        { protocol: { major: 2, minor: 0 }, capabilities: {} },
        { secureContext: true }
      )
    ).toThrow(/protocol/);
  });

  it('feeds tier admission honestly: only the full requirement set unlocks M1/M2', async () => {
    const partial = mobileEnvironmentFromNativeDescription(
      description({ verified_mobile_runtime: true, local_sqlite: true }),
      { secureContext: true, online: true }
    );
    const refused = resolveMobileTier(partial, 'M1');
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.missing).toEqual([
        'private_files',
        'os_secure_storage',
        'offline_pending_queue'
      ]);
    }

    // End to end: a full native report survives describe() and unlocks M1.
    const { bridge } = loopback();
    const handshake = await bridge.describe();
    const environment = mobileEnvironmentFromNativeDescription(handshake.description, {
      secureContext: true,
      online: true
    });
    expect(resolveMobileTier(environment, 'M1').ok).toBe(true);
    expect(resolveMobileTier(environment, 'M2').ok).toBe(true);
  });
});

describe('v1.2 durable conversation operations carry strict payloads', () => {
  it('no-payload operations refuse even an empty object', () => {
    for (const operation of ['model.settings.get', 'agent.catalog'] as const) {
      expect(validateMobileNativeOperationPayload(operation, null).ok).toBe(true);
      expect(validateMobileNativeOperationPayload(operation, {}).ok).toBe(false);
    }
  });

  it('accepts bounded session list pagination and an optional running filter', () => {
    // v1.5 widened session.list from the v1.2 no-payload shape so the shared
    // listSessions client can follow nextCursor through the wire; both fields
    // stay optional (an absent field is the first page, exactly like null).
    expect(validateMobileNativeOperationPayload('session.list', null).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('session.list', {}).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('session.list', { cursor: 'next-page' }).ok).toBe(
      true
    );
    expect(validateMobileNativeOperationPayload('session.list', { limit: 25 }).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('session.list', { runningOnly: true }).ok).toBe(
      true
    );
    expect(validateMobileNativeOperationPayload('session.list', { runningOnly: 'true' }).ok).toBe(
      false
    );
    expect(
      validateMobileNativeOperationPayload('session.list', { cursor: 'next-page', limit: 25 }).ok
    ).toBe(true);
    // The lane stays frozen: unknown keys, an empty cursor and an out-of-range
    // or non-integer limit are malformed, not best-effort accepted.
    expect(validateMobileNativeOperationPayload('session.list', { extra: 1 }).ok).toBe(false);
    expect(validateMobileNativeOperationPayload('session.list', { cursor: '' }).ok).toBe(false);
    expect(validateMobileNativeOperationPayload('session.list', { limit: 0 }).ok).toBe(false);
    expect(validateMobileNativeOperationPayload('session.list', { limit: 101 }).ok).toBe(false);
    expect(validateMobileNativeOperationPayload('session.list', { limit: 1.5 }).ok).toBe(false);
  });

  it('admits the shared task, approval, reasoning and speed choices without introducing new authority fields', () => {
    const submit = { submissionToken: 'draft-token-0123456789', kind: 'advance', text: 'mode' };
    for (const taskMode of ['ask', 'plan', 'execute']) {
      const executionOptions = {
        taskMode,
        approvalMode: 'always_ask',
        thinkingEffort: 'standard',
        speedPreference: 'fast',
        modelParameters: { 'reasoning.effort': 'medium', 'execution.speed': 'fast' }
      };
      expect(
        validateMobileNativeOperationPayload('session.input.submit', {
          ...submit,
          executionOptions
        })
      ).toMatchObject({ ok: true, value: { executionOptions } });
      for (const extra of [
        { approvalMode: 'allow_all' },
        { thinkingEffort: 'unknown' },
        { speedPreference: 'turbo' },
        { ownerId: 'forged' }
      ]) {
        expect(
          validateMobileNativeOperationPayload('session.input.submit', {
            ...submit,
            executionOptions: { ...executionOptions, ...extra }
          }).ok
        ).toBe(false);
      }
    }
  });

  it('accepts a reply identity and valid feedback without caller-supplied ownership', () => {
    const target = { sessionId: '0199f0b6-0000-7000-8000-0000000000aa', itemId: 'run:reply' };
    const input = { rating: 'down', reasons: ['速度慢或效率低'], details: '' };
    const check = validateMobileNativeOperationPayload;
    expect(check('session.feedback.get', target).ok).toBe(true);
    expect(check('session.feedback.save', { ...target, input }).ok).toBe(true);
    expect(check('session.feedback.get', { ...target, userId: target.sessionId }).ok).toBe(false);
    for (const extra of [{ userId: 'forged' }, { rating: 'up' }, { reasons: [] }]) {
      expect(check('session.feedback.save', { ...target, input: { ...input, ...extra } }).ok).toBe(
        false
      );
    }
  });

  it('limits goals and checkpoint recovery to their server identities and revision fences', () => {
    const sessionId = '0199f0b6-0000-7000-8000-0000000000aa';
    const goalId = '0199f0b6-0000-7000-8000-0000000000bb';
    const check = validateMobileNativeOperationPayload;
    expect(check('session.commands', null).ok).toBe(true);
    expect(check('session.commands', { userId: goalId }).ok).toBe(false);
    expect(check('session.goals.list', { sessionId }).ok).toBe(true);
    expect(check('session.goals.list', { sessionId, actor: goalId }).ok).toBe(false);
    const create = {
      sessionId,
      creationToken: 'server-issued-token',
      draftId: goalId,
      objective: '完成验证'
    };
    expect(check('session.goals.create', create).ok).toBe(true);
    for (const extra of [
      { authorization: {} },
      { goalId },
      { objective: ' ' },
      { creationToken: '' },
      { quota: { maxTokens: 1, maxWakes: 1 } }
    ])
      expect(check('session.goals.create', { ...create, ...extra }).ok).toBe(false);
    const control = { sessionId, goalId, status: 'active', expectedRevision: 0 };
    expect(check('session.goals.control', control).ok).toBe(true);
    for (const extra of [
      { goalId: 'local' },
      { status: 'running' },
      { expectedRevision: -1 },
      { expectedRevision: 0.5 },
      { authorityCeiling: {} }
    ])
      expect(check('session.goals.control', { ...control, ...extra }).ok).toBe(false);
    const recover = {
      sessionId,
      inputSeq: 1,
      expectedRevision: 0,
      expectedControlRevision: 2,
      expectedPolicyRevision: 3,
      expectedEventHead: 4
    };
    expect(check('session.recover', recover).ok).toBe(true);
    for (const key of Object.keys(recover))
      expect(
        check(
          'session.recover',
          Object.fromEntries(Object.entries(recover).filter(([field]) => field !== key))
        ).ok
      ).toBe(false);
    for (const extra of [
      { sessionId: 'local' },
      { inputSeq: 0 },
      { expectedRevision: -1 },
      { expectedEventHead: 1.5 },
      { userId: goalId }
    ])
      expect(check('session.recover', { ...recover, ...extra }).ok).toBe(false);
  });

  it('preserves installed agent, run retry and discussion references on mobile submissions', () => {
    const sessionId = '0199f0b6-0000-7000-8000-0000000000aa';
    const submit = { submissionToken: 'draft-token-0123456789', kind: 'advance', text: 'hello' };
    for (const fields of [
      {
        agentId: 'meeting-notes',
        agentInstallationId: '0199f0b6-0000-7000-8000-0000000000bb',
        agentInstallationRevisionId: '0199f0b6-0000-7000-8000-0000000000cc'
      },
      { sessionId, retryRunId: 'run-1' },
      {
        sessionId,
        kind: 'context',
        discussionPolicyRevision: 2,
        discussionReference: { kind: 'reply', inputId: '0199f0b6-0000-7000-8000-0000000000dd' }
      }
    ]) {
      const payload = { ...submit, ...fields };
      expect(validateMobileNativeOperationPayload('session.input.submit', payload)).toEqual({
        ok: true,
        value: payload
      });
    }
  });

  it('session.input.submit validates through the ONE canonical submission schema', () => {
    // Top-level allowlist + canonical parse — no hand-mirrored nested
    // duplicate on this path. A plain advance body crosses.
    expect(
      validateMobileNativeOperationPayload('session.input.submit', {
        submissionToken: 'draft-token-0123456789',
        kind: 'advance',
        text: 'hello'
      }).ok
    ).toBe(true);
    const metered = {
      submissionToken: 'draft-token-0123456789',
      kind: 'advance',
      text: 'hello',
      budget: { maxModelTokens: 100 }
    };
    expect(sessionSubmissionRequestSchema.safeParse(metered).success).toBe(true);
    expect(validateMobileNativeOperationPayload('session.input.submit', metered).ok).toBe(false);
    // Unknown top-level keys are refused at the frozen allowlist.
    expect(
      validateMobileNativeOperationPayload('session.input.submit', {
        submissionToken: 'draft-token-0123456789',
        kind: 'advance',
        text: 'hello',
        extra: 1
      }).ok
    ).toBe(false);
    // The shared composer sends kind explicitly; its absence is the canonical
    // schema's own refusal (this bridge never defaults it).
    expect(
      validateMobileNativeOperationPayload('session.input.submit', {
        submissionToken: 'draft-token-0123456789',
        text: 'hello'
      }).ok
    ).toBe(false);
    // A nested cross-field rule enforced BY the canonical schema (not a
    // bridge mirror): steer must name its target run.
    expect(
      validateMobileNativeOperationPayload('session.input.submit', {
        submissionToken: 'draft-token-0123456789',
        kind: 'steer',
        text: 'hello'
      }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('session.input.submit', {
        submissionToken: 'draft-token-0123456789',
        kind: 'steer',
        targetRunId: 'run-1',
        text: 'hello'
      }).ok
    ).toBe(true);
  });

  it('session.create accepts null, {}, or a bounded title only', () => {
    expect(validateMobileNativeOperationPayload('session.create', null).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('session.create', {}).ok).toBe(true);
    expect(validateMobileNativeOperationPayload('session.create', { title: 'chat' }).ok).toBe(true);
    expect(
      validateMobileNativeOperationPayload('session.create', { title: 'x'.repeat(201) }).ok
    ).toBe(false);
    expect(validateMobileNativeOperationPayload('session.create', { extra: 1 }).ok).toBe(false);
  });

  it('session.history requires a sessionId with an optional bounded integer limit', () => {
    expect(validateMobileNativeOperationPayload('session.history', { sessionId: 's1' }).ok).toBe(
      true
    );
    expect(
      validateMobileNativeOperationPayload('session.history', { sessionId: 's1', limit: 50 }).ok
    ).toBe(true);
    expect(
      validateMobileNativeOperationPayload('session.history', { sessionId: 's1', limit: 0 }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('session.history', { sessionId: 's1', limit: 201 }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('session.history', { sessionId: 's1', limit: 1.5 }).ok
    ).toBe(false);
    expect(validateMobileNativeOperationPayload('session.history', null).ok).toBe(false);
    expect(validateMobileNativeOperationPayload('session.history', { limit: 5 }).ok).toBe(false);
  });

  it.each(['session.planReview', 'session.contextStatistics'] as const)(
    'binds %s to a single session without accepting a caller identity',
    (operation) => {
      const sessionId = '0199f0b6-0000-7000-8000-0000000000aa';
      const valid = (body: Record<string, string>) =>
        validateMobileNativeOperationPayload(operation, body).ok;
      expect(valid({ sessionId })).toBe(true);
      expect(valid({ sessionId, userId: sessionId })).toBe(false);
      expect(valid({ sessionId: '' })).toBe(false);
    }
  );

  it('conversation-slice read cursors carry the shared safe-integer sentinel vocabulary', () => {
    // useSessionView's initial timeline hydration (and meeting intelligence)
    // page with before: Number.MAX_SAFE_INTEGER — the shared UI head-sentinel.
    // The seq cursors (after/before/afterInputSeq/previewSeq) accept the
    // WHOLE safe-integer range so a real initial load is never rejected;
    // only a non-safe integer is refused.
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        before: Number.MAX_SAFE_INTEGER,
        limit: 40
      }).ok
    ).toBe(true);
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        after: Number.MAX_SAFE_INTEGER
      }).ok
    ).toBe(true);
    expect(
      validateMobileNativeOperationPayload('session.detail', {
        sessionId: '0123456789abcdef',
        afterInputSeq: Number.MAX_SAFE_INTEGER
      }).ok
    ).toBe(true);
    expect(
      validateMobileNativeOperationPayload('session.events', {
        sessionId: '0123456789abcdef',
        previewSeq: Number.MAX_SAFE_INTEGER
      }).ok
    ).toBe(true);
    // Beyond a safe integer is not a cursor the shared domain can produce.
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        before: Number.MAX_SAFE_INTEGER + 1
      }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        before: 1.5
      }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        before: -1
      }).ok
    ).toBe(false);
    // Page sizes stay real page bounds, sentinel or not.
    expect(
      validateMobileNativeOperationPayload('session.items', {
        sessionId: '0123456789abcdef',
        limit: 1001
      }).ok
    ).toBe(false);
    const history = {
      sessionId: '0123456789abcdef',
      before: 12,
      conversation: true,
      roundBoundary: true,
      history: true
    };
    expect(validateMobileNativeOperationPayload('session.items', history).ok).toBe(true);
    for (const key of ['conversation', 'roundBoundary', 'history', 'userId']) {
      expect(
        validateMobileNativeOperationPayload('session.items', { ...history, [key]: '1' }).ok
      ).toBe(false);
    }
  });

  it('model.settings.save requires defaultModelId and refuses apiKey at the protocol layer', () => {
    expect(
      validateMobileNativeOperationPayload('model.settings.save', {
        defaultModelId: 'model-echo-1'
      }).ok
    ).toBe(true);
    expect(
      validateMobileNativeOperationPayload('model.settings.save', {
        defaultModelId: 'model-echo-1',
        defaultModelName: 'Echo'
      }).ok
    ).toBe(true);
    // The provider key belongs to the native secure store, never a payload.
    expect(
      validateMobileNativeOperationPayload('model.settings.save', {
        defaultModelId: 'model-echo-1',
        apiKey: 'sk-live'
      }).ok
    ).toBe(false);
    expect(validateMobileNativeOperationPayload('model.settings.save', null).ok).toBe(false);
    expect(
      validateMobileNativeOperationPayload('model.settings.save', { defaultModelName: 'Echo' }).ok
    ).toBe(false);
    expect(
      validateMobileNativeOperationPayload('model.settings.save', {
        defaultModelId: 'auto',
        defaultModelName: null
      }).ok
    ).toBe(true);
    for (const operation of ['model.settings.save', 'model.default.save'] as const) {
      for (const invalid of [
        { defaultModelId: 'x'.repeat(257) },
        { defaultModelId: 'auto', modelScope: 'tenant' },
        { defaultModelId: 'auto', defaultModelName: 'x'.repeat(257) }
      ])
        expect(validateMobileNativeOperationPayload(operation, invalid).ok).toBe(false);
    }
  });
});

it('distinguishes a model status change from model registration and service discovery', () => {
  const validate = validateMobileNativeOperationPayload;
  expect(validate('model.settings.get', { view: 'services' }).ok).toBe(true);
  expect(validate('model.settings.get', { view: 'services', tenantId: 'other' }).ok).toBe(false);
  const patch = { id: 'record', status: 'disabled' };
  expect(validate('model.model.save', patch)).toEqual({ ok: true, value: patch });
  for (const invalid of [
    { ...patch, id: ' ' },
    { ...patch, status: 'active' },
    { ...patch, providerId: 'provider', modelId: 'model' }
  ])
    expect(validate('model.model.save', invalid).ok).toBe(false);
});

it('preserves bilingual model names and rejects unknown translation fields', () => {
  const payload = {
    providerId: 'provider',
    modelId: 'model',
    displayName: { zh: '模型', en: 'Model' }
  };
  expect(validateMobileNativeOperationPayload('model.model.save', payload)).toEqual({
    ok: true,
    value: payload
  });
  expect(
    validateMobileNativeOperationPayload('model.model.save', {
      ...payload,
      displayName: { zh: '模型', script: 'invalid' }
    }).ok
  ).toBe(false);
  expect(
    validateMobileNativeOperationPayload('model.model.save', {
      ...payload,
      displayName: { en: 'x'.repeat(201) }
    }).ok
  ).toBe(false);
});

it('validates the queued-append control without exposing trusted preflight fields', () => {
  const input = {
    sessionId: 'session-local-1',
    controlToken: 'append-gesture',
    action: 'steer_queued',
    inputId: 'queued-input',
    targetRunId: 'live-run',
    expectedControlRevision: 3
  };
  expect(validateMobileNativeOperationPayload('session.control', input)).toMatchObject({
    ok: true
  });
  for (const key of ['targetRunId', 'inputId', 'expectedControlRevision']) {
    const incomplete: Record<string, unknown> = { ...input };
    delete incomplete[key];
    expect(validateMobileNativeOperationPayload('session.control', incomplete)).toMatchObject({
      ok: false
    });
  }
  expect(
    validateMobileNativeOperationPayload('session.control', { ...input, steerAuthorityCeiling: {} })
  ).toMatchObject({ ok: false });
});

it('validates send-now and move controls together with the move anchor', () => {
  const base = {
    sessionId: 'session-local-1',
    controlToken: 'queue-gesture',
    inputId: 'queued-input',
    expectedControlRevision: 3
  };
  expect(
    validateMobileNativeOperationPayload('session.control', { ...base, action: 'send_queued' })
  ).toMatchObject({ ok: true });
  // The anchor is the queued message this one is placed before; null is the end.
  for (const beforeInputId of ['later-input', null]) {
    const moved = { ...base, action: 'reorder_queued', beforeInputId };
    expect(validateMobileNativeOperationPayload('session.control', moved)).toEqual({
      ok: true,
      value: moved
    });
  }
  // A move states where it goes, and both controls name their message and revision.
  const { beforeInputId: _anchor, ...unanchored } = {
    ...base,
    action: 'reorder_queued',
    beforeInputId: null
  };
  for (const payload of [
    unanchored,
    { ...base, action: 'reorder_queued', beforeInputId: '' },
    { ...base, action: 'reorder_queued', beforeInputId: 7 },
    { sessionId: base.sessionId, controlToken: base.controlToken, action: 'send_queued' }
  ])
    expect(validateMobileNativeOperationPayload('session.control', payload)).toMatchObject({
      ok: false
    });
});
