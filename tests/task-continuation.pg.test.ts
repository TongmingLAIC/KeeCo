import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import {
  PgRunStore,
  initialDriverState,
  workingRunIdentity,
  type AgentReferenceRequest
} from '@keeco/agent-runtime';
import { readResourceIdentity } from '@keeco/identity';
import { createTaskContinuationContributor } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';

const configPath = resolve('.local/test-database.yaml');
it.skipIf(!existsSync(configPath))(
  'rebuilds personal continuation state from PG with current membership and source visibility',
  async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Missing database');
    const schema = `task_continuation_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    let app: Awaited<ReturnType<typeof buildApp>>['app'] | undefined;
    try {
      await migrateTestSchema(pool, schema);
      app = (await buildApp(configSchema.parse({ database, logging: { level: 'silent' } }))).app;
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'continuation@example.test', password: 'continuation-test-password-123' }
      });
      expect(response.statusCode, response.body).toBe(201);
      const raw = response.headers['set-cookie'];
      const headers = { cookie: (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]! };
      const profile = (await app.inject({ url: '/api/v1/account/profile', headers })).json();
      const context = (await app.inject({ url: '/api/v1/account/contexts', headers })).json()
        .contexts[0];
      const sessions = pgSessionStore(pool);
      await sessions.createSession({
        sessionId: 'session',
        tenantId: context.tenantId,
        workspaceId: 'workspace',
        ownerType: 'human',
        ownerId: context.id,
        title: 'continuation',
        now: new Date()
      });
      const principal = {
        tenantId: context.tenantId,
        workspaceId: 'workspace',
        subject: { kind: 'user' as const, id: context.id },
        source: 'automation' as const,
        delegatedBy: null
      };
      const large = 'PRIVATE_TOOL_BODY'.repeat(10000);
      for (const [id, seq, previous, kind] of [
        ['original', 1, null, 'legacy'],
        ['middle', 2, 'original', 'harness'],
        ['current', 3, 'middle', 'legacy']
      ] as const) {
        const identity = { ...principal, source: previous ? 'automation' : 'http-session' };
        const input = {
          principal: identity,
          prompt: id === 'original' ? '原始目标 {{literal}}' : '继续',
          history: { body: large },
          sessionContext: {
            sessionId: 'session',
            sourceInputSeq: 1,
            answeringInputSeq: seq,
            policyRevision: 0,
            digest: id,
            sections: [{ role: 'notice', text: large, inputId: null }],
            ...(previous ? { continuationRunId: previous } : {})
          }
        };
        const driver = {
          ...initialDriverState(large),
          adoptedSteers: [{ inputId: 'correction', text: '只修改第二页' }],
          pendingSteers: [{ inputId: 'pending', text: '未采纳补充' }]
        };
        await pool.query(
          `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
        VALUES ($1,$2,'workspace','test',$1,$1,$3,$4,$5,'{}','{}',1,'null',$6,now(),now(),$7,'session',0,$8)`,
          [
            id,
            context.tenantId,
            id === 'current' ? 'running' : 'succeeded',
            input,
            { principal: identity },
            kind === 'harness' ? 'null' : driver,
            kind,
            previous ? 'continuation' : 'root'
          ]
        );
      }
      await pool.query(
        `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
      VALUES ('effect','original','task','tool','unknown','write','1',$1,'effect',1,'none',NULL,now(),now())`,
        [{ arguments: large }]
      );
      const source = new PgRunStore(pool);
      await pool.query(`INSERT INTO agent_run_inputs
        (run_id,input_id,role,content,input_seq,session_event_seq,accepted_at,processed_event_seq,processed_at)
        VALUES ('middle','native-correction','user','保留第二页布局 {{literal}}',1,0,now(),4,now())`);
      const run = (await source.getRun('current'))!;
      expect(await source.getWorkingIdentity('current')).toEqual(workingRunIdentity(run));
      const request: AgentReferenceRequest = {
        runId: 'current',
        principal,
        scope: { tenantId: context.tenantId, workspaceId: 'workspace' },
        sessionId: 'session'
      };
      const continuation = (runs: typeof source) =>
        createTaskContinuationContributor(
          postgresEngine(pool, { detached: true }),
          (lookup) => readResourceIdentity(pool, lookup),
          runs
        );
      const contributor = continuation(source);
      const content = (await contributor.contribute(request))!;
      const state = JSON.parse(content);
      expect(state.predecessors.map((value: { runId: string }) => value.runId)).toEqual([
        'original',
        'middle'
      ]);
      expect(state.predecessors[0]).toMatchObject({
        request: { text: '原始目标 {{literal}}' },
        unresolvedCalls: [{ callId: 'effect', status: 'unknown' }],
        inputAdoption: { adopted: [{ text: '只修改第二页' }], pending: [{ text: '未采纳补充' }] }
      });
      expect(state.predecessors[1].inputAdoption).toEqual({
        coverage: 'native-recorded',
        adopted: [{ inputId: 'native-correction', text: '保留第二页布局 {{literal}}' }],
        pending: [],
        processingReceipts: [
          { inputId: 'native-correction', sessionEventSeq: 0, processedEventSeq: 4 }
        ]
      });
      expect(content).not.toContain('PRIVATE_TOOL_BODY');
      expect(await continuation(new PgRunStore(pool)).contribute(request)).toBe(content);
      await pool.query(
        "UPDATE agent_calls SET status='succeeded',result='{}',updated_at=now() WHERE id='effect'"
      );
      await expect(contributor.validate!(request, content)).rejects.toThrow(
        'task_continuation_changed'
      );
      // Current destination may remain readable while an older source loses its visibility floor.
      await pool.query(
        "UPDATE agent_runs SET input=jsonb_set(input,'{sessionContext,sourceInputSeq}','2') WHERE id='current'"
      );
      await expect(contributor.contribute(request)).rejects.toThrow(
        'task_continuation_access_denied'
      );
      await pool.query(
        "UPDATE agent_runs SET input=jsonb_set(input,'{sessionContext,sourceInputSeq}','1') WHERE id='current'"
      );
      await pool.query(
        "UPDATE session_memberships SET history_grant=false,history_from_input_seq=2 WHERE session_id='session'"
      );
      await expect(contributor.contribute(request)).rejects.toThrow(
        'task_continuation_access_denied'
      );
      await pool.query(
        "UPDATE session_memberships SET history_grant=true WHERE session_id='session'"
      );
      await sessions.addMembership({
        sessionId: 'session',
        tenantId: context.tenantId,
        principalType: 'service',
        principalId: 'other',
        role: 'viewer',
        historyGrant: false,
        now: new Date()
      });
      expect(await contributor.contribute(request)).toBeNull();
      await expect(contributor.validate!(request, content)).rejects.toThrow(
        'task_continuation_changed'
      );
      await pool.query("DELETE FROM session_memberships WHERE principal_id='other'");
      await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
        profile.accountId
      ]);
      expect(await contributor.contribute(request)).toBeNull();
    } finally {
      await app?.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
