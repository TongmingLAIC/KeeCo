import type { McpOutboundCall } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import type { McpIntent, McpIntentStore, NewIntent } from './store.js';

/** Borrowed pool uses the application's configured search_path. */
export class PgMcpIntentStore implements McpIntentStore {
  constructor(private readonly pool: Pool) {}
  async recent(scope: readonly string[]) {
    return (
      await this.pool.query<McpOutboundCall>(
        `SELECT id, facts->>'sessionId' AS "sessionId", facts->>'agentId' AS "agentId", facts->>'callerSource' AS "callerSource",
         facts->>'connectionId' AS "connectionId",facts->>'runId' AS "runId",facts->>'callId' AS "callId",facts->>'toolName' AS tool,
         facts->>'state' AS state,facts->>'createdAt' AS at
         FROM mcp_intents WHERE facts->'scope'=$1::jsonb ORDER BY id DESC LIMIT 100`,
        [JSON.stringify(scope)]
      )
    ).rows;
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
    const added = await this.pool.query<{ facts: McpIntent }>(
      'INSERT INTO mcp_intents (id, identity, request_digest, facts) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (identity) DO NOTHING RETURNING facts',
      [record.id, record.identity, record.requestDigest, JSON.stringify(record)]
    );
    if (added.rows[0]) return { outcome: 'created' as const, record: added.rows[0].facts };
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
  async get(identity: string) {
    const result = await this.pool.query<{ facts: McpIntent }>(
      'SELECT facts FROM mcp_intents WHERE identity=$1',
      [identity]
    );
    return result.rows[0]?.facts ?? null;
  }
  async noteRequest(id: string, requestId: string | number) {
    const result = await this.pool.query(
      "UPDATE mcp_intents SET facts=jsonb_set(facts,'{wireRequestIds}',(facts->'wireRequestIds') || $2::jsonb) WHERE id=$1 RETURNING id",
      [id, JSON.stringify([requestId])]
    );
    if (result.rowCount !== 1) throw new Error('MCP intent missing');
  }
  async claim(id: string) {
    const result = await this.pool.query(
      `UPDATE mcp_intents SET facts=facts || jsonb_build_object('state','sent','sendAttempts',1,'updatedAt',$2::text) WHERE id=$1 AND facts->>'state'='intended' AND (facts->>'sendAttempts')::integer=0 RETURNING id`,
      [id, new Date().toISOString()]
    );
    return result.rowCount === 1;
  }
  async claimRound(id: string, expectedRound: number) {
    const result = await this.pool.query(
      `UPDATE mcp_intents SET facts=facts || jsonb_build_object('state','sent','round',$2::integer+1,'sendAttempts',(facts->>'sendAttempts')::integer+1,'updatedAt',$3::text) WHERE id=$1 AND facts->>'state'='input-required' AND (facts->>'round')::integer=$2 RETURNING id`,
      [id, expectedRound, new Date().toISOString()]
    );
    return result.rowCount === 1;
  }
  async update(
    id: string,
    patch: Partial<
      Pick<McpIntent, 'state' | 'cancelRequested' | 'result' | 'failure' | 'failureDetail'>
    >
  ) {
    const result = await this.pool.query<{ facts: McpIntent }>(
      'UPDATE mcp_intents SET facts=facts || $2::jsonb WHERE id=$1 RETURNING facts',
      [id, JSON.stringify({ ...patch, updatedAt: new Date().toISOString() })]
    );
    if (!result.rows[0]) throw new Error('MCP intent missing');
    return result.rows[0].facts;
  }
}
