import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type {
  A2AInboundIntentRecord,
  A2AObservationCursorRecord,
  A2AOutboundIntentRecord,
  A2APeerCardRecord,
  A2ATaskBindingRecord,
  A2AWireTaskState
} from './types.js';
import type {
  A2AProtocolStore,
  BindTaskInput,
  BindTaskOutcome,
  InboundIntentOutcome,
  ListInboundFilter,
  OutboundIntentOutcome,
  RecordInboundIntentInput,
  RecordOutboundIntentInput
} from './store.js';
import type {
  A2APeerApprovalRecord,
  A2APeerApprovalStore,
  ApprovePeerInput,
  PeerApprovalKey,
  RevokePeerInput,
  UpdatePeerInput
} from './peers.js';
import { canonicalPeerCardJson } from './peers.js';
import type {
  A2APeerCredentialRecord,
  A2APeerCredentialVault,
  PeerCredentialKey,
  RevokePeerCredentialInput,
  SetPeerCredentialInput
} from './peer-credentials.js';
import { A2APeerCredentialConflictError } from './peer-credentials.js';
import type { A2APeerScope } from './client.js';

/*
 * Every mutation that arbitrates is one statement: the UNIQUE constraints
 * (peer_key+message_id+agent_key, peer_id+message_id+scope_key,
 * external_task_id) with ON CONFLICT, and claimOutboundSend's conditional
 * UPDATE, decide the single winner across every process sharing the database.
 */

type Row = Record<string, EngineValue>;
type InboundState = A2AInboundIntentRecord['state'];
type OutboundState = A2AOutboundIntentRecord['state'];

