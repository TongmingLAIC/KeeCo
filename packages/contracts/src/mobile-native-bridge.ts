import { isDeviceSetupProtocol, isSetupLanguageProtocol } from './language-protocol.js';
import { gatewayKeyTransferSchema } from './gateway-key-transfer.js';
import { mobileBuildSchema } from './download-publisher.js';
import { sessionItemsQuerySchema } from './session-events.js';
import { mobileModelDefaultSaveSchema, mobileModelSettingsSaveSchema } from './model-preference.js';
export {
  mobileFeishuAccess,
  mobileFeishuGroup,
  mobileFeishuGroups,
  mobileFeishuRequest,
  mobileFeishuResponse,
  type MobileFeishuRequest,
  type MobileFeishuResponse
} from './mobile-feishu.js';
import { mobilePluginPayloads, type MobilePluginOperation } from './mobile-plugins.js';
import { starmapGroupCommandSchema } from './starmap-agent-groups.js';
export { mobilePluginPayloads } from './mobile-plugins.js';
import {
  mobilePersonalPayloads,
  type MobilePersonalOperation
} from './mobile-personal-applications.js';
export { mobilePersonalPayloads } from './mobile-personal-applications.js';
import { mobileTodoPayloads, type MobileTodoOperation } from './mobile-todos.js';
export { mobileTodoPayloads } from './mobile-todos.js';
import {
  mobileDeviceExecutionPayloads,
  type MobileDeviceExecutionOperation
} from './mobile-device-execution.js';
import { mobileOfficePayloads, type MobileOfficeOperation } from './mobile-office.js';
export { mobileOfficePayloads } from './mobile-office.js';
import { mobileFilesPayloads, type MobileFilesOperation } from './mobile-files.js';
export { mobileFilesPayloads } from './mobile-files.js';
import { mobileDevicePayloads, type MobileDeviceOperation } from './mobile-device.js';
import { z } from 'zod';

import {
  sessionArchiveRequestSchema,
  sessionCreateRequestSchema,
  sessionDeleteRequestSchema,
  sessionListQuerySchema,
  sessionRenameRequestSchema
} from './session.js';

export const mobileSessionListSchema = sessionListQuerySchema.extend({
  limit: z.number().int().min(1).max(100).nullish()
});

const sessionId = z.string().min(1).max(128);
export const mobileSessionHistorySchema = z.strictObject({
  sessionId: z.string().min(1),
  limit: z.number().int().min(1).max(200).nullish()
});
export const mobileSessionEditSchema = z.discriminatedUnion('action', [
  sessionRenameRequestSchema.extend({ sessionId, action: z.literal('rename') }),
  sessionArchiveRequestSchema.extend({ sessionId, action: z.literal('archive') }),
  sessionDeleteRequestSchema.extend({ sessionId, action: z.literal('delete') })
]);

// Earlier native clients could create an unassigned empty session without a command key.
export const mobileSessionCreateSchema = z.union([
  sessionCreateRequestSchema,
  z.strictObject({ title: z.string().max(200).optional() })
]);
import {
  mobileResultTransferSchema,
  mobileTransferPayloads,
  receiveMobileTransferredResult,
  type MobileTransferOperation
} from './mobile-transfer.js';
import { mobileMemoryPayloads, type MobileMemoryOperation } from './mobile-memory.js';
export { mobileMemoryPayloads } from './mobile-memory.js';
import { mobileCapabilityPayloads, type MobileCapabilityOperation } from './mobile-capability.js';
export { mobileCapabilityPayloads } from './mobile-capability.js';
import { mobileControlPayloads, type MobileControlOperation } from './mobile-control.js';
export { mobileControlPayloads } from './mobile-control.js';
import { mobileAttachmentPayloads, type MobileAttachmentOperation } from './mobile-attachments.js';
export { mobileAttachmentPayloads } from './mobile-attachments.js';
import { mobileSpeechPayloads, type MobileSpeechOperation } from './mobile-speech.js';
export { mobileSpeechPayloads } from './mobile-speech.js';
import { compatibleTextSchema } from './asset-localization.js';
import { mobilePeerCommandSchema } from './mobile-peer.js';
import { mobileMeetingPayloads, type MobileMeetingOperation } from './mobile-meeting.js';
export { mobileMeetingPayloads } from './mobile-meeting.js';
import { mobileNavigationPayloads, type MobileNavigationOperation } from './mobile-navigation.js';
import { accountResourceCommandSchema } from './account-resources.js';
export { mobileNavigationPayloads } from './mobile-navigation.js';
/**
 * Platform-neutral native mobile bridge contract (A05, design E/07 and
 * 2026-10-22-unified-platform-host-design §7).
 *
 * This is the ONE versioned seam between the mobile UI container (Android
 * WebView / Capacitor, iOS WKWebView) and the trusted native host. It exists so
 * Android and iOS freeze the same wire shape instead of growing two private
 * bridges. What it deliberately is NOT:
 *
 * - Not a generic native method call. The operation vocabulary is a bounded
 *   allowlist (`MOBILE_NATIVE_OPERATIONS`); an operation outside it is refused
 *   by BOTH ends before anything is sent, and each operation has a strict
 *   payload schema (`validateMobileNativeOperationPayload`) — no generic
 *   passthrough. Adding an operation is a protocol minor bump adopted by every
 *   host, not a per-platform invention.
 * - Not a capability claim surface for the page. The UI never asserts native
 *   capabilities here; the host reports them over `host.describe` and only a
 *   real native build can answer (a plain browser has no carrier, so
 *   `mobile_bridge_unavailable` is the honest default everywhere today).
 * - Not a secret, SQL, path, URL, entity-ID or eval channel. Payloads are
 *   bounded plain objects; correlation keys are prefixed `nb-` and are never
 *   entity IDs (those stay owned by the backend / trusted host per AGENTS.md).
 *   Failures carry fixed explanations — a native/carrier Error message is
 *   never forwarded to the UI, because it may quote paths or tokens.
 *
 * Transport model, shared by both platforms: the native shell injects ONE
 * carrier object into the JS context (`window.__keecoNativeBridge`) exposing an
 * async `request(envelope) -> response envelope` plus optional `cancel(key)`
 * and `onEvent(listener)` hooks. Everything else — envelope validation,
 * version negotiation, size bounds, typed failures, cancellation, deadlines
 * and stream cursors — lives in this module so no host re-implements it.
 * Carrier methods are always invoked AS METHODS so their receiver (`this`)
 * survives; a carrier may invoke an event listener synchronously during
 * registration, so subscription is TDZ-safe and settles defensively.
 * Streams are acceptance-first: no event is delivered — and `done` never
 * settles — until the request response has validated, and every event is
 * bound to the ephemeral channel generation the accepting host minted with
 * that response (host instance + negotiated protocol; never an entity ID or
 * credential), so stale-generation events cannot ride a matching key.
 *
 * Correlation-key matching is an INTEGRITY check (a response is bound to the
 * request that produced it), not authentication. Shape and key checks on a
 * public JS object cannot authenticate anything: the authoritative checks —
 * native frame/origin verification, packaged-source-only injection and
 * trusted-entry admission — stay mandatory on the native side (see
 * NATIVE-BRIDGE.md "Shim rules").
 *
 * The synchronous device bindings (`MobileSqliteBinding`,
 * `SecureStorageBinding`, `PrivateFilesBinding`) stay untouched: they belong to
 * the trusted core's execution domain, not to this UI bridge. A host that
 * serves them over an async native message turn runs the adapter in the trusted
 * domain (see the unified platform design §11.1) — they must not be wedged
 * into this envelope protocol.
 *
 * Browser-safe by construction: no node:*, Electron or DOM API beyond
 * `globalThis`, `crypto.getRandomValues`, `TextEncoder`, `AbortSignal`,
 * `setTimeout`/`clearTimeout` and `JSON` — a hard closure requirement of this
 * package, so the boundary guard enforces it for every consumer.
 *
 * Since the phase 5a verification round (2026-10-23) this module lives in
 * `@keeco/contracts` (`@keeco/contracts/mobile-native-bridge`) so the shared
 * web client (`src/client`) and the mobile workspace reuse the ONE protocol
 * definition, validator and client adapter; `apps/mobile/src/native-bridge.ts`
 * is a thin compatibility re-export, never a second implementation.
 */

import { sessionSubmissionRequestSchema, sessionRecoveryRequestSchema } from './session-inputs.js';
import { productSessionIdSchema } from './session.js';
import { replyFeedbackSchema } from './session-feedback.js';
import {
  sessionGoalCreateRequestSchema,
  sessionGoalControlRequestSchema
} from './session-goals.js';

const sessionPath = { sessionId: productSessionIdSchema };
const feedbackTarget = z.strictObject({ ...sessionPath, itemId: z.string().min(1).max(2048) });
export const mobileSessionFeedbackPayloads = {
  'session.feedback.get': feedbackTarget,
  'session.feedback.save': feedbackTarget.extend({ input: replyFeedbackSchema })
};
export const mobileReplyFeedbackView = replyFeedbackSchema.safeExtend({
  id: z.string().min(1),
  updatedAt: z.iso.datetime()
});
export const mobileSessionRecoverySchema = sessionRecoveryRequestSchema.extend(sessionPath);
export const mobileSessionGoalPayloads = {
  'session.goals.list': z.strictObject(sessionPath),
  'session.goals.create': sessionGoalCreateRequestSchema
    .extend(sessionPath)
    .refine(
      (goal) =>
        !goal.calendarWatch && goal.quota?.maxTokens === undefined && !goal.quota?.modelSpend
    ),
  'session.goals.control': sessionGoalControlRequestSchema.extend({
    ...sessionPath,
    goalId: z.uuidv7().lowercase()
  })
};
const mobileSessionActionPayloads = {
  'session.recover': mobileSessionRecoverySchema,
  ...mobileSessionFeedbackPayloads,
  ...mobileSessionGoalPayloads
};

/**
 * Capability vocabulary a host may report over `host.describe`. This mirrors
 * the mobile workspace's `MobileHostCapability` (`apps/mobile/src/entry.ts`)
 * minus `secure_context`, which is deliberately not reportable — it is a fact
 * about the UI context (`window.isSecureContext`), never something the native
 * side can grant. That workspace's type cannot be imported here (packages
 * never import apps), so the union is restated; `entry.ts` keeps the single
 * authority for tier admission against its own `MOBILE_TIER_REQUIREMENTS`.
 */
export type MobileNativeCapabilityName =
  | 'verified_mobile_runtime'
  | 'local_sqlite'
  | 'private_files'
  | 'os_secure_storage'
  | 'offline_pending_queue'
  | 'local_execution';

/** Back-compat alias for the mobile workspace's `MobileHostCapability`. */
export type MobileHostCapability = MobileNativeCapabilityName;

