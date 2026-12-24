import { newEntityId } from '@keeco/ids';
import type {
  A2AInboundIntentRecord,
  A2AObservationCursorRecord,
  A2AOutboundIntentRecord,
  A2APeerCardRecord,
  A2AProtocolStoreSnapshot,
  A2ATaskBindingRecord,
  A2AWireTaskState
} from './types.js';

/**
 * Persistence port for A2A protocol facts. Two implementations:
 * in-memory (tests / trusted-local) and PostgreSQL (pg.ts). Both implement
 * the exact same contract: mutating operations are atomic per call, inbound
 * intents are unique on (peerKey, messageId, agentKey), outbound intents
 * unique on (peerId, messageId, scopeKey) — the scope of the LOCAL principal
 * that owns the send — and task bindings unique on externalTaskId.
 *
 * What is intentionally NOT here: any copy of the local Run state machine.
 * The run ledger (RunStore) stays the single authority for run state; this
 * store only maps external protocol ids onto it.
 */

export type InboundIntentOutcome =
  | { readonly outcome: 'created'; readonly record: A2AInboundIntentRecord }
  | { readonly outcome: 'duplicate'; readonly record: A2AInboundIntentRecord }
  | {
      readonly outcome: 'conflict';
      readonly record: A2AInboundIntentRecord;
      readonly reason: 'digest-mismatch';
    };

export type BindTaskOutcome =
  | { readonly outcome: 'bound'; readonly record: A2ATaskBindingRecord }
  | { readonly outcome: 'exists'; readonly record: A2ATaskBindingRecord };

export type OutboundIntentOutcome =
  | { readonly outcome: 'created'; readonly record: A2AOutboundIntentRecord }
  | { readonly outcome: 'duplicate'; readonly record: A2AOutboundIntentRecord }
  | {
      readonly outcome: 'conflict';
      readonly record: A2AOutboundIntentRecord;
      readonly reason: 'digest-mismatch';
    };

export interface RecordInboundIntentInput {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly peerKey: string;
  readonly messageId: string;
  readonly requestDigest: string;
  readonly agentKey: string;
  readonly contextId: string;
  readonly localSubmitKey: string;
  readonly now: Date;
}

export interface RecordOutboundIntentInput {
  readonly peerId: string;
  readonly messageId: string;
  /** Owning LOCAL principal scope — the peer is only the destination. */
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerSubjectId: string;
  readonly ownerSubjectKind: 'user' | 'service';
  readonly scopeKey: string;
  readonly requestDigest: string;
  readonly localSubmitKey: string;
  readonly contextId: string;
  readonly now: Date;
}

export interface BindTaskInput {
  readonly externalTaskId: string;
  readonly externalContextId: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerSubjectId: string;
  /** Subject KIND of the owner — the read/cancel compare is kind+id+scope. */
  readonly ownerSubjectKind: 'user' | 'service';
  readonly agentKey: string;
  readonly originMessageId: string;
  readonly originMessageText: string | null;
  readonly now: Date;
}

export interface ListInboundFilter {
  readonly peerKey: string;
  readonly agentKey?: string;
  readonly contextId?: string;
  readonly limit: number;
}

export interface A2AProtocolStore {
  recordInboundIntent(input: RecordInboundIntentInput): Promise<InboundIntentOutcome>;

  getInboundIntent(input: {
    readonly peerKey: string;
    readonly messageId: string;
    readonly agentKey: string;
  }): Promise<A2AInboundIntentRecord | null>;

  updateInboundIntent(input: {
    readonly intentId: string;
    readonly state: A2AInboundIntentRecord['state'];
    readonly externalTaskId?: string;
    readonly runId?: string;
    readonly refusalReason?: string | null;
    readonly now: Date;
  }): Promise<A2AInboundIntentRecord | null>;

  listInboundIntents(filter: ListInboundFilter): Promise<A2AInboundIntentRecord[]>;