function iso(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function json(value: EngineValue | undefined): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function bit(value: boolean): number {
  return value ? 1 : 0;
}

function rowToInbound(row: Row): A2AInboundIntentRecord {
  return {
    intentId: text(row['intent_id']),
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    peerKey: text(row['peer_key']),
    messageId: text(row['message_id']),
    requestDigest: text(row['request_digest']),
    agentKey: text(row['agent_key']),
    contextId: text(row['context_id']),
    localSubmitKey: text(row['local_submit_key']),
    externalTaskId: nullableText(row['external_task_id']),
    runId: nullableText(row['run_id']),
    state: text(row['state']) as InboundState,
    refusalReason: nullableText(row['refusal_reason']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at'])
  };
}

function rowToBinding(row: Row): A2ATaskBindingRecord {
  const ownerSubjectKind = text(row['owner_subject_kind']);
  return {
    externalTaskId: text(row['external_task_id']),
    externalContextId: text(row['external_context_id']),
    runId: text(row['run_id']),
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    ownerSubjectId: text(row['owner_subject_id']),
    ownerSubjectKind: ownerSubjectKind === 'service' ? 'service' : 'user',
    agentKey: text(row['agent_key']),
    originMessageId: text(row['origin_message_id']),
    originMessageText: nullableText(row['origin_message_text']),
    createdAt: iso(row['created_at'])
  };
}

function rowToOutbound(row: Row): A2AOutboundIntentRecord {
  const unknownReason = nullableText(row['unknown_reason']);
  const ownerSubjectKind = text(row['owner_subject_kind']);
  return {
    intentId: text(row['intent_id']),
    peerId: text(row['peer_id']),
    messageId: text(row['message_id']),
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    ownerSubjectId: text(row['owner_subject_id']),
    ownerSubjectKind: ownerSubjectKind === 'service' ? 'service' : 'user',
    scopeKey: text(row['scope_key']),
    requestDigest: text(row['request_digest']),
    localSubmitKey: text(row['local_submit_key']),
    contextId: text(row['context_id']),
    remoteTaskId: nullableText(row['remote_task_id']),
    state: text(row['state']) as OutboundState,
    remoteState: nullableText(row['remote_state']) as A2AWireTaskState | null,
    remoteTerminal: row['remote_terminal'] === 1,
    cancelRequested: row['cancel_requested'] === 1,
    unknownReason:
      unknownReason === 'timeout' ||
      unknownReason === 'network' ||
      unknownReason === 'stream-break' ||
      unknownReason === 'auth' ||
      unknownReason === 'remote-error'
        ? unknownReason
        : null,
    failureDetail: nullableText(row['failure_detail']),
    sendAttempts: typeof row['send_attempts'] === 'number' ? row['send_attempts'] : 0,
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at'])
  };
}

function rowToPeerCard(row: Row): A2APeerCardRecord {
  return {
    peerId: text(row['peer_id']),
    cardJson: json(row['card_json']),
    cardVersion: text(row['card_version']),
    credentialRef: nullableText(row['credential_ref']),
    baseUrl: text(row['base_url']),
    observedAt: iso(row['observed_at'])
  };
}

function rowToCursor(row: Row): A2AObservationCursorRecord {
  return {
    peerId: text(row['peer_id']),
    cursor: text(row['cursor']),
    updatedAt: iso(row['updated_at'])
  };
}

/** Tables resolve in the engine's own schema. The engine is borrowed: close() releases nothing. */
export class SqlA2AProtocolStore implements A2AProtocolStore {
  constructor(private readonly engine: StorageEngine) {}

  private async rows(sql: string, params: readonly EngineValue[] = []): Promise<Row[]> {
    return (await this.engine.query(sql, params)).rows;
  }

  async recordInboundIntent(input: RecordInboundIntentInput): Promise<InboundIntentOutcome> {
    const now = input.now.toISOString();
    const [inserted] = await this.rows(
      `INSERT INTO a2a_inbound_intents (
         intent_id, tenant_id, workspace_id, peer_key, message_id, request_digest,
         agent_key, context_id, local_submit_key, external_task_id, run_id, state,
         refusal_reason, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,'pending',NULL,?,?)
       ON CONFLICT (peer_key, message_id, agent_key) DO NOTHING
       RETURNING *`,
      [
        newEntityId(),
        input.tenantId,
        input.workspaceId,
        input.peerKey,
        input.messageId,
        input.requestDigest,
        input.agentKey,
        input.contextId,
        input.localSubmitKey,
        now,
        now
      ]
    );
    if (inserted) return { outcome: 'created', record: rowToInbound(inserted) };
    const [row] = await this.rows(
      `SELECT * FROM a2a_inbound_intents
       WHERE peer_key = ? AND message_id = ? AND agent_key = ?`,
      [input.peerKey, input.messageId, input.agentKey]
    );
    if (!row) throw new Error('inbound intent conflict arbitration failed');
    const record = rowToInbound(row);
    if (record.requestDigest !== input.requestDigest)
      return { outcome: 'conflict', record, reason: 'digest-mismatch' };
    return { outcome: 'duplicate', record };
  }

  async getInboundIntent(input: {
    peerKey: string;
    messageId: string;
    agentKey: string;
  }): Promise<A2AInboundIntentRecord | null> {
    const [row] = await this.rows(
      `SELECT * FROM a2a_inbound_intents
       WHERE peer_key = ? AND message_id = ? AND agent_key = ?`,
      [input.peerKey, input.messageId, input.agentKey]
    );
    return row ? rowToInbound(row) : null;
  }

  async updateInboundIntent(input: {
    intentId: string;
    state: InboundState;
    externalTaskId?: string;
    runId?: string;
    refusalReason?: string | null;
    now: Date;
  }): Promise<A2AInboundIntentRecord | null> {
    const [row] = await this.rows(
      `UPDATE a2a_inbound_intents SET
         state = CASE WHEN state = 'submitted' THEN state ELSE ? END,
         external_task_id = COALESCE(external_task_id, ?),
         run_id = COALESCE(run_id, ?),
         refusal_reason = COALESCE(?, refusal_reason),
         updated_at = ?
       WHERE intent_id = ?
       RETURNING *`,
      [
        input.state,
        input.externalTaskId ?? null,
        input.runId ?? null,
        input.refusalReason ?? null,
        input.now.toISOString(),
        input.intentId
      ]
    );
    return row ? rowToInbound(row) : null;
  }

  async listInboundIntents(filter: ListInboundFilter): Promise<A2AInboundIntentRecord[]> {
    const agentKey = filter.agentKey ?? null;
    const contextId = filter.contextId ?? null;
    return (
      await this.rows(
        `SELECT * FROM a2a_inbound_intents
         WHERE peer_key = ?
           AND (CAST(? AS TEXT) IS NULL OR agent_key = ?)
           AND (CAST(? AS TEXT) IS NULL OR context_id = ?)
         ORDER BY created_at ASC
         LIMIT ?`,
        [filter.peerKey, agentKey, agentKey, contextId, contextId, filter.limit]
      )
    ).map(rowToInbound);
  }

  async countRecentInboundIntents(input: {
    tenantId: string;
    peerKey: string;
    since: Date;
  }): Promise<number> {
    const [row] = await this.rows(
      `SELECT COUNT(*) AS count FROM a2a_inbound_intents
       WHERE tenant_id = ? AND peer_key = ? AND created_at >= ?`,
      [input.tenantId, input.peerKey, input.since.toISOString()]
    );
    return Number(row?.['count'] ?? 0);
  }

  async bindTask(input: BindTaskInput): Promise<BindTaskOutcome> {
    const [inserted] = await this.rows(
      `INSERT INTO a2a_task_bindings (
         external_task_id, external_context_id, run_id, tenant_id, workspace_id,
         owner_subject_id, owner_subject_kind, agent_key, origin_message_id,
         origin_message_text, created_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (external_task_id) DO NOTHING
       RETURNING *`,
      [
        input.externalTaskId,
        input.externalContextId,
        input.runId,
        input.tenantId,
        input.workspaceId,
        input.ownerSubjectId,
        input.ownerSubjectKind,
        input.agentKey,
        input.originMessageId,
        input.originMessageText,
        input.now.toISOString()
      ]
    );
    if (inserted) return { outcome: 'bound', record: rowToBinding(inserted) };
    const [row] = await this.rows(`SELECT * FROM a2a_task_bindings WHERE external_task_id = ?`, [
      input.externalTaskId
    ]);
    if (!row) throw new Error('task binding conflict arbitration failed');
    return { outcome: 'exists', record: rowToBinding(row) };
  }

  async getTaskBinding(externalTaskId: string): Promise<A2ATaskBindingRecord | null> {
    const [row] = await this.rows(`SELECT * FROM a2a_task_bindings WHERE external_task_id = ?`, [
      externalTaskId
    ]);
    return row ? rowToBinding(row) : null;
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
    const agentKey = input.agentKey ?? null;
    const contextId = input.contextId ?? null;
    return (
      await this.rows(
        `SELECT * FROM a2a_task_bindings
         WHERE tenant_id = ? AND workspace_id = ? AND owner_subject_id = ?
           AND owner_subject_kind = ?
           AND (CAST(? AS TEXT) IS NULL OR agent_key = ?)
           AND (CAST(? AS TEXT) IS NULL OR external_context_id = ?)
         ORDER BY created_at ASC
         LIMIT ?`,
        [
          input.tenantId,
          input.workspaceId,
          input.ownerSubjectId,
          input.ownerSubjectKind,
          agentKey,
          agentKey,
          contextId,
          contextId,
          input.limit
        ]
      )
    ).map(rowToBinding);
  }

  async recordOutboundIntent(input: RecordOutboundIntentInput): Promise<OutboundIntentOutcome> {
    const now = input.now.toISOString();
    const [inserted] = await this.rows(
      `INSERT INTO a2a_outbound_intents (
         intent_id, peer_id, message_id, tenant_id, workspace_id, owner_subject_id,
         owner_subject_kind, scope_key, request_digest, local_submit_key, context_id,
         remote_task_id, state, remote_state, remote_terminal, cancel_requested,
         unknown_reason, failure_detail, send_attempts, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,'intended',NULL,?,?,NULL,NULL,0,?,?)
       ON CONFLICT (peer_id, message_id, scope_key) DO NOTHING
       RETURNING *`,
      [
        newEntityId(),
        input.peerId,
        input.messageId,
        input.tenantId,
        input.workspaceId,
        input.ownerSubjectId,
        input.ownerSubjectKind,
        input.scopeKey,
        input.requestDigest,
        input.localSubmitKey,
        input.contextId,
        bit(false),
        bit(false),
        now,
        now
      ]
    );
    if (inserted) return { outcome: 'created', record: rowToOutbound(inserted) };
    const [row] = await this.rows(
      `SELECT * FROM a2a_outbound_intents
       WHERE peer_id = ? AND message_id = ? AND scope_key = ?`,
      [input.peerId, input.messageId, input.scopeKey]
    );
    if (!row) throw new Error('outbound intent conflict arbitration failed');
    const record = rowToOutbound(row);
    if (record.requestDigest !== input.requestDigest)
      return { outcome: 'conflict', record, reason: 'digest-mismatch' };
    return { outcome: 'duplicate', record };
  }

  async getOutboundIntent(input: {
    peerId: string;
    messageId: string;
    scopeKey: string;
  }): Promise<A2AOutboundIntentRecord | null> {
    const [row] = await this.rows(
      `SELECT * FROM a2a_outbound_intents
       WHERE peer_id = ? AND message_id = ? AND scope_key = ?`,
      [input.peerId, input.messageId, input.scopeKey]
    );
    return row ? rowToOutbound(row) : null;
  }

  async claimOutboundSend(input: {
    intentId: string;
    now: Date;
  }): Promise<{ claimed: boolean; record: A2AOutboundIntentRecord | null }> {
    // No row updated means someone else owns the send: in flight, crashed
    // mid-send, or settled. The wire send is never repeated.
    const [claimed] = await this.rows(
      `UPDATE a2a_outbound_intents SET
         state = 'sent',
         send_attempts = send_attempts + 1,
         updated_at = ?
       WHERE intent_id = ? AND state = 'intended' AND send_attempts = 0
       RETURNING *`,
      [input.now.toISOString(), input.intentId]
    );
    if (claimed) return { claimed: true, record: rowToOutbound(claimed) };
    const [row] = await this.rows(`SELECT * FROM a2a_outbound_intents WHERE intent_id = ?`, [
      input.intentId
    ]);
    return { claimed: false, record: row ? rowToOutbound(row) : null };
  }

  async updateOutboundIntent(input: {
    intentId: string;
    state?: OutboundState;
    remoteTaskId?: string;
    remoteState?: A2AWireTaskState | null;
    remoteTerminal?: boolean;
    cancelRequested?: boolean;
    unknownReason?: A2AOutboundIntentRecord['unknownReason'];
    failureDetail?: string | null;
    now: Date;
  }): Promise<A2AOutboundIntentRecord | null> {
    // An explicit null clears the column; undefined leaves it unchanged.
    const sets: string[] = [];
    const params: EngineValue[] = [];
    const add = (column: string, value: EngineValue): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (input.state !== undefined) add('state', input.state);
    if (input.remoteTaskId !== undefined) add('remote_task_id', input.remoteTaskId);
    if (input.remoteState !== undefined) add('remote_state', input.remoteState);
    if (input.remoteTerminal !== undefined) add('remote_terminal', bit(input.remoteTerminal));
    if (input.cancelRequested !== undefined) add('cancel_requested', bit(input.cancelRequested));
    if (input.unknownReason !== undefined) add('unknown_reason', input.unknownReason);
    if (input.failureDetail !== undefined) add('failure_detail', input.failureDetail);
    // send_attempts belongs to claimOutboundSend alone: a state write never counts a wire send.
    add('updated_at', input.now.toISOString());
    const [row] = await this.rows(
      `UPDATE a2a_outbound_intents SET ${sets.join(', ')} WHERE intent_id = ? RETURNING *`,
      [...params, input.intentId]
    );
    return row ? rowToOutbound(row) : null;
  }

  async listOutboundIntents(input: {
    peerId?: string;
    scopeKey?: string;
    state?: OutboundState;
    limit: number;
  }): Promise<A2AOutboundIntentRecord[]> {
    const peerId = input.peerId ?? null;
    const scopeKey = input.scopeKey ?? null;
    const state = input.state ?? null;
    return (
      await this.rows(
        `SELECT * FROM a2a_outbound_intents
         WHERE (CAST(? AS TEXT) IS NULL OR peer_id = ?)
           AND (CAST(? AS TEXT) IS NULL OR scope_key = ?)
           AND (CAST(? AS TEXT) IS NULL OR state = ?)
         ORDER BY created_at ASC
         LIMIT ?`,
        [peerId, peerId, scopeKey, scopeKey, state, state, input.limit]
      )
    ).map(rowToOutbound);
  }

  // Anchor lookups return the complete set with no LIMIT: an authorization
  // decision must never rest on absence within a window.
  async findOutboundIntentsByRemoteTask(input: {
    peerId: string;
    remoteTaskId: string;
    scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]> {
    const scopeKey = input.scopeKey ?? null;
    return (
      await this.rows(
        `SELECT * FROM a2a_outbound_intents
         WHERE peer_id = ? AND remote_task_id = ?
           AND (CAST(? AS TEXT) IS NULL OR scope_key = ?)
         ORDER BY created_at ASC`,
        [input.peerId, input.remoteTaskId, scopeKey, scopeKey]
      )
    ).map(rowToOutbound);
  }

  async findOutboundIntentsByContext(input: {
    peerId: string;
    contextId: string;
    scopeKey?: string;
  }): Promise<A2AOutboundIntentRecord[]> {
    const scopeKey = input.scopeKey ?? null;
    return (
      await this.rows(
        `SELECT * FROM a2a_outbound_intents
         WHERE peer_id = ? AND context_id = ?
           AND (CAST(? AS TEXT) IS NULL OR scope_key = ?)
         ORDER BY created_at ASC`,
        [input.peerId, input.contextId, scopeKey, scopeKey]
      )
    ).map(rowToOutbound);
  }

  async upsertPeerCard(
    record: Omit<A2APeerCardRecord, 'observedAt'> & { observedAt?: Date }
  ): Promise<A2APeerCardRecord> {
    const [row] = await this.rows(
      `INSERT INTO a2a_peer_cards (peer_id, card_json, card_version, credential_ref, base_url, observed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (peer_id) DO UPDATE SET
         card_json = EXCLUDED.card_json,
         card_version = EXCLUDED.card_version,
         credential_ref = EXCLUDED.credential_ref,
         base_url = EXCLUDED.base_url,
         observed_at = EXCLUDED.observed_at
       RETURNING *`,
      [
        record.peerId,
        JSON.stringify(record.cardJson),
        record.cardVersion,
        record.credentialRef,
        record.baseUrl,
        (record.observedAt ?? new Date()).toISOString()
      ]
    );
    if (!row) throw new Error('peer card upsert returned no row');
    return rowToPeerCard(row);
  }

  async getPeerCard(peerId: string): Promise<A2APeerCardRecord | null> {
    const [row] = await this.rows(`SELECT * FROM a2a_peer_cards WHERE peer_id = ?`, [peerId]);
    return row ? rowToPeerCard(row) : null;
  }

  async getObservationCursor(peerId: string): Promise<A2AObservationCursorRecord | null> {
    const [row] = await this.rows(`SELECT * FROM a2a_observation_cursors WHERE peer_id = ?`, [
      peerId
    ]);
    return row ? rowToCursor(row) : null;
  }

  async setObservationCursor(input: {
    peerId: string;
    cursor: string;
    now: Date;
  }): Promise<A2AObservationCursorRecord> {
    const [row] = await this.rows(
      `INSERT INTO a2a_observation_cursors (peer_id, cursor, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (peer_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [input.peerId, input.cursor, input.now.toISOString()]
    );
    if (!row) throw new Error('observation cursor upsert returned no row');
    return rowToCursor(row);
  }

  async snapshot(): Promise<{
    inboundIntents: number;
    taskBindings: number;
    outboundIntents: number;
    peerCards: number;
  }> {
    const [row] = await this.rows(
      `SELECT
         (SELECT COUNT(*) FROM a2a_inbound_intents) AS inbound,
         (SELECT COUNT(*) FROM a2a_task_bindings) AS bindings,
         (SELECT COUNT(*) FROM a2a_outbound_intents) AS outbound,
         (SELECT COUNT(*) FROM a2a_peer_cards) AS cards`
    );
    return {
      inboundIntents: Number(row?.['inbound'] ?? 0),
      taskBindings: Number(row?.['bindings'] ?? 0),
      outboundIntents: Number(row?.['outbound'] ?? 0),
      peerCards: Number(row?.['cards'] ?? 0)
    };
  }

  async close(): Promise<void> {}
}

function rowToApproval(row: Row): A2APeerApprovalRecord {
  return {
    peerId: text(row['peer_id']),
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    cardJson: json(row['card_json']),
    cardVersion: text(row['card_version']),
    baseUrl: text(row['base_url']),
    credentialRef: nullableText(row['credential_ref']),
    revision: typeof row['revision'] === 'number' ? row['revision'] : 0,
    enabled: row['enabled'] === 1,
    revokedAt: row['revoked_at'] === null ? null : iso(row['revoked_at']),
    approvedBy: text(row['approved_by']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at'])
  };
}

const APPROVAL_KEY = 'peer_id = ? AND tenant_id = ? AND workspace_id = ?';

/** Approvals are owned by their (tenant, workspace): one scope's approval is invisible to every other. */
export class SqlA2APeerApprovalStore implements A2APeerApprovalStore {
  constructor(private readonly engine: StorageEngine) {}

  async approvePeer(input: ApprovePeerInput): Promise<A2APeerApprovalRecord> {
    // Re-approving the same live facts keeps the revision and returns the
    // stored record; any change, re-approving a revoked or disabled peer
    // included, bumps the revision so resolvers sealed against the previous
    // facts re-verify.
    const now = input.now.toISOString();
    const row = await this.engine.transact(async (tx) => {
      const [updated] = (
        await tx.query(
          `INSERT INTO a2a_approved_peers (
             peer_id, tenant_id, workspace_id, card_json, card_version, base_url,
             credential_ref, revision, enabled, revoked_at, approved_by, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,1,?,NULL,?,?,?)
           ON CONFLICT (tenant_id, workspace_id, peer_id) DO UPDATE SET
             card_json = EXCLUDED.card_json,
             card_version = EXCLUDED.card_version,
             base_url = EXCLUDED.base_url,
             credential_ref = EXCLUDED.credential_ref,
             revision = a2a_approved_peers.revision + 1,
             enabled = EXCLUDED.enabled,
             revoked_at = NULL,
             approved_by = EXCLUDED.approved_by,
             updated_at = EXCLUDED.updated_at
           WHERE a2a_approved_peers.card_json <> EXCLUDED.card_json
              OR a2a_approved_peers.card_version <> EXCLUDED.card_version
              OR a2a_approved_peers.base_url <> EXCLUDED.base_url
              OR a2a_approved_peers.credential_ref <> EXCLUDED.credential_ref
              OR (a2a_approved_peers.credential_ref IS NULL) <> (EXCLUDED.credential_ref IS NULL)
              OR a2a_approved_peers.enabled <> EXCLUDED.enabled
              OR a2a_approved_peers.revoked_at IS NOT NULL
           RETURNING *`,
          [
            input.peerId,
            input.tenantId,
            input.workspaceId,
            canonicalPeerCardJson(input.cardJson),
            input.cardVersion,
            input.baseUrl,
            input.credentialRef,
            bit(true),
            input.approvedBy,
            now,
            now
          ]
        )
      ).rows;
      if (updated) return updated;
      const [current] = (
        await tx.query(`SELECT * FROM a2a_approved_peers WHERE ${APPROVAL_KEY}`, [
          input.peerId,
          input.tenantId,
          input.workspaceId
        ])
      ).rows;
      return current;
    });
    if (!row) throw new Error('a2a peer approvals: approve arbitration failed');
    return rowToApproval(row);
  }

  async updatePeer(input: UpdatePeerInput): Promise<A2APeerApprovalRecord | null> {
    // undefined leaves a field alone; an explicit null credential_ref clears it.
    const sets = ['revision = revision + 1', 'updated_at = ?'];
    const params: EngineValue[] = [input.now.toISOString()];
    const add = (column: string, value: EngineValue): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (input.cardJson !== undefined) add('card_json', canonicalPeerCardJson(input.cardJson));
    if (input.cardVersion !== undefined) add('card_version', input.cardVersion);
    if (input.baseUrl !== undefined) add('base_url', input.baseUrl);
    if (input.credentialRef !== undefined) add('credential_ref', input.credentialRef);
    if (input.enabled !== undefined) add('enabled', bit(input.enabled));
    const [row] = (
      await this.engine.query(
        `UPDATE a2a_approved_peers SET ${sets.join(', ')} WHERE ${APPROVAL_KEY} RETURNING *`,
        [...params, input.peerId, input.tenantId, input.workspaceId]
      )
    ).rows;
    return row ? rowToApproval(row) : null;
  }

  async revokePeer(input: RevokePeerInput): Promise<boolean> {
    const now = input.now.toISOString();
    const { rows } = await this.engine.query(
      `UPDATE a2a_approved_peers SET
         enabled = ?,
         revoked_at = ?,
         revision = revision + 1,
         updated_at = ?
       WHERE ${APPROVAL_KEY} AND revoked_at IS NULL
       RETURNING peer_id`,
      [bit(false), now, now, input.peerId, input.tenantId, input.workspaceId]
    );
    return rows.length > 0;
  }

  async getPeerApproval(key: PeerApprovalKey): Promise<A2APeerApprovalRecord | null> {
    const [row] = (
      await this.engine.query(`SELECT * FROM a2a_approved_peers WHERE ${APPROVAL_KEY}`, [
        key.peerId,
        key.tenantId,
        key.workspaceId
      ])
    ).rows;
    return row ? rowToApproval(row) : null;
  }

  async listPeerApprovals(scope: A2APeerScope): Promise<A2APeerApprovalRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM a2a_approved_peers
       WHERE tenant_id = ? AND workspace_id = ?
       ORDER BY updated_at DESC`,
      [scope.tenantId, scope.workspaceId]
    );
    return rows.map(rowToApproval);
  }
}

function rowToCredential(row: Row): A2APeerCredentialRecord {
  return {
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    peerId: text(row['peer_id']),
    credentialRef: text(row['credential_ref']),
    origin: text(row['origin']),
    sealedHeaders: text(row['sealed_headers']),
    sealedByKeyId: text(row['sealed_by_key_id']),
    revision: typeof row['revision'] === 'number' ? row['revision'] : 0,
    revokedAt: row['revoked_at'] === null ? null : iso(row['revoked_at']),
    createdBy: text(row['created_by']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at'])
  };
}

const CREDENTIAL_KEY = 'tenant_id = ? AND workspace_id = ? AND peer_id = ?';

/**
 * Outbound peer credentials, owned by their (tenant, workspace). A row holds
 * only the caller's SecretsBox ciphertext; the header set never reaches the
 * database in plaintext.
 */
export class SqlA2APeerCredentialVault implements A2APeerCredentialVault {
  constructor(private readonly engine: StorageEngine) {}

  async setCredential(input: SetPeerCredentialInput): Promise<A2APeerCredentialRecord> {
    // Create requires that no row exists; rotate requires the stored revision
    // the writer observed. Losing either race is a conflict, never a silent
    // overwrite of a concurrent rotation.
    const now = input.now.toISOString();
    const { rows } =
      input.expectedPriorRevision === null
        ? await this.engine.query(
            `INSERT INTO a2a_peer_credentials (
               tenant_id, workspace_id, peer_id, credential_ref, origin,
               sealed_headers, sealed_by_key_id, revision, revoked_at,
               created_by, created_at, updated_at
             ) VALUES (?,?,?,?,?,?,?,1,NULL,?,?,?)
             ON CONFLICT (tenant_id, workspace_id, peer_id) DO NOTHING
             RETURNING *`,
            [
              input.tenantId,
              input.workspaceId,
              input.peerId,
              input.credentialRef,
              input.origin,
              input.sealedHeaders,
              input.sealedByKeyId,
              input.createdBy,
              now,
              now
            ]
          )
        : await this.engine.query(
            `UPDATE a2a_peer_credentials SET
               credential_ref = ?,
               origin = ?,
               sealed_headers = ?,
               sealed_by_key_id = ?,
               revision = revision + 1,
               revoked_at = NULL,
               updated_at = ?
             WHERE ${CREDENTIAL_KEY} AND revision = ?
             RETURNING *`,
            [
              input.credentialRef,
              input.origin,
              input.sealedHeaders,
              input.sealedByKeyId,
              now,
              input.tenantId,
              input.workspaceId,
              input.peerId,
              input.expectedPriorRevision
            ]
          );
    const [row] = rows;
    if (!row) throw new A2APeerCredentialConflictError(input.peerId, input.expectedPriorRevision);
    return rowToCredential(row);
  }

  async revokeCredential(input: RevokePeerCredentialInput): Promise<boolean> {
    const now = input.now.toISOString();
    const { rows } = await this.engine.query(
      `UPDATE a2a_peer_credentials SET revoked_at = ?, updated_at = ?
       WHERE ${CREDENTIAL_KEY} AND revoked_at IS NULL
       RETURNING peer_id`,
      [now, now, input.tenantId, input.workspaceId, input.peerId]
    );
    return rows.length > 0;
  }

  async getCredential(key: PeerCredentialKey): Promise<A2APeerCredentialRecord | null> {
    const [row] = (
      await this.engine.query(`SELECT * FROM a2a_peer_credentials WHERE ${CREDENTIAL_KEY}`, [
        key.tenantId,
        key.workspaceId,
        key.peerId
      ])
    ).rows;
    return row ? rowToCredential(row) : null;
  }
}
