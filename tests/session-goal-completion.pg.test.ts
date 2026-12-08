import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { nativeToolEvidence } from '@keeco/agent-runtime';
import type { SessionGoalCompletionReport } from '@keeco/contracts';
import {
  PgSessionAdmission,
  SessionService,
  SessionGoalContinuation,
  pgSessionStore
} from '@keeco/session';
import type { RunFacts } from '@keeco/execution-plane';
import { reconcileSessionGoalCompletion } from '../packages/execution-plane/src/session-goal-completion.js';
import { createGoalCompletionPreflight } from '../packages/execution-plane/src/goal-completion-preflight.js';
import { goalCompletionEvidence } from '../packages/plugins/src/modules/sessions/goal-completion-evidence.js';
import { dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');

// Real PostgreSQL goal settlement and JSONB round trips; the completed tool
// facts are explicit fixtures, not a claim of model or command execution.
it.skipIf(!existsSync(configPath))(
  'settles mixed evidence purposes after PostgreSQL JSONB round trips',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing isolated test database');
    const schema = `goalpurpose_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrate(pool, resolve('migrations'), schema);
      const store = pgSessionStore(pool);
      const admission = new PgSessionAdmission(pool);
      const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
      const actor = { type: 'human' as const, id: newEntityId() };
      const runId = newEntityId();
      const service = new SessionService({
        store,
        admission,
        execution: {
          preflight: async () => ({ ok: true }),
          cancelRun: async () => true,
          submitRun: async () => {
            await pool.query(
              `INSERT INTO agent_runs
          (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,
           lease_generation,barrier,driver_state,created_at,updated_at)
          VALUES ($1,$2,$3,'test',$1,$1,'pending','{}','{}','{}',1,'null','null',now(),now())`,
              [runId, scope.tenantId, scope.workspaceId]
            );
            return { outcome: 'created' as const, runId };
          }
        }
      });
      const engine = new SessionGoalContinuation({ store, goals: store, sessions: service });
      const draft = await service.createDraft(scope.tenantId, actor);
      const source = await service.submit(scope, actor, {
        submissionToken: draft.submissionToken,
        kind: 'context',
        text: '复现并修复故障'
      });
      if (!source.ok) throw new Error(source.message);
      const sessionId = source.sessionId;
      const goal = await engine.createGoal(scope, sessionId, {
        goalId: newEntityId(),
        actor,
        objective: '复现并修复故障',
        now: new Date(),
        nextWake: new Date(),
        stopEpoch: 0,
        quota: { maxWakes: 1 }
      });
      expect((await engine.wakeDue())[0]?.outcome).toBe('woken');
      const input = (await admission.listInputs(scope, sessionId)).at(-1)!;
      await pool.query(
        'CREATE TABLE goal_evidence_fixtures (call_id text PRIMARY KEY, value jsonb NOT NULL)'
      );
      for (const [id, exitCode, sourceCurrent] of [
        ['baseline', 1, false],
        ['passing', 0, true]
      ] as const)
        await pool.query('INSERT INTO goal_evidence_fixtures VALUES ($1,$2::jsonb)', [
          id,
          JSON.stringify({
            status: 'completed',
            sourceCurrent,
            result: { exitCode, canceled: false, timedOut: false, signal: null }
          })
        ]);
      const read = async (id: string) => {
        const row = (
          await pool.query('SELECT value FROM goal_evidence_fixtures WHERE call_id=$1', [id])
        ).rows[0];
        return row
          ? nativeToolEvidence({
              callId: `tool:${id}`,
              tool: 'project.process.run',
              value: row.value
            })
          : null;
      };
      const report: SessionGoalCompletionReport = {
        objective: goal.objective,
        summary: '故障已复现，修复后检查通过。',
        criteria: [
          { requirement: '先复现故障', purpose: 'observation', callIds: ['baseline'] },
          { requirement: '修复验证通过', callIds: ['passing'] }
        ]
      };
      const evidence = await goalCompletionEvidence(report, read);
      const preflight = createGoalCompletionPreflight({ admission, goals: store });
      const running = {
        id: runId,
        tenantId: scope.tenantId,
        input: { sessionContext: { sessionId, answeringInputSeq: input.inputSeq } }
      } as import('@keeco/agent-runtime').RunRecord;
      await expect(preflight(running, { ...report, objective: '修复' })).rejects.toThrow(
        'goal_completion_objective_mismatch'
      );
      await expect(preflight(running, report)).resolves.toBeUndefined();
      await pool.query('INSERT INTO goal_evidence_fixtures VALUES ($1,$2::jsonb)', [
        'finish',
        JSON.stringify({
          status: 'completed',
          summary: report.summary,
          goalCompletion: { report, evidence }
        })
      ]);
      const rows = (
        await pool.query('SELECT call_id,value FROM goal_evidence_fixtures ORDER BY call_id')
      ).rows;
      const at = new Date().toISOString();
      const facts: RunFacts = {
        runId,
        runRole: 'root',
        executionKind: 'harness',
        status: 'succeeded',
        failure: null,
        output: report.summary,
        answeringInputSeq: input.inputSeq,
        sourceInputSeq: 1,
        nativeCalls: rows.map((row) => ({
          runId,
          attemptId: `fixture:${row.call_id}`,
          callId: `tool:${row.call_id}`,
          providerOrTool: row.call_id === 'finish' ? 'agent.finish' : 'project.process.run',
          kind: 'tool',
          dispatchState: 'completed',
          receiptRecordedAt: at,
          receipt: { outcome: 'succeeded', result: { value: row.value } }
        }))
      };
      await reconcileSessionGoalCompletion({
        store,
        goals: store,
        admission,
        scope,
        sessionId,
        run: facts,
        now: new Date()
      });
      const completed = await pgSessionStore(pool).getGoal(scope, sessionId, goal.id);
      expect(completed).toMatchObject({ status: 'complete', completion: { report, evidence } });
      await expect(preflight(running, report)).rejects.toThrow('goal_completion_context_required');
      await reconcileSessionGoalCompletion({
        store,
        goals: store,
        admission,
        scope,
        sessionId,
        run: facts,
        now: new Date()
      });
      const events = (await store.listEvents(scope, sessionId, { limit: 100 })).events;
      expect(events.filter((event) => event.type === 'goal.updated')).toHaveLength(1);
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  },
  60000
);