/**
 * Wire protocol of this bridge. Major bump = incompatible; minor = additive.
 * v1.1 (2026-10-23, phase 5a) adds the trusted-account request operations
 * `owner.bootstrap` / `owner.current` — the first domain operations the
 * shared UI drives through this bridge, backed by the trusted engine's REAL
 * identity authority (never a Kotlin account implementation).
 * v1.2 (2026-10-23, phase 5b) adds the durable conversation-slice operations
 * `session.list` / `session.create` / `session.history`,
 * `model.settings.get` / `model.settings.save` and `agent.catalog` — all
 * backed by the trusted engine's REAL stores (the same SQLite owners the
 * desktop composition uses) on the same single driver the identity authority
 * claimed.
 * v1.3 (2026-10-23, phase 5c) adds the navigation/back vocabulary: the typed
 * host-initiated push `navigation.back` (a hardware back intent, delivered to
 * `onEvent` listeners with a host-minted `nbk-` correlation token) and the
 * reply operation `navigation.back.consume` (`{ requestId, consumed }`). The
 * page answers EXACTLY ONE bounded intent this way, and SILENCE (no reply:
 * deadline expiry, a broken owner, an undeliverable intent) means UNKNOWN —
 * never an implicit "not consumed": the native side preserves the app and
 * allows the press to be repeated. Only an explicit `consumed:false` for the
 * CURRENT pending token releases the platform default back. The adapter is
 * not a navigation API, not a router authority and never an eval channel;
 * the push is optional per host, so a v1.2-only host (e.g. an older iOS
 * build) changes nothing on the page.
 * v1.4 (2026-10-23, phase 5c) tightens and widens the push vocabulary:
 * `navigation.back` now carries `issuedAt` (host epoch ms) so the page can
 * bound an intent's validity by the SAME decision window the native side
 * enforces (`MOBILE_NATIVE_BACK_DECISION_WINDOW_MS`) — a stale event queued
 * on a busy JS thread must never mutate UI after the native side already
 * gave up on it — and adds the `ime.visibility` push ({ open }), the host's
 * authoritative insets-derived keyboard state (a neutral snapshot usable by
 * any host; a page without it keeps its browser heuristic). Stream events
 * are untouched: `host.events` acceptance/channel/cursor semantics are
 * exactly as in v1.3.
 * v1.5 (2026-10-23, phase 5d) adds the real conversation-slice operations the
 * SHARED session UI drives: `session.draft.create`, `session.input.submit`
 * (the canonical `sessionSubmissionRequestSchema` body, validated here by
 * that SAME shared zod schema after the finite transport bounds — semantic
 * admission and supported-capability refusal live in the trusted entry, and
 * nothing is silently stripped), `session.submission.status`,
 * `session.control`, `session.detail`,
 * `session.items`, `session.events` (the poll: durable cursor page + bounded
 * preview tail in ONE settlement) and the composer's required read catalog
 * `runtime.modes`. v1.5 also bounds every request payload structurally:
 * at most `MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_NODES` object/array nodes and
 * depth `MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_DEPTH`, so no operation can park an
 * unbounded (or pathologically deep) structure inside the 256 KiB envelope.
 * v1.6 (2026-10-23, phase 5d enterprise) adds the account-connection
 * operations the SHARED profile/device-authorization UI drives:
 * `account.connection.list`, `account.connection.authorization.start`
 * (`{ origin }`), `account.connection.authorization.status` /
 * `.cancel` (null), `account.connection.preview` / `.connect`
 * (`{ authorizationCode, confirmAccountId? }`) and
 * `account.connection.revoke` (`{ connectionId }`). These are FINITE
 * transport guards only — origin admission, `keeco-connect:` code parsing
 * and the preview/consume/revoke ladder are business decisions of the shared
 * device-authorization flow core inside the trusted engine; no second
 * authority is mirrored here or in the native validator.
 * v1.7 (2026-10-23, phase 5d enterprise) adds the authorized-model operations
 * the SHARED model selector and default-model preference drive:
 * `model.catalog` (null or `{ view?, operation? }` — the desktop
 * `GET /api/self/v1/models` query vocabulary, frozen here and defaulted by the
 * trusted entry exactly as the route defaults it), `model.default.get`
 * (null) and `model.default.save` (`{ defaultModelId }`, the shared
 * preferenceUpdateSchema bound of 1..256). The catalog/default answers —
 * authorized rows, the effective default and its live availability — are the
 * REAL catalog service and connected-models registrar's verdicts inside the
 * trusted engine; the bridge mirrors no model policy, no row shape and no
 * availability inference of its own.
 * v1.16 adds account-scoped, user-mediated phone device operations.
 * v1.17 adds real model readiness checks, provider discovery and model retry
 * updates preserving the selected upstream identifier and protocol.
 * v1.9 adds project navigation and authorized conversation-title search,
 * backed by the shared SQLite project and session owners.
 * v1.22 adds bounded use of resources through an existing account connection.
 * v1.23 adds native file directory and entry reads.
 */
export const MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR = 1;
export const MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR = 34;

export const mobileUpdateRequestSchema = z.strictObject({
  action: z.enum(['status', 'check', 'download', 'install'])
});

export const mobileUpdateStateSchema = z.strictObject({
  platform: z.enum(['android', 'ios']),
  currentVersion: z.string().min(1).max(64),
  currentBuild: z.union([z.literal(0), mobileBuildSchema]),
  channel: z.enum(['stable', 'beta']),
  phase: z.enum([
    'idle',
    'checking',
    'current',
    'available',
    'downloading',
    'downloaded',
    'permission',
    'opened',
    'error'
  ]),
  version: z.string().min(1).max(64).optional(),
  build: mobileBuildSchema.optional(),
  notes: z.string().max(2000).optional(),
  percent: z.number().min(0).max(100).optional(),
  error: z.enum(['check', 'download', 'install', 'unavailable', 'unsupported']).optional()
});
export type MobileUpdateState = z.infer<typeof mobileUpdateStateSchema>;
export type MobileUpdateAction = z.infer<typeof mobileUpdateRequestSchema>['action'];

/**
 * The decision window BOTH sides of the hardware-BACK adapter share: the
 * native host clears a pending intent after this many milliseconds and the
 * page refuses to act on (or re-act for) an intent older than this. Keeping
 * one constant means a slow-but-within-window reply is honored and a reply
 * the native side has already given up on is silently dropped — never
 * treated as a fresh decision.
 */
export const MOBILE_NATIVE_BACK_DECISION_WINDOW_MS = 350;

/**
 * Control-envelope bound (edge-cloud protocols §10: control messages 256 KiB;
 * bulk data never rides this bridge). Measured in UTF-8 bytes, not code units,
 * so a multibyte payload cannot slip past it. Enforced on EVERY direction:
 * outbound requests, inbound responses, inbound events and host-answered
 * results alike — a body is never exposed before its size is known bounded.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES = 256 * 1024;

/**
 * Default deadline for one request / one stream idle window. A carrier that
 * never answers (or a stream that stops delivering) fails typed instead of
 * hanging; expiry asks the host to cancel but never claims execution stopped.
 * Pass `timeoutMs: Infinity` to disable for a specific call.
 */
export const MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS = 15_000;

/**
 * How many recent stream cursors are remembered for replay dedup. Replay
 * dedup is a bounded window, not a guarantee: older cursors may legitimately
 * be re-delivered (at-least-once) and consumers must stay idempotent.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_REMEMBERED_CURSORS = 256;

/**
 * How many events arriving BEFORE the subscription acceptance response is
 * validated are buffered (acceptance-first streaming: no event is delivered
 * and `done` never settles until the request response proves the host speaks a
 * compatible protocol AND accepted the subscription). A carrier that floods
 * past this bound fails typed and the request is cancelled — the buffer is an
 * ordering tolerance, not storage.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_EARLY_EVENTS = 64;

/**
 * Aggregate byte bound for the pre-acceptance early-event buffer. Each
 * buffered event is measured (and must be serializable JSON) BEFORE it is
 * stored; the sum of buffered envelopes may not exceed this, so a carrier
 * cannot park unbounded bytes inside the bridge while acceptance is pending.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_EARLY_BYTES = 256 * 1024;

/**
 * Structural node bound for ONE request payload (v1.5): every object and every
 * array counts as a node, counted over the WHOLE wire value before any
 * operation-specific validation runs. Together with the depth bound this keeps
 * the 256 KiB byte budget honest — a bounded byte count can still hide tens of
 * thousands of nodes (or a degenerate deep chain) that would burn engine time
 * in the trusted realm, so the bridge refuses the shape outright.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_NODES = 4096;

/**
 * Structural depth bound for ONE request payload (v1.5): the payload root is
 * depth 0 and every nested object/array level adds one. Deeply nested input is
 * not part of any frozen operation's shape; a chain past this depth is
 * malformed regardless of its byte size.
 */
export const MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_DEPTH = 16;

/** The property the native shell injects; a browser leaves it absent. */
export const MOBILE_NATIVE_BRIDGE_CARRIER_KEY = '__keecoNativeBridge';

/**
 * Every operation this protocol version knows; requests outside it are refused.
 * The `account.*` operations (v1.1) forward VERBATIM-validated payloads to the
 * trusted engine's entries of the same name — the bridge adds no account
 * logic, no second authority and no data transformation of its own.
 */
export const MOBILE_NATIVE_OPERATIONS = [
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
  ...(Object.keys(mobileFilesPayloads) as MobileFilesOperation[]),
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
  'meeting.get',
  'meeting.list',
  'meeting.command',
  'peer.command',
  'host.describe',
  'app.update',
  'host.events',
  'owner.bootstrap',
  'owner.current',
  'session.list',
  ...(Object.keys(mobilePersonalPayloads) as MobilePersonalOperation[]),
  'todo.capabilities',
  'todo.reminders.request',
  'todo.reminders.open',
  'todo.links',
  'todo.list',
  'todo.get',
  'todo.create',
  'todo.update',
  'todo.delete',
  'project.list',
  'project.get',
  'project.create',
  'project.update',
  'project.materials',
  'project.assign',
  'project.sessions',
  'project.sessionPages',
  'session.search',
  'session.create',
  'session.edit',
  'session.history',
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
  ...(Object.keys(mobilePluginPayloads) as MobilePluginOperation[]),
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
  'agent.catalog',
  'starmap.groups',
  'account.connection.list',
  'account.connection.authorization.start',
  'account.connection.authorization.status',
  'account.connection.authorization.cancel',
  'account.connection.preview',
  'account.connection.connect',
  'account.connection.revoke',
  'account.resources',
  'navigation.back.consume'
] as const;
export type MobileNativeOperation = (typeof MOBILE_NATIVE_OPERATIONS)[number];

/** Operations that subscribe through `stream()` only, never `request()`. */
export const MOBILE_NATIVE_STREAM_OPERATIONS = ['host.events'] as const;
export type MobileNativeStreamOperation = (typeof MOBILE_NATIVE_STREAM_OPERATIONS)[number];

/**
 * Capability vocabulary a host may report over `host.describe`: declared once
 * at the top of this module (`MobileNativeCapabilityName`, with the
 * `MobileHostCapability` back-compat alias); `secure_context` is deliberately
 * not reportable — it is a fact about the UI context
 * (`window.isSecureContext`), never something the native side can grant.
 */
export const MOBILE_NATIVE_CAPABILITY_NAMES: readonly MobileNativeCapabilityName[] = [
  'verified_mobile_runtime',
  'local_sqlite',
  'private_files',
  'os_secure_storage',
  'offline_pending_queue',
  'local_execution'
];

export interface MobileNativeProtocolVersion {
  readonly major: number;
  readonly minor: number;
}

/** Plain-object payloads only: no arrays, no scalars, no functions. */
export type MobileNativePayload = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

export type MobileNativeBridgeFailureCode =
  /** No carrier object exists — the default in every browser/desktop build. */
  | 'mobile_bridge_unavailable'
  /** The two ends speak different protocol majors; the call is refused. */
  | 'mobile_bridge_protocol_incompatible'
  /** An envelope failed structural validation (either direction). */
  | 'mobile_bridge_malformed_envelope'
  /** The serialized envelope exceeds the protocol byte bound. */
  | 'mobile_bridge_envelope_too_large'
  /** The operation name is outside the protocol vocabulary. */
  | 'mobile_bridge_unknown_operation'
  /** Known operation, but this host implements no native handler for it yet. */
  | 'mobile_bridge_operation_unavailable'
  /** A registered handler ran and failed; the typed reason is a fixed string. */
  | 'mobile_bridge_operation_failed'
  /** The caller aborted the request before a result arrived. */
  | 'mobile_bridge_cancelled'
  /** The carrier itself rejected or never answered the call. */
  | 'mobile_bridge_transport_failed'
  /** The host refused a stream resume cursor (expired/unknown/foreign). */
  | 'mobile_bridge_cursor_invalid'
  /** A response arrived that is not a valid envelope for this request. */
  | 'mobile_bridge_response_invalid'
  /** No answer within the deadline; the host was asked to cancel, not assumed stopped. */
  | 'mobile_bridge_deadline_exceeded';

export interface MobileNativeBridgeFailure {
  readonly code: MobileNativeBridgeFailureCode;
  /**
   * Bounded context from this module's own fixed explanations. It never
   * carries a native/carrier Error message, cause, path or token.
   */
  readonly detail?: string;
}

export class MobileNativeBridgeError extends Error {
  constructor(
    readonly code: MobileNativeBridgeFailureCode,
    readonly failure: MobileNativeBridgeFailure,
    options?: { cause?: unknown }
  ) {
    super(failure.detail ?? code, options);
    this.name = 'MobileNativeBridgeError';
  }
}

