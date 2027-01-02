import { newEntityId } from '@keeco/ids';
import type { AcpConfigurationEvent, AcpConfigurationWrite } from './configuration.js';
import type {
  AcpConnectionRecord,
  AcpPermissionOptionView,
  AcpPermissionRequestRecord,
  AcpRole,
  AcpScope,
  AcpSessionRecord,
  AcpSessionState,
  AcpStopReason,
  AcpTurnRecord,
  AcpTurnState
} from './types.js';
import { isTerminalTurnState } from './types.js';

/**
 * Protocol fact store port: connections, sessions, turns and
 * permission decisions. Memory and PG implementations must be behaviorally
 * identical — every claim below is ATOMIC (one transaction per call in the
 * PG candidate schema; one serialized critical section in memory). The run
 * ledger itself stays in agent-runtime; turns only BIND to real runs.
 */
export interface AcpProtocolStore {
  appendConfiguration(input: AcpConfigurationWrite): Promise<AcpConfigurationEvent>;
  listConfiguration(sessionKey: string): Promise<AcpConfigurationEvent[]>;
  // ---- connections ----
  openConnection(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    transport: string;
    now: Date;
  }): Promise<AcpConnectionRecord>;

  closeConnection(input: { connectionId: string; now: Date }): Promise<{
    outcome: 'closed' | 'missing' | 'already-closed';
    record: AcpConnectionRecord | null;
  }>;

  getConnection(connectionId: string): Promise<AcpConnectionRecord | null>;

  /** Records the peer facts observed at initialize (provenance, not authority). */
  updateConnectionPeer(input: {
    connectionId: string;
    peerAgentInfo: { name: string; version: string } | null;
    peerProtocolVersion: number | null;
    now: Date;
  }): Promise<void>;

  // ---- sessions ----
  createSession(input: {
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
  >;

  getSession(sessionKey: string): Promise<AcpSessionRecord | null>;

  /**
   * Finds an agent-role session by its protocol sessionId within a scope.
   * Client-role sessions are addressed by (peerId, sessionId).
   */
  findSession(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    sessionId: string;
  }): Promise<AcpSessionRecord | null>;

  listSessions(input: {
    scope: AcpScope;
    role: AcpRole;
    peerId?: string;
    limit: number;
  }): Promise<AcpSessionRecord[]>;

  /** Adoption for session/load + session/resume: moves the owning connection. */
  adoptSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId: string;
    additionalDirectories: readonly string[];
    now: Date;
  }): Promise<{ outcome: 'adopted' | 'scope-mismatch' | 'missing' | 'closed' }>;

  closeSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId?: string;
    now: Date;
  }): Promise<{ outcome: 'closed' | 'missing' | 'scope-mismatch' | 'not-owner' }>;

  // ---- turns ----
  /**
   * Atomic per-session turn claim: at most ONE non-terminal turn per session
   * (ACP prompt turns are serial). Mints turnSeq under the same atomic step,
   * so two racing claims never share a sequence number.
   */
  claimTurn(input: {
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
  >;

  getTurn(turnId: string): Promise<AcpTurnRecord | null>;

  /**
   * Dedup lookup by business idempotency key within a session (client-role
   * outbound intents): same key + same digest is a duplicate (return the
   * existing turn), same key + different digest is a conflict.
   */
  findTurnByKey(input: {
    sessionKey: string;
    idempotencyKey: string;
  }): Promise<AcpTurnRecord | null>;

  getTurnBySeq(sessionKey: string, turnSeq: number): Promise<AcpTurnRecord | null>;

  listTurns(sessionKey: string): Promise<AcpSessionRecord extends never ? never : AcpTurnRecord[]>;

  /** Non-terminal turns of a session (recovery input). */
  listOpenTurns(input: { role: AcpRole; scope?: AcpScope }): Promise<AcpTurnRecord[]>;

  updateTurn(input: {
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
  }): Promise<AcpTurnRecord | null>;

  /**
   * Atomic outbound send claim (client role): intended/0-attempts → sent/1
   * exactly once. A second claimant observes the winner's record — multi-
   * replica callers can never double-send the same turn.
   */
  claimOutboundSend(input: {
    turnId: string;
    now: Date;
  }): Promise<
    | { outcome: 'claimed'; record: AcpTurnRecord }
    | { outcome: 'already-sent'; record: AcpTurnRecord }
    | { outcome: 'missing' }
  >;

  // ---- permission decisions ----
  recordPermissionRequest(input: {
    role: AcpRole;
    connectionId: string;
    peerId: string;
    sessionId: string;
    turnId: string | null;
    toolCallId: string;
    options: readonly AcpPermissionOptionView[];
    now: Date;
  }): Promise<AcpPermissionRequestRecord>;

  settlePermissionRequest(input: {
    requestId: string;
    outcome: 'selected' | 'cancelled';
    selectedOptionId: string | null;
    late: boolean;
    now: Date;
  }): Promise<{
    outcome: 'settled' | 'late' | 'missing' | 'already-settled';
    record: AcpPermissionRequestRecord | null;
  }>;

  listOpenPermissionRequests(connectionId: string): Promise<AcpPermissionRequestRecord[]>;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory AcpProtocolStore: one serialized critical section per call, the
 * way one SQL transaction per call would behave. Test/local authority only —
 * never a multi-replica source of truth (use SqlAcpProtocolStore).
 */
export class InMemoryAcpProtocolStore implements AcpProtocolStore {
  private readonly configuration: AcpConfigurationEvent[] = [];
  async appendConfiguration(input: AcpConfigurationWrite): Promise<AcpConfigurationEvent> {
    return this.transaction(() => {
      if (!this.sessions.has(input.sessionKey)) throw new Error('未知的 ACP 会话');
      const { now, ...data } = input;
      const row = { ...data, id: newEntityId(), createdAt: now.toISOString() };
      this.configuration.push(clone(row));
      return clone(row);
    });
  }
  async listConfiguration(sessionKey: string): Promise<AcpConfigurationEvent[]> {
    return this.transaction(() =>
      clone(this.configuration.filter((row) => row.sessionKey === sessionKey).slice(-200))
    );
  }
  private readonly connections = new Map<string, AcpConnectionRecord>();
  private readonly sessions = new Map<string, AcpSessionRecord>();
  private readonly turns = new Map<string, AcpTurnRecord>();
  private readonly permissionRequests = new Map<string, AcpPermissionRequestRecord>();
  private readonly turnIdsBySession = new Map<string, string[]>();
  private readonly pendingPermissionsByConnection = new Map<string, Set<string>>();
  private queue: Promise<unknown> = Promise.resolve();

  private transaction<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(() => work());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private nextId(_prefix: string): string {
    return newEntityId();
  }

  async openConnection(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    transport: string;
    now: Date;
  }): Promise<AcpConnectionRecord> {
    return this.transaction(() => {
      const record: AcpConnectionRecord = {
        connectionId: this.nextId(input.role === 'agent' ? 'acpc-a' : 'acpc-c'),
        role: input.role,
        scope: input.scope,
        peerId: input.peerId,
        transport: input.transport,
        state: 'open',
        createdAt: input.now,
        closedAt: null,
        peerAgentInfo: null,
        peerProtocolVersion: null
      };
      this.connections.set(record.connectionId, clone(record));
      return clone(record);
    });
  }

  async closeConnection(input: { connectionId: string; now: Date }): Promise<{
    outcome: 'closed' | 'missing' | 'already-closed';
    record: AcpConnectionRecord | null;
  }> {
    return this.transaction(() => {
      const existing = this.connections.get(input.connectionId);
      if (!existing) return { outcome: 'missing', record: null } as const;
      if (existing.state === 'closed')
        return { outcome: 'already-closed', record: clone(existing) } as const;
      const updated: AcpConnectionRecord = { ...existing, state: 'closed', closedAt: input.now };
      this.connections.set(input.connectionId, updated);
      return { outcome: 'closed', record: clone(updated) } as const;
    });
  }

  async getConnection(connectionId: string): Promise<AcpConnectionRecord | null> {
    const record = this.connections.get(connectionId);
    return record ? clone(record) : null;
  }

  async updateConnectionPeer(input: {
    connectionId: string;
    peerAgentInfo: { name: string; version: string } | null;
    peerProtocolVersion: number | null;
    now: Date;
  }): Promise<void> {
    await this.transaction(() => {
      const existing = this.connections.get(input.connectionId);
      if (!existing) return;
      this.connections.set(input.connectionId, {
        ...existing,
        peerAgentInfo: input.peerAgentInfo ? { ...input.peerAgentInfo } : null,
        peerProtocolVersion: input.peerProtocolVersion
      });
    });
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
    return this.transaction(() => {
      const existing = this.sessions.get(input.sessionKey);
      if (existing) return { outcome: 'exists' as const, record: clone(existing) };
      const record: AcpSessionRecord = {
        sessionKey: input.sessionKey,
        role: input.role,
        sessionId: input.sessionId,
        peerId: input.peerId,
        scope: input.scope,
        connectionId: input.connectionId,
        cwd: input.cwd,
        additionalDirectories: [...input.additionalDirectories],
        mcpServerNames: [...input.mcpServerNames],
        state: 'active' satisfies AcpSessionState,
        turnSeq: 0,
        createdAt: input.now,
        updatedAt: input.now,
        closedAt: null
      };
      this.sessions.set(input.sessionKey, clone(record));
      return { outcome: 'created' as const, record: clone(record) };
    });
  }

  async getSession(sessionKey: string): Promise<AcpSessionRecord | null> {
    const record = this.sessions.get(sessionKey);
    return record ? clone(record) : null;
  }

  async findSession(input: {
    role: AcpRole;
    scope: AcpScope;
    peerId: string | null;
    sessionId: string;
  }): Promise<AcpSessionRecord | null> {
    if (input.role === 'agent') {
      const record = this.sessions.get(`a:${input.sessionId}`);
      return record && sameScope(record.scope, input.scope) ? clone(record) : null;
    }
    if (!input.peerId) return null;
    const record = this.sessions.get(`c:${input.peerId}:${input.sessionId}`);
    return record && sameScope(record.scope, input.scope) ? clone(record) : null;
  }

  async listSessions(input: {
    scope: AcpScope;
    role: AcpRole;
    peerId?: string;
    limit: number;
  }): Promise<AcpSessionRecord[]> {
    const records = [...this.sessions.values()]
      .filter(
        (record) =>
          record.role === input.role &&
          sameScope(record.scope, input.scope) &&
          (input.peerId === undefined || record.peerId === input.peerId)
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, input.limit)
      .map(clone);
    return records;
  }

  async adoptSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId: string;
    additionalDirectories: readonly string[];
    now: Date;
  }): Promise<{ outcome: 'adopted' | 'scope-mismatch' | 'missing' | 'closed' }> {
    return this.transaction(() => {
      const existing = this.sessions.get(input.sessionKey);
      if (!existing) return { outcome: 'missing' as const };
      if (!sameScope(existing.scope, input.scope)) return { outcome: 'scope-mismatch' as const };
      if (existing.state === 'closed') return { outcome: 'closed' as const };
      const updated: AcpSessionRecord = {
        ...existing,
        connectionId: input.connectionId,
        additionalDirectories: [...input.additionalDirectories],
        updatedAt: input.now
      };
      this.sessions.set(input.sessionKey, updated);
      return { outcome: 'adopted' as const };
    });
  }

  async closeSession(input: {
    sessionKey: string;
    scope: AcpScope;
    connectionId?: string;
    now: Date;
  }): Promise<{ outcome: 'closed' | 'missing' | 'scope-mismatch' | 'not-owner' }> {
    return this.transaction(() => {
      const existing = this.sessions.get(input.sessionKey);
      if (!existing) return { outcome: 'missing' as const };
      if (!sameScope(existing.scope, input.scope)) return { outcome: 'scope-mismatch' as const };
      if (input.connectionId !== undefined && existing.connectionId !== input.connectionId)
        return { outcome: 'not-owner' as const };
      const updated: AcpSessionRecord = {
        ...existing,
        state: 'closed',
        updatedAt: input.now,
        closedAt: existing.closedAt ?? input.now
      };
      this.sessions.set(input.sessionKey, updated);
      return { outcome: 'closed' as const };
    });
  }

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
    return this.transaction(() => {
      const session = this.sessions.get(input.sessionKey);
      if (!session) return { outcome: 'missing' as const };
      if (!sameScope(session.scope, input.scope)) return { outcome: 'scope-mismatch' as const };
      if (session.state !== 'active') return { outcome: 'missing' as const };
      const open = this.openTurnOf(input.sessionKey);
      if (open) return { outcome: 'busy' as const, openTurn: clone(open) };
      for (const existingId of this.turnIdsBySession.get(input.sessionKey) ?? []) {
        const existing = this.turns.get(existingId);
        if (existing && existing.idempotencyKey === input.idempotencyKey) {
          return { outcome: 'busy' as const, openTurn: clone(existing) };
        }
      }
      const turnSeq = session.turnSeq + 1;
      const record: AcpTurnRecord = {
        turnId: this.nextId('acpt'),
        sessionKey: input.sessionKey,
        turnSeq,
        role: input.role,
        connectionId: input.connectionId,
        idempotencyKey: input.idempotencyKey,
        promptDigest: input.promptDigest,
        promptText: input.promptText,
        historyDigest: null,
        runId: null,
        state: 'pending',
        stopReason: null,
        sendAttempts: 0,
        unknownReason: null,
        outputText: null,
        failureDetail: null,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.turns.set(record.turnId, clone(record));
      const ids = this.turnIdsBySession.get(input.sessionKey) ?? [];
      ids.push(record.turnId);
      this.turnIdsBySession.set(input.sessionKey, ids);
      const updatedSession: AcpSessionRecord = { ...session, turnSeq, updatedAt: input.now };
      this.sessions.set(input.sessionKey, updatedSession);
      return { outcome: 'claimed' as const, record: clone(record) };
    });
  }

  private openTurnOf(sessionKey: string): AcpTurnRecord | null {
    const ids = this.turnIdsBySession.get(sessionKey);
    if (!ids) return null;
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      const turn = this.turns.get(ids[index]!);
      if (turn && !isTerminalTurnState(turn.state)) return turn;
    }
    return null;
  }

  async getTurn(turnId: string): Promise<AcpTurnRecord | null> {
    const record = this.turns.get(turnId);
    return record ? clone(record) : null;
  }

  async findTurnByKey(input: {
    sessionKey: string;
    idempotencyKey: string;
  }): Promise<AcpTurnRecord | null> {
    const ids = this.turnIdsBySession.get(input.sessionKey) ?? [];
    for (const id of ids) {
      const turn = this.turns.get(id)!;
      if (turn && turn.idempotencyKey === input.idempotencyKey) return clone(turn);
    }
    return null;
  }

  async getTurnBySeq(sessionKey: string, turnSeq: number): Promise<AcpTurnRecord | null> {
    const ids = this.turnIdsBySession.get(sessionKey) ?? [];
    for (const id of ids) {
      const turn = this.turns.get(id)!;
      if (turn && turn.turnSeq === turnSeq) return clone(turn);
    }
    return null;
  }

  async listTurns(_sessionKey: string): Promise<AcpTurnRecord[]> {
    const ids = this.turnIdsBySession.get(_sessionKey) ?? [];
    return ids.map((id) => clone(this.turns.get(id)!)).sort((a, b) => a.turnSeq - b.turnSeq);
  }

  async listOpenTurns(input: { role: AcpRole; scope?: AcpScope }): Promise<AcpTurnRecord[]> {
    return [...this.turns.values()]
      .filter(
        (turn) =>
          turn.role === input.role &&
          !isTerminalTurnState(turn.state) &&
          (input.scope === undefined || sameScope(this.scopeOfTurn(turn), input.scope))
      )
      .map(clone);
  }

  private scopeOfTurn(turn: AcpTurnRecord): AcpScope {
    const session = this.sessions.get(turn.sessionKey);
    return (
      session?.scope ?? {
        tenantId: '',
        workspaceId: '',
        ownerSubjectKind: 'user',
        ownerSubjectId: ''
      }
    );
  }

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
    return this.transaction(() => {
      const existing = this.turns.get(input.turnId);
      if (!existing) return null;
      const updated: AcpTurnRecord = {
        ...existing,
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.historyDigest !== undefined ? { historyDigest: input.historyDigest } : {}),
        ...(input.stopReason !== undefined ? { stopReason: input.stopReason } : {}),
        ...(input.sendAttempts !== undefined ? { sendAttempts: input.sendAttempts } : {}),
        ...(input.unknownReason !== undefined ? { unknownReason: input.unknownReason } : {}),
        ...(input.outputText !== undefined ? { outputText: input.outputText } : {}),
        ...(input.failureDetail !== undefined ? { failureDetail: input.failureDetail } : {}),
        updatedAt: input.now
      };
      this.turns.set(input.turnId, updated);
      const session = this.sessions.get(updated.sessionKey);
      if (session) this.sessions.set(session.sessionKey, { ...session, updatedAt: input.now });
      return clone(updated);
    });
  }

  async claimOutboundSend(input: {
    turnId: string;
    now: Date;
  }): Promise<
    | { outcome: 'claimed'; record: AcpTurnRecord }
    | { outcome: 'already-sent'; record: AcpTurnRecord }
    | { outcome: 'missing' }
  > {
    return this.transaction(() => {
      const existing = this.turns.get(input.turnId);
      if (!existing) return { outcome: 'missing' as const };
      if (existing.sendAttempts >= 1)
        return { outcome: 'already-sent' as const, record: clone(existing) };
      const updated: AcpTurnRecord = {
        ...existing,
        sendAttempts: 1,
        state: existing.state === 'pending' ? 'running' : existing.state,
        updatedAt: input.now
      };
      this.turns.set(input.turnId, updated);
      return { outcome: 'claimed' as const, record: clone(updated) };
    });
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
    return this.transaction(() => {
      const record: AcpPermissionRequestRecord = {
        requestId: this.nextId('acpp'),
        role: input.role,
        connectionId: input.connectionId,
        peerId: input.peerId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolCallId: input.toolCallId,
        options: [...input.options],
        outcome: 'pending',
        selectedOptionId: null,
        late: false,
        createdAt: input.now,
        decidedAt: null
      };
      this.permissionRequests.set(record.requestId, clone(record));
      const pending =
        this.pendingPermissionsByConnection.get(input.connectionId) ?? new Set<string>();
      pending.add(record.requestId);
      this.pendingPermissionsByConnection.set(input.connectionId, pending);
      return clone(record);
    });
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
    return this.transaction(() => {
      const existing = this.permissionRequests.get(input.requestId);
      if (!existing) return { outcome: 'missing' as const, record: null };
      if (existing.outcome !== 'pending')
        return { outcome: 'already-settled' as const, record: clone(existing) };
      if (input.late) {
        const lateRecord: AcpPermissionRequestRecord = {
          ...existing,
          outcome: 'late',
          late: true,
          decidedAt: input.now
        };
        this.permissionRequests.set(input.requestId, lateRecord);
        const pending = this.pendingPermissionsByConnection.get(existing.connectionId);
        pending?.delete(input.requestId);
        return { outcome: 'late' as const, record: clone(lateRecord) };
      }
      const updated: AcpPermissionRequestRecord = {
        ...existing,
        outcome: input.outcome,
        selectedOptionId: input.selectedOptionId,
        decidedAt: input.now
      };
      this.permissionRequests.set(input.requestId, updated);
      const pending = this.pendingPermissionsByConnection.get(existing.connectionId);
      pending?.delete(input.requestId);
      return { outcome: 'settled' as const, record: clone(updated) };
    });
  }

  async listOpenPermissionRequests(connectionId: string): Promise<AcpPermissionRequestRecord[]> {
    const pending = this.pendingPermissionsByConnection.get(connectionId);
    if (!pending) return [];
    return [...pending]
      .map((id) => this.permissionRequests.get(id)!)
      .filter((record) => record && record.outcome === 'pending')
      .map(clone);
  }
}

function sameScope(a: AcpScope, b: AcpScope): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.workspaceId === b.workspaceId &&
    a.ownerSubjectKind === b.ownerSubjectKind &&
    a.ownerSubjectId === b.ownerSubjectId
  );
}
