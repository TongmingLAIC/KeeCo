import { setTimeout as delay } from 'node:timers/promises';
import { AgentCard, Role, TaskState } from '@a2a-js/sdk';
import type {
  CancelTaskRequest,
  GetTaskRequest,
  ListTasksRequest,
  Message,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskState as TaskStateValue
} from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import type { Client, RequestOptions } from '@a2a-js/sdk/client';
import { A2AError, isJsonRpcError } from '@a2a-js/sdk/errors';
import type { A2AAuthorizationPort, A2ATransportPrincipal } from './authz.js';
import { subjectRefOf } from './authz.js';
import {
  canonicalJson,
  outboundRequestDigest,
  scopeKeyOf,
  sha256Hex,
  stableSubmitKey,
  textPart
} from './mapping.js';
import type { A2AProtocolStore } from './store.js';
import type { A2AOutboundIntentRecord, A2AWireTaskState } from './types.js';
import { A2A_DEPTH_METADATA_KEY, A2A_SERVER_ERROR, isTerminalA2ATaskState } from './types.js';

/**
 * Outbound A2A 1.0 client adapter. Every connection goes to an
 * APPROVED peer through the official SDK ClientFactory/JsonRpcTransportFactory
 * — the card is the one captured at approval time (never re-fetched), the
 * origin is pinned per peer, redirects are refused, and credentials are
 * resolved per call from sealed references. A send intent scoped to the LOCAL
 * principal is persisted BEFORE the wire call, and the wire send itself is
 * guarded by an ATOMIC claim in the protocol store: across concurrent calls,
 * service instances, or processes sharing the store, exactly one send per
 * (peer, message, principal-scope) ever reaches the peer. A send whose outcome
 * cannot be established (timeout, network break, auth gate, stream break,
 * restart) stays 'unknown' and is never blindly resent — it can only be
 * settled by observing the peer.
 */

export interface A2AApprovedPeer {
  readonly peerId: string;
  /** Agent card JSON exactly as captured at approval; the adapter never fetches cards. */
  readonly cardJson: unknown;
  /** Approved origin; every wire request must stay on exactly this origin. */
  readonly baseUrl: string;
  /** Sealed credential reference; values never pass through this adapter. */
  readonly credentialRef: string | null;
}

/** The scope a peer approval is owned by (the acting principal's scope). */
export interface A2APeerScope {
  readonly tenantId: string;
  readonly workspaceId: string;
}

export interface A2APeerRegistry {
  /**
   * Approved peers only, verified against the CALLER's scope: an approval is a
   * per-scope authorization fact, not a global one. Returning null means "not
   * approved for this scope" — no connection is attempted.
   */
  getPeer(peerId: string, scope: A2APeerScope): Promise<A2AApprovedPeer | null>;
}

/**
 * Trusted facts handed to the credential port on EVERY resolution (P01c
 * scope-aware narrowing): the port must re-verify that this peer is approved
 * for exactly this scope and this origin before it decrypts anything — a
 * sealed reference alone is never decryption authority.
 */
export interface A2APeerCredentialRequest {
  /** Sealed reference captured at approval; values never pass through this adapter. */
  readonly credentialRef: string;
  /** The approved peer whose connection this header set is for. */
  readonly peerId: string;
  /** Approved origin the wire request is pinned to (origin of peer.baseUrl). */
  readonly origin: string;
  /** The acting principal's scope that must own the approval. */
  readonly scope: A2APeerScope;
}

export interface A2APeerCredentialResolver {
  /**
   * Headers for a sealed credential reference. An unknown reference, an
   * unapproved peer/scope/origin combination, or a revoked approval must
   * throw (fail closed) — never return empty headers.
   */
  resolveHeaders(request: A2APeerCredentialRequest): Promise<Record<string, string>>;
}

export class A2AUnknownPeerError extends Error {
  constructor(peerId: string) {
    super(`peer ${peerId} is not an approved A2A peer`);
    this.name = 'A2AUnknownPeerError';
  }
}

export class A2AOutboundConflictError extends Error {
  constructor(peerId: string, messageId: string) {
    super(
      `outbound message ${messageId} to peer ${peerId} was already recorded with a different digest`
    );
    this.name = 'A2AOutboundConflictError';
  }
}

export class A2AOutboundClosedError extends Error {
  constructor() {
    super('A2A outbound service is closed');
    this.name = 'A2AOutboundClosedError';
  }
}

/**
 * The caller has no outbound intent anchoring the remote task/context —
 * either nothing with that id was ever sent by this principal, or it belongs
 * to another local principal. Refused with ZERO remote requests either way.
 */
export class A2AOutboundNotOwnedError extends Error {
  constructor(detail: string) {
    super(`no outbound intent owned by this principal matches: ${detail}`);
    this.name = 'A2AOutboundNotOwnedError';
  }
}

export class A2AOutboundRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'A2AOutboundRefusedError';
  }
}

/**
 * The outbound credential could not be resolved LOCALLY (missing/revoked
 * configuration, binding drift, decrypt failure) BEFORE anything reached the
 * wire. Surfaced from send/sendMessageStream ahead of any intent row: a local
 * configuration refusal is provably not-executed and must leave zero ledger
 * residue — after the atomic claim it would be 'unknown' and burn the
 * idempotency key on a config error. The message is stable public text; the
 * underlying cause is chained, never inlined (resolvers must not leak
 * plaintext, and their own messages are their contract).
 */
export class A2AOutboundCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
    cause?: unknown
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'A2AOutboundCredentialError';
  }
}

/** Wire facts about a remote task (plain data — no SDK types leak out). */
export interface A2ARemoteTaskSnapshot {
  readonly taskId: string;
  readonly contextId: string;
  readonly state: A2AWireTaskState;
  readonly terminal: boolean;
  readonly artifactCount: number;
  readonly historyLength: number;
}

export type A2AUnknownReason = NonNullable<A2AOutboundIntentRecord['unknownReason']>;