/** Only the original request failed validation. A failed response cannot prove non-delivery. */
export class MobileNativeRequestValidationError extends MobileNativeBridgeError {}

const MAX_DETAIL_CHARS = 200;

export function nativeBridgeFailure(
  code: MobileNativeBridgeFailureCode,
  detail?: string
): MobileNativeBridgeFailure {
  if (typeof detail !== 'string' || detail.length === 0) return { code };
  // Defense in depth: only fixed strings produced by this module reach here,
  // but the bound stays so a future caller cannot ship unbounded text.
  return { code, detail: detail.slice(0, MAX_DETAIL_CHARS) };
}

export function nativeBridgeError(
  code: MobileNativeBridgeFailureCode,
  detail?: string,
  options?: { cause?: unknown }
): MobileNativeBridgeError {
  return new MobileNativeBridgeError(code, nativeBridgeFailure(code, detail), options);
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

export interface MobileNativeRequestEnvelope {
  readonly kind: 'request';
  readonly protocol: MobileNativeProtocolVersion;
  /** Correlation key minted by the client (`nb-…`); never an entity ID. */
  readonly key: string;
  readonly operation: MobileNativeOperation;
  readonly payload: MobileNativePayload | null;
  /** Stream operations only: resume after this host-issued cursor. */
  readonly afterCursor?: string | null;
}

export interface MobileNativeResultEnvelope {
  readonly kind: 'result';
  readonly protocol: MobileNativeProtocolVersion;
  readonly key: string;
  readonly result: unknown;
}

export interface MobileNativeFailureEnvelope {
  readonly kind: 'failure';
  readonly protocol: MobileNativeProtocolVersion;
  /** Null when the request was too malformed to carry a readable key. */
  readonly key: string | null;
  readonly failure: MobileNativeBridgeFailure;
}

export type MobileNativeResponseEnvelope = MobileNativeResultEnvelope | MobileNativeFailureEnvelope;

/** Host→UI stream chunk; bound to the request it answers by `key`. */
export interface MobileNativeEventEnvelope {
  readonly kind: 'event';
  readonly key: string;
  /**
   * Ephemeral channel generation the host minted for THIS subscription at
   * acceptance: scoped to the accepting host instance and the negotiated
   * protocol, held in memory only — never a persisted data entity ID, never
   * an authorization credential. An event from an older generation or another
   * host instance is dropped even when its correlation key matches; a
   * matching key alone proves nothing about origin (see the module header —
   * none of this is authentication).
   */
  readonly channel: string;
  /** Host-issued opaque cursor; replay/resume boundary for this stream. */
  readonly cursor: string;
  readonly done: boolean;
  readonly event: unknown;
}

/**
 * v1.3/v1.4 host-initiated push: ONE hardware back intent. This is
 * deliberately NOT a stream event envelope (no key/channel/cursor — there
 * was no page request); it rides the carrier's `onEvent` listeners as a
 * fixed, typed object and is answered by the `navigation.back.consume`
 * request operation echoing the host-minted `requestId`. `issuedAt` (v1.4)
 * is the host's epoch-ms mint time: the page refuses to act on an intent
 * older than `MOBILE_NATIVE_BACK_DECISION_WINDOW_MS` because the native
 * side has already cleared it as UNKNOWN by then — acting on it would
 * desynchronize the page from the adapter's own decision. As everywhere in
 * this module, the shape check is not authentication — the native side only
 * pushes to the verified exact-origin main frame.
 */
export interface MobileNativeBackIntentEvent {
  readonly kind: 'navigation.back';
  /** Host-minted `nbk-` token; the page echoes it in the consume reply. */
  readonly requestId: string;
  /** Host epoch-ms mint time; bounds the intent's page-side validity. */
  readonly issuedAt: number;
}

export function isMobileNativeBackIntentEvent(
  value: unknown
): value is MobileNativeBackIntentEvent {
  return (
    isObject(value) &&
    value['kind'] === 'navigation.back' &&
    typeof value['requestId'] === 'string' &&
    BACK_REQUEST_ID_PATTERN.test(value['requestId']) &&
    typeof value['issuedAt'] === 'number' &&
    Number.isFinite(value['issuedAt'])
  );
}

/**
 * v1.4 host-initiated push: the host's authoritative keyboard (IME)
 * visibility, derived from real window insets — not a viewport guess. A
 * snapshot is pushed when the channel is earned and on every change, so a
 * fresh or rotated document learns the CURRENT state instead of waiting for
 * the next transition. Neutral by design: any host (Android now, iOS later)
 * may report it, and a page that never receives it keeps its browser
 * heuristic — the event never claims capabilities or drives navigation.
 */
export interface MobileNativeImeVisibilityEvent {
  readonly kind: 'ime.visibility';
  readonly open: boolean;
}

export function isMobileNativeImeVisibilityEvent(
  value: unknown
): value is MobileNativeImeVisibilityEvent {
  return (
    isObject(value) && value['kind'] === 'ime.visibility' && typeof value['open'] === 'boolean'
  );
}

/** Hints carry no data. Consumers re-read through the authorized operation. */
export type MobileNativeChangeHint = {
  readonly kind: 'session.changed' | 'session.preview' | 'todo.opened';
};
export type MobileNativePushEvent =
  MobileNativeBackIntentEvent | MobileNativeImeVisibilityEvent | MobileNativeChangeHint;

/**
 * The full event vocabulary a carrier's `onEvent` listener may receive:
 * stream event envelopes (answering a page request) plus the typed
 * host-initiated pushes. A listener that does not recognize a shape ignores
 * it — stream validation/isolation is unchanged and never widened.
 */
export type MobileNativeCarrierEvent = MobileNativeEventEnvelope | MobileNativePushEvent;

/** `ok:false` carries the typed protocol failure for the caller to answer with. */
export type MobileNativeValidation<T> =
  { ok: true; value: T } | { ok: false; failure: MobileNativeBridgeFailure };

// ---------------------------------------------------------------------------
// Shared validation (used by the client adapter AND the trusted host seam, so
// both ends enforce one contract)
// ---------------------------------------------------------------------------

const KEY_PATTERN = /^nb-[0-9a-f]{8,64}$/u;
const CHANNEL_PATTERN = /^nbc-[0-9a-f]{8,64}$/u;
const CURSOR_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const LABEL_PATTERN = /^[\w .-]{0,64}$/u;
/**
 * Correlation token a native host mints for ONE hardware back intent. The
 * `nbk-` prefix keeps it out of the request-key namespace (those are minted
 * by the page): the page may only ECHO a token the host itself issued, so a
 * crafted reply cannot preempt an intent that was never sent.
 */
const BACK_REQUEST_ID_PATTERN = /^nbk-[0-9a-f]{8,64}$/u;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Runtime-checked unsubscribe handle. A carrier returning any function is
 * callable; the predicate types it as `() => void` without a cast, so the
 * stored handle is safely typed at every call site.
 */
function isUnsubscribeHandle(value: unknown): value is () => void {
  return typeof value === 'function';
}

export function isValidNativeProtocolVersion(value: unknown): value is MobileNativeProtocolVersion {
  return (
    isObject(value) &&
    typeof value['major'] === 'number' &&
    Number.isSafeInteger(value['major']) &&
    value['major'] >= 1 &&
    typeof value['minor'] === 'number' &&
    Number.isSafeInteger(value['minor']) &&
    value['minor'] >= 0
  );
}

/**
 * UTF-8 byte size of the envelope as it crosses the bridge, or `null` when the
 * value is not serializable JSON (cycles, BigInt, functions): serialization
 * failures become typed validation failures at the call sites, never raw
 * runtime exceptions escaping into UI code.
 */
export function nativeBridgeEnvelopeBytes(envelope: unknown): number | null {
  try {
    const encoded = new TextEncoder().encode(JSON.stringify(envelope));
    return encoded.length;
  } catch {
    return null;
  }
}

function invalidDetail<T>(failure: MobileNativeBridgeFailure): MobileNativeValidation<T> {
  return { ok: false, failure };
}

/**
 * Structural walk of ONE payload value: counts object/array nodes (self and
 * descendants) and reports the deepest nesting level. Returns `null` for
 * non-plain structures (cycles, or containers created with a foreign
 * prototype) — the caller treats that as unbounded, i.e. malformed. Primitive
 * leaves cost nothing; a value that is only a primitive is a valid zero-node
 * walk. Exported so the trusted host seam enforces the same budget the client
 * adapter does before it forwards any payload onward.
 */
export function nativeBridgePayloadShape(
  value: unknown,
  maxNodes: number,
  maxDepth: number
): { nodes: number; depth: number } | null {
  let nodes = 0;
  const visit = (node: unknown, depth: number, seen: Set<object>): number | null => {
    if (node === null || typeof node !== 'object') return depth - 1;
    if (seen.has(node)) return null; // cycle → caller refuses
    const proto = Object.getPrototypeOf(node);
    const plain = proto === Object.prototype || proto === null;
    if (!plain && !Array.isArray(node)) return null;
    nodes += 1;
    if (nodes > maxNodes || depth > maxDepth) return null;
    seen.add(node);
    let deepest = depth;
    const children = Array.isArray(node)
      ? (node as unknown[])
      : Object.values(node as Record<string, unknown>);
    for (const child of children) {
      const childDepth = visit(child, depth + 1, seen);
      if (childDepth === null) return null;
      if (childDepth > deepest) deepest = childDepth;
    }
    seen.delete(node);
    return deepest;
  };
  const depth = visit(value, 0, new Set());
  if (depth === null) return null;
  return { nodes, depth };
}

export function validateMobileNativePayload(
  raw: unknown
): MobileNativeValidation<MobileNativePayload | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (!isObject(raw)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'payload must be a plain object or null'
      )
    );
  }
  const shape = nativeBridgePayloadShape(
    raw,
    MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_NODES,
    MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_DEPTH
  );
  if (shape === null) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        `payload exceeds the bridge structure budget (at most ${String(
          MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_NODES
        )} nodes, depth ${String(MOBILE_NATIVE_BRIDGE_MAX_PAYLOAD_DEPTH)}, no cycles)`
      )
    );
  }
  return { ok: true, value: raw };
}

function isNativeOperationName(value: string): value is MobileNativeOperation {
  return (MOBILE_NATIVE_OPERATIONS as readonly string[]).includes(value);
}

export function isMobileNativeStreamOperation(value: string): value is MobileNativeStreamOperation {
  return (MOBILE_NATIVE_STREAM_OPERATIONS as readonly string[]).includes(value);
}

/** Correlation-key syntax check shared with the trusted host seam. */
export function isValidNativeBridgeKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/** Bounded display-label syntax check shared with the trusted host seam. */
export function isValidNativeBridgeLabel(value: string): boolean {
  return LABEL_PATTERN.test(value);
}

/** Ephemeral channel-generation syntax check shared with the host seam. */
export function isValidNativeBridgeChannel(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL_PATTERN.test(value);
}

const includesValue = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

const isBoundedString = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Shared sequence-cursor ceiling for session reads (v1.5): inputSeq/previewSeq
 * cursors AND the `Number.MAX_SAFE_INTEGER` head-sentinel the shared UI sends
 * for "everything before now" (`useSessionView` first hydration and meeting
 * intelligence both issue `before: Number.MAX_SAFE_INTEGER`) are SAFE integers
 * by contract — the shared safe-integer cursor vocabulary, mirrored on the
 * Kotlin transport guard and the trusted wire's own 2^53-1 integer bound.
 * Capping these below the sentinel would reject every real initial timeline
 * load while mocked tests still pass; anything BEYOND a safe integer is still
 * refused (no such cursor can exist in the shared domain).
 */
const SESSION_SEQ_MAX = Number.MAX_SAFE_INTEGER;
export const mobileSessionItemsSchema = sessionItemsQuerySchema.extend({
  sessionId: z.string().min(8).max(64)
});

export const mobileGatewayKeyImportSchema = gatewayKeyTransferSchema
  .pick({ origin: true, ticket: true })
  .extend({
    providerKey: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    name: z.string().trim().min(1).max(256)
  });

export const mobileModelStatusSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(255)
    .refine((id) => id.trim().length > 0),
  status: z.enum(['enabled', 'disabled'])
});

