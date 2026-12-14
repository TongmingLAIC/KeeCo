/**
 * Device session state machine. Transport-free on purpose: the Node socket
 * adapter and tests drive the same logic.
 *
 * Guarantees:
 * - hello must be the first op; the pairing token is verified by an injected
 *   port (constant-time comparison belongs to the host, not this module).
 * - collect/action are available only after negotiate and only within the
 *   negotiated limits, which can never exceed DEVICE_CEILINGS.
 * - Action execution is allowlisted and rate-limited per minute.
 * - The event buffer is bounded and TTL-scoped; expired events are dropped
 *   and counted, never delivered late.
 * - revoke() is terminal: every later request is refused.
 */

import {
  DEVICE_CEILINGS,
  DEVICE_ID_PATTERN,
  DEVICE_ACTION_PATTERN,
  DEVICE_MAX_LINE_BYTES,
  DEVICE_OPS,
  type DeviceActionReceipt,
  type DeviceBufferFlush,
  type DeviceBufferStatus,
  type DeviceBufferedEvent,
  type DeviceCapabilities,
  type DeviceCollectResult,
  type DeviceErrorCode,
  type DeviceLimits,
  type DeviceNegotiated,
  type DeviceReply,
  type DeviceRequest,
  type DeviceSample
} from './protocol.js';

export interface DevicePairingPort {
  /** Must compare in constant time and never log the token. */
  verify(deviceId: string, token: string): Promise<boolean> | boolean;
}

export interface DeviceSensorPort {
  read(sensor: string, windowMs: number, maxSamples: number): Promise<DeviceSample[]>;
}

export interface DeviceActionPort {
  execute(
    action: string,
    params: Record<string, string | number | boolean>
  ): Promise<{ ok: boolean; code?: string; detail?: string }>;
}

export interface DeviceSessionOptions {
  capabilities: DeviceCapabilities;
  pairing: DevicePairingPort;
  sensors: DeviceSensorPort;
  actions: DeviceActionPort;
  /** Injected clock in epoch ms, used for TTL and throttle windows. */
  now?: () => number;
  maxLineBytes?: number;
  log?: (event: string, detail?: string) => void;
}

export class DeviceSessionError extends Error {
  readonly code: DeviceErrorCode;

  constructor(code: DeviceErrorCode, message: string) {
    super(message);
    this.name = 'DeviceSessionError';
    this.code = code;
  }
}

interface Buffered extends DeviceBufferedEvent {
  expiresAt: number;
}

const MAX_PARAM_KEYS = 16;
const MAX_PARAM_STRING = 512;
const MAX_EVENT_PAYLOAD = 8 * 1024;
const ACTION_WINDOW_MS = 60_000;

export class DeviceSession {
  private readonly options: DeviceSessionOptions;
  private readonly capabilities: DeviceCapabilities;
  private readonly now: () => number;
  private hello: { deviceId: string; model: string; firmware: string } | null = null;
  private negotiated: DeviceNegotiated | null = null;
  private revoked = false;
  private closed = false;
  private buffer: Buffered[] = [];
  private nextSeq = 1;
  private expired = 0;
  private actionTimes: number[] = [];

  constructor(options: DeviceSessionOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.capabilities = normalizeCapabilities(options.capabilities);
  }

  /** Terminal: no later request may succeed, including buffered reads. */
  revoke(reason = 'device_session_revoked'): void {
    this.revoked = true;
    this.closed = true;
    this.buffer = [];
    this.options.log?.('device_session_revoked', reason);
  }

  get deviceId(): string | null {
    return this.hello?.deviceId ?? null;
  }

  get isNegotiated(): boolean {
    return this.negotiated !== null && !this.revoked;
  }

  /** One request → one result (throws DeviceSessionError). */
  async handle(request: DeviceRequest): Promise<unknown> {
    if (this.closed || this.revoked) {
      throw new DeviceSessionError('device_session_revoked', 'The device session is closed.');
    }
    switch (request.op) {
      case 'hello':
        return this.handleHello(request);
      case 'negotiate':
        return this.handleNegotiate(request.limits);
      case 'collect':
        return this.handleCollect(request.sensor, request.windowMs, request.maxSamples);
      case 'action':
        return this.handleAction(request.action, request.params ?? {});
      case 'buffer.status':
        this.assertNegotiated();
        return this.bufferStatus();
      case 'buffer.flush':
        this.assertNegotiated();
        return this.bufferFlush(request.max);
      default:
        throw new DeviceSessionError(
          'device_request_invalid',
          'Operation is not allowed on this channel.'
        );
    }
  }