  /**
   * T7 rate-budget anchor (exact count, no list-limit window): inbound intents
   * recorded by this peer within the tenant since `since`. The submit-time rate
   * check refuses when this count EXCEEDS maxSubmissionsPerWindow — the
   * just-recorded intent counts, so the limit is "at most N intents per
   * window", and refusals land in the same window too (a spamming peer cannot
   * rotate its way back under the cap because refused intents still count).
   */
  countRecentInboundIntents(input: {
    readonly tenantId: string;
    readonly peerKey: string;
    readonly since: Date;
  }): Promise<number>;

  /** Crash-window safe: binding an already-bound external task id is 'exists'. */
  bindTask(input: BindTaskInput): Promise<BindTaskOutcome>;

  getTaskBinding(externalTaskId: string): Promise<A2ATaskBindingRecord | null>;

  listTaskBindings(input: {
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly ownerSubjectId: string;
    readonly ownerSubjectKind: 'user' | 'service';
    readonly agentKey?: string;
    readonly contextId?: string;
    readonly limit: number;
  }): Promise<A2ATaskBindingRecord[]>;

  recordOutboundIntent(input: RecordOutboundIntentInput): Promise<OutboundIntentOutcome>;

  getOutboundIntent(input: {
    readonly peerId: string;
    readonly messageId: string;
    readonly scopeKey: string;
  }): Promise<A2AOutboundIntentRecord | null>;

  updateOutboundIntent(input: {
    readonly intentId: string;
    readonly state?: A2AOutboundIntentRecord['state'];
    readonly remoteTaskId?: string;
    readonly remoteState?: A2AWireTaskState | null;
    readonly remoteTerminal?: boolean;
    readonly cancelRequested?: boolean;
    readonly unknownReason?: A2AOutboundIntentRecord['unknownReason'];
    readonly failureDetail?: string | null;
    readonly now: Date;
  }): Promise<A2AOutboundIntentRecord | null>;

  /**
   * ATOMIC send claim: the transition intended/0-attempts → sent/1-attempt
   * succeeds for exactly ONE caller, service instance, or process — whoever
   * loses the claim must NOT touch the wire (the winner may be mid-send, the
   * send may already have side effects). Claiming IS the send mark; a crash
   * after the claim and before the response leaves the record in exactly the
   * crash window 'sent' exists for.
   */
  claimOutboundSend(input: { readonly intentId: string; readonly now: Date }): Promise<{
    readonly claimed: boolean;
    readonly record: A2AOutboundIntentRecord | null;
  }>;

  listOutboundIntents(input: {
    readonly peerId?: string;
    readonly scopeKey?: string;
    readonly state?: A2AOutboundIntentRecord['state'];
    readonly limit: number;
  }): Promise<A2AOutboundIntentRecord[]>;

