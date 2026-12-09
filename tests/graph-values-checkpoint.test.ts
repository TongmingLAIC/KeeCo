import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { InMemoryRunStore, PgRunStore, type RunStore } from '@keeco/agent-runtime';
import {
  GRAPH_VALUE_CODEC_VERSION,
  encodeGraphValue,
  evaluateGraphExpression,
  parseGraphValue,
  type GraphValue
} from '@keeco/agent-runtime/graph';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function contract(store: RunStore, restart: () => Promise<RunStore>) {
  const now = new Date();
  await store.submitRun({
    runId: 'graph-values',
    taskId: 'graph-values-task',
    tenantId: 'personal',
    workspaceId: 'personal',
    authority: 'test',
    idempotencyKey: 'checkpoint',
    idempotencyDigest: 'test',
    prompt: '',
    tools: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 1000 },
    binding: null,
    principal: null,
    history: null,
    now
  });
  const source =
    '{"response":{"amount":9007199254740993,"exponent":1e400,"fraction":0.123456789012345678901}}';
  const outputs = parseGraphValue(source);
  await store.saveCheckpoint({
    id: 'graph-value-checkpoint',
    runId: 'graph-values',
    generation: 1,
    state: { codecVersion: GRAPH_VALUE_CODEC_VERSION, outputs },
    reason: 'value-roundtrip-only',
    now
  });
  const recovered = await (await restart()).getCheckpoint('graph-value-checkpoint');
  const state = recovered!.state as { codecVersion: string; outputs: GraphValue };
  expect(state.codecVersion).toBe(GRAPH_VALUE_CODEC_VERSION);
  expect(encodeGraphValue(state.outputs)).toBe(source);
  const comparison = evaluateGraphExpression(
    {
      kind: 'compare',
      compare: {
        operator: 'gt',
        left: { kind: 'ref', ref: { reference: 'node.response.amount' } },
        right: {
          kind: 'literal',
          literal: { value: { kind: 'number', number: '9007199254740992' } }
        }
      }
    },
    { outputs: new Map([['node', state.outputs]]) }
  );
  expect(encodeGraphValue(comparison)).toBe('true');
}

describe('graph values in existing Run checkpoints', () => {
  it('retains exact values in the memory adapter', async () => {
    const store = new InMemoryRunStore();
    await contract(store, async () => store);
  });
  it.skipIf(!existsSync('.local/test-database.yaml'))(
    'retains exact values through PostgreSQL jsonb and a fresh connection',
    async () => {
      const loaded = await loadConfig('.local/test-database.yaml');
      if (!loaded.database) throw new Error('Integration database required');
      const schema = `graph_values_${randomBytes(8).toString('hex')}`;
      const database = { ...loaded.database, schema };
      const pool = createPool(database, () => {});
      cleanup.push(async () => {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      });
      await migrateTestSchema(pool, schema);
      await contract(new PgRunStore(pool), async () => {
        const fresh = createPool(database, () => {});
        cleanup.push(() => fresh.end());
        return new PgRunStore(fresh);
      });
    }
  );
});
