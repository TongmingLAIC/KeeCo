import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { openMigratedTestPool, migrateTestSchema } from './helpers/bounded-test-database.js';
import {
  applyCurrentSessionColumns,
  dropCurrentSessionColumns
} from './helpers/legacy-session-schema.js';

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe.skipIf(!existsSync(databaseConfig))(
  'retired companion authorization in PostgreSQL',
  () => {
    it('retires pending inputs and revokes legacy execution bindings at upgrade', async () => {
      const loaded = await loadConfig(databaseConfig);
      if (!loaded.database) throw new Error('Independent TEST database required');
      const pool = await openMigratedTestPool(loaded.database, cleanups, '0431');
      // The current session store selects columns 0431 predates.
      await applyCurrentSessionColumns(pool);
      const sessions = pgSessionStore(pool);
      const runs = new PgRunStore(pool);
      const tenantId = newEntityId();
      const workspaceId = newEntityId();
      const ownerId = newEntityId();
      const sessionId = newEntityId();
      const now = new Date('2026-11-29T08:00:00.000Z');
      const session = await sessions.createSession({
        sessionId,
        tenantId,
        workspaceId,
        ownerType: 'human',
        ownerId,
        title: 'reserved',
        now
      });
      const goalId = newEntityId();
      const ordinaryGoalId = newEntityId();
      const authorization = { companionPolicy: { accountId: ownerId, revision: 1 } };
      await pool.query(
        `INSERT INTO session_goals (id,session_id,tenant_id,objective,status,next_wake,"authorization")
         VALUES ($1,$3,$4,'keep goal','active',now(),$5),
                ($2,$3,$4,'ordinary goal','active',now(),'{}')`,
        [goalId, ordinaryGoalId, sessionId, tenantId, authorization]
      );
      const ceilings = [
        { companionPolicy: { accountId: ownerId, revision: 1 } },
        null,
        { companionPolicy: null },
        { companionPolicy: 'retired' },
        { companionPolicy: [] },
        { trigger: 'companion-greeting' },
        { trigger: 'meeting-research' },
        { trigger: 'companion-greeting' }
      ];
      for (const [index, ceiling] of ceilings.entries()) {
        await pool.query(
          `INSERT INTO session_inputs
            (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'advance','{"text":"keep"}','queued')`,
          [
            newEntityId(),
            sessionId,
            tenantId,
            index + 1,
            index === 5 || index === 6 ? 'service' : 'human',
            index === 5 || index === 6 ? sessionId : ownerId,
            JSON.stringify(ceiling)
          ]
        );
      }
      const insertRun = async (
        id: string,
        sourceInputSeq: number,
        answeringInputSeq: number | null
      ) => {
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,session_stop_epoch,run_role)
           VALUES ($1,$2,$3,'test',$1,$1,$7,$4,'{}','{}',1,'null','null',now(),now(),$5,$6,'root')`,
          [
            id,
            tenantId,
            workspaceId,
            {
              principal: {
                tenantId,
                workspaceId,
                subject: { kind: 'user', id: ownerId },
                source: 'http-session'
              },
              sessionContext: { sessionId, sourceInputSeq, answeringInputSeq }
            },
            sessionId,
            session.stopEpoch,
            id === 'stamped' ? 'pending' : 'succeeded'
          ]
        );
      };
      await insertRun('stamped', 1, null);
      await insertRun('answer-plain', 1, 2);
      await insertRun('answer-stamped', 2, 1);
      await insertRun('null-policy', 3, null);
      await insertRun('string-policy', 4, null);
      await insertRun('array-policy', 5, null);
      await insertRun('missing-input', 99, null);
      await insertRun('greeting', 6, null);
      await insertRun('meeting', 7, null);
      await insertRun('human-trigger', 8, null);
      await pool.query(
        `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role)
         VALUES ('no-context',$1,$2,'test','no-context','no-context','succeeded','{}','{}','{}',1,'null','null',now(),now(),$3,'root')`,
        [tenantId, workspaceId, sessionId]
      );

      const delegationId = newEntityId();
      const delegatedRunId = newEntityId();
      await pool.query(
        `INSERT INTO session_delegations
          (id,tenant_id,session_id,parent_run_id,kind,task_prompt,result_schema,context,depth,state,
           created_by_type,created_by_id,authority_ceiling)
         VALUES ($1,$2,$3,'answer-plain','task','keep task','{}','{}',1,'pending','human',$4,$5)`,
        [delegationId, tenantId, sessionId, ownerId, { companionPolicy: { accountId: ownerId } }]
      );
      await pool.query(
        `INSERT INTO session_delegation_resources(tenant_id,session_id,resource_key,delegation_id)
         VALUES ($1,$2,'test-resource',$3)`,
        [tenantId, sessionId, delegationId]
      );
      await pool.query(
        `INSERT INTO agent_runs
          (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,
           usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,
           session_stop_epoch,parent_run_id,run_role)
         VALUES ($1,$2,$3,'test',$4,$1,'pending','{}','{}','{}',1,'null','null',now(),now(),$5,$6,
                 'answer-plain','child')`,
        [
          delegatedRunId,
          tenantId,
          workspaceId,
          'delegation:' + delegationId,
          sessionId,
          session.stopEpoch
        ]
      );

      const schema = (await pool.query<{ schema: string }>('SELECT current_schema() AS schema'))
        .rows[0]!.schema;
      await dropCurrentSessionColumns(pool);
      await migrateTestSchema(pool, schema);
      const goals = await pool.query(
        `SELECT id,objective,status,next_wake,"authorization" FROM session_goals
         WHERE id IN ($1,$2)`,
        [goalId, ordinaryGoalId]
      );
      expect(goals.rows).toEqual(
        expect.arrayContaining([
          { id: goalId, objective: 'keep goal', status: 'stopped', next_wake: null, authorization },
          {
            id: ordinaryGoalId,
            objective: 'ordinary goal',
            status: 'active',
            next_wake: expect.any(Date),
            authorization: {}
          }
        ])
      );
      expect(
        (
          await pool.query(
            `SELECT d.state, d.task_prompt, r.released_at IS NOT NULL AS released
           FROM session_delegations d JOIN session_delegation_resources r ON r.delegation_id=d.id
           WHERE d.id=$1`,
            [delegationId]
          )
        ).rows[0]
      ).toEqual({ state: 'canceled', task_prompt: 'keep task', released: true });
      expect(
        (
          await pool.query('SELECT session_stop_epoch FROM agent_runs WHERE id=$1', [
            delegatedRunId
          ])
        ).rows[0]?.session_stop_epoch
      ).toBeNull();

      const inputs = (
        await pool.query(
          'SELECT status, blocked_reason, authority_ceiling, content FROM session_inputs ORDER BY input_seq'
        )
      ).rows;
      const blockedReasons = new Map([
        [0, 'companion_policy_retired'],
        [5, 'companion_greeting_retired']
      ]);
      expect(inputs).toEqual(
        ceilings.map((ceiling, index) => ({
          status: blockedReasons.has(index) ? 'rejected' : 'queued',
          blocked_reason: blockedReasons.get(index) ?? null,
          authority_ceiling: ceiling,
          content: { text: 'keep' }
        }))
      );

      await expect(
        sessions.bindRun(
          { tenantId },
          { sessionId, runId: 'stamped', runRole: 'root', stopEpoch: session.stopEpoch },
          now
        )
      ).resolves.toMatchObject({ outcome: 'bound' });
      for (const revoked of ['stamped', 'answer-stamped', 'greeting']) {
        await expect(runs.revalidateSessionRun(revoked)).resolves.toMatchObject({
          ok: false,
          reason: 'session_authorization_revoked'
        });
      }
      expect(await runs.getRun('answer-stamped')).toMatchObject({ status: 'succeeded' });
      expect(await runs.getRun('greeting')).toMatchObject({ status: 'succeeded' });
      for (const allowed of [
        'answer-plain',
        'null-policy',
        'string-policy',
        'array-policy',
        'missing-input',
        'meeting',
        'human-trigger'
      ])
        await expect(runs.revalidateSessionRun(allowed)).resolves.toEqual({ ok: true });
      await expect(runs.revalidateSessionRun('no-context')).resolves.toMatchObject({
        ok: false,
        reason: 'session_authorization_missing'
      });
      await expect(runs.revalidateSessionRun('absent-run')).resolves.toMatchObject({
        ok: false,
        reason: 'run_missing'
      });
    }, 120_000);
  }
);
