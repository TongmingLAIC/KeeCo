import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { CapabilityPermissions, permissionDigest } from '@keeco/execution-plane';
import { OfficeTaskPermissionEvidence } from '../packages/execution-plane/dist/office-task-permission.js';
import { buildApp } from '../apps/api/src/app.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const test = existsSync('.local/test-database.yaml') ? it : it.skip;
test.each(['pptx', 'docx', 'xlsx', 'markdown', 'text', 'code'] as const)(
  '%s scope approval is atomic, idempotent and revocable on migrated PostgreSQL',
  async (format) => {
    const loaded = await loadConfig('.local/test-database.yaml');
    if (!loaded.database) throw Error('isolated_test_database_required');
    const schema = `ppt_scope_${randomBytes(8).toString('hex')}`;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-ppt-scope-pg-'));
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    let host: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrate(pool, resolve('migrations'), schema);
      host = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: schema },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        })
      );
      const registered = await host.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'ppt-scope@example.test', password: 'Isolated-ppt-scope-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookies = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
      const owner = (
        await pool.query(
          `SELECT u.id,u.tenant_id,m.account_id,s.id AS session_id FROM identity_users u
      JOIN identity_account_memberships m ON m.user_id=u.id JOIN identity_account_sessions s ON s.account_id=m.account_id WHERE u.email=$1`,
          ['ppt-scope@example.test']
        )
      ).rows[0];
      const auth = {
        kind: 'account-session' as const,
        accountId: owner.account_id,
        sessionId: owner.session_id
      };
      const catalog = (
        await host.app.inject({
          url: '/api/v1/account/permission-activity',
          headers: { cookie }
        })
      ).json().capabilities;
      const permissions = new CapabilityPermissions(pool, () => catalog);
      const runs = new PgRunStore(pool),
        runId = newEntityId(),
        sessionId = newEntityId(),
        callId = 'create-native';
      await runs.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId: owner.tenant_id,
        workspaceId: 'default',
        authority: 'isolated-permission-ledger',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: 'Synthetic permission ledger only',
        tools: [],
        budget: { maxCalls: 30, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
        binding: null,
        principal: {
          tenantId: owner.tenant_id,
          workspaceId: 'default',
          subject: { kind: 'user', id: owner.id },
          source: 'http-session',
          delegatedBy: null,
          accountAuthentication: auth
        },
        history: null,
        now: new Date()
      });
      await pool.query(
        `UPDATE agent_runs SET status='running',input=jsonb_set(input,'{sessionContext}',$2::jsonb),approval_policy=$3 WHERE id=$1`,
        [
          runId,
          JSON.stringify({ sessionId, sourceInputSeq: 1, answeringInputSeq: 1 }),
          JSON.stringify({
            mode: 'on_demand',
            revision: 1,
            updatedAt: new Date().toISOString(),
            updatedBy: owner.id
          })
        ]
      );
      const run = (await runs.getRun(runId))!;
      const args = { arguments: { format, title: 'Isolated PPT' } };
      const approvals = new SqlRunToolApprovalPort(postgresEngine(pool));
      await approvals.recordPendingApproval({
        runId,
        runtimeSessionId: sessionId,
        callId,
        toolName: 'office.create',
        argumentsDigest: 'a'.repeat(64),
        argumentsJson: JSON.stringify(args),
        reason: 'delegation-required',
        writerFence: 'isolated',
        expiresAt: new Date(Date.now() + 60000)
      });
      const offer = (await permissions.offer(run, 'office.create', args))!;
      expect(offer.taskScope).toBeDefined();
      await expect(
        permissions.approveTask(run, callId, 'a'.repeat(64), run.input.principal!, 'b'.repeat(64))
      ).rejects.toThrow();
      expect((await pool.query('SELECT * FROM capability_task_delegations')).rows).toHaveLength(0);
      expect((await approvals.listApprovals(runId))[0]!.status).toBe('pending');
      const decisions = await Promise.all(
        [1, 2, 3].map(() =>
          permissions.approveTask(
            run,
            callId,
            'a'.repeat(64),
            run.input.principal!,
            permissionDigest(offer)
          )
        )
      );
      const saved = decisions[0]!;
      expect(decisions.every((decision) => decision.id === saved.id)).toBe(true);
      expect(
        await permissions.approveTask(
          run,
          callId,
          'a'.repeat(64),
          run.input.principal!,
          permissionDigest(offer)
        )
      ).toEqual(saved);
      expect((await pool.query('SELECT * FROM capability_task_delegations')).rows).toHaveLength(1);
      expect((await approvals.listApprovals(runId))[0]!.status).toBe('approved');
      const evidence = new OfficeTaskPermissionEvidence(
        (sql, params) => pool.query(sql, params),
        runs
      );
      const grant = (await evidence.grants(runId, offer.executorKey))[0]!;
      expect(
        grant.scope.officeTask?.actions[
          format === 'pptx' ? 'office.generatepage' : 'office.transact'
        ]
      ).toBeDefined();
      const doc = newEntityId();
      await pool.query(
        `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_digest,format) VALUES($1,$2,$3,1,$4,$5,$6)`,
        [owner.tenant_id, owner.id, doc, Buffer.from('synthetic'), 'c'.repeat(64), format]
      );
      await pool.query(
        `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent,receipt) VALUES($1,$2,$3,'office.create','tool','completed',$4,$5)`,
        [
          runId,
          `tool:${callId}`,
          newEntityId(),
          { executionPin: { capability: 'office.create' } },
          {
            outcome: 'succeeded',
            result: { value: { documentId: doc, version: 1, digest: 'c'.repeat(64), format } }
          }
        ]
      );
      expect(await evidence.documentCovered(grant, [run], doc)).toBe(true);
      // A second document in the same run must not overwrite the first decision.
      const secondCall = 'create-second';
      await approvals.recordPendingApproval({
        runId,
        runtimeSessionId: sessionId,
        callId: secondCall,
        toolName: 'office.create',
        argumentsDigest: 'b'.repeat(64),
        argumentsJson: JSON.stringify(args),
        reason: 'delegation-required',
        writerFence: 'isolated',
        expiresAt: new Date(Date.now() + 60000)
      });
      const secondOffer = (await permissions.offer(run, 'office.create', args))!;
      const second = await permissions.approveTask(
        run,
        secondCall,
        'b'.repeat(64),
        run.input.principal!,
        permissionDigest(secondOffer)
      );
      expect(second.id).not.toBe(saved.id);
      const independent = await evidence.grants(runId, offer.executorKey);
      expect(independent).toHaveLength(2);
      expect(independent.find((g) => g.id === saved.id)?.callId).toBe(callId);
      expect(
        await evidence.documentCovered(
          independent.find((g) => g.id === saved.id)!,
          [run],
          doc
        )
      ).toBe(true);
      expect(
        await evidence.documentCovered(
          independent.find((g) => g.id === second.id)!,
          [run],
          doc
        )
      ).toBe(false);

      const context = (await permissions.identity(auth)).contexts;
      await evidence.revoke(saved.id, context);
      await permissions.approveTask(
        run,
        callId,
        'a'.repeat(64),
        run.input.principal!,
        permissionDigest(offer)
      );
      expect(
        (await evidence.grants(runId, offer.executorKey)).find((g) => g.id === saved.id)!.scope
          .officeTask!.revokedAt
      ).toBeTruthy();
      expect((await approvals.listApprovals(runId))[0]!.status).toBe('approved'); // audit remains
      await expect(permissions.assertCall(run, 'office.create', args, callId)).rejects.toThrow(
        'capability_permission_denied'
      );
    } finally {
      await host?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  120000
);