  /**
   * Host-side ingress for device-originated events (a gateway adapter or a
   * sensor loop calls this; it is not reachable over the wire). The seq
   * assigned here is the host's buffer order; de-duplicating and reordering
   * device-assigned sequences happens before this call, in
   * `event-sequencer.ts`.
   */
  pushEvent(kind: string, payload: string): { accepted: boolean; code: string | null } {
    if (this.revoked || this.negotiated === null)
      return { accepted: false, code: 'device_not_negotiated' };
    if (!this.capabilities.streams.includes(kind)) {
      return { accepted: false, code: 'device_event_kind_unknown' };
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_EVENT_PAYLOAD) {
      return { accepted: false, code: 'device_limit_exceeded' };
    }
    this.pruneExpired();
    if (this.buffer.length >= this.negotiated.capabilities.limits.maxBufferedEvents) {
      // Bounded memory wins: the oldest unexpired event is dropped and counted.
      this.buffer.shift();
      this.expired += 1;
    }
    this.buffer.push({
      seq: this.nextSeq++,
      kind,
      at: new Date(this.now()).toISOString(),
      payload,
      expiresAt: this.now() + this.negotiated.capabilities.limits.maxBufferTtlMs
    });
    return { accepted: true, code: null };
  }

  bufferStatus(): DeviceBufferStatus {
    this.pruneExpired();
    const limits = this.negotiated?.capabilities.limits ?? this.capabilities.limits;
    return {
      buffered: this.buffer.length,
      capacity: limits.maxBufferedEvents,
      expired: this.expired,
      oldestAt: this.buffer[0]?.at ?? null
    };
  }

