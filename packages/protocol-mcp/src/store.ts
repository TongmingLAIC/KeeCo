import type { McpOutboundCall } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { Json } from './types.js';

export type McpIntentState =
  'intended' | 'sent' | 'input-required' | 'succeeded' | 'tool-error' | 'refused' | 'unknown';
export interface McpIntent {
  readonly id: string;
  readonly identity: string;
  readonly scope: readonly string[];
  readonly connectionId: string;
  readonly toolName?: string;
  readonly sessionId?: string;
  readonly callerSource?: string;
  readonly agentId?: string;
  readonly connectionRevision: string;
  readonly runId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly requestDigest: string;
  readonly createdAt: string;
  state: McpIntentState;
  sendAttempts: number;
  wireRequestIds: (string | number)[];
  round: number;
  cancelRequested: boolean;
  result: Json | null;
  failure: string | null;
  /**
   * Field-level refusal detail (validator violations: property paths and schema
   * text, never argument values). Optional because records persisted before the
   * field existed do not carry it.
   */
  failureDetail?: string | null;
  updatedAt: string;
}
export type NewIntent = Omit<
  McpIntent,
  | 'id'
  | 'state'
  | 'wireRequestIds'
  | 'sendAttempts'
  | 'round'
  | 'cancelRequested'
  | 'result'
  | 'failure'
  | 'failureDetail'
  | 'updatedAt'
>;
export interface McpIntentStore {
  recent?(scope: readonly string[]): Promise<McpOutboundCall[]>;
  admit(
    input: NewIntent
  ): Promise<{ outcome: 'created' | 'duplicate' | 'conflict'; record: McpIntent }>;
  get(identity: string): Promise<McpIntent | null>;
  claim(id: string): Promise<boolean>;
  noteRequest(id: string, requestId: string | number): Promise<void>;
  /** Atomic round claim. No continuation can be sent twice, including across instances. */
  claimRound(id: string, expectedRound: number): Promise<boolean>;
  update(
    id: string,
    patch: Partial<
      Pick<McpIntent, 'state' | 'cancelRequested' | 'result' | 'failure' | 'failureDetail'>
    >
  ): Promise<McpIntent>;
}
export class InMemoryMcpIntentStore implements McpIntentStore {
  private readonly rows = new Map<string, McpIntent>();
  private readonly ids = new Map<string, McpIntent>();
  async admit(input: NewIntent) {
    const existing = this.rows.get(input.identity);
    if (existing)
      return {
        outcome:
          existing.requestDigest === input.requestDigest
            ? ('duplicate' as const)
            : ('conflict' as const),
        record: structuredClone(existing)
      };
    const record: McpIntent = {
      ...structuredClone(input),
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
    this.rows.set(record.identity, record);
    this.ids.set(record.id, record);
    return { outcome: 'created' as const, record: structuredClone(record) };
  }
  async get(identity: string) {
    return structuredClone(this.rows.get(identity) ?? null);
  }
  private byId(id: string): McpIntent {
    const row = this.ids.get(id);
    if (!row) throw new Error('MCP intent missing');
    return row;
  }
  async noteRequest(id: string, requestId: string | number) {
    const row = this.byId(id);
    row.wireRequestIds.push(requestId);
    row.updatedAt = new Date().toISOString();
  }
  async claim(id: string) {
    const row = this.byId(id);
    if (row.state !== 'intended' || row.sendAttempts !== 0) return false;
    row.state = 'sent';
    row.sendAttempts = 1;
    row.updatedAt = new Date().toISOString();
    return true;
  }
  async claimRound(id: string, expectedRound: number) {
    const row = this.byId(id);
    if (row.state !== 'input-required' || row.round !== expectedRound) return false;
    row.state = 'sent';
    row.round += 1;
    row.sendAttempts += 1;
    row.updatedAt = new Date().toISOString();
    return true;
  }
  async update(
    id: string,
    patch: Partial<
      Pick<McpIntent, 'state' | 'cancelRequested' | 'result' | 'failure' | 'failureDetail'>
    >
  ) {
    const row = this.byId(id);
    Object.assign(row, structuredClone(patch), { updatedAt: new Date().toISOString() });
    return structuredClone(row);
  }
}
