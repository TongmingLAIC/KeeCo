// Phase 5d portability seam (2026-10-23): the digest is the pure shared
// sha256 (utf8 bytes → hex, byte-identical to createHash('sha256').update(
// text).digest('hex')) — the same contracts module the trusted bundle and
// every other ported package use. Portable hosts load this module without Node.
import { sha256Hex } from '@keeco/contracts/sha256';
import { startHarnessTiming } from './timings.js';
import type { SessionEvent } from './runtime/session.js';

export interface NativeModelBoundary {
  readonly version: 'native-session-boundary-v1';
  readonly seq: number;
  readonly messageId: string;
}

/** Last adopted execution/user fact; prompt refresh and turn bookkeeping are not new work. */
export function nativeModelBoundary(
  events: readonly SessionEvent[],
  messageIds?: ReadonlySet<string>
): NativeModelBoundary | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const message =
      event.type === 'user/message'
        ? event.data.source.kind === 'runtime-context' ||
          event.data.source.kind === 'runtime-notice'
          ? undefined
          : event.data
        : event.type === 'assistant/message' || event.type === 'tool/result'
          ? event.data.message
          : undefined;
    if (message && (!messageIds || messageIds.has(String(message.id))))
      return {
        version: 'native-session-boundary-v1',
        seq: Number(event.seq),
        messageId: String(message.id)
      };
  }
  return null;
}

export interface NativeModelEntry {
  readonly version: 'native-model-entry-v1';
  readonly phase: 'prepared' | 'entered';
  readonly attempts: number;
  readonly priorAttempts: readonly { attemptId: string; writerFence: string | null }[];
  /** Ledger-only causal links. Supersession has no model receipt or usage. */
  readonly continuedFrom?: NativeInputContinuation;
  readonly supersededBy?: string;
  /** Ledger-owned bounded revisions; full prior inputs remain auditable. */
  readonly revisions?: readonly {
    readonly sourceId: string;
    readonly input: Omit<ModelDispatchInput, 'entry'>;
  }[];
}

export interface NativeInputContinuation {
  readonly callId: string;
  readonly requestDigest: string;
  readonly inputIds: readonly string[];
}

export function validNativeInputContinuation(value: unknown): value is NativeInputContinuation {
  const link = value as NativeInputContinuation | undefined;
  return Boolean(
    link &&
    typeof link.callId === 'string' &&
    link.callId.length > 0 &&
    typeof link.requestDigest === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(link.requestDigest) &&
    Array.isArray(link.inputIds) &&
    link.inputIds.length > 0 &&
    link.inputIds.every((id) => typeof id === 'string' && id.length > 0) &&
    new Set(link.inputIds).size === link.inputIds.length
  );
}

/** Host input captured before native model dispatch, separate from tool intent.
 * The envelope alone proves no execution state; only the ledger-owned entry
 * protocol can establish that a request is still prepared and unsent. */
export interface ModelDispatchInput {
  readonly version: 'native-model-input-v1';
  readonly requestDigest: string;
  readonly request: Readonly<Record<string, unknown>>;
  /** Written only by the ledger; callers cannot manufacture an unsent proof. */
  readonly entry?: NativeModelEntry;
}

export function validNativeModelEntry(
  input: unknown
): input is ModelDispatchInput & { entry: NativeModelEntry } {
  if (!validModelDispatchInput(input)) return false;
  const entry = input.entry;
  return Boolean(
    entry &&
    entry.version === 'native-model-entry-v1' &&
    ['prepared', 'entered'].includes(entry.phase) &&
    Number.isSafeInteger(entry.attempts) &&
    entry.attempts >= 1 &&
    Array.isArray(entry.priorAttempts) &&
    entry.priorAttempts.length === entry.attempts - 1 &&
    (entry.continuedFrom === undefined || validNativeInputContinuation(entry.continuedFrom)) &&
    (entry.supersededBy === undefined ||
      (entry.phase === 'prepared' &&
        typeof entry.supersededBy === 'string' &&
        entry.supersededBy.length > 0)) &&
    (entry.revisions === undefined ||
      (Array.isArray(entry.revisions) &&
        entry.revisions.length <= 2 &&
        entry.revisions.every(
          (revision) =>
            revision &&
            typeof revision.sourceId === 'string' &&
            revision.sourceId.length > 0 &&
            validModelDispatchInput(revision.input) &&
            revision.input.entry === undefined
        ))) &&
    entry.priorAttempts.every(
      (attempt) =>
        attempt !== null &&
        typeof attempt === 'object' &&
        typeof attempt.attemptId === 'string' &&
        attempt.attemptId.length > 0 &&
        (attempt.writerFence === null || typeof attempt.writerFence === 'string')
    )
  );
}

type Request = ModelDispatchInput['request'];