  private async handleHello(
    request: Extract<DeviceRequest, { op: 'hello' }>
  ): Promise<{ protocol: 1 }> {
    if (this.hello !== null) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'The hello handshake already completed.'
      );
    }
    if (
      !DEVICE_ID_PATTERN.test(request.deviceId) ||
      typeof request.token !== 'string' ||
      request.token.length < 16
    ) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'Device identity or credential is malformed.'
      );
    }
    if (request.device === null || typeof request.device !== 'object') {
      throw new DeviceSessionError('device_request_invalid', 'Device facts are missing.');
    }
    const verified = await this.options.pairing.verify(request.deviceId, request.token);
    if (!verified) {
      this.options.log?.('device_pairing_rejected');
      // A rejected credential is terminal for this session even when a caller
      // drives the state machine without the socket transport.
      this.revoked = true;
      this.closed = true;
      throw new DeviceSessionError(
        'device_pairing_rejected',
        'The pairing credential was rejected.'
      );
    }
    this.hello = {
      deviceId: request.deviceId,
      model: String(request.device.model ?? '').slice(0, 120),
      firmware: String(request.device.firmware ?? '').slice(0, 120)
    };
    this.options.log?.('device_hello', request.deviceId);
    return { protocol: 1 };
  }

  private handleNegotiate(requested?: Partial<DeviceLimits>): DeviceNegotiated {
    if (this.hello === null) {
      throw new DeviceSessionError('device_not_negotiated', 'The hello handshake must come first.');
    }
    if (this.negotiated !== null) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'Capabilities were already negotiated.'
      );
    }
    const limits = narrowLimits(this.capabilities.limits, requested ?? {});
    const capabilities: DeviceCapabilities = { ...this.capabilities, limits };
    this.negotiated = {
      sessionId: `dev_${this.hello.deviceId}`,
      deviceId: this.hello.deviceId,
      capabilities,
      negotiatedAt: new Date(this.now()).toISOString()
    };
    this.options.log?.('device_negotiated');
    return this.negotiated;
  }

  private async handleCollect(
    sensor: string,
    windowMs: number,
    maxSamples?: number
  ): Promise<DeviceCollectResult> {
    this.assertNegotiated();
    const limits = this.negotiated!.capabilities.limits;
    if (!this.capabilities.collect.includes(sensor)) {
      throw new DeviceSessionError(
        'device_sensor_unknown',
        'The requested sensor is not declared by this device.'
      );
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new DeviceSessionError('device_request_invalid', 'windowMs must be a positive number.');
    }
    const effectiveWindow = Math.min(windowMs, limits.maxCollectWindowMs);
    const requestedSamples = maxSamples === undefined ? limits.maxSamples : Math.floor(maxSamples);
    if (!Number.isFinite(requestedSamples) || requestedSamples <= 0) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'maxSamples must be a positive integer.'
      );
    }
    const effectiveSamples = Math.min(requestedSamples, limits.maxSamples);
    const samples = await this.options.sensors.read(sensor, effectiveWindow, effectiveSamples);
    const bounded = samples.slice(0, effectiveSamples);
    return {
      sensor,
      samples: bounded,
      truncated:
        effectiveWindow !== windowMs ||
        effectiveSamples !== requestedSamples ||
        bounded.length < samples.length
    };
  }

  private async handleAction(
    action: string,
    params: Record<string, string | number | boolean>
  ): Promise<DeviceActionReceipt> {
    this.assertNegotiated();
    if (!DEVICE_ACTION_PATTERN.test(action) || !this.capabilities.actions.includes(action)) {
      throw new DeviceSessionError(
        'device_action_unknown',
        'The requested action is not declared by this device.'
      );
    }
    validateParams(params);
    const limits = this.negotiated!.capabilities.limits;
    const now = this.now();
    this.actionTimes = this.actionTimes.filter((at) => now - at < ACTION_WINDOW_MS);
    if (this.actionTimes.length >= limits.maxActionsPerMinute) {
      throw new DeviceSessionError(
        'device_action_throttled',
        'The action rate limit for this device was reached.'
      );
    }
    this.actionTimes.push(now);
    const outcome = await this.options.actions.execute(action, params);
    return {
      action,
      accepted: outcome.ok,
      code: outcome.ok ? 'ok' : (outcome.code ?? 'device_action_failed'),
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail })
    };
  }

  /**
   * One wire line → one reply. `close` tells the transport to drop the
   * connection: malformed input, a rejected pairing and revocation are
   * terminal; ordinary refusals keep the session usable.
   */
  async receive(raw: string): Promise<{ reply: DeviceReply; close: boolean }> {
    let request: DeviceRequest | null;
    try {
      request = parseDeviceLine(raw, this.options.maxLineBytes ?? DEVICE_MAX_LINE_BYTES);
    } catch (error) {
      if (error instanceof DeviceSessionError) {
        return {
          reply: { v: 1, id: null, ok: false, error: { code: error.code, message: error.message } },
          close: true
        };
      }
      throw error;
    }
    if (request === null) {
      return {
        reply: {
          v: 1,
          id: null,
          ok: false,
          error: {
            code: 'device_line_too_large',
            message: 'Request line exceeds the channel limit.'
          }
        },
        close: true
      };
    }
    try {
      const result = await this.handle(request);
      return { reply: { v: 1, id: request.id, ok: true, result }, close: false };
    } catch (error) {
      if (!(error instanceof DeviceSessionError)) throw error;
      return {
        reply: {
          v: 1,
          id: request.id,
          ok: false,
          error: { code: error.code, message: error.message }
        },
        close:
          error.code === 'device_pairing_rejected' ||
          error.code === 'device_session_revoked' ||
          error.code === 'device_request_invalid'
      };
    }
  }

  private bufferFlush(max?: number): DeviceBufferFlush {
    this.pruneExpired();
    const requested = max === undefined ? DEVICE_CEILINGS.maxFlushEvents : Math.floor(max);
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new DeviceSessionError('device_request_invalid', 'max must be a positive integer.');
    }
    const count = Math.min(requested, DEVICE_CEILINGS.maxFlushEvents, this.buffer.length);
    const events = this.buffer
      .splice(0, count)
      .map((event) => ({ seq: event.seq, kind: event.kind, at: event.at, payload: event.payload }));
    return { events, remaining: this.buffer.length };
  }

  private pruneExpired(): void {
    if (this.buffer.length === 0) return;
    const now = this.now();
    const kept: Buffered[] = [];
    for (const event of this.buffer) {
      if (event.expiresAt <= now) this.expired += 1;
      else kept.push(event);
    }
    this.buffer = kept;
  }

  private assertNegotiated(): void {
    if (this.negotiated === null) {
      throw new DeviceSessionError(
        'device_not_negotiated',
        'Negotiate capabilities before using the device.'
      );
    }
  }
}

export function normalizeCapabilities(input: DeviceCapabilities): DeviceCapabilities {
  return {
    collect: [...new Set(input.collect)],
    actions: [...new Set(input.actions)],
    streams: [...new Set(input.streams)],
    limits: {
      maxCollectWindowMs: clampInt(
        input.limits.maxCollectWindowMs,
        1,
        DEVICE_CEILINGS.maxCollectWindowMs
      ),
      maxSamples: clampInt(input.limits.maxSamples, 1, DEVICE_CEILINGS.maxSamples),
      maxBufferedEvents: clampInt(
        input.limits.maxBufferedEvents,
        1,
        DEVICE_CEILINGS.maxBufferedEvents
      ),
      maxBufferTtlMs: clampInt(input.limits.maxBufferTtlMs, 1, DEVICE_CEILINGS.maxBufferTtlMs),
      maxActionsPerMinute: clampInt(
        input.limits.maxActionsPerMinute,
        1,
        DEVICE_CEILINGS.maxActionsPerMinute
      )
    }
  };
}