/**
 * Strict per-operation payload schema. `host.describe` takes NO payload;
 * `host.events` takes null or `{ topic }` only; `owner.bootstrap` takes
 * null, `{}`, or `{ userAgent }` (≤256 chars, the only audit metadata a
 * device host may honestly attach); `owner.current` takes null.
 * `model.settings.get` takes null or `{ view: 'services' }`;
 * v1.2: `session.list` / `agent.catalog` take null;
 * `session.create` takes null or `{ title?, commandKey?, projectId? }`;
 * managed creation keeps the shared owner's retry and project authorization rules.
 * `session.history`
 * takes `{ sessionId }` with an optional integer `limit` (1..200);
 * (v1.5 widened `session.list` to also accept `{ cursor?, limit? }` — the
 * shared paging lane crosses verbatim instead of freezing a first page);
 * `model.settings.save` takes `{ defaultModelId }` (string, required) with an
 * optional `defaultModelName` string; `model.provider.save` takes
 * `{ providerKey, name, alias?, baseUrl }` to create or `{ providerId, ...patch }` to
 * update, with an OPTIONAL WRITE-ONLY `apiKey` (sealed in the native OS
 * keystore, never read back); `model.model.save` takes
 * `{ providerId, modelId, displayName?, contextLength?, maxOutputTokens? }`
 * or an isolated `{ id, status }` change.
 * v1.3: `navigation.back.consume` takes EXACTLY `{ requestId, consumed }`,
 * where `requestId` is a host-minted `nbk-` token being echoed back — the
 * page invents no token and attaches nothing else to the reply.
 * v1.5 adds the conversation-slice operations the SHARED session UI drives:
 * `session.draft.create` and `runtime.modes` take NO payload;
 * `session.submission.status` takes `{ token }` (string 16..200);
 * `session.control` takes `{ sessionId, controlToken, action, ... }` with the
 * frozen control vocabulary (stop/continue/cancel_queued/edit_queued/steer_queued);
 * `session.detail` takes `{ sessionId, afterInputSeq?, limit?, pendingOnly? }`;
 * `session.items` takes a sessionId and the shared timeline query;
 * `session.events` takes `{ sessionId, cursor?, previewSeq?, limit? }` (the
 * merged durable-page + bounded-preview poll); and `session.input.submit`
 * takes the CANONICAL submission body: after the finite transport bounds and
 * a frozen TOP-LEVEL key allowlist, the payload is validated by the SAME
 * shared `sessionSubmissionRequestSchema` the trusted entry and the desktop
 * route parse (one business schema; no hand-mirrored nested duplicate), and
 * crosses VERBATIM.
 * v1.7 adds the authorized-model operations: `model.default.get` takes NO
 * payload; `model.catalog` takes null or `{ view?, operation? }` with the
 * route's frozen values (each optional field NULL EQUALS ABSENT, and the
 * trusted entry applies the route's own defaulting); `model.default.save`
 * takes EXACTLY `{ defaultModelId }` (string 1..256 — the shared
 * preferenceUpdateSchema bound).
 * NULL EQUALS ABSENT for every optional field of the operations this module
 * validates by hand — the native validator mirrors those rules exactly.
 * `session.input.submit` instead follows the canonical schema exactly as the
 * desktop HTTP route does (an explicit null is a validation failure there
 * too). `model.settings.save` accepts no `apiKey` (provider keys belong to
 * `model.provider.save` only). Unknown fields are refused. There is
 * deliberately no generic passthrough: a payload this protocol has not
 * frozen is malformed, not best-effort accepted.
 */
