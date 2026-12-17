import type { McpOutboundCall } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import type {
  InstalledMcpApproval,
  InstalledMcpBinding,
  InstalledMcpState,
  InstalledMcpStore
} from './installed-store.js';
import type { McpIntent, McpIntentStore, NewIntent } from './store.js';

type Row = Record<string, EngineValue>;
type IntentPatch = Parameters<McpIntentStore['update']>[1];

const INTENT_COLUMNS =
  'facts,state,send_attempts,round,cancel_requested,result,failure,failure_detail,wire_request_ids,updated_at';
const PATCH_COLUMNS = {
  state: 'state',
  cancelRequested: 'cancel_requested',
  result: 'result',
  failure: 'failure',
  failureDetail: 'failure_detail'
} as const;

function readIntent(row: Row): McpIntent {
  return {
    ...(JSON.parse(String(row['facts'])) as McpIntent),
    state: String(row['state']) as McpIntent['state'],
    sendAttempts: Number(row['send_attempts']),
    wireRequestIds: JSON.parse(String(row['wire_request_ids'])) as (string | number)[],
    round: Number(row['round']),
    cancelRequested: Number(row['cancel_requested']) === 1,
    result:
      row['result'] === null ? null : (JSON.parse(String(row['result'])) as McpIntent['result']),
    failure: row['failure'] === null ? null : String(row['failure']),
    failureDetail: row['failure_detail'] === null ? null : String(row['failure_detail']),
    updatedAt: String(row['updated_at'])
  };
}

/**
 * Durable send and continuation claims of every host; the host supplies the
 * engine. A sent intent is never silently retried: each claim is one
 * compare-and-set on the state, attempt and round columns.
 */
export class SqlMcpIntentStore implements McpIntentStore {
  constructor(private readonly engine: StorageEngine) {}
  async recent(scope: readonly string[]): Promise<McpOutboundCall[]> {
    const { rows } = await this.engine.query(
      'SELECT facts,state FROM mcp_intents WHERE scope=? ORDER BY id DESC LIMIT 100',
      [JSON.stringify(scope)]
    );
    return rows.map((row) => {
      const facts = JSON.parse(String(row['facts'])) as McpIntent;
      return {
        id: facts.id,
        sessionId: facts.sessionId ?? null,
        agentId: facts.agentId ?? null,
        callerSource: facts.callerSource ?? null,
        connectionId: facts.connectionId,
        runId: facts.runId,
        callId: facts.callId,
        tool: facts.toolName ?? null,
        state: String(row['state']),
        at: facts.createdAt
      };
    });
  }
  async admit(input: NewIntent) {
    const { identity, requestDigest, scope } = input;
    const facts = { ...input, id: newEntityId() };
    const added = await this.engine.query(
      `INSERT INTO mcp_intents(id,identity,request_digest,facts,scope,state,send_attempts,round,cancel_requested,wire_request_ids,updated_at)
       VALUES(?,?,?,?,?,'intended',0,0,?,'[]',?) ON CONFLICT(identity) DO NOTHING RETURNING ${INTENT_COLUMNS}`,
      [
        facts.id,
        identity,
        requestDigest,
        JSON.stringify(facts),
        JSON.stringify(scope),
        0,
        input.createdAt
      ]
    );
    if (added.rows[0]) return { outcome: 'created' as const, record: readIntent(added.rows[0]) };
    const existing = await this.get(identity);
    if (!existing) throw new Error('MCP intent missing after conflict');
    return {
      outcome:
        existing.requestDigest === requestDigest ? ('duplicate' as const) : ('conflict' as const),
      record: existing
    };
  }
  async get(identity: string) {
    const row = (
      await this.engine.query(`SELECT ${INTENT_COLUMNS} FROM mcp_intents WHERE identity=?`, [
        identity
      ])
    ).rows[0];
    return row ? readIntent(row) : null;
  }
  async claim(id: string) {
    const claimed = await this.engine.query(
      "UPDATE mcp_intents SET state='sent',send_attempts=1,updated_at=? WHERE id=? AND state='intended' AND send_attempts=0",
      [new Date().toISOString(), id]
    );
    return claimed.changes === 1;
  }
  async claimRound(id: string, expectedRound: number) {
    const claimed = await this.engine.query(
      "UPDATE mcp_intents SET state='sent',round=round+1,send_attempts=send_attempts+1,updated_at=? WHERE id=? AND state='input-required' AND round=?",
      [new Date().toISOString(), id, expectedRound]
    );
    return claimed.changes === 1;
  }
  async noteRequest(id: string, requestId: string | number) {
    await this.engine.coordinate(`mcp-intent:${id}`, async () => {
      const row = (
        await this.engine.query('SELECT wire_request_ids FROM mcp_intents WHERE id=?', [id])
      ).rows[0];
      if (!row) throw new Error('MCP intent missing');
      const ids = JSON.parse(String(row['wire_request_ids'])) as (string | number)[];
      await this.engine.query('UPDATE mcp_intents SET wire_request_ids=? WHERE id=?', [
        JSON.stringify([...ids, requestId]),
        id
      ]);
    });
  }
  async update(id: string, patch: IntentPatch) {
    const sets = ['updated_at=?'];
    const params: EngineValue[] = [new Date().toISOString()];
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = patch[key as keyof typeof PATCH_COLUMNS];
      if (value === undefined) continue;
      sets.push(`${column}=?`);
      params.push(
        value === null
          ? null
          : key === 'result'
            ? JSON.stringify(value)
            : key === 'cancelRequested'
              ? Number(value)
              : String(value)
      );
    }
    const row = (
      await this.engine.query(
        `UPDATE mcp_intents SET ${sets.join(',')} WHERE id=? RETURNING ${INTENT_COLUMNS}`,
        [...params, id]
      )
    ).rows[0];
    if (!row) throw new Error('MCP intent missing');
    return readIntent(row);
  }
}