// Only detached data built here owns a cached digest. Neither Object.freeze on a
// caller's object nor a previous validation of a decoded ledger row proves that.
const sealedDigests = new WeakMap<Request, string>();

function dataProperty(value: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !('value' in descriptor)) throw new Error('native_model_input_not_json');
  return descriptor.value;
}

function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    const copy = [];
    for (let i = 0; i < value.length; i++) copy.push(canonicalValue(dataProperty(value, i)));
    return Object.freeze(copy);
  }
  if (!plain(value)) throw new Error('native_model_input_not_json');
  const entries: [string, unknown][] = [];
  for (const key of Object.keys(value).sort()) {
    const item = dataProperty(value, key);
    if (item !== undefined) entries.push([key, canonicalValue(item)]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

// A match includes transport IDs. They are ignored only by the v1 digest,
// never when deciding whether a snapshot can stand in for the current input.
function matchesSnapshot(value: unknown, snapshot: unknown): boolean {
  if (value === snapshot) return true;
  if (Array.isArray(value)) {
    if (!Array.isArray(snapshot) || snapshot.length !== value.length) return false;
    for (let i = 0; i < value.length; i++)
      if (!matchesSnapshot(dataProperty(value, i), snapshot[i])) return false;
    return true;
  }
  if (!plain(value) || !plain(snapshot)) return false;
  let count = 0;
  for (const key of Object.keys(value)) {
    const item = dataProperty(value, key);
    if (item === undefined) continue;
    if (!Object.hasOwn(snapshot, key) || !matchesSnapshot(item, snapshot[key])) return false;
    count++;
  }
  return count === Object.keys(snapshot).length;
}

function canonical(request: Request): Request {
  const end = startHarnessTiming('modelInput.canonical');
  try {
    if (!plain(request)) throw new Error('native_model_input_not_json');
    return canonicalValue(request) as Request;
  } finally {
    end?.();
  }
}

function digestCanonical(request: Request): string {
  const end = startHarnessTiming('modelInput.digest');
  try {
    // Removing each message's transport ID preserves the sorted key order.
    const identity = Array.isArray(request.messages)
      ? { ...request, messages: request.messages.map(({ id: _id, ...rest }) => rest) }
      : request;
    return `sha256:${sha256Hex(JSON.stringify(identity))}`;
  } finally {
    end?.();
  }
}

function digest(request: Request): string {
  return sealedDigests.get(request) ?? digestCanonical(canonical(request));
}

export function sealModelDispatchInput(request: Request, previous?: Request): ModelDispatchInput {
  let snapshot = request;
  let requestDigest = sealedDigests.get(request);
  if (!requestDigest && previous && sealedDigests.has(previous)) {
    const end = startHarnessTiming('modelInput.compare');
    try {
      if (matchesSnapshot(request, previous)) {
        snapshot = previous;
        requestDigest = sealedDigests.get(previous);
      }
    } finally {
      end?.();
    }
  }
  if (!requestDigest) {
    snapshot = canonical(request);
    requestDigest = digestCanonical(snapshot);
    sealedDigests.set(snapshot, requestDigest);
  }
  return { version: 'native-model-input-v1', requestDigest, request: snapshot };
}

export function validModelDispatchInput(value: unknown): value is ModelDispatchInput {
  try {
    const input = value as ModelDispatchInput | null;
    return Boolean(
      input &&
      input.version === 'native-model-input-v1' &&
      input.request &&
      !Array.isArray(input.request) &&
      typeof input.request === 'object' &&
      input.requestDigest === digest(input.request)
    );
  } catch {
    return false;
  }
}

/** Matches the governed adapter's effective message view. The append-only
 * journal retains every snapshot; a dispatch carries only the latest one. */
export function currentNativeModelRequest(
  request: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  if (!Array.isArray(request.messages)) return request;
  const runtime = (message: unknown): boolean =>
    !!message &&
    typeof message === 'object' &&
    (message as { role?: unknown }).role === 'user' &&
    (message as { source?: { kind?: unknown } }).source?.kind === 'runtime-context';
  const last = request.messages.findLastIndex(runtime);
  if (last < 0) return request;
  return {
    ...request,
    messages: request.messages.filter((message, index) => index >= last || !runtime(message))
  };
}

export function sameModelDispatchInput(saved: unknown, incoming: ModelDispatchInput): boolean {
  if (!validModelDispatchInput(saved) || !validModelDispatchInput(incoming)) return false;
  if (saved.requestDigest === incoming.requestDigest) return true;
  // Older durable intents include superseded Context snapshots that the
  // adapter already omitted. Validate both original seals before comparing
  // this one exact projection; user/tool facts and the latest snapshot remain.
  return (
    digest(currentNativeModelRequest(saved.request)) ===
    digest(currentNativeModelRequest(incoming.request))
  );
}