export type A2AOutboundSendResult =
  | {
      readonly outcome: 'task';
      readonly record: A2AOutboundIntentRecord;
      readonly snapshot: A2ARemoteTaskSnapshot;
    }
  /** Peer answered with a bare Message (no task created). */
  | {
      readonly outcome: 'message';
      readonly record: A2AOutboundIntentRecord;
      readonly messageId: string;
    }
  /** Definitive peer refusal (a JSON-RPC error answer came back). */
  | {
      readonly outcome: 'refused';
      readonly record: A2AOutboundIntentRecord;
      readonly code: number;
      readonly message: string;
    }
  /** Wire outcome could not be established. Never resent; only verifiable. */
  | {
      readonly outcome: 'unknown';
      readonly record: A2AOutboundIntentRecord;
      readonly reason: A2AUnknownReason;
      readonly detail: string;
    }
  /**
   * Same (peerId, messageId) in the caller's OWN scope, same digest, and the
   * atomic send claim was already taken: nothing new went on the wire.
   */
  | { readonly outcome: 'replay'; readonly record: A2AOutboundIntentRecord }
  /** Stream completed; consult the record for the settled remote state. */
  | { readonly outcome: 'observed'; readonly record: A2AOutboundIntentRecord };

export interface A2AOutboundSendInput {
  readonly peerId: string;
  /** Acting local principal (authorization anchor for the outbound send). */
  readonly principal: A2ATransportPrincipal;
  readonly messageId: string;
  readonly text: string;
  readonly contextId?: string;
  readonly taskId?: string;
  readonly metadata?: Record<string, unknown>;
  /**
   * T7 recursion-depth stamp for this message: 1 for a direct user-initiated
   * send (default); an agent relaying an inbound A2A message passes
   * inboundDepth + 1. Rendered into the reserved keeco.a2a.depth metadata key.
   */
  readonly depth?: number;
  readonly historyLength?: number;
  readonly returnImmediately?: boolean;
  readonly acceptedOutputModes?: readonly string[];
}

/**
 * T7 recursion-depth stamp: exact metadata map sent on the wire AND hashed
 * into the request digest — one helper, so the two can never drift. Callers
 * cannot set the reserved key directly and cannot forge depth 0 or absurd
 * values (integer in [1, 64] only).
 */
export function outboundDepthMetadata(
  input: Pick<A2AOutboundSendInput, 'metadata' | 'depth'>
): Record<string, unknown> {
  const raw = input.depth ?? 1;
  if (!Number.isInteger(raw) || raw < 1 || raw > 64)
    throw new Error(
      `a2a outbound depth must be an integer in [1, 64], got ${JSON.stringify(input.depth)}`
    );
  if (input.metadata !== undefined && A2A_DEPTH_METADATA_KEY in input.metadata)
    throw new Error(`a2a outbound metadata may not set reserved key ${A2A_DEPTH_METADATA_KEY}`);
  return { ...(input.metadata ?? {}), [A2A_DEPTH_METADATA_KEY]: raw };
}

export interface A2AOutboundConfig {
  readonly requestTimeoutMs: number;
  readonly verifyListPageSize: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  /** Custom context derivation — receives the caller's scope so custom ids stay principal-scoped too. */
  readonly makeContextId?: (peerId: string, scopeKey: string, messageId: string) => string;
}

export interface A2AOutboundDeps {
  readonly peers: A2APeerRegistry;
  readonly credentials: A2APeerCredentialResolver;
  readonly authorization: A2AAuthorizationPort;
  readonly protocolStore: A2AProtocolStore;
  readonly config: A2AOutboundConfig;
}

/** Inverse of taskStateEnumOf: proto enum value → wire name (validated, never cast). */
export function wireOfTaskStateEnum(value: TaskStateValue): A2AWireTaskState {
  for (const [name, enumValue] of Object.entries(TaskState)) {
    if (typeof enumValue === 'number' && enumValue === value && name.startsWith('TASK_STATE_')) {
      return name as A2AWireTaskState;
    }
  }
  return 'TASK_STATE_UNSPECIFIED';
}

function snapshotOfTask(task: Task): A2ARemoteTaskSnapshot {
  const state =
    task.status === undefined ? 'TASK_STATE_UNSPECIFIED' : wireOfTaskStateEnum(task.status.state);
  return {
    taskId: task.id,
    contextId: task.contextId,
    state,
    terminal: isTerminalA2ATaskState(state),
    artifactCount: task.artifacts?.length ?? 0,
    historyLength: task.history?.length ?? 0
  };
}

/**
 * Origin-pinned fetch: only the approved base origin may be contacted and
 * redirects are hard errors. This is the only fetch the outbound adapter
 * uses; arbitrary card URLs are never followed.
 */
export function guardedFetchFor(baseUrl: string, fallback: typeof fetch): typeof fetch {
  const allowed = new URL(baseUrl).origin;
  return (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let origin: string;
    try {
      origin = new URL(raw).origin;
    } catch {
      return Promise.reject(new Error(`A2A outbound blocked: unparseable request URL ${raw}`));
    }
    if (origin !== allowed) {
      return Promise.reject(
        new Error(`A2A outbound blocked: ${origin} is not the approved peer origin ${allowed}`)
      );
    }
    return fallback(input, { ...init, redirect: 'error' });
  };
}

function envelopeCodeOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('envelopeCode' in error)) return undefined;
  const value = (error as Record<string, unknown>)['envelopeCode'];
  return typeof value === 'number' ? value : undefined;
}

interface ClassifiedFailure {
  readonly kind: 'unknown';
  readonly reason: A2AUnknownReason;
  readonly detail: string;
}

interface ClassifiedRefusal {
  readonly kind: 'refused';
  readonly code: number;
  readonly message: string;
}

type FailureClassification = ClassifiedFailure | ClassifiedRefusal;