const INSTALLED_TABLES = [
  ['mcp_installed_approvals', 'approvals'],
  ['mcp_installed_bindings', 'bindings']
] as const;

function verifyLease(lease: string | null) {
  if (
    lease !== null &&
    (typeof lease !== 'string' ||
      !Number.isFinite(Date.parse(lease)) ||
      new Date(lease).toISOString() !== lease)
  )
    throw new Error('Invalid MCP owner lease');
}

/**
 * The installed MCP store of every host; the host supplies the engine. One
 * tenant's mutation runs alone and its rows commit together. A row is written
 * only while it still holds the facts the mutation read and stays in its
 * tenant. Owner IO stays outside the mutation.
 */
export class SqlInstalledMcpStore implements InstalledMcpStore {
  readonly durability = 'durable' as const;
  constructor(private readonly engine: StorageEngine) {}
  async readBinding(tenantId: string, id: string) {
    const { rows } = await this.engine.query(
      `SELECT b.facts AS binding, a.facts AS approval
       FROM mcp_installed_bindings b LEFT JOIN mcp_installed_approvals a
         ON a.tenant_id=b.tenant_id AND a.id=(b.facts ->> 'approvalId')
       WHERE b.tenant_id=? AND b.id=?`,
      [tenantId, id]
    );
    if (!rows[0]) return null;
    const binding = JSON.parse(String(rows[0]['binding'])) as InstalledMcpBinding;
    const approval =
      rows[0]['approval'] === null
        ? null
        : (JSON.parse(String(rows[0]['approval'])) as InstalledMcpApproval);
    if (
      binding.id !== id ||
      binding.tenantId !== tenantId ||
      (approval && (approval.tenantId !== tenantId || approval.id !== binding.approvalId))
    )
      throw new Error('Invalid MCP installed binding identity');
    if ('ownerLeaseUntil' in binding) verifyLease(binding.ownerLeaseUntil);
    return { binding, approval };
  }
  transact<T>(tenantId: string, mutate: (state: InstalledMcpState) => T): Promise<T> {
    return this.engine.coordinate(`installed-mcp:${tenantId}`, async () => {
      const state: InstalledMcpState = { approvals: [], bindings: [] };
      const stored = new Map<string, string>();
      for (const [table, key] of INSTALLED_TABLES) {
        const { rows } = await this.engine.query(
          `SELECT id,facts FROM ${table} WHERE tenant_id=? ORDER BY id`,
          [tenantId]
        );
        for (const row of rows) stored.set(`${table}:${String(row['id'])}`, String(row['facts']));
        Object.assign(state, { [key]: rows.map((row) => JSON.parse(String(row['facts']))) });
      }
      const before = structuredClone(state);
      const result = structuredClone(mutate(state));
      const writes: EngineStatement[] = [];
      for (const [table, key] of INSTALLED_TABLES) {
        if (new Set(state[key].map((row) => row.id)).size !== state[key].length)
          throw new Error('Duplicate MCP installed identity');
        for (const row of state[key]) {
          if (row.tenantId !== tenantId) throw new Error('MCP installed row left its tenant');
          const lease = 'ownerLeaseUntil' in row ? row.ownerLeaseUntil : null;
          verifyLease(lease);
          if (JSON.stringify(before[key].find((old) => old.id === row.id)) === JSON.stringify(row))
            continue;
          const facts = JSON.stringify(row);
          const read = stored.get(`${table}:${row.id}`) ?? null;
          writes.push(
            table === 'mcp_installed_bindings'
              ? {
                  sql: `INSERT INTO mcp_installed_bindings(id,tenant_id,facts,state,owner_lease_until) VALUES(?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET facts=excluded.facts,state=excluded.state,owner_lease_until=excluded.owner_lease_until
                    WHERE mcp_installed_bindings.tenant_id=excluded.tenant_id AND mcp_installed_bindings.facts=?`,
                  params: [row.id, tenantId, facts, (row as { state: string }).state, lease, read],
                  expectRows: 1
                }
              : {
                  sql: `INSERT INTO mcp_installed_approvals(id,tenant_id,facts) VALUES(?,?,?)
                    ON CONFLICT(id) DO UPDATE SET facts=excluded.facts
                    WHERE mcp_installed_approvals.tenant_id=excluded.tenant_id AND mcp_installed_approvals.facts=?`,
                  params: [row.id, tenantId, facts, read],
                  expectRows: 1
                }
          );
        }
      }
      if (writes.length)
        await this.engine.transaction([
          {
            sql: 'INSERT INTO mcp_installed_tenants(tenant_id) VALUES(?) ON CONFLICT(tenant_id) DO NOTHING',
            params: [tenantId]
          },
          ...writes
        ]);
      return result;
    });
  }
  async listRecoverable(at: string) {
    if (!Number.isFinite(Date.parse(at))) throw new Error('Invalid MCP recovery boundary');
    const { rows } = await this.engine.query(
      `SELECT tenant_id,id FROM mcp_installed_bindings
        WHERE state='suspended' OR (state IN ('preparing','ready') AND owner_lease_until<=?)
        ORDER BY tenant_id,id`,
      [new Date(at).toISOString()]
    );
    return rows.map((row) => ({ tenantId: String(row['tenant_id']), id: String(row['id']) }));
  }
}

