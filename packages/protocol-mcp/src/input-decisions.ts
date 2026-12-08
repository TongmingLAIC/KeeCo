import { newEntityId } from '@keeco/ids';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type { Json, McpInputDecisionPort } from './types.js';

export interface PendingMcpInputRequest {
  requestId: string;
  tenantId: string;
  workspaceId: string;
  subjectId: string;
  subjectKind: string;
  runId: string;
  sessionId?: string;
  connectionId: string;
  intentId: string;
  round: number;
  request: Json;
  createdAt: string;
}
type Answer = { action: 'accept' | 'decline' | 'cancel'; content?: Json };
export interface McpInputDecisionRecord extends PendingMcpInputRequest {
  expiresAt: string;
  answer: Answer | null;
}
export interface McpInputDecisionStore {
  put(row: McpInputDecisionRecord): Promise<void>;
  get(id: string): Promise<McpInputDecisionRecord | null>;
  list(tenantId: string, workspaceId: string, userId: string): Promise<McpInputDecisionRecord[]>;
  settle(
    id: string,
    tenantId: string,
    workspaceId: string,
    userId: string,
    answer: Answer
  ): Promise<boolean>;
  remove(id: string): Promise<void>;
}
export class InMemoryMcpInputDecisionStore implements McpInputDecisionStore {
  private rows = new Map<string, McpInputDecisionRecord>();
  async put(row: McpInputDecisionRecord) {
    this.rows.set(row.requestId, structuredClone(row));
  }
  async get(id: string) {
    return structuredClone(this.rows.get(id) ?? null);
  }
  async list(tenantId: string, workspaceId: string, userId: string) {
    return structuredClone(
      [...this.rows.values()].filter(
        (r) =>
          r.tenantId === tenantId &&
          r.workspaceId === workspaceId &&
          r.subjectId === userId &&
          r.subjectKind === 'user' &&
          !r.answer &&
          r.expiresAt > new Date().toISOString()
      )
    );
  }
  async settle(id: string, tenantId: string, workspaceId: string, userId: string, answer: Answer) {
    const row = this.rows.get(id);
    if (
      !row ||
      row.tenantId !== tenantId ||
      row.workspaceId !== workspaceId ||
      row.subjectId !== userId ||
      row.subjectKind !== 'user' ||
      row.answer ||
      row.expiresAt <= new Date().toISOString()
    )
      return false;
    row.answer = structuredClone(answer);
    return true;
  }
  async remove(id: string) {
    this.rows.delete(id);
  }
}
/** The execution owner waits; any authorized API instance can answer through
 * the same durable store. A lost owner is never recreated or resent by this
 * mailbox. Requests expire and original call/round claims remain authoritative. */