export function validateMobileNativeOperationPayload(
  operation: MobileNativeOperation,
  payload: MobileNativePayload | null
): MobileNativeValidation<MobileNativePayload | null> {
  if (Object.hasOwn(mobilePluginPayloads, operation)) {
    const parsed = mobilePluginPayloads[operation as MobilePluginOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid plugin request')
        );
  }
  if (Object.hasOwn(mobileDeviceExecutionPayloads, operation)) {
    const parsed = mobileDeviceExecutionPayloads[
      operation as MobileDeviceExecutionOperation
    ].safeParse(payload ?? {});
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'Invalid device execution request'
          )
        );
  }
  if (Object.hasOwn(mobileOfficePayloads, operation)) {
    const parsed = mobileOfficePayloads[operation as MobileOfficeOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid Office request')
        );
  }
  if (Object.hasOwn(mobileFilesPayloads, operation)) {
    const parsed = mobileFilesPayloads[operation as MobileFilesOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid file request')
        );
  }
  if (Object.hasOwn(mobileTransferPayloads, operation)) {
    const parsed = mobileTransferPayloads[operation as MobileTransferOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid result transfer request')
        );
  }
  if (Object.hasOwn(mobileMemoryPayloads, operation)) {
    const parsed = mobileMemoryPayloads[operation as MobileMemoryOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid memory request')
        );
  }
  if (Object.hasOwn(mobilePersonalPayloads, operation)) {
    const parsed = mobilePersonalPayloads[operation as MobilePersonalOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid todo request')
        );
  }
  if (Object.hasOwn(mobileTodoPayloads, operation)) {
    const parsed = mobileTodoPayloads[operation as MobileTodoOperation].safeParse(payload ?? {});
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid todo request')
        );
  }
  if (Object.hasOwn(mobileCapabilityPayloads, operation)) {
    const parsed = mobileCapabilityPayloads[operation as MobileCapabilityOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'Invalid permission activity request'
          )
        );
  }
  if (Object.hasOwn(mobileControlPayloads, operation)) {
    const parsed = mobileControlPayloads[operation as MobileControlOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid control request')
        );
  }
  if (Object.hasOwn(mobileDevicePayloads, operation)) {
    const parsed = mobileDevicePayloads[operation as MobileDeviceOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid device request')
        );
  }
  if (Object.hasOwn(mobileAttachmentPayloads, operation)) {
    const parsed =
      mobileAttachmentPayloads[operation as MobileAttachmentOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid attachment request')
        );
  }
  if (Object.hasOwn(mobileSpeechPayloads, operation)) {
    const parsed = mobileSpeechPayloads[operation as MobileSpeechOperation].safeParse(
      payload ?? {}
    );
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid speech request')
        );
  }
  if (Object.hasOwn(mobileMeetingPayloads, operation)) {
    const parsed = mobileMeetingPayloads[operation as MobileMeetingOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid meeting request')
        );
  }
  if (operation === 'starmap.groups') {
    const parsed = starmapGroupCommandSchema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid agent group command')
        );
  }
  if (operation === 'peer.command') {
    const parsed = mobilePeerCommandSchema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid device command')
        );
  }
  if (Object.hasOwn(mobileNavigationPayloads, operation)) {
    const parsed =
      mobileNavigationPayloads[operation as MobileNavigationOperation].safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid navigation request')
        );
  }
  if (operation === 'app.update') {
    const parsed = mobileUpdateRequestSchema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid update request')
        );
  }
  if (operation === 'host.describe') {
    if (payload !== null) {
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', 'host.describe takes no payload')
      );
    }
    return { ok: true, value: null };
  }
  if (operation === 'account.resources') {
    const parsed = accountResourceCommandSchema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'Invalid account resource request'
          )
        );
  }
  if (
    operation === 'model.settings.get' &&
    payload?.['view'] === 'services' &&
    Object.keys(payload).length === 1
  )
    return { ok: true, value: payload };
  if (
    operation === 'owner.current' ||
    operation === 'session.draft.create' ||
    operation === 'session.commands' ||
    operation === 'runtime.ui.snapshot' ||
    operation === 'runtime.modes' ||
    operation === 'model.settings.get' ||
    operation === 'model.default.get' ||
    operation === 'agent.catalog' ||
    operation === 'account.connection.list' ||
    operation === 'account.connection.authorization.status' ||
    operation === 'account.connection.authorization.cancel'
  ) {
    if (payload !== null) {
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', `${operation} takes no payload`)
      );
    }
    return { ok: true, value: null };
  }
  if (operation === 'account.connection.authorization.start') {
    // FINITE transport bound only: a non-empty bounded origin string. Whether
    // the origin is an admissible HTTPS service is the shared flow core's
    // decision (authorizationOrigin), never this validator's.
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'account.connection.authorization.start requires { origin }'
        )
      );
    }
    const keys = Object.keys(payload);
    if (keys.length !== 1 || keys[0] !== 'origin' || !isBoundedString(payload['origin'], 1, 2048)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'account.connection.authorization.start requires a bounded origin field (1..2048 chars)'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'account.connection.preview' || operation === 'account.connection.connect') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          `${operation} requires { authorizationCode }`
        )
      );
    }
    const keys = Object.keys(payload);
    if (keys.some((key) => key !== 'authorizationCode' && key !== 'confirmAccountId')) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          `${operation} accepts only authorizationCode and confirmAccountId`
        )
      );
    }
    if (!isBoundedString(payload['authorizationCode'], 1, 4096)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          `${operation} requires a bounded authorizationCode field (1..4096 chars)`
        )
      );
    }
    const confirmAccountId = payload['confirmAccountId'];
    if (
      confirmAccountId !== undefined &&
      confirmAccountId !== null &&
      !isBoundedString(confirmAccountId, 1, 256)
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          `${operation} confirmAccountId must be a bounded non-empty string`
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'account.connection.revoke') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'account.connection.revoke requires { connectionId }'
        )
      );
    }
    const keys = Object.keys(payload);
    if (
      keys.length !== 1 ||
      keys[0] !== 'connectionId' ||
      !isBoundedString(payload['connectionId'], 1, 128)
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'account.connection.revoke requires a bounded connectionId field (1..128 chars)'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (Object.hasOwn(mobileSessionActionPayloads, operation)) {
    const schema =
      mobileSessionActionPayloads[operation as keyof typeof mobileSessionActionPayloads];
    const parsed = schema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', `Invalid ${operation} request`)
        );
  }
  if (operation === 'session.list') {
    if (!mobileSessionListSchema.safeParse(payload ?? {}).success) {
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid session.list query')
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'session.create') {
    if (payload === null) return { ok: true, value: null };
    if (!mobileSessionCreateSchema.safeParse(payload).success) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'session.create requires a bounded title, commandKey and optional projectId'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'session.edit') {
    if (!mobileSessionEditSchema.safeParse(payload).success)
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid session edit')
      );
    return { ok: true, value: payload };
  }
  if (operation === 'session.history') {
    if (!mobileSessionHistorySchema.safeParse(payload).success)
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid session history request')
      );
    return { ok: true, value: payload };
  }
  if (operation === 'session.submission.status') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'session.submission.status requires { token }'
        )
      );
    }
    const keys = Object.keys(payload);
    if (keys.length !== 1 || keys[0] !== 'token' || !isBoundedString(payload['token'], 1, 200)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'session.submission.status requires a bounded token field'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'session.control') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'session.control requires an object payload'
        )
      );
    }
    const controlFail = (detail: string): MobileNativeValidation<MobileNativePayload | null> =>
      invalidDetail(nativeBridgeFailure('mobile_bridge_malformed_envelope', detail));
    const keys = Object.keys(payload);
    if (
      keys.some(
        (key) =>
          ![
            'sessionId',
            'controlToken',
            'action',
            'expectedControlRevision',
            'inputId',
            'targetRunId',
            'text',
            'scope',
            'beforeInputId'
          ].includes(key)
      )
    ) {
      return controlFail(
        'session.control accepts only sessionId/controlToken/action/expectedControlRevision/inputId/targetRunId/text/scope/beforeInputId'
      );
    }
    if (!isBoundedString(payload['sessionId'], 8, 64)) {
      return controlFail('session.control requires a bounded sessionId');
    }
    if (!isBoundedString(payload['controlToken'], 1, 256)) {
      return controlFail('session.control requires a bounded controlToken');
    }
    const action = payload['action'];
    if (
      !includesValue(
        [
          'stop',
          'continue',
          'cancel_queued',
          'edit_queued',
          'steer_queued',
          'send_queued',
          'reorder_queued'
        ] as const,
        action
      )
    ) {
      return controlFail(
        'session.control action must be stop, continue, cancel_queued, edit_queued, steer_queued, send_queued or reorder_queued'
      );
    }
    const revision = payload['expectedControlRevision'];
    if (revision !== undefined && revision !== null && !isNonNegativeInt(revision)) {
      return controlFail('session.control expectedControlRevision must be a non-negative integer');
    }
    const inputId = payload['inputId'];
    if (inputId !== undefined && inputId !== null && !isBoundedString(inputId, 1, 128)) {
      return controlFail('session.control inputId must be a bounded id string');
    }
    const targetRunId = payload['targetRunId'];
    if (
      action === 'steer_queued' &&
      (!isBoundedString(targetRunId, 1, 128) ||
        !isBoundedString(inputId, 1, 128) ||
        !isNonNegativeInt(revision))
    )
      return controlFail(
        'session.control steer_queued requires inputId, targetRunId and expectedControlRevision'
      );
    const text = payload['text'];
    if (
      text !== undefined &&
      text !== null &&
      (typeof text !== 'string' || text.length > 100_000)
    ) {
      return controlFail('session.control text must be a bounded string when present');
    }
    const scope = payload['scope'];
    if (
      scope !== undefined &&
      scope !== null &&
      !includesValue(['session', 'run'] as const, scope)
    ) {
      return controlFail('session.control scope must be session or run');
    }
    if (
      (action === 'cancel_queued' || action === 'edit_queued') &&
      (inputId === undefined || inputId === null)
    ) {
      return controlFail('session.control requires inputId for cancel_queued/edit_queued');
    }
    if (action === 'edit_queued' && (text === undefined || text === null)) {
      return controlFail('session.control requires text for edit_queued');
    }
    if (
      (action === 'send_queued' || action === 'reorder_queued') &&
      (!isBoundedString(inputId, 1, 128) || !isNonNegativeInt(revision))
    )
      return controlFail(`session.control ${action} requires inputId and expectedControlRevision`);
    const beforeInputId = payload['beforeInputId'];
    if (
      action === 'reorder_queued' &&
      beforeInputId !== null &&
      !isBoundedString(beforeInputId, 1, 128)
    ) {
      return controlFail('session.control reorder_queued requires beforeInputId or null');
    }
    return { ok: true, value: payload };
  }
  if (
    operation === 'session.contextStatistics' ||
    operation === 'session.planReview' ||
    operation === 'session.detail' ||
    operation === 'session.items' ||
    operation === 'session.events'
  ) {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          `${operation} requires { sessionId }`
        )
      );
    }
    const fail = (detail: string): MobileNativeValidation<MobileNativePayload | null> =>
      invalidDetail(nativeBridgeFailure('mobile_bridge_malformed_envelope', detail));
    const keys = Object.keys(payload);
    if (operation === 'session.items') {
      return mobileSessionItemsSchema.safeParse(payload).success
        ? { ok: true, value: payload }
        : fail('Invalid session.items query');
    }
    if (operation === 'session.planReview' || operation === 'session.contextStatistics') {
      if (keys.length !== 1 || !isBoundedString(payload['sessionId'], 8, 64))
        return fail(`${operation} accepts only a bounded sessionId`);
      return { ok: true, value: payload };
    }
    const allowed =
      operation === 'session.detail'
        ? ['sessionId', 'afterInputSeq', 'limit', 'pendingOnly']
        : ['sessionId', 'cursor', 'previewSeq', 'limit', 'from'];
    if (keys.some((key) => !allowed.includes(key))) {
      return fail(`${operation} accepts only ${allowed.join('/')}`);
    }
    if (!isBoundedString(payload['sessionId'], 8, 64)) {
      return fail(`${operation} requires a bounded sessionId`);
    }
    const optionalInt = (key: string, min: number, max: number): boolean => {
      const value = payload[key];
      if (value === undefined || value === null) return true;
      return (
        typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
      );
    };
    if (operation === 'session.detail') {
      if (!optionalInt('afterInputSeq', 0, SESSION_SEQ_MAX) || !optionalInt('limit', 1, 1000)) {
        return fail('session.detail afterInputSeq/limit must be bounded integers');
      }
      const pendingOnly = payload['pendingOnly'];
      if (pendingOnly !== undefined && pendingOnly !== null && typeof pendingOnly !== 'boolean') {
        return fail('session.detail pendingOnly must be a boolean when present');
      }
    } else {
      if (!optionalInt('previewSeq', 0, SESSION_SEQ_MAX) || !optionalInt('limit', 1, 100)) {
        return fail('session.events previewSeq/limit must be bounded integers');
      }
      const cursor = payload['cursor'];
      if (cursor !== undefined && cursor !== null && !isBoundedString(cursor, 1, 512)) {
        return fail('session.events cursor must be a bounded non-empty string');
      }
      const from = payload['from'];
      if (from !== undefined && from !== null && !includesValue(['head'] as const, from)) {
        return fail('session.events from must be head when present');
      }
    }
    return { ok: true, value: payload };
  }
  if (operation === 'session.input.submit') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'session.input.submit requires a submission payload'
        )
      );
    }
    const submitFail = (detail: string): MobileNativeValidation<MobileNativePayload | null> =>
      invalidDetail(nativeBridgeFailure('mobile_bridge_malformed_envelope', detail));
    const keys = Object.keys(payload);
    if (keys.some((key) => !Object.hasOwn(sessionSubmissionRequestSchema.shape, key))) {
      return submitFail(
        'session.input.submit accepts only the canonical submission fields (sessionSubmissionRequestSchema)'
      );
    }
    // Forward the original body so schema defaults cannot alter a retry's payload digest.
    const parsed = sessionSubmissionRequestSchema.safeParse(payload);
    if (parsed.success && parsed.data.budget)
      return submitFail('Model budgets require a metered host');
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path?.length ? ` at ${issue.path.join('.')}` : '';
      return submitFail(
        `session.input.submit failed the canonical submission contract${where}: ${issue?.message ?? 'unknown'}`
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'model.provider.importGateway') {
    const parsed = mobileGatewayKeyImportSchema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid gateway key import')
        );
  }
  if (operation === 'model.provider.save') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.provider.save requires a provider payload'
        )
      );
    }
    const keys = Object.keys(payload);
    const allowed = ['providerId', 'providerKey', 'name', 'alias', 'baseUrl', 'apiKey', 'status'];
    if (keys.some((key) => !allowed.includes(key))) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.provider.save accepts only providerId/providerKey/name/alias/baseUrl/apiKey/status'
        )
      );
    }
    const has = (key: string): boolean => payload[key] !== undefined && payload[key] !== null;
    for (const key of keys) {
      const value = payload[key];
      if (value === null) continue; // null equals absent for optional fields
      if (key === 'apiKey') {
        if (typeof value !== 'string' || value.length < 8 || value.length > 4096) {
          return invalidDetail(
            nativeBridgeFailure(
              'mobile_bridge_malformed_envelope',
              'model.provider.save apiKey must be a string of 8..4096 characters'
            )
          );
        }
      } else if (typeof value !== 'string' || value.length === 0) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `model.provider.save ${key} must be a non-empty string when present`
          )
        );
      }
    }
    const alias = payload['alias'];
    if (typeof alias === 'string' && (!alias.trim() || alias.trim().length > 256)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.provider.save alias must be 1..256 characters'
        )
      );
    }
    const creating = !has('providerId');
    if (creating) {
      if (!has('providerKey') || !has('name') || !has('baseUrl')) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'model.provider.save create requires providerKey, name and baseUrl'
          )
        );
      }
      const providerKey = payload['providerKey'];
      if (typeof providerKey !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(providerKey)) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'model.provider.save providerKey must be a lowercase slug'
          )
        );
      }
      const baseUrl = payload['baseUrl'];
      if (typeof baseUrl !== 'string' || !/^https?:\/\/[^\s]{1,500}$/u.test(baseUrl)) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'model.provider.save baseUrl must be an http(s) URL'
          )
        );
      }
    } else if (has('providerKey')) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.provider.save cannot change providerKey; providerId addresses the row'
        )
      );
    }
    const status = payload['status'];
    if (status !== undefined && status !== null && status !== 'active' && status !== 'disabled') {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.provider.save status must be active or disabled'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'model.provider.discover') {
    if (
      payload === null ||
      Object.keys(payload).some((key) => key !== 'providerId' && key !== 'protocol') ||
      !isBoundedString(payload['providerId'], 1, 256) ||
      (payload['protocol'] !== undefined && !isSetupLanguageProtocol(payload['protocol']))
    ) {
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid model discovery request')
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'model.model.save') {
    if (payload && 'status' in payload) {
      const parsed = mobileModelStatusSchema.safeParse(payload);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : invalidDetail(
            nativeBridgeFailure('mobile_bridge_malformed_envelope', 'Invalid model status change')
          );
    }
    if (
      payload &&
      (['id', 'upstreamModelId'].some(
        (key) => payload[key] != null && !isBoundedString(payload[key], 1, 255)
      ) ||
        (payload['protocol'] != null && !isDeviceSetupProtocol(payload['protocol'])))
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'Invalid model identifier or protocol'
        )
      );
    }

    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.model.save requires { providerId, modelId }'
        )
      );
    }
    const keys = Object.keys(payload);
    const allowed = [
      'id',
      'providerId',
      'modelId',
      'upstreamModelId',
      'protocol',
      'displayName',
      'contextLength',
      'maxOutputTokens'
    ];
    if (keys.some((key) => !allowed.includes(key))) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.model.save accepts only providerId/modelId/displayName/contextLength/maxOutputTokens'
        )
      );
    }
    for (const key of ['providerId', 'modelId', 'displayName']) {
      const value = payload[key];
      if (value === null || value === undefined) {
        if (key === 'displayName') continue; // optional
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `model.model.save requires a non-empty ${key}`
          )
        );
      }
      if (key === 'displayName' && compatibleTextSchema(200).safeParse(value).success) continue;
      if (typeof value !== 'string' || value.length === 0) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `model.model.save ${key} must be a non-empty string`
          )
        );
      }
      if (key === 'modelId' && value.length > 255) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'model.model.save modelId must be at most 255 characters'
          )
        );
      }
      if (key === 'displayName' && value.length > 200) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            'model.model.save displayName must be at most 200 characters'
          )
        );
      }
    }
    for (const key of ['contextLength', 'maxOutputTokens']) {
      const value = payload[key];
      if (value === undefined || value === null) continue;
      if (
        !Number.isSafeInteger(value) ||
        (value as number) <= 0 ||
        (value as number) > 10_000_000
      ) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `model.model.save ${key} must be a positive integer when present`
          )
        );
      }
    }
    return { ok: true, value: payload };
  }
  if (operation === 'model.settings.save' || operation === 'model.default.save') {
    const schema =
      operation === 'model.settings.save'
        ? mobileModelSettingsSaveSchema
        : mobileModelDefaultSaveSchema;
    const parsed = schema.safeParse(payload);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalidDetail(
          nativeBridgeFailure('mobile_bridge_malformed_envelope', `${operation} invalid payload`)
        );
  }
  if (operation === 'model.check') {
    if (payload === null) return { ok: true, value: null };
    if (
      Object.keys(payload).some((key) => key !== 'modelId') ||
      (payload['modelId'] !== undefined &&
        (!isBoundedString(payload['modelId'], 1, 256) || !(payload['modelId'] as string).trim()))
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.check accepts only an optional modelId'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'model.catalog') {
    // The desktop `GET /api/self/v1/models` query vocabulary, frozen: null is
    // the whole query absent; otherwise only `view`/`operation` may appear,
    // each null-or-absent or one of the route's frozen values. Defaulting is
    // the trusted entry's (the route's own), never a guess here.
    if (payload === null) return { ok: true, value: null };
    const keys = Object.keys(payload);
    if (keys.some((key) => key !== 'view' && key !== 'operation')) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.catalog payload accepts only view and operation'
        )
      );
    }
    const view = payload['view'];
    if (
      view !== undefined &&
      view !== null &&
      (typeof view !== 'string' ||
        (view !== 'full' && view !== 'authoring' && view !== 'execution'))
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.catalog view must be full, authoring or execution when present'
        )
      );
    }
    const catalogOperation = payload['operation'];
    if (
      catalogOperation !== undefined &&
      catalogOperation !== null &&
      (typeof catalogOperation !== 'string' ||
        (catalogOperation !== 'language' &&
          catalogOperation !== 'embedding' &&
          catalogOperation !== 'all'))
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'model.catalog operation must be language, embedding or all when present'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'navigation.back.consume') {
    if (payload === null) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'navigation.back.consume requires { requestId, consumed }'
        )
      );
    }
    const keys = Object.keys(payload);
    if (
      keys.length !== 2 ||
      keys.some((key) => key !== 'requestId' && key !== 'consumed') ||
      typeof payload['requestId'] !== 'string' ||
      !BACK_REQUEST_ID_PATTERN.test(payload['requestId']) ||
      typeof payload['consumed'] !== 'boolean'
    ) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'navigation.back.consume accepts only a host-issued nbk- requestId and a consumed boolean'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (operation === 'owner.bootstrap') {
    if (payload === null) return { ok: true, value: null };
    const keys = Object.keys(payload);
    // `{}` is the exact same call as null (no audit metadata); the native
    // mirror accepts it identically.
    if (keys.length === 0) return { ok: true, value: null };
    if (keys.length > 1 || keys[0] !== 'userAgent') {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'owner.bootstrap payload accepts at most a userAgent field'
        )
      );
    }
    const userAgent = payload['userAgent'];
    if (typeof userAgent !== 'string' || userAgent.length > 256) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'userAgent must be a string of at most 256 characters'
        )
      );
    }
    return { ok: true, value: payload };
  }
  if (payload === null) return { ok: true, value: null };
  const keys = Object.keys(payload);
  const onlyKey = keys[0];
  if (keys.length > 1 || onlyKey !== 'topic') {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'host.events payload accepts at most a topic field'
      )
    );
  }
  const topic = payload['topic'];
  if (typeof topic !== 'string' || topic.length < 1 || topic.length > 128) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'topic must be a string of 1 to 128 characters'
      )
    );
  }
  return { ok: true, value: payload };
}