/**
 * Wire error codes that PROVABLY reject the request at admission, before any
 * execution side effect: JSON-RPC protocol-level rejections (-32601 method
 * unknown, -32602 malformed params) and the A2A content-type rejection
 * (-32005). Only these are reported as a definitive 'refused'.
 */
const PROVABLE_REFUSAL_CODES = new Set([-32601, -32602, -32005]);

/** Stable public messages for provable refusals — never the peer's own text. */
const REFUSAL_MESSAGES: Record<number, string> = {
  [-32601]: 'method not supported by the peer',
  [-32602]: 'request rejected as malformed by the peer',
  [-32005]: 'peer does not support the requested content type'
};

/**
 * Classifies a send failure.
 *
 * A refusal ('refused') is claimed ONLY for error envelopes on the provable
 * admission-rejection whitelist — everything else a peer answers with
 * (internal errors like -32603, execution errors, unclassified A2A codes)
 * means the request MAY have side-effected before the error was produced,
 * so the outcome stays 'unknown' with reason 'remote-error' and is never
 * resent. Transport auth gates (-32090/-32091) stay unknown with reason
 * 'auth'; timeouts and network breaks stay unknown with their reasons.
 *
 * Sanitization: the returned detail/message carry ONLY stable, local
 * diagnostics (error class name, envelope code). The peer's raw error text
 * — which may embed credentials, SQL, or internal topology — never enters
 * the protocol ledger, receipts, or thrown errors.
 */
export function classifySendFailure(error: unknown): FailureClassification {
  const detail = error instanceof Error ? error.name : 'unknown-error';
  if (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return { kind: 'unknown', reason: 'timeout', detail };
  }
  if (isJsonRpcError(error) || error instanceof A2AError) {
    const envelopeCode = envelopeCodeOf(error);
    if (
      envelopeCode === A2A_SERVER_ERROR.AUTH_REQUIRED ||
      envelopeCode === A2A_SERVER_ERROR.FORBIDDEN
    ) {
      return { kind: 'unknown', reason: 'auth', detail };
    }
    if (envelopeCode !== undefined && PROVABLE_REFUSAL_CODES.has(envelopeCode)) {
      return {
        kind: 'refused',
        code: envelopeCode,
        message: REFUSAL_MESSAGES[envelopeCode] ?? 'request refused by the peer'
      };
    }
    return {
      kind: 'unknown',
      reason: 'remote-error',
      detail: `remote error envelope ${envelopeCode ?? 'unclassified'}`
    };
  }
  return { kind: 'unknown', reason: 'network', detail };
}

export function approvedCardClient(
  cardJson: unknown,
  baseUrl: string,
  baseFetch: typeof fetch
): Promise<Client> {
  const card = AgentCard.fromJSON(cardJson);
  const iface = (card.supportedInterfaces ?? []).find(
    (candidate) => candidate.protocolBinding === 'JSONRPC'
  );
  if (!iface) throw new Error(`approved card declares no JSONRPC interface`);
  const urlOrigin = new URL(iface.url).origin;
  const approvedOrigin = new URL(baseUrl).origin;
  if (urlOrigin !== approvedOrigin)
    throw new Error(
      `approved card points at ${urlOrigin}, outside the approved origin ${approvedOrigin}`
    );
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: guardedFetchFor(baseUrl, baseFetch) })]
  });
  return factory.createFromAgentCard(card);
}

// A Session Run supplies the durable call identity and guards retries before dispatch.
export async function sendRegisteredAgentMessage(input: {
  cardJson: unknown;
  cardUrl: string;
  fetch: typeof fetch;
  messageId: string;
  prompt: string;
  signal: AbortSignal;
  contextId: string | null;
  onContext: (id: string) => Promise<void>;
}): Promise<string> {
  const client = await approvedCardClient(input.cardJson, input.cardUrl, async (url, init) => {
    const response = await input.fetch(url, init);
    if (!response.body) return response;
    let bytes = 0;
    const bounded = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 1024 * 1024) throw new Error('a2a_response_too_large');
          controller.enqueue(chunk);
        }
      })
    );
    return new Response(bounded, { status: response.status, headers: response.headers });
  });
  const options = { signal: input.signal };
  let result = await client.sendMessage(
    {
      tenant: '',
      metadata: {},
      message: {
        messageId: input.messageId,
        contextId: input.contextId ?? '',
        taskId: '',
        role: Role.ROLE_USER,
        parts: [textPart(input.prompt)],
        metadata: { [A2A_DEPTH_METADATA_KEY]: 1 },
        extensions: [],
        referenceTaskIds: []
      },
      configuration: {
        acceptedOutputModes: ['text/plain'],
        taskPushNotificationConfig: undefined,
        returnImmediately: false
      }
    },
    options
  );
  if (result.contextId) await input.onContext(result.contextId);
  if ('messageId' in result) return visibleText(result.parts);
  const taskId = result.id;
  while (['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'].includes(snapshotOfTask(result).state)) {
    await delay(750, undefined, { signal: input.signal });
    result = await client.getTask({ id: taskId, tenant: '' }, options);
  }
  if (snapshotOfTask(result).state !== 'TASK_STATE_COMPLETED')
    throw new Error('a2a_task_incomplete');
  const artifacts = result.artifacts.flatMap((artifact) => artifact.parts);
  return visibleText(artifacts.length ? artifacts : (result.status?.message?.parts ?? []));
}
function visibleText(parts: Message['parts']): string {
  const output = parts
    .flatMap((part) => (part.content?.$case === 'text' ? [part.content.value] : []))
    .join('');
  if (!output.trim()) throw new Error('a2a_text_response_missing');
  return output;
}

export class A2AOutboundService {
  private readonly deps: A2AOutboundDeps;
  private readonly now: () => Date;
  private readonly baseFetch: typeof fetch;
  private readonly clients = new Map<string, { fingerprint: string; client: Promise<Client> }>();
  private readonly abort = new AbortController();
  private closed = false;
  private active = 0;
  private readonly idleWaiters: (() => void)[] = [];