export class McpInputDecisionMailbox implements McpInputDecisionPort {
  private readonly waiting = new Map<string, AbortController>();
  private readonly work = new Set<Promise<unknown>>();
  private closed = false;
  constructor(
    private readonly maxPending = 64,
    private readonly store: McpInputDecisionStore = new InMemoryMcpInputDecisionStore()
  ) {}
  decide(
    input: Parameters<McpInputDecisionPort['decide']>[0]
  ): ReturnType<McpInputDecisionPort['decide']> {
    if (
      this.closed ||
      input.signal.aborted ||
      this.waiting.size >= this.maxPending ||
      input.invocation.principal.subjectKind !== 'user'
    )
      return Promise.resolve({ nonce: input.nonce, action: 'decline' });
    const id = newEntityId();
    const stop = new AbortController();
    this.waiting.set(id, stop);
    const signal = AbortSignal.any([input.signal, stop.signal]);
    const pending = (async () => {
      try {
        const p = input.invocation.principal;
        await this.store.put({
          requestId: id,
          tenantId: p.tenantId,
          workspaceId: p.workspaceId,
          subjectId: p.subjectId,
          subjectKind: p.subjectKind,
          runId: input.invocation.runId,
          ...(input.invocation.sessionId ? { sessionId: input.invocation.sessionId } : {}),
          connectionId: input.connectionId,
          intentId: input.intentId,
          round: input.round,
          request: structuredClone(input.request),
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          answer: null
        });
        while (!signal.aborted) {
          const row = await this.store.get(id);
          if (!row || row.expiresAt <= new Date().toISOString()) break;
          if (row.answer) return { nonce: input.nonce, ...row.answer };
          await delay(100, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        this.waiting.delete(id);
        await this.store.remove(id);
      }
      return { nonce: input.nonce, action: 'cancel' as const };
    })();
    this.work.add(pending);
    void pending.finally(() => this.work.delete(pending)).catch(() => {});
    return pending;
  }
  async list(
    tenantId: string,
    workspaceId: string,
    userId: string
  ): Promise<PendingMcpInputRequest[]> {
    return (await this.store.list(tenantId, workspaceId, userId)).map(
      ({ answer: _a, expiresAt: _e, ...view }) => view
    );
  }
  settle(
    requestId: string,
    tenantId: string,
    workspaceId: string,
    action: Answer['action'],
    content: Json | undefined,
    userId: string
  ) {
    return this.store.settle(requestId, tenantId, workspaceId, userId, {
      action,
      ...(action === 'accept' && content !== undefined ? { content } : {})
    });
  }
  async close() {
    this.closed = true;
    for (const stop of this.waiting.values()) stop.abort();
    await Promise.allSettled([...this.work]);
  }
}

/**
 * The input decision store of every host; the host supplies the engine. The
 * answer has its own column, so settling is one compare-and-set on it.
 */
export class SqlMcpInputDecisionStore implements McpInputDecisionStore {
  constructor(private readonly engine: StorageEngine) {}
  async put(row: McpInputDecisionRecord) {
    await this.engine.query('DELETE FROM mcp_input_decisions WHERE expires_at<=?', [
      new Date().toISOString()
    ]);
    await this.engine.query(
      'INSERT INTO mcp_input_decisions(id,tenant_id,workspace_id,user_id,expires_at,facts,answer) VALUES(?,?,?,?,?,?,?)',
      [
        row.requestId,
        row.tenantId,
        row.workspaceId,
        row.subjectId,
        row.expiresAt,
        JSON.stringify({ ...row, answer: null }),
        row.answer ? JSON.stringify(row.answer) : null
      ]
    );
  }
  async get(id: string) {
    const row = (
      await this.engine.query('SELECT facts,answer FROM mcp_input_decisions WHERE id=?', [id])
    ).rows[0];
    return row ? readRecord(row) : null;
  }
  async list(tenant: string, workspace: string, user: string) {
    return (
      await this.engine.query(
        'SELECT facts,answer FROM mcp_input_decisions WHERE tenant_id=? AND workspace_id=? AND user_id=? AND expires_at>? AND answer IS NULL ORDER BY id LIMIT 64',
        [tenant, workspace, user, new Date().toISOString()]
      )
    ).rows.map(readRecord);
  }
  async settle(id: string, tenant: string, workspace: string, user: string, answer: Answer) {
    return (
      (
        await this.engine.query(
          'UPDATE mcp_input_decisions SET answer=? WHERE id=? AND tenant_id=? AND workspace_id=? AND user_id=? AND expires_at>? AND answer IS NULL',
          [JSON.stringify(answer), id, tenant, workspace, user, new Date().toISOString()]
        )
      ).changes === 1
    );
  }
  async remove(id: string) {
    await this.engine.query('DELETE FROM mcp_input_decisions WHERE id=?', [id]);
  }
}

function readRecord(row: Record<string, EngineValue>): McpInputDecisionRecord {
  const record = JSON.parse(String(row['facts'])) as McpInputDecisionRecord;
  return {
    ...record,
    answer: row['answer'] === null ? null : (JSON.parse(String(row['answer'])) as Answer)
  };
}

export const mcpInputDecisionsTable = defineTable({
  name: 'mcp_input_decisions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workspace_id: { type: 'text' },
    user_id: { type: 'text' },
    expires_at: { type: 'timestamp' },
    facts: { type: 'json' },
    answer: { type: 'json', nullable: true }
  }
});

/** A SQLite host creates the table when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteMcpInputDecisionStore(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>
): Promise<SqlMcpInputDecisionStore> {
  await applyDomainMigrations(db, 'mcp-input-decisions', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE mcp_input_decisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workspace_id TEXT NOT NULL,user_id TEXT NOT NULL,expires_at TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
        },
        {
          sql: 'CREATE INDEX mcp_input_decision_owner ON mcp_input_decisions(tenant_id,workspace_id,user_id,expires_at)'
        },
        { sql: 'CREATE INDEX mcp_input_decision_expiry ON mcp_input_decisions(expires_at)' }
      ]
    },
    {
      version: 2,
      statements: [
        { sql: 'ALTER TABLE mcp_input_decisions ADD COLUMN answer TEXT' },
        {
          sql: "UPDATE mcp_input_decisions SET answer=json_extract(facts,'$.answer'), facts=json_set(facts,'$.answer',json('null')) WHERE json_type(facts,'$.answer')='object'"
        }
      ]
    }
  ]);
  return new SqlMcpInputDecisionStore(sqliteEngine(db));
}