export const mcpIntentsTable = defineTable({
  name: 'mcp_intents',
  columns: {
    id: { type: 'text', primaryKey: true },
    identity: { type: 'text' },
    request_digest: { type: 'text' },
    facts: { type: 'json' },
    scope: { type: 'json' },
    state: { type: 'text' },
    send_attempts: { type: 'integer' },
    round: { type: 'integer' },
    cancel_requested: { type: 'boolean' },
    result: { type: 'text', nullable: true },
    failure: { type: 'text', nullable: true },
    failure_detail: { type: 'text', nullable: true },
    wire_request_ids: { type: 'json' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['identity']]
});

export const mcpInstalledTenantsTable = defineTable({
  name: 'mcp_installed_tenants',
  columns: {
    tenant_id: { type: 'text', primaryKey: true }
  }
});

export const mcpInstalledApprovalsTable = defineTable({
  name: 'mcp_installed_approvals',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    facts: { type: 'json' }
  }
});

export const mcpInstalledBindingsTable = defineTable({
  name: 'mcp_installed_bindings',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    facts: { type: 'json' },
    state: { type: 'text' },
    owner_lease_until: { type: 'text', nullable: true }
  }
});

type SqliteHost = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
>;

async function migrate(db: SqliteHost) {
  await applyDomainMigrations(db, 'installed-mcp', [
    {
      version: 1,
      statements: [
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
      ]
    },
    {
      version: 2,
      statements: [
        {
          script: true,
          sql: `
        CREATE TABLE mcp_intent_columns(
          id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL,
          facts TEXT NOT NULL CHECK(json_valid(facts)), scope TEXT NOT NULL, state TEXT NOT NULL,
          send_attempts INTEGER NOT NULL, round INTEGER NOT NULL, cancel_requested INTEGER NOT NULL,
          result TEXT, failure TEXT, failure_detail TEXT, wire_request_ids TEXT NOT NULL,
          updated_at TEXT NOT NULL);
        INSERT INTO mcp_intent_columns
          SELECT id, identity, request_digest,
            json_remove(facts,'$.state','$.sendAttempts','$.round','$.cancelRequested','$.result',
              '$.failure','$.failureDetail','$.wireRequestIds','$.updatedAt'),
            json_extract(facts,'$.scope'), json_extract(facts,'$.state'),
            json_extract(facts,'$.sendAttempts'), json_extract(facts,'$.round'),
            json_extract(facts,'$.cancelRequested'),
            CASE WHEN COALESCE(json_type(facts,'$.result'),'null')='null' THEN NULL
              ELSE json_quote(json_extract(facts,'$.result')) END,
            json_extract(facts,'$.failure'), json_extract(facts,'$.failureDetail'),
            json_extract(facts,'$.wireRequestIds'), json_extract(facts,'$.updatedAt')
          FROM mcp_intents;
        DROP TABLE mcp_intents;
        ALTER TABLE mcp_intent_columns RENAME TO mcp_intents;
        CREATE INDEX mcp_intents_scope ON mcp_intents(scope,id);
        CREATE TABLE mcp_installed_binding_columns(
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, facts TEXT NOT NULL CHECK(json_valid(facts)),
          state TEXT NOT NULL, owner_lease_until TEXT);
        INSERT INTO mcp_installed_binding_columns
          SELECT id, tenant_id, facts, json_extract(facts,'$.state'),
            json_extract(facts,'$.ownerLeaseUntil')
          FROM mcp_installed_bindings;
        DROP TABLE mcp_installed_bindings;
        ALTER TABLE mcp_installed_binding_columns RENAME TO mcp_installed_bindings;
        CREATE INDEX mcp_bindings_tenant ON mcp_installed_bindings(tenant_id);
        CREATE TABLE mcp_installed_tenants(tenant_id TEXT PRIMARY KEY);
      `
        }
      ],
      rebuild: true
    }
  ]);
}

/** A SQLite host creates the tables when it opens; the Web host's come from `migrations/`. */
export async function openSqliteMcpIntentStore(db: SqliteHost): Promise<SqlMcpIntentStore> {
  await migrate(db);
  return new SqlMcpIntentStore(sqliteEngine(db));
}

export async function openSqliteInstalledMcpStore(db: SqliteHost): Promise<SqlInstalledMcpStore> {
  await migrate(db);
  return new SqlInstalledMcpStore(sqliteEngine(db));
}