  constructor(deps: A2AOutboundDeps) {
    this.deps = deps;
    this.now = deps.config.now ?? (() => new Date());
    this.baseFetch = deps.config.fetchImpl ?? ((...args) => fetch(...args));
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Registers an in-flight operation so close() waits for it to settle. */
  private enter(): () => void {
    this.active += 1;
    return () => {
      this.active -= 1;
      if (this.active === 0) {
        for (const wake of this.idleWaiters.splice(0)) wake();
      }
    };
  }

  // ---- send ---------------------------------------------------------------

  async send(input: A2AOutboundSendInput): Promise<A2AOutboundSendResult> {
    const leave = this.enter();
    try {
      const guard = await this.admitOutbound(input);
      if (guard.outcome !== 'fresh') return guard.result;
      const { intent, contextId, configuration, peer, headers } = guard;

      const params = this.buildSendParams(input, contextId, configuration);
      try {
        const client = await this.clientFor(peer, input.principal);
        const result = await client.sendMessage(
          params,
          await this.requestOptions(peer, input.principal, headers)
        );
        return await this.settleFromResult(intent, result);
      } catch (error) {
        // Awaited on purpose: close() tracks this operation until the failure
        // LANDS IN THE LEDGER — returning the promise unawaited would let the
        // finally-block release the in-flight slot before the write settles.
        return await this.recordFailure(intent, error);
      }
    } finally {
      leave();
    }
  }

  // ---- streaming (stream-break stays unknown) ------------------------------

  async *sendMessageStream(
    input: A2AOutboundSendInput
  ): AsyncGenerator<StreamResponse, A2AOutboundSendResult, undefined> {
    const leave = this.enter();
    try {
      const guard = await this.admitOutbound(input);
      if (guard.outcome !== 'fresh') return guard.result;
      const { intent, contextId, configuration, peer, headers } = guard;

      try {
        const client = await this.clientFor(peer, input.principal);
        const options = await this.requestOptions(peer, input.principal, headers);
        for await (const event of client.sendMessageStream(
          this.buildSendParams(input, contextId, configuration),
          options
        )) {
          const payload = event.payload;
          // Persist the observation BEFORE yielding so early consumer breaks or
          // generator cancellation never strand the claimed intent in 'sent'.
          if (payload !== undefined && payload.$case === 'task') {
            await this.observeSendEvent(intent, peer.peerId, snapshotOfTask(payload.value));
          } else if (payload !== undefined && payload.$case === 'message') {
            await this.deps.protocolStore.updateOutboundIntent({
              intentId: intent.intentId,
              state: 'observed',
              now: this.now()
            });
          } else if (payload !== undefined && payload.$case === 'statusUpdate') {
            // Status updates carry the same settlement facts as a task event
            // (id + state); observing them keeps the ledger current even when
            // the peer streams only status updates. Arrays this event type
            // does not carry are recorded as empty.
            const update = payload.value;
            if (update.taskId !== undefined && update.status?.state !== undefined) {
              await this.observeSendEvent(
                intent,
                peer.peerId,
                snapshotOfTask({
                  id: update.taskId,
                  contextId: update.contextId,
                  status: update.status,
                  artifacts: [],
                  history: [],
                  metadata: undefined
                })
              );
            }
          }
          yield event;
        }
      } catch (error) {
        const classified = classifySendFailure(error);
        if (classified.kind === 'refused') {
          // Stable public text only (classifySendFailure sanitizes); a
          // provable admission rejection settles the intent definitively.
          await this.deps.protocolStore.updateOutboundIntent({
            intentId: intent.intentId,
            state: 'refused',
            failureDetail: `refused (${classified.code}): ${classified.message}`,
            now: this.now()
          });
          throw new A2AOutboundRefusedError(String(classified.code), classified.message);
        }
        const reason: A2AUnknownReason =
          classified.reason === 'timeout' ? 'stream-break' : classified.reason;
        const record = await this.deps.protocolStore.updateOutboundIntent({
          intentId: intent.intentId,
          state: 'unknown',
          unknownReason: reason,
          failureDetail: classified.detail,
          now: this.now()
        });
        return { outcome: 'unknown', record: record ?? intent, reason, detail: classified.detail };
      }
      const settled = await this.deps.protocolStore.getOutboundIntent({
        peerId: input.peerId,
        messageId: input.messageId,
        scopeKey: scopeKeyOf(input.principal)
      });
      return { outcome: 'observed', record: settled ?? intent };
    } finally {
      leave();
    }
  }

  // ---- observation ----------------------------------------------------------

  /**
   * Remote GetTask by id. Anchored to the caller's OWN outbound intents: the
   * remote task id must belong to an intent this principal owns (proven before
   * any connection is opened), and the authorization port must approve the
   * read. Refusal costs zero remote requests.
   */
  async getTask(
    principal: A2ATransportPrincipal,
    peerId: string,
    remoteTaskId: string
  ): Promise<A2ARemoteTaskSnapshot> {
    this.assertOpen();
    const leave = this.enter();
    try {
      const { peer, scopeKey } = await this.authorizeRemoteRead(principal, peerId);
      await this.requireOwnedRemoteTask(scopeKey, peerId, remoteTaskId);
      const client = await this.clientFor(peer, principal);
      const params: GetTaskRequest = { tenant: '', id: remoteTaskId };
      const task = await client.getTask(params, await this.requestOptions(peer, principal));
      const snapshot = snapshotOfTask(task);
      await this.observeTask(scopeKey, peerId, snapshot);
      return snapshot;
    } finally {
      leave();
    }
  }

  /**
   * Remote ListTasks by context id, anchored to a context the caller owns (an
   * intent of theirs carries this contextId — proven by a precise store
   * lookup, not by a limited list window). The peer's answer is then FILTERED
   * to this caller: a task is returned only when the caller's OWN intent
   * anchors it, or when it is anchored by nobody AND sits in this exact
   * context AND its history carries the caller's own messageId from this
   * context. A task another principal already anchored is never granted here,
   * and a messageId alone never proves ownership — ids may repeat across
   * principals. Owning one intent in a context must not hand over every task
   * the peer groups there — a buggy, hostile, or collision-reusing peer
   * cannot widen the caller's view.
   */
  async listTasks(
    principal: A2ATransportPrincipal,
    peerId: string,
    contextId: string
  ): Promise<A2ARemoteTaskSnapshot[]> {
    this.assertOpen();
    const leave = this.enter();
    try {
      const { peer, scopeKey } = await this.authorizeRemoteRead(principal, peerId);
      // Ownership of the context itself is proven by a PRECISE lookup, not by
      // presence inside a limited list window: an old context whose intents
      // fell out of the newest-1000 window is still owned, and absence inside
      // any window is never proof of "not owned".
      const inContext = await this.deps.protocolStore.findOutboundIntentsByContext({
        peerId,
        contextId,
        scopeKey
      });
      if (inContext.length === 0)
        throw new A2AOutboundNotOwnedError(`context ${contextId} on peer ${peerId}`);
      const client = await this.clientFor(peer, principal);
      const params: ListTasksRequest = {
        tenant: '',
        contextId,
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageSize: this.deps.config.verifyListPageSize,
        pageToken: '',
        statusTimestampAfter: undefined
      };
      const response = await client.listTasks(params, await this.requestOptions(peer, principal));
      const ownMessageIds = new Set(inContext.map((intent) => intent.messageId));
      const visible: A2ARemoteTaskSnapshot[] = [];
      for (const task of response.tasks) {
        // Per-task PRECISE anchor lookups (no window): a task is "mine" when
        // MY intent anchors its id, regardless of how many intents exist.
        const anchoredMine = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
          peerId,
          remoteTaskId: task.id,
          scopeKey
        });
        if (anchoredMine.length > 0) {
          visible.push(snapshotOfTask(task));
          continue;
        }
        // A task anchored by ANOTHER principal's intent can NEVER be granted
        // to this caller — even if its history happens to carry a messageId
        // this caller also used (messageIds may repeat across principals).
        const anchoredAny = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
          peerId,
          remoteTaskId: task.id
        });
        if (anchoredAny.length > 0) continue;
        // Unanchored anywhere: recoverable ONLY under consistent identity —
        // the task must sit in the context THIS caller owns AND its history
        // must carry this caller's own messageId from that context. A
        // colliding messageId from another scope lives in another context and
        // can never satisfy both conditions.
        if (task.contextId !== contextId) continue;
        let history: Message[] = [];
        try {
          history = await this.taskHistory(peer, task.id, principal);
        } catch {
          continue;
        }
        if (history.some((message) => ownMessageIds.has(message.messageId))) {
          visible.push(snapshotOfTask(task));
        }
      }
      return visible;
    } finally {
      leave();
    }
  }

  /**
   * A cancel REQUEST whose remote result cannot be observed is not a
   * cancellation: cancelRequested is recorded (only against the caller's OWN
   * intents) either way, and the outcome is 'unknown' unless the peer's answer
   * was actually seen.
   */
  async cancelTask(
    principal: A2ATransportPrincipal,
    peerId: string,
    remoteTaskId: string
  ): Promise<{
    readonly outcome: 'observed' | 'unknown';
    readonly snapshot: A2ARemoteTaskSnapshot | null;
    readonly detail: string | null;
  }> {
    this.assertOpen();
    const leave = this.enter();
    try {
      const peer = await this.requirePeer(peerId, principal);
      const scopeKey = scopeKeyOf(principal);
      const decision = await this.deps.authorization
        .authorize(principal, {
          kind: 'cancel-remote-task',
          peerId,
          owner: subjectRefOf(principal)
        })
        .catch(() => null);
      if (!decision || !decision.allowed)
        throw new A2AOutboundRefusedError(
          'cancel-remote-forbidden',
          `Remote cancel on peer ${peerId} forbidden`
        );
      await this.requireOwnedRemoteTask(scopeKey, peerId, remoteTaskId);
      const client = await this.clientFor(peer, principal);
      const params: CancelTaskRequest = { tenant: '', id: remoteTaskId, metadata: {} };
      await this.markCancelRequested(scopeKey, peerId, remoteTaskId);
      try {
        const task = await client.cancelTask(params, await this.requestOptions(peer, principal));
        const snapshot = snapshotOfTask(task);
        await this.observeTask(scopeKey, peerId, snapshot);
        return { outcome: 'observed', snapshot, detail: null };
      } catch (error) {
        const classified = classifySendFailure(error);
        if (classified.kind === 'refused') {
          throw new A2AOutboundRefusedError(String(classified.code), classified.message);
        }
        return { outcome: 'unknown', snapshot: null, detail: classified.detail };
      }
    } finally {
      leave();
    }
  }

  /**
   * Settles an intent by observing the peer — the only sanctioned path out of
   * 'unknown'. GetTask by the known remote id; otherwise ListTasks scoped to
   * the context, matching candidates by our own messageId in their histories.
   * Only ever touches the caller's OWN intent (scope-keyed lookup).
   */
  async verify(
    principal: A2ATransportPrincipal,
    peerId: string,
    messageId: string
  ): Promise<A2AOutboundIntentRecord> {
    this.assertOpen();
    const leave = this.enter();
    try {
      const { peer, scopeKey } = await this.authorizeRemoteRead(principal, peerId);
      const existing = await this.deps.protocolStore.getOutboundIntent({
        peerId,
        messageId,
        scopeKey
      });
      if (!existing)
        throw new A2AOutboundNotOwnedError(
          `message ${messageId} to peer ${peerId} in this principal's scope`
        );
      if (existing.state === 'terminal') return existing;

      if (existing.remoteTaskId !== null) {
        try {
          const client = await this.clientFor(peer, principal);
          const task = await client.getTask(
            { tenant: '', id: existing.remoteTaskId },
            await this.requestOptions(peer, principal)
          );
          return this.settleObserved(existing, snapshotOfTask(task));
        } catch (error) {
          if (!(error instanceof A2AError)) throw error;
          // The peer says this task is gone: fall through to the context scan.
        }
      }
      const candidates = await this.listTasks(principal, peerId, existing.contextId);
      for (const candidate of candidates) {
        const history = await this.taskHistory(peer, candidate.taskId, principal);
        if (history.some((message) => message.messageId === messageId)) {
          const client = await this.clientFor(peer, principal);
          const task = await client.getTask(
            { tenant: '', id: candidate.taskId },
            await this.requestOptions(peer, principal)
          );
          const snapshot = snapshotOfTask(task);
          // Identity consistency on the recovered task itself: a messageId
          // collision across principals must never re-bind another scope's
          // task to this intent — the task has to sit in the intent's own
          // context (listTasks already enforced ownership; this re-checks
          // the peer's final answer against the intent's expected context).
          if (snapshot.contextId !== existing.contextId) continue;
          return this.settleObserved(existing, snapshot);
        }
      }
      return existing;
    } finally {
      leave();
    }
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * Stops admission, aborts in-flight wire work, and WAITS for every tracked
   * operation to settle before returning — resource release never precedes
   * the ledger landing. Borrows (protocol store) are never closed here.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort(new Error('a2a outbound service closed'));
    if (this.active > 0) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    this.clients.clear();
  }

  // ---- shared admission (send + sendMessageStream) ----------------------------

  private async admitOutbound(input: A2AOutboundSendInput): Promise<
    | { readonly outcome: 'settled'; readonly result: A2AOutboundSendResult }
    | {
        readonly outcome: 'fresh';
        readonly intent: A2AOutboundIntentRecord;
        readonly scopeKey: string;
        readonly contextId: string;
        readonly configuration: {
          readonly acceptedOutputModes: string[];
          readonly historyLength?: number;
          readonly returnImmediately: boolean;
        };
        readonly peer: A2AApprovedPeer;
        readonly headers: Record<string, string>;
      }
  > {
    this.assertOpen();
    const decision = await this.deps.authorization.authorize(input.principal, {
      kind: 'outbound-send',
      peerId: input.peerId
    });
    if (!decision.allowed)
      throw new A2AOutboundRefusedError(
        `outbound-forbidden:${decision.code}`,
        `Outbound send to peer ${input.peerId} forbidden: ${decision.message}`
      );
    const peer = await this.deps.peers.getPeer(input.peerId, {
      tenantId: input.principal.tenantId,
      workspaceId: input.principal.workspaceId
    });
    if (!peer) throw new A2AUnknownPeerError(input.peerId);

    // Pre-flight credential resolution BEFORE any intent row or claim: a
    // missing/revoked/drifting credential is a LOCAL refusal — provably
    // not-executed — so it must leave zero ledger residue and zero wire,
    // exactly like an authorization refusal. After the claim the same failure
    // would be 'unknown', spending the idempotency key on a config error and
    // making the message permanently unretryable.
    const headers = await this.resolvePeerHeaders(peer, input.principal);

    // The intent belongs to the LOCAL principal; the peer is only the
    // destination. Scope key, digest and store unique constraint all carry
    // the same scope, so two principals never share or take over an intent.
    const scopeKey = scopeKeyOf(input.principal);
    // A caller-supplied taskId/contextId continues an EXISTING conversation:
    // prove ownership BEFORE anything reaches the wire (a different
    // principal's anchor on that task/context is a takeover, refused with
    // zero wire requests). Fresh, unanchored ids are allowed — nothing to
    // take over.
    await this.requireContinuationOwnership(input, scopeKey);
    // The DEFAULT context is derived from the caller's scope as well: two
    // principals sending the same peer/messageId would otherwise share one
    // context id at the peer, and a ListTasks-by-context would hand each the
    // other's tasks.
    const contextId =
      input.contextId ??
      this.deps.config.makeContextId?.(input.peerId, scopeKey, input.messageId) ??
      `a2aoctx_${sha256Hex(`${input.peerId}\n${scopeKey}\n${input.messageId}`).slice(0, 24)}`;
    const configuration = {
      acceptedOutputModes: [...(input.acceptedOutputModes ?? ['text/plain'])],
      ...(input.historyLength !== undefined ? { historyLength: input.historyLength } : {}),
      returnImmediately: input.returnImmediately ?? false
    };
    const messageShape = {
      messageId: input.messageId,
      contextId,
      taskId: input.taskId ?? null,
      role: 'ROLE_USER',
      text: input.text,
      metadata: outboundDepthMetadata(input)
    };
    const digest = outboundRequestDigest({ scopeKey, message: messageShape, configuration });

    const intentOutcome = await this.deps.protocolStore.recordOutboundIntent({
      peerId: input.peerId,
      messageId: input.messageId,
      tenantId: input.principal.tenantId,
      workspaceId: input.principal.workspaceId,
      ownerSubjectId: input.principal.id,
      ownerSubjectKind: input.principal.kind,
      scopeKey,
      requestDigest: digest,
      localSubmitKey: stableSubmitKey('a2ao', `${input.peerId}\n${scopeKey}`, input.messageId),
      contextId,
      now: this.now()
    });
    if (intentOutcome.outcome === 'conflict')
      throw new A2AOutboundConflictError(input.peerId, input.messageId);
    const intent = intentOutcome.record;

    // ATOMIC CLAIM: exactly one caller (any instance, any process sharing the
    // store) performs the transition intended/0 → sent/1 and may touch the
    // wire. Everyone else — concurrent duplicate, cross-instance duplicate,
    // in-flight send, crashed-mid-send record — gets a replay. The claim IS
    // the pre-wire 'sent' mark: a crash between claim and response leaves the
    // exact crash window 'unknown' exists for, and it is NEVER auto-resent.
    const claim = await this.deps.protocolStore.claimOutboundSend({
      intentId: intent.intentId,
      now: this.now()
    });
    if (!claim.claimed) {
      const record = claim.record ?? intent;
      return { outcome: 'settled', result: { outcome: 'replay', record } };
    }
    return { outcome: 'fresh', intent, scopeKey, contextId, configuration, peer, headers };
  }

  // ---- internals ---------------------------------------------------------------

  private assertOpen(): void {
    if (this.closed) throw new A2AOutboundClosedError();
  }

  private buildSendParams(
    input: A2AOutboundSendInput,
    contextId: string,
    configuration: {
      readonly acceptedOutputModes: string[];
      readonly historyLength?: number;
      readonly returnImmediately: boolean;
    }
  ): SendMessageRequest {
    const message: Message = {
      messageId: input.messageId,
      contextId,
      taskId: input.taskId ?? '',
      role: Role.ROLE_USER,
      parts: [textPart(input.text)],
      // Same stamped map the digest hashed — depth stamp reaches the wire.
      metadata: outboundDepthMetadata(input),
      extensions: [],
      referenceTaskIds: []
    };
    return {
      tenant: '',
      message,
      metadata: {},
      configuration: {
        acceptedOutputModes: configuration.acceptedOutputModes,
        taskPushNotificationConfig: undefined,
        ...(configuration.historyLength !== undefined
          ? { historyLength: configuration.historyLength }
          : {}),
        returnImmediately: configuration.returnImmediately
      }
    };
  }

  private async requirePeer(
    peerId: string,
    principal: A2ATransportPrincipal
  ): Promise<A2AApprovedPeer> {
    const peer = await this.deps.peers.getPeer(peerId, {
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId
    });
    if (!peer) throw new A2AUnknownPeerError(peerId);
    return peer;
  }

  /**
   * Per-peer client with its own origin-pinned fetch. The approved card's
   * JSONRPC interface URL must sit on the approved origin — a card whose URL
   * points elsewhere is refused outright (no connection is attempted).
   */
  private async clientFor(peer: A2AApprovedPeer, scope: A2APeerScope): Promise<Client> {
    const cacheKey = canonicalJson([scope.tenantId, scope.workspaceId, peer.peerId]);
    const fingerprint = sha256Hex(
      canonicalJson({ baseUrl: peer.baseUrl, cardJson: peer.cardJson })
    );
    const cached = this.clients.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint) return cached.client;
    const entry = {
      fingerprint,
      client: approvedCardClient(peer.cardJson, peer.baseUrl, this.baseFetch)
    };
    this.clients.set(cacheKey, entry);
    void entry.client.catch(() => {
      if (this.clients.get(cacheKey) === entry) this.clients.delete(cacheKey);
    });
    return entry.client;
  }

  /**
   * Resolves the peer's sealed headers through the credential port for THIS
   * principal's scope. Used pre-flight by send/sendMessageStream (where a
   * refusal must precede the intent row) and lazily by the observation paths.
   * The error name is the only resolver detail that surfaces in the public
   * message — resolver messages are their own contract, and plaintext must
   * never transit this layer.
   */
  private async resolvePeerHeaders(
    peer: A2AApprovedPeer,
    principal: A2ATransportPrincipal
  ): Promise<Record<string, string>> {
    if (peer.credentialRef === null) return {};
    try {
      return await this.deps.credentials.resolveHeaders({
        credentialRef: peer.credentialRef,
        peerId: peer.peerId,
        origin: new URL(peer.baseUrl).origin,
        scope: { tenantId: principal.tenantId, workspaceId: principal.workspaceId }
      });
    } catch (error) {
      throw new A2AOutboundCredentialError(
        'outbound-credential-unavailable',
        `peer ${peer.peerId} credential could not be resolved (${error instanceof Error ? error.name : 'Error'})`,
        error
      );
    }
  }

  private async requestOptions(
    peer: A2AApprovedPeer,
    principal: A2ATransportPrincipal,
    preResolvedHeaders?: Record<string, string>
  ): Promise<RequestOptions> {
    const headers =
      preResolvedHeaders !== undefined
        ? preResolvedHeaders
        : await this.resolvePeerHeaders(peer, principal);
    return {
      serviceParameters: headers,
      signal: AbortSignal.any([
        AbortSignal.timeout(this.deps.config.requestTimeoutMs),
        this.abort.signal
      ])
    };
  }

  private async settleFromResult(
    intent: A2AOutboundIntentRecord,
    result: Message | Task
  ): Promise<A2AOutboundSendResult> {
    if ('messageId' in result) {
      const record = await this.deps.protocolStore.updateOutboundIntent({
        intentId: intent.intentId,
        state: 'observed',
        now: this.now()
      });
      return { outcome: 'message', record: record ?? intent, messageId: result.messageId };
    }
    const snapshot = snapshotOfTask(result);
    const record = await this.observeTaskUpdate(intent.intentId, snapshot);
    return { outcome: 'task', record: record ?? intent, snapshot };
  }

  private async recordFailure(
    intent: A2AOutboundIntentRecord,
    error: unknown
  ): Promise<A2AOutboundSendResult> {
    const classified = classifySendFailure(error);
    if (classified.kind === 'refused') {
      // Provable admission rejection: the request never executed at the
      // peer, so the intent settles definitively refused (not 'unknown') —
      // the ledger and the returned outcome agree. Message is stable public
      // text; the peer's raw error never lands here.
      const record = await this.deps.protocolStore.updateOutboundIntent({
        intentId: intent.intentId,
        state: 'refused',
        failureDetail: `refused (${classified.code}): ${classified.message}`,
        now: this.now()
      });
      return {
        outcome: 'refused',
        record: record ?? intent,
        code: classified.code,
        message: classified.message
      };
    }
    const record = await this.deps.protocolStore.updateOutboundIntent({
      intentId: intent.intentId,
      state: 'unknown',
      unknownReason: classified.reason,
      failureDetail: classified.detail,
      now: this.now()
    });
    return {
      outcome: 'unknown',
      record: record ?? intent,
      reason: classified.reason,
      detail: classified.detail
    };
  }

  /**
   * Records a stream observation against the intent that OPENED the stream —
   * this is the bootstrap that associates the remote task id with the intent
   * (match-by-remoteTaskId alone cannot fire while that field is still null).
   * Sibling intents in the same scope already pointing at the task follow.
   */
  private async observeSendEvent(
    intent: A2AOutboundIntentRecord,
    peerId: string,
    snapshot: A2ARemoteTaskSnapshot
  ): Promise<void> {
    await this.observeTaskUpdate(intent.intentId, snapshot);
    await this.observeTask(intent.scopeKey, peerId, snapshot);
  }

  /** Persists an observed remote task state against the caller's OWN intents. */
  private async observeTask(
    scopeKey: string,
    peerId: string,
    snapshot: A2ARemoteTaskSnapshot
  ): Promise<void> {
    // Precise lookup: every OWN intent anchored to this task is updated, no
    // matter how far back in the ledger it lies (no newest-1000 window).
    const intents = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
      peerId,
      remoteTaskId: snapshot.taskId,
      scopeKey
    });
    for (const intent of intents) {
      await this.observeTaskUpdate(intent.intentId, snapshot);
    }
    await this.deps.protocolStore.setObservationCursor({
      peerId,
      cursor: `${snapshot.taskId}@${snapshot.state}`,
      now: this.now()
    });
  }

  /** Port approval for a remote read; failures deny (fail closed). */
  private async authorizeRemoteRead(
    principal: A2ATransportPrincipal,
    peerId: string
  ): Promise<{ peer: A2AApprovedPeer; scopeKey: string }> {
    const peer = await this.requirePeer(peerId, principal);
    const decision = await this.deps.authorization
      .authorize(principal, {
        kind: 'read-remote-task',
        peerId,
        owner: subjectRefOf(principal)
      })
      .catch(() => null);
    if (!decision || !decision.allowed)
      throw new A2AOutboundRefusedError(
        'read-remote-forbidden',
        `Remote read on peer ${peerId} forbidden`
      );
    return { peer, scopeKey: scopeKeyOf(principal) };
  }

  /**
   * A caller-supplied taskId/contextId continues an EXISTING conversation.
   * If any intent in the ledger anchors that remote task or context from a
   * DIFFERENT principal's scope, this send would hijack it (the peer would
   * legitimately continue the task under this sender's credential) — refuse
   * with zero wire requests. Holders are found by PRECISE anchor lookups, so
   * the decision cannot be bypassed by pushing the real holder past any list
   * window (e.g. the newest-1000 cap): absence inside a window is never proof
   * of "never seen". Ids this ledger has truly never seen are the caller's
   * own business (nothing to take over); the peer enforces its own policy.
   */
  private async requireContinuationOwnership(
    input: A2AOutboundSendInput,
    scopeKey: string
  ): Promise<void> {
    if (input.taskId !== undefined) {
      const holders = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
        peerId: input.peerId,
        remoteTaskId: input.taskId
      });
      if (holders.length > 0 && !holders.some((intent) => intent.scopeKey === scopeKey)) {
        throw new A2AOutboundNotOwnedError(`remote task ${input.taskId} on peer ${input.peerId}`);
      }
    }
    if (input.contextId !== undefined) {
      const holders = await this.deps.protocolStore.findOutboundIntentsByContext({
        peerId: input.peerId,
        contextId: input.contextId
      });
      if (holders.length > 0 && !holders.some((intent) => intent.scopeKey === scopeKey)) {
        throw new A2AOutboundNotOwnedError(`context ${input.contextId} on peer ${input.peerId}`);
      }
    }
  }

  /**
   * Proves the remote task id belongs to an intent the caller owns — BEFORE
   * any connection is opened. Precise lookup: no anchor ANYWHERE in the
   * ledger (not just inside a recent window) → refusal, zero remote requests.
   */
  private async requireOwnedRemoteTask(
    scopeKey: string,
    peerId: string,
    remoteTaskId: string
  ): Promise<void> {
    const owned = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
      peerId,
      remoteTaskId,
      scopeKey
    });
    if (owned.length === 0)
      throw new A2AOutboundNotOwnedError(`remote task ${remoteTaskId} on peer ${peerId}`);
  }

  private async observeTaskUpdate(
    intentId: string,
    snapshot: A2ARemoteTaskSnapshot
  ): Promise<A2AOutboundIntentRecord | null> {
    return this.deps.protocolStore.updateOutboundIntent({
      intentId,
      state: snapshot.terminal ? 'terminal' : 'observed',
      remoteTaskId: snapshot.taskId,
      remoteState: snapshot.state,
      remoteTerminal: snapshot.terminal,
      unknownReason: null,
      now: this.now()
    });
  }

  private async settleObserved(
    intent: A2AOutboundIntentRecord,
    snapshot: A2ARemoteTaskSnapshot
  ): Promise<A2AOutboundIntentRecord> {
    const updated = await this.observeTaskUpdate(intent.intentId, snapshot);
    return updated ?? intent;
  }

  private async taskHistory(
    peer: A2AApprovedPeer,
    taskId: string,
    principal: A2ATransportPrincipal
  ): Promise<Message[]> {
    const client = await this.clientFor(peer, principal);
    const task = await client.getTask(
      { tenant: '', id: taskId },
      await this.requestOptions(peer, principal)
    );
    return task.history ?? [];
  }

  /** Marks cancel-requested ONLY on intents owned by the cancelling principal. */
  private async markCancelRequested(
    scopeKey: string,
    peerId: string,
    remoteTaskId: string
  ): Promise<void> {
    const intents = await this.deps.protocolStore.findOutboundIntentsByRemoteTask({
      peerId,
      remoteTaskId,
      scopeKey
    });
    for (const intent of intents) {
      await this.deps.protocolStore.updateOutboundIntent({
        intentId: intent.intentId,
        cancelRequested: true,
        now: this.now()
      });
    }
  }
}
