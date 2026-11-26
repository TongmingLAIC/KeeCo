import type { McpOutboundCall } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { InstalledMcpState, InstalledMcpStore } from './installed-store.js';
import type { McpIntent, McpIntentStore, NewIntent } from './store.js';

async function initialize(db: SqliteDatabase) {
  await db.migrate('installed-mcp', 1, [
    {
      sql: 'CREATE TABLE mcp_installed_approvals(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    },
    { sql: 'CREATE INDEX mcp_approvals_tenant ON mcp_installed_approvals(tenant_id)' },
    {
      sql: 'CREATE TABLE mcp_installed_bindings(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    },
    { sql: 'CREATE INDEX mcp_bindings_tenant ON mcp_installed_bindings(tenant_id)' },
    {
      sql: 'CREATE TABLE mcp_intents(id TEXT PRIMARY KEY,identity TEXT NOT NULL UNIQUE,request_digest TEXT NOT NULL,facts TEXT NOT NULL CHECK(json_valid(facts)))'
    }
  ]);
}

/** One OS-locked SQLite owner; all instances share its coordination locks.
 * Owner IO is outside transactions, matching the PostgreSQL store contract. */
export class SqliteInstalledMcpStore implements InstalledMcpStore {
  readonly durability = 'sqlite' as const;
  private constructor(private readonly db: SqliteDatabase) {}
  static async open(db: SqliteDatabase) {
    await initialize(db);
    return new SqliteInstalledMcpStore(db);
  }
  async transact<T>(tenantId: string, mutate: (state: InstalledMcpState) => T): Promise<T> {
    return this.db.coordinate(`installed-mcp:${tenantId}`, async () => {
      const state: InstalledMcpState = { approvals: [], bindings: [] };
      const tables = [
        ['mcp_installed_approvals', 'approvals'],
        ['mcp_installed_bindings', 'bindings']
      ] as const;
      for (const [table, key] of tables) {
        const rows = await this.db.query(
          `SELECT facts FROM ${table} WHERE tenant_id=? ORDER BY id`,
          [tenantId]
        );
        Object.assign(state, { [key]: rows.rows.map((row) => JSON.parse(String(row.facts))) });
      }
      const before = structuredClone(state);
      const result = structuredClone(mutate(state));
      const writes: SqliteStatement[] = [];
      for (const [table, key] of tables) {
        if (new Set(state[key].map((row) => row.id)).size !== state[key].length)
          throw new Error('Duplicate MCP installed identity');
        for (const row of state[key]) {
          if (row.tenantId !== tenantId) throw new Error('MCP installed row left its tenant');
          if (
            'ownerLeaseUntil' in row &&
            row.ownerLeaseUntil !== null &&
            (typeof row.ownerLeaseUntil !== 'string' ||
              !Number.isFinite(Date.parse(row.ownerLeaseUntil)) ||
              new Date(row.ownerLeaseUntil).toISOString() !== row.ownerLeaseUntil)
          )
            throw new Error('Invalid MCP owner lease');
          if (JSON.stringify(before[key].find((old) => old.id === row.id)) === JSON.stringify(row))
            continue;
          writes.push({
            sql: `INSERT INTO ${table}(id,tenant_id,facts) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET facts=excluded.facts WHERE ${table}.tenant_id=excluded.tenant_id RETURNING id`,
            params: [row.id, tenantId, JSON.stringify(row)],
            expectRows: 1
          });
        }
      }
      if (writes.length) await this.db.transaction(writes);
      return result;
    });
  }
  async listRecoverable(at: string) {
    if (!Number.isFinite(Date.parse(at))) throw new Error('Invalid MCP recovery boundary');
    const result = await this.db.query(
      `SELECT tenant_id,id FROM mcp_installed_bindings
      WHERE json_extract(facts,'$.state')='suspended' OR (
        json_extract(facts,'$.state') IN ('preparing','ready') AND
        json_type(facts,'$.ownerLeaseUntil')='text' AND json_extract(facts,'$.ownerLeaseUntil')<=?)
      ORDER BY tenant_id,id`,
      [at]
    );
    return result.rows.map((row) => ({ tenantId: String(row.tenant_id), id: String(row.id) }));
  }
}

/** Durable send/continuation claims. A sent intent is never silently retried. */
export class SqliteMcpIntentStore implements McpIntentStore {
  private constructor(private readonly db: SqliteDatabase) {}
  static async open(db: SqliteDatabase) {
    await initialize(db);
    return new SqliteMcpIntentStore(db);
  }
  async recent(scope: readonly string[]) {
    const rows = await this.db.query(
      `SELECT id, json_extract(facts,'$.sessionId') AS sessionId, json_extract(facts,'$.agentId') AS agentId, json_extract(facts,'$.callerSource') AS callerSource,
         json_extract(facts,'$.connectionId') AS connectionId,json_extract(facts,'$.runId') AS runId,json_extract(facts,'$.callId') AS callId,json_extract(facts,'$.toolName') AS tool,
         json_extract(facts,'$.state') AS state,json_extract(facts,'$.createdAt') AS at
         FROM mcp_intents WHERE json_extract(facts,'$.scope')=? ORDER BY id DESC LIMIT 100`,
      [JSON.stringify(scope)]
    );
    return rows.rows as unknown as McpOutboundCall[];
  }
  async admit(input: NewIntent) {
    const record: McpIntent = {
      ...input,
      id: newEntityId(),
      state: 'intended',
      sendAttempts: 0,
      wireRequestIds: [],
      round: 0,
      cancelRequested: false,
      result: null,
      failure: null,
      failureDetail: null,
      updatedAt: input.createdAt
    };
    const inserted = await this.db.query(
      'INSERT INTO mcp_intents VALUES(?,?,?,?) ON CONFLICT(identity) DO NOTHING RETURNING facts',
      [record.id, record.identity, record.requestDigest, JSON.stringify(record)]
    );
    if (inserted.rows.length) return { outcome: 'created' as const, record };
    const existing = await this.get(input.identity);
    if (!existing) throw new Error('MCP intent missing after conflict');
    return {
      outcome:
        existing.requestDigest === input.requestDigest
          ? ('duplicate' as const)
          : ('conflict' as const),
      record: existing
    };
  }
  async get(identity: string): Promise<McpIntent | null> {
    const row = (await this.db.query('SELECT facts FROM mcp_intents WHERE identity=?', [identity]))
      .rows[0];
    return row ? (JSON.parse(String(row.facts)) as McpIntent) : null;
  }
  async claim(id: string) {
    return (
      (
        await this.db.query(
          `UPDATE mcp_intents SET facts=json_set(facts,'$.state','sent','$.sendAttempts',1,'$.updatedAt',?)
      WHERE id=? AND json_extract(facts,'$.state')='intended' AND json_extract(facts,'$.sendAttempts')=0 RETURNING id`,
          [new Date().toISOString(), id]
        )
      ).rows.length === 1
    );
  }
  async claimRound(id: string, expectedRound: number) {
    return (
      (
        await this.db.query(
          `UPDATE mcp_intents SET facts=json_set(facts,'$.state','sent','$.round',?,'$.sendAttempts',json_extract(facts,'$.sendAttempts')+1,'$.updatedAt',?)
      WHERE id=? AND json_extract(facts,'$.state')='input-required' AND json_extract(facts,'$.round')=? RETURNING id`,
          [expectedRound + 1, new Date().toISOString(), id, expectedRound]
        )
      ).rows.length === 1
    );
  }
  async noteRequest(id: string, requestId: string | number) {
    const result = await this.db.query(
      "UPDATE mcp_intents SET facts=json_insert(facts,'$.wireRequestIds[#]',?) WHERE id=? RETURNING id",
      [requestId, id]
    );
    if (!result.rows.length) throw new Error('MCP intent missing');
  }
  async update(
    id: string,
    patch: Partial<
      Pick<McpIntent, 'state' | 'cancelRequested' | 'result' | 'failure' | 'failureDetail'>
    >
  ) {
    // json_patch removes nulls; use json_set for nullable result/failure instead.
    const fields = Object.entries({ ...patch, updatedAt: new Date().toISOString() });
    const result = await this.db.query(
      `UPDATE mcp_intents SET facts=json_set(facts,${fields.map(() => '?,json(?)').join(',')}) WHERE id=? RETURNING facts`,
      [...fields.flatMap(([key, value]) => [`$.${key}`, JSON.stringify(value)]), id]
    );
    if (!result.rows[0]) throw new Error('MCP intent missing');
    return JSON.parse(String(result.rows[0].facts)) as McpIntent;
  }
}