export function validateMobileNativeRequestEnvelope(
  raw: unknown
): MobileNativeValidation<MobileNativeRequestEnvelope> {
  if (!isObject(raw) || raw['kind'] !== 'request') {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'request envelope must be an object with kind "request"'
      )
    );
  }
  if (!isValidNativeProtocolVersion(raw['protocol'])) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'request envelope protocol must be {major, minor}'
      )
    );
  }
  const key = raw['key'];
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'request envelope key must be an nb- correlation key'
      )
    );
  }
  const operation = raw['operation'];
  if (typeof operation !== 'string' || !isNativeOperationName(operation)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_unknown_operation',
        `operation is outside the protocol vocabulary (v${MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR}.${MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR})`
      )
    );
  }
  const payload = validateMobileNativePayload(raw['payload']);
  if (!payload.ok) return { ok: false, failure: payload.failure };
  const afterCursor = raw['afterCursor'];
  if (afterCursor !== undefined && afterCursor !== null) {
    if (typeof afterCursor !== 'string' || !CURSOR_PATTERN.test(afterCursor)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'afterCursor must be a host-issued cursor string'
        )
      );
    }
  }
  return {
    ok: true,
    value: {
      kind: 'request',
      protocol: raw['protocol'],
      key,
      operation,
      payload: payload.value,
      ...(afterCursor === undefined ? {} : { afterCursor })
    }
  };
}

const FAILURE_CODES: readonly MobileNativeBridgeFailureCode[] = [
  'mobile_bridge_unavailable',
  'mobile_bridge_protocol_incompatible',
  'mobile_bridge_malformed_envelope',
  'mobile_bridge_envelope_too_large',
  'mobile_bridge_unknown_operation',
  'mobile_bridge_operation_unavailable',
  'mobile_bridge_operation_failed',
  'mobile_bridge_cancelled',
  'mobile_bridge_transport_failed',
  'mobile_bridge_cursor_invalid',
  'mobile_bridge_response_invalid',
  'mobile_bridge_deadline_exceeded'
];

function isNativeFailureCode(value: string): value is MobileNativeBridgeFailureCode {
  return (FAILURE_CODES as readonly string[]).includes(value);
}

function isValidFailure(raw: unknown): raw is MobileNativeBridgeFailure {
  if (!isObject(raw)) return false;
  const code = raw['code'];
  if (typeof code !== 'string' || !isNativeFailureCode(code)) return false;
  const detail = raw['detail'];
  return detail === undefined || typeof detail === 'string';
}

/**
 * Validates a response envelope against the request that produced it: shape,
 * correlation (INTEGRITY: a response is bound to its own request's key — this
 * is not authentication, see the module header) and protocol major.
 */
export function validateMobileNativeResponseEnvelope(
  raw: unknown,
  requestKey: string
): MobileNativeValidation<MobileNativeResponseEnvelope> {
  if (!isObject(raw) || (raw['kind'] !== 'result' && raw['kind'] !== 'failure')) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_response_invalid',
        'response must be a result or failure envelope'
      )
    );
  }
  if (!isValidNativeProtocolVersion(raw['protocol'])) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_response_invalid',
        'response envelope protocol must be {major, minor}'
      )
    );
  }
  const protocol = raw['protocol'];
  if (protocol['major'] !== MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_protocol_incompatible',
        `host speaks protocol v${String(protocol['major'])}.${String(protocol['minor'])}, client speaks v${MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR}.${MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR}`
      )
    );
  }
  const key = raw['key'];
  if (typeof key !== 'string' || key !== requestKey) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_response_invalid',
        'response key does not match the request key'
      )
    );
  }
  if (raw['kind'] === 'result') {
    // The field must be present (null is a legitimate value; absent is not).
    if (!('result' in raw)) {
      return invalidDetail(
        nativeBridgeFailure('mobile_bridge_response_invalid', 'result envelope carries no result')
      );
    }
    return {
      ok: true,
      value: {
        kind: 'result',
        protocol,
        key,
        result: raw['result']
      }
    };
  }
  if (!isValidFailure(raw['failure'])) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_response_invalid',
        'failure envelope carries no typed failure'
      )
    );
  }
  return {
    ok: true,
    value: {
      kind: 'failure',
      protocol,
      key,
      failure: nativeBridgeFailure(raw['failure'].code, raw['failure'].detail)
    }
  };
}

export function validateMobileNativeEventEnvelope(
  raw: unknown
): MobileNativeValidation<MobileNativeEventEnvelope> {
  if (!isObject(raw) || raw['kind'] !== 'event') {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'event must be an object with kind "event"'
      )
    );
  }
  const key = raw['key'];
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'event key must be an nb- correlation key'
      )
    );
  }
  const channel = raw['channel'];
  if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'event channel must be an nbc- channel generation'
      )
    );
  }
  const cursor = raw['cursor'];
  if (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor)) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'event cursor must be a non-empty bounded string'
      )
    );
  }
  const done = raw['done'];
  if (typeof done !== 'boolean') {
    return invalidDetail(
      nativeBridgeFailure('mobile_bridge_malformed_envelope', 'event done must be a boolean')
    );
  }
  return {
    ok: true,
    value: {
      kind: 'event',
      key,
      channel,
      cursor,
      done,
      event: raw['event'] === undefined ? null : raw['event']
    }
  };
}

/**
 * Validates a stream subscription acceptance: the request must be answered
 * with a result object carrying a fresh `channel` generation minted by the
 * accepting host instance. The channel binds later events to THIS acceptance
 * (host instance + negotiated protocol); it is ephemeral in-memory
 * correlation state — not an entity ID, not a credential — and events from
 * any other generation are never delivered.
 */
export function validateMobileNativeStreamAcceptance(raw: unknown): MobileNativeValidation<string> {
  if (
    !isObject(raw) ||
    typeof raw['channel'] !== 'string' ||
    !CHANNEL_PATTERN.test(raw['channel'])
  ) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_response_invalid',
        'the stream acceptance carries no valid channel generation'
      )
    );
  }
  return { ok: true, value: raw['channel'] };
}

/** What `host.describe` answers: protocol, capabilities, display label. */
export interface MobileNativeHostDescription {
  readonly protocol: MobileNativeProtocolVersion;
  /** Only vocabulary names; anything else is refused as malformed. */
  readonly capabilities: Partial<Record<MobileNativeCapabilityName, boolean>>;
  /** Display-only platform label (e.g. "android" / "ios"); no paths or versions. */
  readonly platformLabel?: string;
}

export function validateMobileNativeHostDescription(
  raw: unknown
): MobileNativeValidation<MobileNativeHostDescription> {
  if (!isObject(raw)) {
    return invalidDetail(
      nativeBridgeFailure('mobile_bridge_malformed_envelope', 'host description must be an object')
    );
  }
  if (!isValidNativeProtocolVersion(raw['protocol'])) {
    return invalidDetail(
      nativeBridgeFailure(
        'mobile_bridge_malformed_envelope',
        'host description protocol must be {major, minor}'
      )
    );
  }
  const capabilities: Partial<Record<MobileNativeCapabilityName, boolean>> = {};
  const rawCapabilities = raw['capabilities'];
  if (rawCapabilities !== undefined && rawCapabilities !== null) {
    if (!isObject(rawCapabilities)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'host capabilities must be an object'
        )
      );
    }
    for (const [name, value] of Object.entries(rawCapabilities)) {
      // `secure_context` and invented names are refused outright: the bridge
      // is not a surface for a host (or a page) to mint capability words.
      if (!(MOBILE_NATIVE_CAPABILITY_NAMES as readonly string[]).includes(name)) {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `capability name is outside the bridge vocabulary: ${name.slice(0, 40)}`
          )
        );
      }
      if (typeof value !== 'boolean') {
        return invalidDetail(
          nativeBridgeFailure(
            'mobile_bridge_malformed_envelope',
            `capability ${name} must be a boolean`
          )
        );
      }
      capabilities[name as MobileNativeCapabilityName] = value;
    }
  }
  const platformLabel = raw['platformLabel'];
  if (platformLabel !== undefined && platformLabel !== null) {
    if (typeof platformLabel !== 'string' || !LABEL_PATTERN.test(platformLabel)) {
      return invalidDetail(
        nativeBridgeFailure(
          'mobile_bridge_malformed_envelope',
          'platformLabel must be a short identifier label'
        )
      );
    }
  }
  return {
    ok: true,
    value: {
      protocol: raw['protocol'],
      capabilities,
      ...(platformLabel === undefined || platformLabel === null ? {} : { platformLabel })
    }
  };
}

// ---------------------------------------------------------------------------
// Carrier
// ---------------------------------------------------------------------------

/** The one object a native shell injects; every method is asynchronous. */
export interface MobileNativeBridgeCarrier {
  readonly changeHints?: boolean;
  /** Sends one request envelope and resolves the response envelope. */
  request(envelope: MobileNativeRequestEnvelope): Promise<unknown>;
  /** Optional; absent means cancellation is local-only (still typed). */
  cancel?(requestKey: string): void;
  /**
   * Optional stream channel. Must support concurrent listeners; a platform
   * shim multiplexes if the native side has a single callback slot. May
   * invoke a listener synchronously during registration. A listener may
   * receive ANY carrier event — stream envelopes for its own requests and
   * the typed host-initiated pushes (v1.3/v1.4); unknown shapes are ignored.
   */
  onEvent?(listener: (event: MobileNativeCarrierEvent) => void): () => void;
}

/**
 * Reads the carrier only when it is shaped like one, mirroring
 * `readHostBridge` for the desktop bridge. This is a shape check, NOT
 * authentication: it prevents crashes on partial objects in any context, and
 * proves nothing about who provided the object — origin/frame/packaged-source
 * verification is the native side's mandatory job.
 */
export function readNativeBridgeCarrier(
  target: unknown = globalThis
): MobileNativeBridgeCarrier | null {
  if (target === null || typeof target !== 'object') return null;
  const candidate = (target as Record<string, unknown>)[MOBILE_NATIVE_BRIDGE_CARRIER_KEY];
  if (candidate === null || typeof candidate !== 'object') return null;
  if (typeof (candidate as Record<string, unknown>)['request'] !== 'function') return null;
  return candidate as MobileNativeBridgeCarrier;
}

// ---------------------------------------------------------------------------
// Client adapter
// ---------------------------------------------------------------------------

