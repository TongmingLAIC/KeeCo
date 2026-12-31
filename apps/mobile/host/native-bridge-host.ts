/**
 * Trusted host half of the native mobile bridge (A05, design E/07 and
 * 2026-10-22-unified-platform-host-design §7).
 *
 * `src/native-bridge.ts` freezes the wire contract and the client adapter; this
 * module is the seam a native shell (Android WebView addJavascriptInterface,
 * iOS WKScriptMessageHandler) binds its real platform code to. The platform
 * shim only has to:
 *
 *   1. build one dispatcher with `createMobileNativeBridgeHost`, listing the
 *      capabilities the device build truthfully has and a handler per
 *      operation it implements;
 *   2. hand every incoming raw message to `dispatcher.handle(raw)` and answer
 *      with the returned response envelope (JSON stringifying both ways when
 *      the platform channel is string-only);
 *   3. map a validated `host.describe` result through
 *      `mobileEnvironmentFromNativeDescription` to get the `MobileEnvironment`
 *      that `entry.ts` tier admission consumes.
 *
 * Everything hostile is refused here before any handler runs: oversized
 * envelopes, malformed shapes, foreign protocol majors, operations outside the
 * vocabulary, and vocabulary names with no native handler behind them (the
 * "no real implementation yet" state answers `operation_unavailable` — it is
 * never faked). A handler that throws degrades to a typed
 * `mobile_bridge_operation_failed` with a bounded reason; raw errors, secrets
 * and paths never cross the bridge. For stream operations the dispatcher
 * alone mints the ephemeral `nbc-` channel generation that binds each
 * acceptance to this host instance and protocol (never an entity ID, never a
 * credential) and attaches it to the acceptance result.
 *
 * Not re-exported from the browser-safe barrel: this runs in the trusted
 * native/domain process, importing from `../src/*.js` only.
 */

import type { MobileEnvironment } from '../src/entry.js';
import {
  MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES,
  MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
  MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR,
  MOBILE_NATIVE_CAPABILITY_NAMES,
  MOBILE_NATIVE_OPERATIONS,
  isMobileNativeStreamOperation,
  isValidNativeBridgeChannel,
  isValidNativeBridgeKey,
  isValidNativeBridgeLabel,
  nativeBridgeEnvelopeBytes,
  nativeBridgeFailure,
  nativeBridgeError,
  validateMobileNativeHostDescription,
  validateMobileNativeOperationPayload,
  validateMobileNativeRequestEnvelope,
  type MobileNativeBridgeFailure,
  type MobileNativeCapabilityName,
  type MobileNativeFailureEnvelope,
  type MobileNativeHostDescription,
  type MobileNativeOperation,
  type MobileNativeProtocolVersion,
  type MobileNativeRequestEnvelope,
  type MobileNativeResponseEnvelope
} from '../src/native-bridge.js';

export type MobileNativeHostFailureCode =
  | 'mobile_native_host_options_invalid'
  | 'mobile_native_host_capability_invalid'
  | 'mobile_native_host_operation_invalid'
  | 'mobile_native_host_protocol_invalid'
  | 'mobile_native_host_handler_conflicting';

export class MobileNativeBridgeHostError extends Error {
  constructor(
    readonly code: MobileNativeHostFailureCode,
    message: string
  ) {
    super(message);
    this.name = 'MobileNativeBridgeHostError';
  }
}

/**
 * Trusted per-subscription context the dispatcher hands a stream handler:
 * the negotiated protocol and the channel generation minted BEFORE the
 * handler ran. Every event a handler emits must be bound to `context.channel`
 * — it is the authoritative generation for this subscription, never a handler
 * invention and never a global lookup. Ephemeral in-memory correlation state
 * (host instance + protocol), not an entity ID, not a credential.
 */
export interface MobileNativeStreamContext {
  readonly protocol: MobileNativeProtocolVersion;
  readonly channel: string;
}

/**
 * One operation's trusted implementation. Receives the validated request
 * envelope (operation, payload, afterCursor); its resolved value becomes the
 * result payload. Handlers run inside the trusted domain — they may use the
 * sync device bindings and Node packages; their answers must stay plain JSON.
 *
 * For stream operations the dispatcher mints the channel generation BEFORE
 * invoking the handler and passes it as `context`, so the handler can emit
 * events (even synchronously, before its acceptance resolves) already bound
 * to the correct generation; the handler's resolved value must be null or a
 * plain object WITHOUT a `channel` key — the dispatcher attaches the
 * authoritative one to the acceptance. Stream handlers own cursor semantics
 * and MUST scope every cursor they mint to (host instance, protocol major,
 * operation) — embedding the instance id and protocol in the cursor string is
 * the straightforward way — so a cursor from another host instance, an older
 * process or another protocol is refused with `mobile_bridge_cursor_invalid`,
 * never silently replayed.
 */
