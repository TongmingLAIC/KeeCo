import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  PgRunStore,
  legacyWorkingCall,
  projectTaskWorkingState,
  initialDriverState,
  workingInputAdoption,
  workingRunIdentity
} from '@keeco/agent-runtime';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'reads current legacy generation and native dispatch facts without transferring large tool bodies',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const schema = `working_state_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = new PgRunStore(pool);
      for (const kind of ['legacy', 'harness', 'future']) {
        await pool.query(
          `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
        status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind)
        VALUES ($1,'tenant','workspace','test',$1,$1,'running',$2,'{}','{}',2,'null','null',now(),now(),$1)`,
          [kind, { prompt: 'current task', tools: [] }]
        );
      }
      const largeBody = 'PRIVATE_BODY'.repeat(10_000);
      const driver = {
        ...initialDriverState(largeBody),
        pendingTools: [{ id: 'pending', name: 'write', arguments: largeBody }],
        finalOutput: largeBody,
        adoptedSteers: [{ inputId: 'correction', text: 'only page two' }]
      };
      await pool.query(
        `UPDATE agent_runs SET driver_state=$1, input=input || $2::jsonb WHERE id='legacy'`,
        [
          driver,
          {
            history: { transcript: largeBody },
            sessionContext: {
              sessionId: 'session',
              sourceInputSeq: 1,
              policyRevision: 2,
              digest: 'sealed',
              sections: [{ text: largeBody }]
            }
          }
        ]
      );
      for (const [id, kind, status, generation, tool, result] of [
        ['old', 'tool', 'succeeded', 1, 'write', { body: largeBody }],
        ['model', 'model', 'succeeded', 2, 'model.generate', { body: largeBody }],
        ['pending', 'tool', 'intended', 2, 'write', null],
        ['running', 'tool', 'dispatched', 2, 'write', null],
        ['unknown', 'tool', 'unknown', 2, 'write', null],
        ['failed', 'tool', 'failed', 2, 'write', { body: largeBody }],
        ['done', 'tool', 'succeeded', 2, 'write', { body: largeBody }],
        [
          'plan',
          'tool',
          'succeeded',
          2,
          'agent.plan',
          { steps: [{ text: 'model declared done', status: 'completed' }], body: largeBody }
        ]
      ] as const) {
        await pool.query(
          `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,input,
        idempotency_key,generation,side_effect,result,created_at,updated_at)
        VALUES ($1,'legacy','task',$2,$3,$4,'1',$5,$1,$6,'none',$7,$8,$8)`,
          [id, kind, status, tool, { arguments: largeBody }, generation, result, new Date(0)]
        );
      }
      const legacy = (await store.getWorkingSnapshot('legacy'))!;
      const fullRun = (await store.getRun('legacy'))!;
      expect(legacy.run).toEqual(workingRunIdentity(fullRun));
      expect(await store.getWorkingIdentity('legacy')).toEqual(legacy.run);
      expect(legacy.inputAdoption).toEqual(workingInputAdoption(driver));
      expect(await store.getWorkingQuery('legacy')).toEqual({
        run: legacy.run,
        prompt: legacy.prompt,
        inputAdoption: legacy.inputAdoption
      });
      expect(JSON.stringify(legacy)).not.toContain('PRIVATE_BODY');
      expect(JSON.stringify(fullRun)).toContain('PRIVATE_BODY');
      expect(Buffer.byteLength(JSON.stringify(legacy))).toBeLessThan(
        Buffer.byteLength(JSON.stringify(fullRun)) / 10
      );
      expect(legacy.calls.map((call) => call.callId).sort()).toEqual([
        'done',
        'failed',
        'old',
        'pending',
        'plan',
        'running',
        'unknown'
      ]);
      expect(JSON.stringify(legacy.calls)).not.toContain('PRIVATE_BODY');
      const expected = (await store.listCalls('legacy'))
        .filter((call) => call.kind === 'tool')
        .map(legacyWorkingCall);
      expect(projectTaskWorkingState(legacy)).toEqual(
        projectTaskWorkingState({ ...legacy, calls: expected })
      );
      expect(await store.getWorkingSnapshot('future')).toBeNull();
      expect(await store.getWorkingSnapshot('missing')).toBeNull();

      for (const [id, kind, dispatch, outcome, tool] of [
        ['live', 'tool', 'in-flight', null, 'write'],
        ['uncertain', 'tool', 'external-unknown', null, 'write'],
        ['refused', 'tool', 'refused', null, 'write'],
        ['no-receipt', 'tool', 'completed', null, 'write'],
        ['failed', 'tool', 'completed', 'failed', 'write'],
        ['canceled', 'tool', 'completed', 'cancelled', 'write'],
        ['done', 'tool', 'completed', 'succeeded', 'write'],
        ['plan', 'tool', 'completed', 'succeeded', 'agent.plan'],
        ['model', 'model', 'completed', 'succeeded', 'model.generate']
      ] as const) {
        await pool.query(
          `INSERT INTO agent_call_correlations (run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,
        intent_recorded_at,receipt_recorded_at,receipt) VALUES ('harness',$1,'attempt',$2,$3,$4,$5,$6,$7)`,
          [
            id,
            tool,
            dispatch,
            kind,
            new Date(0),
            outcome ? new Date(1) : null,
            outcome
              ? {
                  outcome,
                  result: {
                    value: {
                      steps: [{ text: 'native plan', status: 'in_progress' }],
                      body: largeBody
                    }
                  }
                }
              : null
          ]
        );
      }
      const native = (await store.getWorkingSnapshot('harness'))!;
      expect(native.inputAdoption).toEqual({
        coverage: 'native-recorded',
        adopted: [],
        pending: [],
        processingReceipts: []
      });
      await pool.query(`INSERT INTO agent_run_inputs (run_id,input_id,role,content,input_seq)
        VALUES ('harness','correction','user','只修改第二页 {{literal}}',1),
          ('harness','internal','tool','PRIVATE_NON_USER_INPUT',2),
          ('legacy','other-run','user','PRIVATE_OTHER_RUN_INPUT',1)`);
      const withInputs = (await store.getWorkingSnapshot('harness'))!;
      expect(withInputs.inputAdoption.pending).toEqual([
        { inputId: 'correction', text: '只修改第二页 {{literal}}' }
      ]);
      expect(JSON.stringify(withInputs)).not.toContain('PRIVATE_');
      expect((await store.getWorkingQuery('harness'))?.inputAdoption).toEqual(
        withInputs.inputAdoption
      );
      expect(JSON.stringify(native.calls)).not.toContain('PRIVATE_BODY');
      const state = projectTaskWorkingState(native);
      expect(state.coverage).toBe('native-run');
      expect(state.unresolvedCalls.map((call) => [call.callId, call.status])).toEqual([
        ['live', 'running'],
        ['no-receipt', 'unknown'],
        ['uncertain', 'unknown']
      ]);
      expect(state.receiptCounts).toEqual({
        succeeded: 2,
        failed: 1,
        canceled: 1,
        refused: 1,
        omittedFromRecent: 0
      });
      expect(state.reportedPlan?.steps).toEqual([
        { text: 'native plan', reportedStatus: 'in_progress' }
      ]);
      // A new generation discards the abandoned branch's receipts from this derived view.
      await pool.query("UPDATE agent_runs SET lease_generation=3 WHERE id='legacy'");
      const rewound = projectTaskWorkingState((await store.getWorkingSnapshot('legacy'))!);
      expect(rewound.reportedPlan).toBeNull();
      expect(rewound.recentReceipts).toEqual([]);
      expect(rewound.unresolvedCalls.map((call) => call.callId)).toEqual([
        'pending',
        'running',
        'unknown'
      ]);
      expect(rewound.priorGenerationReceipts.map((call) => call.callId)).toEqual([
        'done',
        'failed',
        'old'
      ]);
      expect(await store.listCalls('legacy')).toHaveLength(8); // Original ledger remains intact.
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);