/** Correlation keys are `nb-` prefixed random hex; never secrets, never IDs. */
function createDefaultNativeBridgeKey(): string {
  const bytes = new Uint8Array(16);
  const random = globalThis.crypto;
  if (random?.getRandomValues) {
    random.getRandomValues(bytes);
  } else {
    // Correlation only (the existing client idempotency fallback pattern):
    // not used for any secret, so a weaker source is acceptable and bounded.
    const fallback = `${Date.now()}-${Math.random()}`;
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = fallback.charCodeAt(index % fallback.length) ^ index;
    }
  }
  return `nb-${Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')}`;
}

export interface MobileNativeBridgeOptions {
  /** Explicit carrier (tests, a shim); default reads the injected global. */
  readonly carrier?: MobileNativeBridgeCarrier | null;
  /** Injectable key factory for deterministic tests. */
  readonly newKey?: () => string;
}

export interface MobileNativeRequestOptions {
  readonly signal?: AbortSignal | undefined;
  /**
   * Deadline in milliseconds for this call (default
   * `MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS`); for streams it is the idle
   * window between accepted events. `Infinity` disables it. Must be a
   * positive integer.
   */
  readonly timeoutMs?: number | undefined;
}

export interface MobileNativeStreamOptions extends MobileNativeRequestOptions {
  /** Resume after a cursor from a previous leg of this stream. */
  readonly afterCursor?: string | null;
  /** Receives each accepted event with its cursor, in delivery order. */
  readonly onEvent: (event: unknown, cursor: string) => void;
}

/** Resolved when a `done` event arrives; `lastCursor` is the resume point. */
export interface MobileNativeStreamOutcome {
  readonly lastCursor: string | null;
}

/** Successful `host.describe` handshake: the negotiated version + description. */
export interface MobileNativeHandshake {
  readonly protocol: MobileNativeProtocolVersion;
  readonly description: MobileNativeHostDescription;
}

function negotiateMinor(clientMinor: number, hostMinor: number): number {
  return Math.min(clientMinor, hostMinor);
}

function throwFailure(failure: MobileNativeBridgeFailure): never {
  throw new MobileNativeBridgeError(failure.code, failure);
}

/**
 * Cancellation/deadline answers with whether the host was TOLD to stop —
 * asking is never a claim that execution stopped, and a carrier without a
 * cancel channel still reports, honestly, that the host was not notified.
 */
function cancelledBridgeError(notified: boolean, stage: string): MobileNativeBridgeError {
  return new MobileNativeBridgeError(
    'mobile_bridge_cancelled',
    nativeBridgeFailure(
      'mobile_bridge_cancelled',
      notified
        ? `aborted ${stage}; the host was asked to cancel`
        : `aborted ${stage}; the carrier has no cancel channel`
    )
  );
}

function deadlineBridgeError(notified: boolean): MobileNativeBridgeError {
  return new MobileNativeBridgeError(
    'mobile_bridge_deadline_exceeded',
    nativeBridgeFailure(
      'mobile_bridge_deadline_exceeded',
      notified
        ? 'no answer within the deadline; the host was asked to cancel'
        : 'no answer within the deadline; the carrier has no cancel channel'
    )
  );
}

/**
 * The browser-safe client half of the bridge. One adapter per UI context; it
 * holds no state beyond the carrier and key factory, and it never caches a
 * handshake as authority — every call re-validates what the host answers.
 */
export interface MobileNativeBridge {
  readonly protocolMajor: number;
  readonly protocolMinor: number;
  /** True only when a shaped carrier exists in this context. */
  readonly available: boolean;
  /** Handshake: validates the host's protocol and capability report. */
  describe(options?: MobileNativeRequestOptions): Promise<MobileNativeHandshake>;
  /** One bounded named request; typed failure on every refusal path. */
  request(
    operation: MobileNativeOperation,
    payload?: MobileNativePayload | null,
    options?: MobileNativeRequestOptions
  ): Promise<unknown>;
  /**
   * Subscribes to a stream operation, acceptance-first: the request response
   * must validate (compatible protocol, successful result carrying a fresh
   * host channel generation) before ANY event is delivered — early events are
   * buffered in a bounded queue and flushed only after acceptance; a failure
   * or incompatible response discards them and rejects with zero consumer
   * delivery. After acceptance, events are delivered once per cursor (recent
   * replays deduplicated, resume cursor pre-seeded), events for other keys or
   * stale channel generations are dropped, and a malformed event claiming
   * THIS stream terminates it typed instead of hanging. The promise settles
   * on `done`, a typed failure, deadline or abort.
   */
  stream(
    operation: MobileNativeStreamOperation,
    payload: MobileNativePayload | null,
    options: MobileNativeStreamOptions
  ): Promise<MobileNativeStreamOutcome>;
}