export type MobileNativeHostHandler = (
  request: MobileNativeRequestEnvelope,
  /** Present for stream operations: the dispatcher-minted channel context. */
  context?: MobileNativeStreamContext
) => Promise<unknown>;

export interface MobileNativeBridgeHostOptions {
  /** Capabilities this device build truthfully has; validated against the vocabulary. */
  readonly capabilities: Partial<Record<MobileNativeCapabilityName, boolean>>;
  /** Display-only platform label (e.g. "android" / "ios"). */
  readonly platformLabel?: string;
  /** Handlers for implemented operations; `host.describe` is always built in. */
  readonly operations?: Partial<Record<MobileNativeOperation, MobileNativeHostHandler>>;
  /** Protocol this host speaks; defaults to the contract version. */
  readonly protocol?: MobileNativeProtocolVersion;
  /**
   * Injectable channel-generation factory for deterministic tests. The default
   * mints `nbc-` prefixed random hex; channels are ephemeral per-subscription
   * correlation state (host instance + negotiated protocol), never persisted,
   * never data entity IDs, never credentials.
   */
  readonly newChannel?: () => string;
}

export interface MobileNativeBridgeHost {
  /** Answers one raw inbound message with a response envelope; never throws. */
  handle(rawRequest: unknown): Promise<MobileNativeResponseEnvelope>;
  /** The description the built-in `host.describe` handshake answers. */
  description(): MobileNativeHostDescription;
  /** The protocol this host was assembled with. */
  protocol(): MobileNativeProtocolVersion;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Best-effort key for refusals: a request too broken to validate still gets its key echoed when readable. */
function readableRequestKey(raw: unknown): string | null {
  if (!isObject(raw)) return null;
  const key = raw['key'];
  return isValidNativeBridgeKey(key) ? key : null;
}

/**
 * Random hex for the default channel-generation factory. Correlation only
 * (same fallback pattern as the client key factory): a channel is never a
 * secret, so a weaker source stays acceptable and bounded.
 */
function randomChannelHex(): string {
  const bytes = new Uint8Array(12);
  const random = globalThis.crypto;
  if (random?.getRandomValues) {
    random.getRandomValues(bytes);
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  }
  const fallback = `${Date.now()}-${Math.random()}`;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = fallback.charCodeAt(index % fallback.length) ^ index;
  }
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

function failureEnvelope(
  protocol: MobileNativeProtocolVersion,
  key: string | null,
  failure: MobileNativeBridgeFailure
): MobileNativeFailureEnvelope {
  return { kind: 'failure', protocol, key, failure };
}

/**
 * Assembles the trusted dispatcher. Refusals at assembly time are typed errors:
 * an invented capability word or a handler for an operation outside the
 * vocabulary is a composition bug and must fail the build loudly, not ship as
 * a bridge that lies about what it serves.
 */
export function createMobileNativeBridgeHost(
  options: MobileNativeBridgeHostOptions
): MobileNativeBridgeHost {
  if (!isObject(options)) {
    throw new MobileNativeBridgeHostError(
      'mobile_native_host_options_invalid',
      '原生桥接宿主选项必须是对象'
    );
  }
  const rawCapabilities = options['capabilities'];
  if (!isObject(rawCapabilities)) {
    throw new MobileNativeBridgeHostError(
      'mobile_native_host_capability_invalid',
      '原生桥接宿主能力必须是对象'
    );
  }
  const capabilities: Partial<Record<MobileNativeCapabilityName, boolean>> = {};
  for (const [name, value] of Object.entries(rawCapabilities)) {
    // `secure_context` and invented names are refused: the bridge cannot grant
    // a UI-context fact, and minting capability words here is how two
    // platform bridges drift apart.
    if (!(MOBILE_NATIVE_CAPABILITY_NAMES as readonly string[]).includes(name)) {
      throw new MobileNativeBridgeHostError(
        'mobile_native_host_capability_invalid',
        `能力名不在桥接词表内：${name.slice(0, 40)}`
      );
    }
    if (typeof value !== 'boolean') {
      throw new MobileNativeBridgeHostError(
        'mobile_native_host_capability_invalid',
        `能力 ${name} 必须是布尔值`
      );
    }
    capabilities[name as MobileNativeCapabilityName] = value;
  }

  const platformLabel = options['platformLabel'];
  if (platformLabel !== undefined && !isValidNativeBridgeLabel(platformLabel)) {
    throw new MobileNativeBridgeHostError(
      'mobile_native_host_options_invalid',
      'platformLabel 必须是短标识标签（字母、数字、下划线、空格、点、短横线）'
    );
  }

  const rawOperations = options['operations'];
  const handlers = new Map<MobileNativeOperation, MobileNativeHostHandler>();
  if (rawOperations !== undefined && rawOperations !== null) {
    if (!isObject(rawOperations)) {
      throw new MobileNativeBridgeHostError(
        'mobile_native_host_operation_invalid',
        '原生桥接宿主操作必须是对象'
      );
    }
    for (const [name, handler] of Object.entries(rawOperations)) {
      if (!(MOBILE_NATIVE_OPERATIONS as readonly string[]).includes(name)) {
        throw new MobileNativeBridgeHostError(
          'mobile_native_host_operation_invalid',
          `操作不在协议词表内：${name.slice(0, 40)}`
        );
      }
      if (name === 'host.describe') {
        throw new MobileNativeBridgeHostError(
          'mobile_native_host_handler_conflicting',
          'host.describe 是由装配层实现的协议握手；请改为注册领域操作的处理函数'
        );
      }
      if (typeof handler !== 'function') {
        throw new MobileNativeBridgeHostError(
          'mobile_native_host_operation_invalid',
          `操作 ${name} 必须映射到处理函数`
        );
      }
      handlers.set(name as MobileNativeOperation, handler as MobileNativeHostHandler);
    }
  }

  const rawProtocol = options['protocol'];
  const protocol: MobileNativeProtocolVersion =
    rawProtocol === undefined || rawProtocol === null
      ? {
          major: MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
          minor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR
        }
      : rawProtocol;
  if (
    !Number.isSafeInteger(protocol.major) ||
    protocol.major < 1 ||
    !Number.isSafeInteger(protocol.minor) ||
    protocol.minor < 0
  ) {
    throw new MobileNativeBridgeHostError(
      'mobile_native_host_protocol_invalid',
      '原生桥接宿主协议必须是 {major >= 1, minor >= 0}'
    );
  }

  const description = (): MobileNativeHostDescription => ({
    protocol,
    capabilities,
    ...(platformLabel === undefined ? {} : { platformLabel })
  });

  const describeHandler: MobileNativeHostHandler = async () => description();

  const rawNewChannel = options['newChannel'];
  if (
    rawNewChannel !== undefined &&
    rawNewChannel !== null &&
    typeof rawNewChannel !== 'function'
  ) {
    throw new MobileNativeBridgeHostError(
      'mobile_native_host_options_invalid',
      'newChannel 必须是生成 nbc- 通道代次的函数'
    );
  }
  const newChannel =
    rawNewChannel === undefined || rawNewChannel === null
      ? (): string => `nbc-${randomChannelHex()}`
      : rawNewChannel;

  return {
    protocol: () => protocol,
    description,

    async handle(rawRequest: unknown): Promise<MobileNativeResponseEnvelope> {
      // Order matters: measure, then validate shape, then negotiate protocol,
      // then the strict payload schema, then look for a handler. Each refusal
      // echoes the request key when it was readable, so a client can
      // correlate even refused calls.
      const requestBytes = nativeBridgeEnvelopeBytes(rawRequest);
      if (requestBytes === null) {
        return failureEnvelope(
          protocol,
          readableRequestKey(rawRequest),
          nativeBridgeFailure('mobile_bridge_malformed_envelope', '请求信封不是可序列化的 JSON')
        );
      }
      if (requestBytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
        return failureEnvelope(
          protocol,
          readableRequestKey(rawRequest),
          nativeBridgeFailure(
            'mobile_bridge_envelope_too_large',
            `请求信封超过 ${MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES} 字节`
          )
        );
      }
      const validated = validateMobileNativeRequestEnvelope(rawRequest);
      if (!validated.ok) {
        return failureEnvelope(protocol, readableRequestKey(rawRequest), validated.failure);
      }
      const request = validated.value;
      if (request.protocol.major !== protocol.major) {
        // Minor drift is additive and fine; a major mismatch is refused.
        return failureEnvelope(
          protocol,
          request.key,
          nativeBridgeFailure(
            'mobile_bridge_protocol_incompatible',
            `client speaks protocol v${request.protocol.major}.${request.protocol.minor}, host speaks v${protocol.major}.${protocol.minor}`
          )
        );
      }
      const payloadSchema = validateMobileNativeOperationPayload(
        request.operation,
        request.payload
      );
      if (!payloadSchema.ok) {
        return failureEnvelope(protocol, request.key, payloadSchema.failure);
      }
      if (!isMobileNativeStreamOperation(request.operation) && request.afterCursor !== undefined) {
        return failureEnvelope(
          protocol,
          request.key,
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `${request.operation} does not accept afterCursor`
          )
        );
      }
      const handler =
        request.operation === 'host.describe' ? describeHandler : handlers.get(request.operation);
      if (handler === undefined) {
        // Known name, no native implementation behind it: the honest answer.
        return failureEnvelope(
          protocol,
          request.key,
          nativeBridgeFailure(
            'mobile_bridge_operation_unavailable',
            `尚未为 ${request.operation} 注册原生处理函数`
          )
        );
      }
      // The channel generation is minted BEFORE the handler runs (one host
      // allocator, no handler override): the handler receives it in its
      // context and can emit early events already bound to the correct
      // generation; the dispatcher attaches the same authoritative channel to
      // the acceptance result. Allocation is guarded: a throwing or invalid
      // factory answers a fixed redacted failure envelope WITHOUT invoking
      // the handler — handle() never rejects.
      let streamContext: MobileNativeStreamContext | undefined;
      if (isMobileNativeStreamOperation(request.operation)) {
        let channel: string;
        try {
          channel = newChannel();
        } catch {
          return failureEnvelope(
            protocol,
            request.key,
            nativeBridgeFailure('mobile_bridge_operation_failed', '宿主通道工厂未能生成通道代次')
          );
        }
        if (!isValidNativeBridgeChannel(channel)) {
          return failureEnvelope(
            protocol,
            request.key,
            nativeBridgeFailure(
              'mobile_bridge_operation_failed',
              '宿主通道工厂生成了无效的通道代次'
            )
          );
        }
        streamContext = { protocol, channel };
      }

      try {
        const result = await handler(request, streamContext);
        let answer: unknown = result === undefined ? null : result;
        if (streamContext !== undefined) {
          // A handler cannot forge a channel: the dispatcher's generation
          // from the context is the only one attached, and a stale generation
          // from an older instance never validates client-side.
          if (answer !== null && !isObject(answer)) {
            return failureEnvelope(
              protocol,
              request.key,
              nativeBridgeFailure(
                'mobile_bridge_operation_failed',
                `${request.operation} 的原生处理结果必须是 null 或对象`
              )
            );
          }
          if (isObject(answer) && answer['channel'] !== undefined) {
            return failureEnvelope(
              protocol,
              request.key,
              nativeBridgeFailure(
                'mobile_bridge_operation_failed',
                `${request.operation} 的原生处理函数不得自行生成通道`
              )
            );
          }
          answer = { ...(isObject(answer) ? answer : {}), channel: streamContext.channel };
        }
        const response: MobileNativeResponseEnvelope = {
          kind: 'result',
          protocol,
          key: request.key,
          result: answer
        };
        const responseBytes = nativeBridgeEnvelopeBytes(response);
        if (responseBytes === null) {
          return failureEnvelope(
            protocol,
            request.key,
            nativeBridgeFailure(
              'mobile_bridge_operation_failed',
              `${request.operation} 的原生处理结果不是可序列化的 JSON`
            )
          );
        }
        if (responseBytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
          // The bound is symmetric: an answer too big for the control channel
          // is refused rather than truncated into a lie.
          return failureEnvelope(
            protocol,
            request.key,
            nativeBridgeFailure(
              'mobile_bridge_operation_failed',
              `${request.operation} 的结果超过 ${MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES} 字节的信封边界；请改用流式传输`
            )
          );
        }
        return response;
      } catch {
        // Fixed explanation only: the handler's Error message may quote
        // paths, tokens or secrets and is never forwarded to the UI.
        return failureEnvelope(
          protocol,
          request.key,
          nativeBridgeFailure(
            'mobile_bridge_operation_failed',
            `${request.operation} 的原生处理函数执行失败`
          )
        );
      }
    }
  };
}