/** Requested limits may only narrow; unknown/oversized values fall back. */
function narrowLimits(base: DeviceLimits, requested: Partial<DeviceLimits>): DeviceLimits {
  const narrow = (value: number | undefined, limit: number): number =>
    value === undefined || !Number.isFinite(value) ? limit : clampInt(value, 1, limit);
  return {
    maxCollectWindowMs: narrow(requested.maxCollectWindowMs, base.maxCollectWindowMs),
    maxSamples: narrow(requested.maxSamples, base.maxSamples),
    maxBufferedEvents: narrow(requested.maxBufferedEvents, base.maxBufferedEvents),
    maxBufferTtlMs: narrow(requested.maxBufferTtlMs, base.maxBufferTtlMs),
    maxActionsPerMinute: narrow(requested.maxActionsPerMinute, base.maxActionsPerMinute)
  };
}

function clampInt(value: number, min: number, max: number): number {
  const number = Math.floor(value);
  if (!Number.isFinite(number)) return max;
  return Math.min(Math.max(number, min), max);
}

function validateParams(params: Record<string, string | number | boolean>): void {
  const entries = Object.entries(params);
  if (entries.length > MAX_PARAM_KEYS) {
    throw new DeviceSessionError('device_limit_exceeded', 'Too many action parameters.');
  }
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/u.test(key)) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'Action parameter names must be simple identifiers.'
      );
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new DeviceSessionError(
        'device_request_invalid',
        'Action parameter values must be strings, numbers or booleans.'
      );
    }
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > MAX_PARAM_STRING) {
      throw new DeviceSessionError('device_limit_exceeded', 'Action parameter is too long.');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new DeviceSessionError(
        'device_request_invalid',
        'Action parameter numbers must be finite.'
      );
    }
  }
}

/**
 * Parses one protocol line. Returns null for a line that exceeds the cap so
 * the caller can close the connection without parsing unbounded input.
 */
export function parseDeviceLine(
  raw: string,
  maxBytes = DEVICE_MAX_LINE_BYTES
): DeviceRequest | null {
  const line = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  if (Buffer.byteLength(line, 'utf8') > maxBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new DeviceSessionError('device_json_invalid', 'Request is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DeviceSessionError('device_request_invalid', 'Request must be a JSON object.');
  }
  const record = parsed as Record<string, unknown>;
  if (record['v'] !== 1) {
    throw new DeviceSessionError('device_request_invalid', 'Protocol version must be 1.');
  }
  const op = record['op'];
  if (typeof op !== 'string' || !(DEVICE_OPS as readonly string[]).includes(op)) {
    throw new DeviceSessionError(
      'device_request_invalid',
      'Operation is not allowed on this channel.'
    );
  }
  if (typeof record['id'] !== 'string' || !DEVICE_ID_PATTERN.test(record['id'])) {
    throw new DeviceSessionError('device_request_invalid', 'Request id is missing or malformed.');
  }
  requireShape(op, record);
  return parsed as DeviceRequest;
}

/** Field-shape checks per op, so handlers never see a missing field. */
function requireShape(op: string, record: Record<string, unknown>): void {
  const string = (key: string): void => {
    const value = record[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new DeviceSessionError(
        'device_request_invalid',
        `Field "${key}" must be a non-empty string.`
      );
    }
  };
  const finite = (key: string, optional = false): void => {
    const value = record[key];
    if (value === undefined && optional) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new DeviceSessionError(
        'device_request_invalid',
        `Field "${key}" must be a finite number.`
      );
    }
  };
  const object = (key: string, optional = false): void => {
    const value = record[key];
    if (value === undefined && optional) return;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new DeviceSessionError('device_request_invalid', `Field "${key}" must be an object.`);
    }
  };
  switch (op) {
    case 'hello':
      string('deviceId');
      string('token');
      object('device');
      if (!DEVICE_ID_PATTERN.test(record['deviceId'] as string)) {
        throw new DeviceSessionError('device_request_invalid', 'Device identity is malformed.');
      }
      return;
    case 'negotiate':
      object('limits', true);
      return;
    case 'collect':
      string('sensor');
      finite('windowMs');
      finite('maxSamples', true);
      return;
    case 'action':
      string('action');
      object('params', true);
      return;
    case 'buffer.flush':
      finite('max', true);
      return;
    case 'buffer.status':
      return;
    default:
      throw new DeviceSessionError(
        'device_request_invalid',
        'Operation is not allowed on this channel.'
      );
  }
}