export function createMobileNativeBridge(
  options: MobileNativeBridgeOptions = {}
): MobileNativeBridge {
  const carrier =
    options.carrier === undefined ? readNativeBridgeCarrier(globalThis) : options.carrier;
  const newKey = options.newKey ?? createDefaultNativeBridgeKey;
  const clientProtocol: MobileNativeProtocolVersion = {
    major: MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
    minor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR
  };

  const requireCarrier = (): MobileNativeBridgeCarrier => {
    if (carrier === null || carrier === undefined) {
      throw nativeBridgeError(
        'mobile_bridge_unavailable',
        'no native bridge carrier exists in this context (web/desktop default)'
      );
    }
    return carrier;
  };

  /**
   * Asks the host to stop. Always invoked AS A METHOD (receiver preserved) and
   * isolated: a throwing `cancel` must never prevent the caller's promise
   * from settling — if the call threw, the host was not reliably notified.
   */
  const notifyCancel = (key: string): boolean => {
    if (carrier === null || carrier === undefined) return false;
    if (typeof carrier.cancel !== 'function') return false;
    try {
      carrier.cancel(key);
      return true;
    } catch {
      return false;
    }
  };

  const resolveDeadlineMs = (timeoutMs: number | undefined): number => {
    if (timeoutMs === undefined) return MOBILE_NATIVE_BRIDGE_DEFAULT_DEADLINE_MS;
    if (timeoutMs === Number.POSITIVE_INFINITY) return timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw nativeBridgeError(
        'mobile_bridge_malformed_envelope',
        'timeoutMs must be a positive integer (or Infinity to disable the deadline)'
      );
    }
    return timeoutMs;
  };

  const requireValidKey = (key: string): string => {
    if (!isValidNativeBridgeKey(key)) {
      throw nativeBridgeError(
        'mobile_bridge_malformed_envelope',
        'the request key factory produced an invalid correlation key'
      );
    }
    return key;
  };

  const send = async (
    envelope: MobileNativeRequestEnvelope,
    signal: AbortSignal | undefined
  ): Promise<MobileNativeResponseEnvelope> => {
    if (signal?.aborted) {
      // Cancelled before anything was sent: the host was never involved.
      throw nativeBridgeError('mobile_bridge_cancelled', 'aborted before send');
    }
    const transport = requireCarrier();
    let response: unknown;
    try {
      response = await transport.request(envelope);
    } catch {
      // Fixed explanation only: a carrier/native Error message may quote
      // paths, tokens or secrets and is never forwarded to the UI.
      throw nativeBridgeError(
        'mobile_bridge_transport_failed',
        'the native carrier failed to answer the request'
      );
    }
    const validated = validateMobileNativeResponseEnvelope(response, envelope.key);
    if (!validated.ok) throwFailure(validated.failure);
    // Inbound bound is symmetric with the outbound one: the body is measured
    // (and must be serializable) before the caller ever sees it.
    const bytes = nativeBridgeEnvelopeBytes(response);
    if (bytes === null) {
      throw nativeBridgeError(
        'mobile_bridge_response_invalid',
        'the response envelope is not serializable JSON'
      );
    }
    if (bytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
      throw nativeBridgeError(
        'mobile_bridge_response_invalid',
        `the response envelope exceeds ${MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES} bytes`
      );
    }
    return validated.value;
  };

  const buildEnvelope = (
    operation: string,
    payload: MobileNativePayload | null,
    afterCursor: string | null | undefined,
    key: string
  ): MobileNativeRequestEnvelope => {
    if (!isNativeOperationName(operation)) {
      throw nativeBridgeError(
        'mobile_bridge_unknown_operation',
        `operation is outside the protocol vocabulary: ${operation.slice(0, 40)}`
      );
    }
    const payloadValidation = validateMobileNativePayload(payload);
    if (!payloadValidation.ok) throwFailure(payloadValidation.failure);
    const schema = validateMobileNativeOperationPayload(operation, payloadValidation.value);
    if (!schema.ok) throwFailure(schema.failure);
    if (afterCursor !== null && afterCursor !== undefined && !CURSOR_PATTERN.test(afterCursor)) {
      // Refused before the wire: a caller-mangled cursor never reaches a host.
      throw nativeBridgeError(
        'mobile_bridge_malformed_envelope',
        'afterCursor must be a host-issued cursor string'
      );
    }
    const envelope: MobileNativeRequestEnvelope = {
      kind: 'request',
      protocol: clientProtocol,
      key,
      operation,
      payload: schema.value,
      ...(afterCursor === undefined ? {} : { afterCursor })
    };
    const bytes = nativeBridgeEnvelopeBytes(envelope);
    if (bytes === null) {
      // Cycles, BigInt and functions are typed refusals, not raw exceptions.
      throw nativeBridgeError(
        'mobile_bridge_malformed_envelope',
        'the request payload is not serializable JSON'
      );
    }
    if (bytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
      // Refused before the wire: an oversized control envelope never leaves.
      throw nativeBridgeError(
        'mobile_bridge_envelope_too_large',
        `request envelope exceeds ${MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES} bytes`
      );
    }
    return envelope;
  };

  /**
   * Guards one request-response turn. The abort listener is attached BEFORE
   * the carrier is dispatched, so a carrier that aborts synchronously inside
   * `request()` cannot slip past the guard and hang the call; the deadline
   * timer bounds a carrier that never answers at all. Losers of the race are
   * dropped quietly — the caller has already been answered.
   */
  const runGuarded = (
    envelope: MobileNativeRequestEnvelope,
    signal: AbortSignal | undefined,
    deadlineMs: number,
    key: string
  ): Promise<MobileNativeResponseEnvelope> =>
    new Promise<MobileNativeResponseEnvelope>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbortSignal = () =>
        fail(cancelledBridgeError(notifyCancel(key), 'while awaiting the native host'));
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbortSignal);
      };
      const fail = (error: MobileNativeBridgeError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      if (signal) signal.addEventListener('abort', onAbortSignal, { once: true });
      if (deadlineMs !== Number.POSITIVE_INFINITY) {
        timer = setTimeout(() => fail(deadlineBridgeError(notifyCancel(key))), deadlineMs);
      }
      send(envelope, signal).then(
        (value) => {
          if (settled) {
            const descriptor =
              value.kind === 'result' ? mobileResultTransferSchema.safeParse(value.result) : null;
            if (descriptor?.success) {
              try {
                const releaseKey = requireValidKey(newKey());
                void runGuarded(
                  buildEnvelope(
                    'result.release',
                    {
                      transferId: descriptor.data.transferId,
                      sourceCallId: descriptor.data.sourceCallId
                    },
                    undefined,
                    releaseKey
                  ),
                  undefined,
                  1000,
                  releaseKey
                ).catch(() => undefined);
              } catch {
                /* Invalid late descriptors never become readable. */
              }
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        },
        (reason) => fail(reason as MobileNativeBridgeError)
      );
    });

  return {
    protocolMajor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
    protocolMinor: MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR,
    available: carrier !== null && carrier !== undefined,

    async describe(options = {}) {
      const deadlineMs = resolveDeadlineMs(options.timeoutMs);
      const key = requireValidKey(newKey());
      const envelope = buildEnvelope('host.describe', null, undefined, key);
      const response = await runGuarded(envelope, options.signal, deadlineMs, key);
      if (response.kind === 'failure') throwFailure(response.failure);
      const description = validateMobileNativeHostDescription(response.result);
      if (!description.ok) throwFailure(description.failure);
      if (description.value.protocol.major !== MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR) {
        throwFailure(
          nativeBridgeFailure(
            'mobile_bridge_protocol_incompatible',
            `host description speaks protocol v${description.value.protocol.major}.${description.value.protocol.minor}, client speaks v${MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR}.${MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR}`
          )
        );
      }
      return {
        protocol: {
          major: MOBILE_NATIVE_BRIDGE_PROTOCOL_MAJOR,
          minor: negotiateMinor(
            MOBILE_NATIVE_BRIDGE_PROTOCOL_MINOR,
            description.value.protocol.minor
          )
        },
        description: description.value
      };
    },

    async request(operation, payload = null, options = {}) {
      if (isMobileNativeStreamOperation(operation)) {
        throw nativeBridgeError(
          'mobile_bridge_operation_unavailable',
          `${operation} is a stream operation; subscribe with stream()`
        );
      }
      const deadlineMs = resolveDeadlineMs(options.timeoutMs);
      const absoluteDeadline = Date.now() + deadlineMs;
      const key = requireValidKey(newKey());
      let envelope: MobileNativeRequestEnvelope;
      try {
        envelope = buildEnvelope(operation, payload, undefined, key);
      } catch (error) {
        if (error instanceof MobileNativeBridgeError)
          throw new MobileNativeRequestValidationError(error.code, error.failure);
        throw error;
      }
      const response = await runGuarded(envelope, options.signal, deadlineMs, key);
      if (response.kind === 'failure') throwFailure(response.failure);
      if (operation === 'host.describe') {
        // Typed operation, typed answer: a structurally valid result envelope
        // whose payload is not a valid host description is refused, never
        // handed to the caller as if it meant something.
        const description = validateMobileNativeHostDescription(response.result);
        if (!description.ok) {
          throwFailure(
            nativeBridgeFailure(
              'mobile_bridge_response_invalid',
              'the host.describe result is not a valid host description'
            )
          );
        }
        return description.value;
      }
      try {
        return await receiveMobileTransferredResult(response.result, {
          expectedEntry: operation === 'session.events' ? 'session.events.poll' : operation,
          ...(options.signal ? { signal: options.signal } : {}),
          read: async (payload) => {
            const remaining = absoluteDeadline - Date.now();
            if (remaining <= 0) throw deadlineBridgeError(notifyCancel(key));
            const readKey = requireValidKey(newKey());
            const chunk = await runGuarded(
              buildEnvelope('result.read', payload, undefined, readKey),
              options.signal,
              remaining,
              readKey
            );
            if (chunk.kind === 'failure') throwFailure(chunk.failure);
            return chunk.result;
          },
          release: async (payload) => {
            const remaining = absoluteDeadline - Date.now();
            const releaseKey = requireValidKey(newKey());
            if (remaining <= 0 || options.signal?.aborted) {
              notifyCancel(key);
              // Cleanup has its own bounded lifetime; never extend the caller's deadline.
              void runGuarded(
                buildEnvelope('result.release', payload, undefined, releaseKey),
                undefined,
                1000,
                releaseKey
              ).catch(() => undefined);
              return;
            }
            const released = await runGuarded(
              buildEnvelope('result.release', payload, undefined, releaseKey),
              undefined,
              Math.min(1000, remaining),
              releaseKey
            );
            if (released.kind === 'failure') throwFailure(released.failure);
            return released.result;
          }
        });
      } catch (error) {
        if (error instanceof MobileNativeBridgeError) throw error;
        if (options.signal?.aborted)
          throw cancelledBridgeError(notifyCancel(key), 'while receiving the transferred result');
        throw nativeBridgeError(
          'mobile_bridge_response_invalid',
          'the transferred result could not be verified'
        );
      }
    },

    async stream(operation, payload, options) {
      if (!isMobileNativeStreamOperation(operation)) {
        throw nativeBridgeError(
          'mobile_bridge_operation_unavailable',
          `${operation} is not a stream operation`
        );
      }
      const activeCarrier = requireCarrier();
      // Bound once, here: a method-bound registration keeps the carrier's
      // receiver (`this`) and hands the executor a definitely-typed function
      // (the optional-property check below would not narrow inside the
      // promise closure).
      const onEventChannel:
        ((listener: (event: MobileNativeCarrierEvent) => void) => () => void) | undefined =
        activeCarrier.onEvent?.bind(activeCarrier);
      if (onEventChannel === undefined) {
        throw nativeBridgeError(
          'mobile_bridge_operation_unavailable',
          'this carrier provides no event channel, so stream operations are unavailable'
        );
      }
      const idleMs = resolveDeadlineMs(options.timeoutMs);
      const key = requireValidKey(newKey());
      const envelope = buildEnvelope(operation, payload, options.afterCursor, key);
      // Pre-seeded with the resume cursor: a host re-delivering the boundary
      // event (at-least-once replay) stays deduplicated across legs too. The
      // window is bounded (see MOBILE_NATIVE_BRIDGE_MAX_REMEMBERED_CURSORS);
      // dedup beyond the window is the consumer's idempotence, not ours.
      const seenCursors = new Set<string>(
        options.afterCursor === null || options.afterCursor === undefined
          ? []
          : [options.afterCursor]
      );
      let lastCursor: string | null = options.afterCursor ?? null;
      const signal = options.signal;

      return new Promise<MobileNativeStreamOutcome>((resolve, reject) => {
        let settled = false;
        // Acceptance-first streaming: `channel` is null until a VALIDATED
        // successful acceptance response arrived. Until then no event is
        // delivered and `done` never settles — a protocol-incompatible or
        // failing host must not leak events, and a synchronous `done` at
        // registration cannot settle a subscription that was never accepted.
        let channel: string | null = null;
        let unsubscribe: (() => void) | null = null;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const earlyEvents: unknown[] = [];
        let earlyBytes = 0;

        const armIdleDeadline = () => {
          if (idleMs === Number.POSITIVE_INFINITY) return;
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(
            () => settle(() => reject(deadlineBridgeError(notifyCancel(key)))),
            idleMs
          );
        };
        const settle = (finish: () => void) => {
          if (settled) return;
          settled = true;
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          signal?.removeEventListener('abort', onAbortSignal);
          // Isolated: a throwing unsubscribe must never mask the settlement.
          if (unsubscribe !== null) {
            try {
              unsubscribe();
            } catch {
              // cleanup failure is not the caller's failure
            }
          }
          // Buffered references never outlive the subscription.
          earlyEvents.length = 0;
          earlyBytes = 0;
          finish();
        };
        const settleTyped = (code: MobileNativeBridgeFailureCode, detail: string) =>
          settle(() => reject(nativeBridgeError(code, detail)));
        const onAbortSignal = () =>
          settle(() => reject(cancelledBridgeError(notifyCancel(key), 'while streaming')));

        const deliverEvent = (rawEvent: unknown) => {
          const event = validateMobileNativeEventEnvelope(rawEvent);
          if (!event.ok) {
            // A malformed event that claims THIS stream is terminal — the
            // host may believe it already delivered `done`, so dropping it
            // silently would hang the subscription forever. Events with a
            // foreign or unreadable key are channel noise for other streams
            // and are dropped.
            if (isObject(rawEvent) && rawEvent['key'] === key) {
              settleTyped(
                'mobile_bridge_malformed_envelope',
                'a malformed event arrived for this stream'
              );
            }
            return;
          }
          if (event.value.key !== key) return;
          // Generation binding: events carry no protocol field — the channel
          // generation is minted under (host instance, negotiated protocol
          // major) at acceptance, so a host speaking a foreign major can
          // never produce a validating acceptance in the first place, and a
          // mismatched-protocol event can never be delivered. Post-acceptance,
          // an event from a stale generation or another host instance is
          // dropped even when the key matches — a matching key alone must
          // never succeed.
          if (event.value.channel !== channel) return;
          const bytes = nativeBridgeEnvelopeBytes(rawEvent);
          if (bytes === null || bytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
            settleTyped('mobile_bridge_envelope_too_large', 'an event exceeded the envelope bound');
            return;
          }
          if (seenCursors.has(event.value.cursor)) return; // replay, delivered once
          seenCursors.add(event.value.cursor);
          if (seenCursors.size > MOBILE_NATIVE_BRIDGE_MAX_REMEMBERED_CURSORS) {
            const oldest = seenCursors.values().next().value;
            if (oldest !== undefined) seenCursors.delete(oldest);
          }
          lastCursor = event.value.cursor;
          armIdleDeadline();
          if (event.value.done) {
            settle(() => resolve({ lastCursor }));
            return;
          }
          try {
            options.onEvent(event.value.event, event.value.cursor);
          } catch {
            // Deterministic terminal failure: a throwing consumer cannot
            // process further events, and continuing would drop them silently.
            settleTyped('mobile_bridge_operation_failed', 'the stream consumer callback threw');
          }
        };

        const listener = (rawEvent: unknown) => {
          if (settled) return;
          if (channel !== null) {
            deliverEvent(rawEvent);
            return;
          }
          // Pre-acceptance: buffer only events plausibly claiming this
          // stream; everything else is channel noise for other streams.
          if (!(isObject(rawEvent) && rawEvent['key'] === key)) return;
          // Per-envelope bound BEFORE enqueue: an unserializable or oversized
          // early event is carrier misbehavior — reject promptly and ask the
          // host to cancel rather than parking the bytes (or waiting for an
          // acceptance that may never come). Nothing is delivered either way.
          const bytes = nativeBridgeEnvelopeBytes(rawEvent);
          if (bytes === null || bytes > MOBILE_NATIVE_BRIDGE_MAX_ENVELOPE_BYTES) {
            settleTyped('mobile_bridge_envelope_too_large', 'an event exceeded the envelope bound');
            notifyCancel(key);
            return;
          }
          if (
            earlyEvents.length >= MOBILE_NATIVE_BRIDGE_MAX_EARLY_EVENTS ||
            earlyBytes + bytes > MOBILE_NATIVE_BRIDGE_MAX_EARLY_BYTES
          ) {
            // A flood before acceptance (by count or aggregate bytes) is
            // carrier misbehavior, not backpressure: fail typed, ask the host
            // to cancel, and keep the zero-delivery rule.
            settleTyped(
              'mobile_bridge_transport_failed',
              'the event channel delivered more events before acceptance than the bridge buffers'
            );
            notifyCancel(key);
            return;
          }
          earlyEvents.push(rawEvent);
          earlyBytes += bytes;
        };

        // Registered through the method-bound channel so the carrier keeps
        // its receiver (`this`); the carrier may even invoke the listener
        // synchronously right here, so nothing below may assume registration
        // returned first.
        let registration: unknown;
        try {
          registration = onEventChannel(listener);
        } catch {
          settleTyped(
            'mobile_bridge_transport_failed',
            'the event channel rejected the subscription'
          );
          return;
        }
        if (!isUnsubscribeHandle(registration)) {
          settleTyped(
            'mobile_bridge_transport_failed',
            'the event channel returned no unsubscribe function'
          );
          return;
        }
        unsubscribe = registration;
        if (settled) {
          // The listener settled synchronously during registration (the early
          // buffer overflowing): detach now that we hold the handle.
          try {
            unsubscribe();
          } catch {
            // cleanup failure is not the caller's failure
          }
          unsubscribe = null;
          return;
        }
        if (signal?.aborted) {
          onAbortSignal();
          return;
        }
        signal?.addEventListener('abort', onAbortSignal, { once: true });
        armIdleDeadline();
        send(envelope, signal).then(
          (response) => {
            if (settled) return;
            if (response.kind === 'failure') {
              // Refused subscription: queued events are discarded, nothing is
              // delivered, and the host's typed verdict settles the call.
              settle(() =>
                reject(new MobileNativeBridgeError(response.failure.code, response.failure))
              );
              return;
            }
            const acceptance = validateMobileNativeStreamAcceptance(response.result);
            if (!acceptance.ok) {
              settle(() =>
                reject(new MobileNativeBridgeError(acceptance.failure.code, acceptance.failure))
              );
              return;
            }
            channel = acceptance.value;
            // Flush the bounded early queue through the live delivery path:
            // generation binding, dedup, the size bound and consumer
            // isolation apply to buffered events exactly as to live ones.
            const queued = earlyEvents.splice(0, earlyEvents.length);
            earlyBytes = 0;
            for (const raw of queued) {
              if (settled) return;
              deliverEvent(raw);
            }
            if (!settled) armIdleDeadline();
          },
          (reason) => settle(() => reject(reason as MobileNativeBridgeError))
        );
      });
    }
  };
}