  /**
   * PRECISE anchor lookup (indexed, NO list-limit window): every outbound
   * intent on this peer whose remoteTaskId equals the given id, optionally
   * narrowed to one principal scope. Authorization anchoring must NEVER
   * conclude "unseen" from the absence of a record inside a truncated list —
   * the in-memory scan and the indexed SQL below return the SAME complete
   * set regardless of how many intents exist on the peer.
   */
  findOutboundIntentsByRemoteTask(input: {
    readonly peerId: string;
    readonly remoteTaskId: string;
    readonly scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]>;

  /** Precise anchor lookup by context id — semantics as above. */
  findOutboundIntentsByContext(input: {
    readonly peerId: string;
    readonly contextId: string;
    readonly scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]>;

  upsertPeerCard(
    record: Omit<A2APeerCardRecord, 'observedAt'> & { observedAt?: Date }
  ): Promise<A2APeerCardRecord>;

  getPeerCard(peerId: string): Promise<A2APeerCardRecord | null>;

  getObservationCursor(peerId: string): Promise<A2AObservationCursorRecord | null>;

  setObservationCursor(input: {
    readonly peerId: string;
    readonly cursor: string;
    readonly now: Date;
  }): Promise<A2AObservationCursorRecord>;

  snapshot(): Promise<A2AProtocolStoreSnapshot>;

  /**
   * Releases only what this store OWNS. A borrowed PostgreSQL pool is not
   * closed here — the owner closes it.
   */
  close(): Promise<void>;
}

function recordId(_prefix: string): string {
  return newEntityId();
}

/**
 * In-memory A2A protocol store. Mirrors the PostgreSQL unique constraints:
 * uniqueness checks and updates are serialized through one promise queue the
 * way one SQL transaction per call would be. Not a durable authority — never
 * a multi-replica source of truth.
 */
export class InMemoryA2AProtocolStore implements A2AProtocolStore {
  private readonly inbound = new Map<string, A2AInboundIntentRecord>();
  private readonly bindings = new Map<string, A2ATaskBindingRecord>();
  private readonly bindingsByRun = new Map<string, string>();
  private readonly outbound = new Map<string, A2AOutboundIntentRecord>();
  private readonly peerCards = new Map<string, A2APeerCardRecord>();
  private readonly cursors = new Map<string, A2AObservationCursorRecord>();
  private queue: Promise<unknown> = Promise.resolve();

  private transaction<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(() => work());
    this.queue = run.catch(() => undefined);
    return run;
  }

  async recordInboundIntent(input: RecordInboundIntentInput): Promise<InboundIntentOutcome> {
    return this.transaction(() => {
      const key = `${input.peerKey}\n${input.messageId}\n${input.agentKey}`;
      const existing = this.inbound.get(key);
      if (existing) {
        if (existing.requestDigest !== input.requestDigest)
          return { outcome: 'conflict', record: existing, reason: 'digest-mismatch' };
        return { outcome: 'duplicate', record: existing };
      }
      const record: A2AInboundIntentRecord = {
        intentId: recordId('a2ai'),
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        peerKey: input.peerKey,
        messageId: input.messageId,
        requestDigest: input.requestDigest,
        agentKey: input.agentKey,
        contextId: input.contextId,
        localSubmitKey: input.localSubmitKey,
        externalTaskId: null,
        runId: null,
        state: 'pending',
        refusalReason: null,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.inbound.set(key, record);
      return { outcome: 'created', record };
    });
  }

  async getInboundIntent(input: {
    peerKey: string;
    messageId: string;
    agentKey: string;
  }): Promise<A2AInboundIntentRecord | null> {
    return this.inbound.get(`${input.peerKey}\n${input.messageId}\n${input.agentKey}`) ?? null;
  }

  async updateInboundIntent(input: {
    intentId: string;
    state: A2AInboundIntentRecord['state'];
    externalTaskId?: string;
    runId?: string;
    refusalReason?: string | null;
    now: Date;
  }): Promise<A2AInboundIntentRecord | null> {
    return this.transaction(() => {
      for (const [key, record] of this.inbound) {
        if (record.intentId !== input.intentId) continue;
        const updated: A2AInboundIntentRecord = {
          ...record,
          state: record.state === 'submitted' ? 'submitted' : input.state,
          externalTaskId: record.externalTaskId ?? input.externalTaskId ?? null,
          runId: record.runId ?? input.runId ?? null,
          refusalReason: input.refusalReason ?? record.refusalReason,
          updatedAt: input.now
        };
        this.inbound.set(key, updated);
        return updated;
      }
      return null;
    });
  }

  async listInboundIntents(filter: ListInboundFilter): Promise<A2AInboundIntentRecord[]> {
    return [...this.inbound.values()]
      .filter(
        (record) =>
          record.peerKey === filter.peerKey &&
          (filter.agentKey === undefined || record.agentKey === filter.agentKey) &&
          (filter.contextId === undefined || record.contextId === filter.contextId)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, filter.limit);
  }

  async countRecentInboundIntents(input: {
    tenantId: string;
    peerKey: string;
    since: Date;
  }): Promise<number> {
    let count = 0;
    for (const record of this.inbound.values()) {
      if (
        record.tenantId === input.tenantId &&
        record.peerKey === input.peerKey &&
        record.createdAt.getTime() >= input.since.getTime()
      )
        count += 1;
    }
    return count;
  }

  async bindTask(input: BindTaskInput): Promise<BindTaskOutcome> {
    return this.transaction(() => {
      const existing = this.bindings.get(input.externalTaskId);
      if (existing) return { outcome: 'exists', record: existing };
      const record: A2ATaskBindingRecord = {
        externalTaskId: input.externalTaskId,
        externalContextId: input.externalContextId,
        runId: input.runId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.ownerSubjectId,
        ownerSubjectKind: input.ownerSubjectKind,
        agentKey: input.agentKey,
        originMessageId: input.originMessageId,
        originMessageText: input.originMessageText,
        createdAt: input.now
      };
      this.bindings.set(input.externalTaskId, record);
      this.bindingsByRun.set(input.runId, input.externalTaskId);
      return { outcome: 'bound', record };
    });
  }

  async getTaskBinding(externalTaskId: string): Promise<A2ATaskBindingRecord | null> {
    return this.bindings.get(externalTaskId) ?? null;
  }

  async listTaskBindings(input: {
    tenantId: string;
    workspaceId: string;
    ownerSubjectId: string;
    ownerSubjectKind: 'user' | 'service';
    agentKey?: string;
    contextId?: string;
    limit: number;
  }): Promise<A2ATaskBindingRecord[]> {
    return [...this.bindings.values()]
      .filter(
        (record) =>
          record.tenantId === input.tenantId &&
          record.workspaceId === input.workspaceId &&
          record.ownerSubjectId === input.ownerSubjectId &&
          record.ownerSubjectKind === input.ownerSubjectKind &&
          (input.agentKey === undefined || record.agentKey === input.agentKey) &&
          (input.contextId === undefined || record.externalContextId === input.contextId)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, input.limit);
  }

  async recordOutboundIntent(input: RecordOutboundIntentInput): Promise<OutboundIntentOutcome> {
    return this.transaction(() => {
      const key = `${input.peerId}\n${input.messageId}\n${input.scopeKey}`;
      const existing = this.outbound.get(key);
      if (existing) {
        if (existing.requestDigest !== input.requestDigest)
          return { outcome: 'conflict', record: existing, reason: 'digest-mismatch' };
        return { outcome: 'duplicate', record: existing };
      }
      const record: A2AOutboundIntentRecord = {
        intentId: recordId('a2ao'),
        peerId: input.peerId,
        messageId: input.messageId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.ownerSubjectId,
        ownerSubjectKind: input.ownerSubjectKind,
        scopeKey: input.scopeKey,
        requestDigest: input.requestDigest,
        localSubmitKey: input.localSubmitKey,
        contextId: input.contextId,
        remoteTaskId: null,
        state: 'intended',
        remoteState: null,
        remoteTerminal: false,
        cancelRequested: false,
        unknownReason: null,
        failureDetail: null,
        sendAttempts: 0,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.outbound.set(key, record);
      return { outcome: 'created', record };
    });
  }

  async getOutboundIntent(input: {
    peerId: string;
    messageId: string;
    scopeKey: string;
  }): Promise<A2AOutboundIntentRecord | null> {
    return this.outbound.get(`${input.peerId}\n${input.messageId}\n${input.scopeKey}`) ?? null;
  }

  async claimOutboundSend(input: {
    intentId: string;
    now: Date;
  }): Promise<{ claimed: boolean; record: A2AOutboundIntentRecord | null }> {
    return this.transaction(() => {
      for (const [key, record] of this.outbound) {
        if (record.intentId !== input.intentId) continue;
        if (record.state === 'intended' && record.sendAttempts === 0) {
          const claimed: A2AOutboundIntentRecord = {
            ...record,
            state: 'sent',
            sendAttempts: 1,
            updatedAt: input.now
          };
          this.outbound.set(key, claimed);
          return { claimed: true, record: claimed };
        }
        return { claimed: false, record };
      }
      return { claimed: false, record: null };
    });
  }

  async updateOutboundIntent(input: {
    intentId: string;
    state?: A2AOutboundIntentRecord['state'];
    remoteTaskId?: string;
    remoteState?: A2AWireTaskState | null;
    remoteTerminal?: boolean;
    cancelRequested?: boolean;
    unknownReason?: A2AOutboundIntentRecord['unknownReason'];
    failureDetail?: string | null;
    now: Date;
  }): Promise<A2AOutboundIntentRecord | null> {
    return this.transaction(() => {
      for (const [key, record] of this.outbound) {
        if (record.intentId !== input.intentId) continue;
        const updated: A2AOutboundIntentRecord = {
          ...record,
          state: input.state ?? record.state,
          remoteTaskId: input.remoteTaskId ?? record.remoteTaskId,
          remoteState: input.remoteState === undefined ? record.remoteState : input.remoteState,
          remoteTerminal: input.remoteTerminal ?? record.remoteTerminal,
          cancelRequested: input.cancelRequested ?? record.cancelRequested,
          unknownReason:
            input.unknownReason === undefined ? record.unknownReason : input.unknownReason,
          failureDetail:
            input.failureDetail === undefined ? record.failureDetail : input.failureDetail,
          // sendAttempts is owned by claimOutboundSend alone: it counts wire
          // sends the claim authorized, never plain state writes.
          sendAttempts: record.sendAttempts,
          updatedAt: input.now
        };
        this.outbound.set(key, updated);
        return updated;
      }
      return null;
    });
  }

  async listOutboundIntents(input: {
    peerId?: string;
    scopeKey?: string;
    state?: A2AOutboundIntentRecord['state'];
    limit: number;
  }): Promise<A2AOutboundIntentRecord[]> {
    return [...this.outbound.values()]
      .filter(
        (record) =>
          (input.peerId === undefined || record.peerId === input.peerId) &&
          (input.scopeKey === undefined || record.scopeKey === input.scopeKey) &&
          (input.state === undefined || record.state === input.state)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, input.limit);
  }

  // Precise anchor lookups: a FULL scan with NO slice — completeness is the
  // contract (an authorization decision must not depend on list windowing).
  // Memory and PG return the same set by construction.
  async findOutboundIntentsByRemoteTask(input: {
    peerId: string;
    remoteTaskId: string;
    scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]> {
    return [...this.outbound.values()]
      .filter(
        (record) =>
          record.peerId === input.peerId &&
          record.remoteTaskId === input.remoteTaskId &&
          (input.scopeKey === undefined || record.scopeKey === input.scopeKey)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async findOutboundIntentsByContext(input: {
    peerId: string;
    contextId: string;
    scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]> {
    return [...this.outbound.values()]
      .filter(
        (record) =>
          record.peerId === input.peerId &&
          record.contextId === input.contextId &&
          (input.scopeKey === undefined || record.scopeKey === input.scopeKey)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async upsertPeerCard(
    record: Omit<A2APeerCardRecord, 'observedAt'> & { observedAt?: Date }
  ): Promise<A2APeerCardRecord> {
    return this.transaction(() => {
      const stored: A2APeerCardRecord = { ...record, observedAt: record.observedAt ?? new Date() };
      this.peerCards.set(record.peerId, stored);
      return stored;
    });
  }

  async getPeerCard(peerId: string): Promise<A2APeerCardRecord | null> {
    return this.peerCards.get(peerId) ?? null;
  }

  async getObservationCursor(peerId: string): Promise<A2AObservationCursorRecord | null> {
    return this.cursors.get(peerId) ?? null;
  }

  async setObservationCursor(input: {
    peerId: string;
    cursor: string;
    now: Date;
  }): Promise<A2AObservationCursorRecord> {
    return this.transaction(() => {
      const record: A2AObservationCursorRecord = {
        peerId: input.peerId,
        cursor: input.cursor,
        updatedAt: input.now
      };
      this.cursors.set(input.peerId, record);
      return record;
    });
  }

  async snapshot(): Promise<A2AProtocolStoreSnapshot> {
    return {
      inboundIntents: this.inbound.size,
      taskBindings: this.bindings.size,
      outboundIntents: this.outbound.size,
      peerCards: this.peerCards.size
    };
  }

  async close(): Promise<void> {
    // Owns nothing but maps.
  }
}