/**
 * Maps a `host.describe` result (raw, as received over the bridge) into the
 * `MobileEnvironment` that `entry.ts` consumes. Invalid or incompatible
 * descriptions are refused with the bridge's own typed error — a description
 * that never validated can never become authority for tier admission.
 *
 * `secureContext` stays a UI-context fact and must be supplied by the caller
 * (`window.isSecureContext`); `localBackend` stays false — a mobile client
 * never hosts a backend, whatever the native side claims.
 */
export function mobileEnvironmentFromNativeDescription(
  description: unknown,
  context: { secureContext: boolean; online?: boolean }
): MobileEnvironment {
  const validated = validateMobileNativeHostDescription(description);
  if (!validated.ok) {
    throw nativeBridgeError(validated.failure.code, validated.failure.detail);
  }
  const host = validated.value;
  if (host.protocol.major !== MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR) {
    throw nativeBridgeError(
      'mobile_bridge_protocol_incompatible',
      `宿主描述使用协议 v${host.protocol.major}.${host.protocol.minor}，客户端使用 v${MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR}.${MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR}`
    );
  }
  return {
    secureContext: context.secureContext === true,
    online: context.online === true,
    shell: 'native',
    localBackend: false,
    // Only vocabulary names survive validation; `secure_context` is not one
    // of them, so it can never be claimed over this path.
    native: host.capabilities,
    ...(host.capabilities.os_secure_storage === true ? { keychainAvailable: true } : {})
  };
}
