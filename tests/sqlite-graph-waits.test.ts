import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { AgentRunService, SqliteRunStore } from '@keeco/agent-runtime';
import {
  GraphWaitInteractions,
  NativeGraphExecutionPort,
  sqliteWorkflowInteractionStore
} from '@keeco/execution-plane';
import { parseGraphValue, type GraphExecutionPort } from '@keeco/agent-runtime/graph';
import {
  baseNode,
  compile,
  definition,
  edge,
  end,
  start
} from './helpers/graph-driver-fixtures.js';
import { newEntityId } from '@keeco/ids';

it.each(['success', 'timeout', 'cancel'])(
  'persists graph timer identity across SQLite restart and settles %s once',
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-graph-timer-'));
    let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
    let now = new Date('2026-10-01T00:00:00Z');
    const plan = compile(
      definition(
        [
          start(),
          {
            ...baseNode('wait'),
            kind: 'Wait',
            config: {
              wait: {
                ...(outcome === 'timeout' ? {} : { durationSeconds: 5 }),
                timeoutSeconds: outcome === 'timeout' ? 2 : 30
              }
            }
          },
          end(),
          { ...end(), id: 'timeout-end' }
        ],
        [edge('start', 'wait'), edge('wait', 'end'), edge('wait', 'timeout-end', 'timeout')]
      )
    );
    const open = async () => {
      const store = await SqliteRunStore.open(db);
      const waits = new GraphWaitInteractions(sqliteWorkflowInteractionStore(db), () => now);
      const driver = new NativeGraphExecutionPort({ agentPins: null, interactions: waits });
      const graph: GraphExecutionPort = {
        load: async () => ({ plan, input: parseGraphValue('"input"') }),
        prepare: (request, run) => driver.prepare(request, run),
        decode: (request, call) => driver.decode(request, call),
        poll: (...a) => waits.poll(...a)
      };
      const runs = new AgentRunService({
        store,
        graph,
        targets: [],
        scope,
        authority: 'isolated-timer',
        now: () => now
      });
      return { store, runs };
    };
    try {
      let host = await open();
      const accepted = await host.runs.submit({
        idempotencyKey: 'timer',
        prompt: '"input"',
        budget: { runDeadlineMs: 120000 }
      });
      expect(accepted.outcome).toBe('created');
      if (accepted.outcome !== 'created') throw new Error('submission failed');
      const runId = accepted.run.id;
      const [initial] = (await db.query('SELECT * FROM workflow_runtime_waits')).rows;
      expect(initial?.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(initial?.status).toBe('pending');
      await db.close();
      db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
      host = await open();
      if (outcome === 'cancel') await host.runs.cancel(runId);
      now = new Date(now.getTime() + 6000);
      await host.runs.recover();
      await host.runs.recover();
      expect((await host.store.getRun(runId))?.status).toBe(
        outcome === 'cancel' ? 'canceled' : 'succeeded'
      );
      expect(await host.store.listCalls(runId)).toEqual([]);
      const rows = (await db.query('SELECT * FROM workflow_runtime_waits')).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(initial?.id);
      expect(rows[0]?.deadline).toBe(initial?.deadline);
      if (outcome !== 'cancel')
        expect(rows[0]?.status).toBe(outcome === 'timeout' ? 'timed_out' : 'signalled');
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
