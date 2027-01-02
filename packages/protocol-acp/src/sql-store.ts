import { newEntityId } from '@keeco/ids';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type { AcpConfigurationEvent, AcpConfigurationWrite } from './configuration.js';
import type {
  AcpConnectionRecord,
  AcpPermissionOptionView,
  AcpPermissionRequestRecord,
  AcpRole,
  AcpScope,
  AcpSessionRecord,
  AcpStopReason,
  AcpTurnRecord,
  AcpTurnState
} from './types.js';
import type { AcpProtocolStore } from './store.js';

type Row = Record<string, EngineValue>;

const OPEN_TURN = `state IN ('pending', 'running')`;

/**
 * Every writer of a session's turn states takes this key, so a claim's
 * "no open turn" read still holds when its turn is inserted. The unique
 * indexes on acp_turns stay the last line against writers that do not.
 */
function sessionLock(sessionKey: string): string {
  return `acp-session/${sessionKey}`;
}

/** Rolls the claim back when a unique constraint already holds a competing turn. */
class TurnConflict extends Error {}

function iso(value: EngineValue | undefined): Date {
  return new Date(String(value));
}

function text(value: EngineValue | undefined): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function nullableText(value: EngineValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function json(value: EngineValue | undefined): unknown {
  return typeof value === 'string' ? JSON.parse(value) : null;
}

/** Rows written before arrays were stored as JSON hold `{}`; they had no entries. */
function jsonArray<T>(value: EngineValue | undefined): T[] {
  const parsed = json(value);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function scopeOf(row: Row): AcpScope {
  return {
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    ownerSubjectKind: text(row['owner_subject_kind']) as 'user' | 'service',
    ownerSubjectId: text(row['owner_subject_id'])
  };
}

function scopeParams(scope: AcpScope): string[] {
  return [scope.tenantId, scope.workspaceId, scope.ownerSubjectKind, scope.ownerSubjectId];
}

function rowToConnection(row: Row): AcpConnectionRecord {
  return {
    connectionId: text(row['connection_id']),
    role: text(row['role']) as AcpRole,
    scope: scopeOf(row),
    peerId: nullableText(row['peer_id']),
    transport: text(row['transport']),
    state: text(row['state']) as 'open' | 'closed',
    createdAt: iso(row['created_at']),
    closedAt: row['closed_at'] === null ? null : iso(row['closed_at']),
    peerAgentInfo:
      row['peer_name'] === null
        ? null
        : { name: text(row['peer_name']), version: text(row['peer_version']) },
    peerProtocolVersion:
      row['peer_protocol_version'] === null ? null : Number(row['peer_protocol_version'])
  };
}

function rowToSession(row: Row): AcpSessionRecord {
  return {
    sessionKey: text(row['session_key']),
    role: text(row['role']) as AcpRole,
    sessionId: text(row['session_id']),
    peerId: nullableText(row['peer_id']),
    scope: scopeOf(row),
    connectionId: text(row['connection_id']),
    cwd: text(row['cwd']),
    additionalDirectories: jsonArray<string>(row['additional_directories']),
    mcpServerNames: jsonArray<string>(row['mcp_server_names']),
    state: text(row['state']) as AcpSessionRecord['state'],
    turnSeq: Number(row['turn_seq']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    closedAt: row['closed_at'] === null ? null : iso(row['closed_at'])
  };
}

function rowToTurn(row: Row): AcpTurnRecord {
  return {
    turnId: text(row['turn_id']),
    sessionKey: text(row['session_key']),
    turnSeq: Number(row['turn_seq']),
    role: text(row['role']) as AcpRole,
    connectionId: text(row['connection_id']),
    idempotencyKey: text(row['idempotency_key']),
    promptDigest: text(row['prompt_digest']),
    promptText: text(row['prompt_text']),
    historyDigest: nullableText(row['history_digest']),
    runId: nullableText(row['run_id']),
    state: text(row['state']) as AcpTurnState,
    stopReason: nullableText(row['stop_reason']) as AcpStopReason | null,
    sendAttempts: Number(row['send_attempts']),
    unknownReason: nullableText(row['unknown_reason']) as AcpTurnRecord['unknownReason'],
    outputText: nullableText(row['output_text']),
    failureDetail: nullableText(row['failure_detail']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at'])
  };
}

function rowToPermission(row: Row): AcpPermissionRequestRecord {
  return {
    requestId: text(row['request_id']),
    role: text(row['role']) as AcpRole,
    connectionId: text(row['connection_id']),
    peerId: text(row['peer_id']),
    sessionId: text(row['session_id']),
    turnId: nullableText(row['turn_id']),
    toolCallId: text(row['tool_call_id']),
    options: jsonArray<AcpPermissionOptionView>(row['options']),
    outcome: text(row['outcome']) as AcpPermissionRequestRecord['outcome'],
    selectedOptionId: nullableText(row['selected_option_id']),
    late: Boolean(row['late']),
    createdAt: iso(row['created_at']),
    decidedAt: row['decided_at'] === null ? null : iso(row['decided_at'])
  };
}

/** ACP protocol facts on the host's engine; the host's migrations own the acp_ tables. */
export class SqlAcpProtocolStore implements AcpProtocolStore {
  constructor(private readonly engine: StorageEngine) {}

  private async rows(sql: string, params: readonly EngineValue[]): Promise<Row[]> {
    return (await this.engine.query(sql, params)).rows;
  }

  async appendConfiguration(input: AcpConfigurationWrite): Promise<AcpConfigurationEvent> {
    const { now, ...data } = input;
    const row = { ...data, id: newEntityId(), createdAt: now.toISOString() };
    await this.engine.query(
      `INSERT INTO acp_configuration_events (id, session_key, connection_id, payload) VALUES (?, ?, ?, ?)`,
      [row.id, row.sessionKey, row.connectionId, JSON.stringify(row)]
    );
    return row;
  }

  async listConfiguration(sessionKey: string): Promise<AcpConfigurationEvent[]> {
    const rows = await this.rows(
      `SELECT payload FROM acp_configuration_events WHERE session_key = ? ORDER BY id DESC LIMIT 200`,
      [sessionKey]
    );
    return rows.reverse().map((row) => json(row['payload']) as AcpConfigurationEvent);
  }

  async openConnection(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    transport: string;
    now: Date;
  }): Promise<AcpConnectionRecord> {
    const rows = await this.rows(
      `INSERT INTO acp_connections
         (connection_id, role, tenant_id, workspace_id, owner_subject_kind, owner_subject_id,
          peer_id, transport, state, created_at, closed_at,
          peer_name, peer_version, peer_protocol_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, NULL, NULL)
       RETURNING *`,
      [
        newEntityId(),
        input.role,
        ...scopeParams(input.scope),
        input.peerId,
        input.transport,
        input.now.toISOString()
      ]
    );
    return rowToConnection(rows[0]!);
  }

  async closeConnection(input: { connectionId: string; now: Date }): Promise<{
    outcome: 'closed' | 'missing' | 'already-closed';
    record: AcpConnectionRecord | null;
  }> {
    const closed = await this.rows(
      `UPDATE acp_connections SET state = 'closed', closed_at = ?
       WHERE connection_id = ? AND state = 'open'
       RETURNING *`,
      [input.now.toISOString(), input.connectionId]
    );
    if (closed[0]) return { outcome: 'closed', record: rowToConnection(closed[0]) };
    const existing = await this.getConnection(input.connectionId);
    return existing
      ? { outcome: 'already-closed', record: existing }
      : { outcome: 'missing', record: null };
  }

  async getConnection(connectionId: string): Promise<AcpConnectionRecord | null> {
    const rows = await this.rows(`SELECT * FROM acp_connections WHERE connection_id = ?`, [
      connectionId
    ]);
    return rows[0] ? rowToConnection(rows[0]) : null;
  }

  async updateConnectionPeer(input: {
    connectionId: string;
    peerAgentInfo: { name: string; version: string } | null;
    peerProtocolVersion: number | null;
    now: Date;
  }): Promise<void> {
    await this.engine.query(
      `UPDATE acp_connections SET peer_name = ?, peer_version = ?, peer_protocol_version = ?
       WHERE connection_id = ?`,
      [
        input.peerAgentInfo?.name ?? null,
        input.peerAgentInfo?.version ?? null,
        input.peerProtocolVersion,
        input.connectionId
      ]
    );
  }

  async createSession(input: {
    sessionKey: string;
    role: AcpRole;
    sessionId: string;
    peerId: string | null;
    scope: AcpScope;
    connectionId: string;
    cwd: string;
    additionalDirectories: readonly string[];
    mcpServerNames: readonly string[];
    now: Date;
  }): Promise<
    | { outcome: 'created'; record: AcpSessionRecord }
    | { outcome: 'exists'; record: AcpSessionRecord }
  > {
    const now = input.now.toISOString();
    const inserted = await this.rows(
      `INSERT INTO acp_sessions
         (session_key, role, session_id, peer_id, tenant_id, workspace_id,
          owner_subject_kind, owner_subject_id, connection_id, cwd,
          additional_directories, mcp_server_names, state, turn_seq,
          created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, NULL)
       ON CONFLICT (session_key) DO NOTHING
       RETURNING *`,
      [
        input.sessionKey,
        input.role,
        input.sessionId,
        input.peerId,
        ...scopeParams(input.scope),
        input.connectionId,
        input.cwd,
        JSON.stringify(input.additionalDirectories),
        JSON.stringify(input.mcpServerNames),
        now,
        now
      ]
    );
    if (inserted[0]) return { outcome: 'created', record: rowToSession(inserted[0]) };
    return { outcome: 'exists', record: (await this.getSession(input.sessionKey))! };
  }

  async getSession(sessionKey: string): Promise<AcpSessionRecord | null> {
    const rows = await this.rows(`SELECT * FROM acp_sessions WHERE session_key = ?`, [sessionKey]);
    return rows[0] ? rowToSession(rows[0]) : null;
  }

  async findSession(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    sessionId: string;
  }): Promise<AcpSessionRecord | null> {
    if (input.role !== 'agent' && !input.peerId) return null;
    const sessionKey =
      input.role === 'agent' ? `a:${input.sessionId}` : `c:${input.peerId}:${input.sessionId}`;
    const rows = await this.rows(
      `SELECT * FROM acp_sessions
       WHERE session_key = ?
         AND tenant_id = ? AND workspace_id = ? AND owner_subject_kind = ? AND owner_subject_id = ?`,
      [sessionKey, ...scopeParams(input.scope)]
    );
    return rows[0] ? rowToSession(rows[0]) : null;
  }

  async listSessions(input: {
    scope: AcpScope;
    role: AcpRole;
    peerId?: string;
    limit: number;
  }): Promise<AcpSessionRecord[]> {
    const peerId = input.peerId ?? null;
    const rows = await this.rows(
      `SELECT * FROM acp_sessions
       WHERE role = ? AND tenant_id = ? AND workspace_id = ?
         AND owner_subject_kind = ? AND owner_subject_id = ?
         AND (CAST(? AS TEXT) IS NULL OR peer_id = ?)
       ORDER BY updated_at DESC
       LIMIT ?`,
      [input.role, ...scopeParams(input.scope), peerId, peerId, input.limit]
    );
    return rows.map(rowToSession);
  }

  async adoptSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId: string;
    additionalDirectories: readonly string[];
    now: Date;
  }): Promise<{ outcome: 'adopted' | 'scope-mismatch' | 'missing' | 'closed' }> {
    const adopted = await this.rows(
      `UPDATE acp_sessions
         SET connection_id = ?, additional_directories = ?, updated_at = ?
       WHERE session_key = ? AND state = 'active'
         AND tenant_id = ? AND workspace_id = ? AND owner_subject_kind = ? AND owner_subject_id = ?
       RETURNING session_key`,
      [
        input.connectionId,
        JSON.stringify(input.additionalDirectories),
        input.now.toISOString(),
        input.sessionKey,
        ...scopeParams(input.scope)
      ]
    );
    if (adopted.length > 0) return { outcome: 'adopted' };
    const probe = await this.disambiguateSession(input.sessionKey, input.scope);
    if (probe === 'closed') return { outcome: 'closed' };
    if (probe === 'scope-mismatch') return { outcome: 'scope-mismatch' };
    return { outcome: 'missing' };
  }

  async closeSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId?: string;
    now: Date;
  }): Promise<{ outcome: 'closed' | 'missing' | 'scope-mismatch' | 'not-owner' }> {
    const now = input.now.toISOString();
    const connectionId = input.connectionId ?? null;
    const result = await this.engine.query(
      `UPDATE acp_sessions SET state = 'closed', closed_at = ?, updated_at = ?
       WHERE session_key = ? AND state = 'active'
         AND tenant_id = ? AND workspace_id = ? AND owner_subject_kind = ? AND owner_subject_id = ?
         AND (CAST(? AS TEXT) IS NULL OR connection_id = ?)`,
      [now, now, input.sessionKey, ...scopeParams(input.scope), connectionId, connectionId]
    );
    if (result.changes > 0) return { outcome: 'closed' };
    const probe = await this.disambiguateSession(input.sessionKey, input.scope, input.connectionId);
    if (probe === 'closed') return { outcome: 'closed' };
    if (probe === 'not-owner') return { outcome: 'not-owner' };
    if (probe === 'missing') return { outcome: 'missing' };
    return { outcome: 'scope-mismatch' };
  }

  private async disambiguateSession(
    sessionKey: string,
    scope: AcpScope,
    connectionId?: string
  ): Promise<'missing' | 'scope-mismatch' | 'not-owner' | 'closed' | 'open'> {
    const rows = await this.rows(
      `SELECT state, connection_id, tenant_id, workspace_id, owner_subject_kind, owner_subject_id
       FROM acp_sessions WHERE session_key = ?`,
      [sessionKey]
    );
    const row = rows[0];
    if (!row) return 'missing';
    const stored = scopeOf(row);
    const sameScope =
      stored.tenantId === scope.tenantId &&
      stored.workspaceId === scope.workspaceId &&
      stored.ownerSubjectKind === scope.ownerSubjectKind &&
      stored.ownerSubjectId === scope.ownerSubjectId;
    if (!sameScope) return 'scope-mismatch';
    if (connectionId !== undefined && text(row['connection_id']) !== connectionId)
      return 'not-owner';
    return text(row['state']) === 'closed' ? 'closed' : 'open';
  }

  /**
   * The session row mints turn_seq + 1 only while the session is active, in
   * scope and has no open turn, and the turn is inserted with it or not at
   * all. A unique constraint that already holds a competing turn undoes both.
   */
  async claimTurn(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId: string;
    role: AcpRole;
    idempotencyKey: string;
    promptDigest: string;
    promptText: string;
    now: Date;
  }): Promise<
    | { outcome: 'claimed'; record: AcpTurnRecord }
    | { outcome: 'busy'; openTurn: AcpTurnRecord }
    | { outcome: 'missing' }
    | { outcome: 'scope-mismatch' }
  > {
    const now = input.now.toISOString();
    let claimed: Row | null;
    try {
      claimed = await this.engine.transact(async (tx) => {
        await tx.lock(sessionLock(input.sessionKey));
        const minted = await tx.query(
          `UPDATE acp_sessions SET turn_seq = turn_seq + 1, updated_at = ?
           WHERE session_key = ?
             AND tenant_id = ? AND workspace_id = ? AND owner_subject_kind = ? AND owner_subject_id = ?
             AND state = 'active'
             AND NOT EXISTS (SELECT 1 FROM acp_turns t WHERE t.session_key = ? AND t.${OPEN_TURN})
           RETURNING turn_seq`,
          [now, input.sessionKey, ...scopeParams(input.scope), input.sessionKey]
        );
        const seq = minted.rows[0]?.['turn_seq'];
        if (seq === undefined) return null;
        const inserted = await tx.query(
          `INSERT INTO acp_turns
             (turn_id, session_key, turn_seq, role, connection_id, idempotency_key,
              prompt_digest, prompt_text, state, send_attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
           ON CONFLICT DO NOTHING
           RETURNING *`,
          [
            newEntityId(),
            input.sessionKey,
            seq,
            input.role,
            input.connectionId,
            input.idempotencyKey,
            input.promptDigest,
            input.promptText,
            now,
            now
          ]
        );
        if (!inserted.rows[0]) throw new TurnConflict('ACP 回合与已存储的回合冲突');
        return inserted.rows[0];
      });
    } catch (error) {
      if (!(error instanceof TurnConflict)) throw error;
      // The stored turn holding the idempotency key is the authority.
      const byKey = await this.findTurnByKey(input);
      if (byKey) return { outcome: 'busy', openTurn: byKey };
      throw error;
    }
    if (claimed) return { outcome: 'claimed', record: rowToTurn(claimed) };
    const session = await this.disambiguateSession(input.sessionKey, input.scope);
    if (session === 'scope-mismatch') return { outcome: 'scope-mismatch' };
    if (session !== 'open') return { outcome: 'missing' };
    const open = await this.rows(
      `SELECT * FROM acp_turns WHERE session_key = ? AND ${OPEN_TURN}
       ORDER BY turn_seq DESC LIMIT 1`,
      [input.sessionKey]
    );
    return open[0] ? { outcome: 'busy', openTurn: rowToTurn(open[0]) } : { outcome: 'missing' };
  }

  async getTurn(turnId: string): Promise<AcpTurnRecord | null> {
    const rows = await this.rows(`SELECT * FROM acp_turns WHERE turn_id = ?`, [turnId]);
    return rows[0] ? rowToTurn(rows[0]) : null;
  }

  async findTurnByKey(input: {
    sessionKey: string;
    idempotencyKey: string;
  }): Promise<AcpTurnRecord | null> {
    const rows = await this.rows(
      `SELECT * FROM acp_turns WHERE session_key = ? AND idempotency_key = ?
       ORDER BY turn_seq DESC LIMIT 1`,
      [input.sessionKey, input.idempotencyKey]
    );
    return rows[0] ? rowToTurn(rows[0]) : null;
  }

  async getTurnBySeq(sessionKey: string, turnSeq: number): Promise<AcpTurnRecord | null> {
    const rows = await this.rows(`SELECT * FROM acp_turns WHERE session_key = ? AND turn_seq = ?`, [
      sessionKey,
      turnSeq
    ]);
    return rows[0] ? rowToTurn(rows[0]) : null;
  }

  async listTurns(sessionKey: string): Promise<AcpTurnRecord[]> {
    const rows = await this.rows(
      `SELECT * FROM acp_turns WHERE session_key = ? ORDER BY turn_seq ASC`,
      [sessionKey]
    );
    return rows.map(rowToTurn);
  }

  async listOpenTurns(input: { role: AcpRole; scope?: AcpScope }): Promise<AcpTurnRecord[]> {
    const scope = input.scope;
    const rows = await this.rows(
      `SELECT t.* FROM acp_turns t
         JOIN acp_sessions s ON s.session_key = t.session_key
        WHERE t.role = ? AND t.${OPEN_TURN}
          AND (CAST(? AS TEXT) IS NULL OR (s.tenant_id = ? AND s.workspace_id = ?
               AND s.owner_subject_kind = ? AND s.owner_subject_id = ?))
        ORDER BY t.created_at ASC`,
      [
        input.role,
        scope?.tenantId ?? null,
        scope?.tenantId ?? null,
        scope?.workspaceId ?? null,
        scope?.ownerSubjectKind ?? null,
        scope?.ownerSubjectId ?? null
      ]
    );
    return rows.map(rowToTurn);
  }

  /** Writes one turn under its session's lock; null when the turn does not exist. */
  private turnWrite(
    turnId: string,
    sql: string,
    params: readonly EngineValue[],
    touchSessionAt?: string
  ) {
    return this.engine.transact(async (tx) => {
      const found = await tx.query(`SELECT session_key FROM acp_turns WHERE turn_id = ?`, [turnId]);
      const sessionKey = found.rows[0]?.['session_key'];
      if (sessionKey === undefined) return null;
      await tx.lock(sessionLock(String(sessionKey)));
      const updated = (await tx.query(sql, params)).rows[0] ?? null;
      if (updated && touchSessionAt) {
        await tx.query(`UPDATE acp_sessions SET updated_at = ? WHERE session_key = ?`, [
          touchSessionAt,
          String(sessionKey)
        ]);
      }
      return updated;
    });
  }

  /**
   * Patch update: absent fields keep their stored value (COALESCE). The
   * adapter's flows set each field at most once (claim → bind → settle), so
   * no flow ever needs to clear a previously set value back to NULL.
   */
  async updateTurn(input: {
    turnId: string;
    state?: AcpTurnState;
    runId?: string;
    idempotencyKey?: string;
    historyDigest?: string | null;
    stopReason?: AcpStopReason | null;
    sendAttempts?: number;
    unknownReason?: 'stream-break' | 'process-exit' | 'timeout' | null;
    outputText?: string | null;
    failureDetail?: string | null;
    now: Date;
  }): Promise<AcpTurnRecord | null> {
    const row = await this.turnWrite(
      input.turnId,
      `UPDATE acp_turns SET
          updated_at = ?,
          state = COALESCE(?, state),
          run_id = COALESCE(?, run_id),
          idempotency_key = COALESCE(?, idempotency_key),
          history_digest = COALESCE(?, history_digest),
          stop_reason = COALESCE(?, stop_reason),
          send_attempts = COALESCE(?, send_attempts),
          unknown_reason = COALESCE(?, unknown_reason),
          output_text = COALESCE(?, output_text),
          failure_detail = COALESCE(?, failure_detail)
        WHERE turn_id = ?
        RETURNING *`,
      [
        input.now.toISOString(),
        input.state ?? null,
        input.runId ?? null,
        input.idempotencyKey ?? null,
        input.historyDigest ?? null,
        input.stopReason ?? null,
        input.sendAttempts ?? null,
        input.unknownReason ?? null,
        input.outputText ?? null,
        input.failureDetail ?? null,
        input.turnId
      ],
      input.now.toISOString()
    );
    return row ? rowToTurn(row) : null;
  }

  /** Conditional UPDATE: exactly one claimant flips send_attempts 0→1. */
  async claimOutboundSend(input: {
    turnId: string;
    now: Date;
  }): Promise<
    | { outcome: 'claimed'; record: AcpTurnRecord }
    | { outcome: 'already-sent'; record: AcpTurnRecord }
    | { outcome: 'missing' }
  > {
    const row = await this.turnWrite(
      input.turnId,
      `UPDATE acp_turns
         SET send_attempts = 1,
             state = CASE WHEN state = 'pending' THEN 'running' ELSE state END,
             updated_at = ?
       WHERE turn_id = ? AND send_attempts = 0
       RETURNING *`,
      [input.now.toISOString(), input.turnId]
    );
    if (row) return { outcome: 'claimed', record: rowToTurn(row) };
    const existing = await this.getTurn(input.turnId);
    return existing ? { outcome: 'already-sent', record: existing } : { outcome: 'missing' };
  }

  async recordPermissionRequest(input: {
    role: AcpRole;
    connectionId: string;
    peerId: string;
    sessionId: string;
    turnId: string | null;
    toolCallId: string;
    options: readonly AcpPermissionOptionView[];
    now: Date;
  }): Promise<AcpPermissionRequestRecord> {
    const rows = await this.rows(
      `INSERT INTO acp_permission_requests
         (request_id, role, connection_id, peer_id, session_id, turn_id,
          tool_call_id, options, outcome, late, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
       RETURNING *`,
      [
        newEntityId(),
        input.role,
        input.connectionId,
        input.peerId,
        input.sessionId,
        input.turnId,
        input.toolCallId,
        JSON.stringify(input.options),
        0,
        input.now.toISOString()
      ]
    );
    return rowToPermission(rows[0]!);
  }

  async settlePermissionRequest(input: {
    requestId: string;
    outcome: 'selected' | 'cancelled';
    selectedOptionId: string | null;
    late: boolean;
    now: Date;
  }): Promise<{
    outcome: 'settled' | 'late' | 'missing' | 'already-settled';
    record: AcpPermissionRequestRecord | null;
  }> {
    const settled = await this.rows(
      `UPDATE acp_permission_requests
         SET outcome = ?, late = ?, selected_option_id = ?, decided_at = ?
       WHERE request_id = ? AND outcome = 'pending'
       RETURNING *`,
      [
        input.late ? 'late' : input.outcome,
        input.late ? 1 : 0,
        input.late ? null : input.selectedOptionId,
        input.now.toISOString(),
        input.requestId
      ]
    );
    if (settled[0])
      return { outcome: input.late ? 'late' : 'settled', record: rowToPermission(settled[0]) };
    const existing = await this.rows(`SELECT * FROM acp_permission_requests WHERE request_id = ?`, [
      input.requestId
    ]);
    return existing[0]
      ? { outcome: 'already-settled', record: rowToPermission(existing[0]) }
      : { outcome: 'missing', record: null };
  }

  async listOpenPermissionRequests(connectionId: string): Promise<AcpPermissionRequestRecord[]> {
    const rows = await this.rows(
      `SELECT * FROM acp_permission_requests
       WHERE connection_id = ? AND outcome = 'pending' ORDER BY created_at ASC`,
      [connectionId]
    );
    return rows.map(rowToPermission);
  }
}
