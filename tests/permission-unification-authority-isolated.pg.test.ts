import { bindWebTools, allowWebApplication } from './helpers/web-application-call.js';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { buildExecutionBinding, PgRunStore } from '@keeco/agent-runtime';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import {
  CapabilityPermissions,
  permissionDigest,
  createRunToolApprovalPolicy
} from '@keeco/execution-plane';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { buildApp } from '../apps/api/src/app.js';
import { permissionControl } from './helpers/permission-policy.js';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'commits approval and delegation together, preserves retries, isolates executors and rechecks resource grants after a mandatory confirmation request',
  async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw new Error('Independent test database required');
    const daily = await loadConfig('config/local.yaml');
    const endpoint = (value: string) => {
      const u = new URL(value);
      return `${u.hostname.replace('localhost', '127.0.0.1')}:${u.port || 5432}${u.pathname}`;
    };
    if (daily.database)
      expect(endpoint(loaded.database.connectionString)).not.toBe(
        endpoint(daily.database.connectionString)
      );
    const schema = `permissionauthority_${newEntityId().replaceAll('-', '')}`;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-permission-pg-'));
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: `isolated_${schema}` },
          logging: { level: 'silent' },
          secrets: { masterKey: randomBytes(32).toString('base64') }
        })
      );
      const registered = await api.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'permissions@example.test', password: 'Isolated-Permission-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const owner = (
        await pool.query(`SELECT u.id,u.tenant_id,m.account_id,s.id AS session_id FROM identity_users u
      JOIN identity_account_memberships m ON m.user_id=u.id JOIN identity_account_sessions s ON s.account_id=m.account_id WHERE u.email='permissions@example.test'`)
      ).rows[0];
      const auth = {
        kind: 'account-session' as const,
        accountId: owner.account_id,
        sessionId: owner.session_id
      };
      const definitions = [
        'permission.read',
        'catalog.consult',
        'external.codex.run',
        'organization.people.search'
      ].map((id) => ({
        id,
        capability: id,
        title: id,
        domain: id.startsWith('organization') ? '通讯录' : '文件',
        registered: true,
        sideEffect: 'none' as const,
        schema: { type: 'object' }
      }));
      const permissions = new CapabilityPermissions(pool, () => definitions);
      const principal = {
        tenantId: owner.tenant_id,
        workspaceId: 'default',
        subject: { kind: 'user' as const, id: owner.id },
        source: 'http-session' as const,
        delegatedBy: null,
        accountAuthentication: auth
      };
      const store = new PgRunStore(pool);
      const approvals = new SqlRunToolApprovalPort(postgresEngine(pool));
      const runId = newEntityId();
      const budget = { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 120000 };
      const candidate = { kind: 'skill' as const, id: newEntityId(), digest: '1'.repeat(64) };
      const consultation = { kind: candidate.kind, id: candidate.id, task: 'Check these figures.' };
      const tools = ['permission.read', 'catalog.consult'];
      await store.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId: owner.tenant_id,
        workspaceId: 'default',
        authority: 'isolated-authority',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: 'policy-only',
        tools,
        budget,
        binding: buildExecutionBinding({
          principal,
          agent: null,
          model: null,
          tools: tools.map((capability) => ({
            capability,
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          })),
          skills: [],
          catalogCandidates: [candidate],
          budget,
          targetRequirements: {
            networkPolicy: null,
            deploymentTarget: null,
            sandboxProvider: null
          },
          compilerVersion: '1'
        }),
        principal,
        history: null,
        now: new Date(),
        approvalMode: 'on_demand'
      });
      await pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [runId]);
      const run = (await store.getRun(runId))!;
      const pending = async (callId: string) => {
        await approvals.recordPendingApproval({
          runId,
          runtimeSessionId: `session:${runId}`,
          callId,
          toolName: 'catalog.consult',
          argumentsDigest: 'a'.repeat(64),
          argumentsJson: JSON.stringify(consultation),
          reason: 'delegation-required',
          writerFence: 'isolated',
          expiresAt: new Date(Date.now() + 90000)
        });
        return (await permissions.offer(run, 'catalog.consult', consultation))!;
      };
      const taskOffer = await pending('scoped-consult');
      const approveTask = (offerDigest = permissionDigest(taskOffer)) =>
        permissions.approveTask(run, 'scoped-consult', 'a'.repeat(64), principal, offerDigest);
      expect(taskOffer.canAllowTask).toBe(true);
      expect(await permissions.allows(auth, taskOffer, run, consultation)).toBe(false);
      await expect(approveTask('bad offer')).rejects.toThrow('permission_offer_changed');
      await pool.query(`CREATE FUNCTION reject_permission_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated event failure'; END $$;
      CREATE TRIGGER reject_permission_event BEFORE INSERT ON capability_permission_decisions FOR EACH ROW EXECUTE FUNCTION reject_permission_event();`);
      await expect(approveTask()).rejects.toThrow('isolated event failure');
      expect((await approvals.listApprovals(runId))[0]?.status).toBe('pending');
      expect(
        (await pool.query('SELECT id FROM capability_task_delegations WHERE run_id=$1', [runId]))
          .rows
      ).toEqual([]);
      await pool.query('DROP TRIGGER reject_permission_event ON capability_permission_decisions');
      const saved = await approveTask();
      expect(await approveTask()).toEqual(saved);
      expect(await permissions.allows(auth, taskOffer, run, consultation)).toBe(true);
      expect(
        await permissions.allows(auth, taskOffer, run, { ...consultation, task: 'Other data' })
      ).toBe(false);
      const otherRun = { ...run, id: newEntityId() };
      expect(await permissions.allows(auth, taskOffer, otherRun, consultation)).toBe(false);
      await permissions.revokeTaskDelegation(auth, saved.id, 'scoped-consult');
      expect(
        await permissions.allows(auth, taskOffer, run, consultation, undefined, 'scoped-consult')
      ).toBe(false);
      await pending('refused-call');
      await permissions.reject(run, 'refused-call', 'a'.repeat(64), principal);
      expect(
        (await approvals.listApprovals(runId)).find((r) => r.callId === 'refused-call')?.status
      ).toBe('rejected');
      expect(await permissions.offer(run, 'catalog.consult', consultation)).toBeNull();
      expect(await permissions.offer(run, 'permission.read', {})).not.toBeNull();
      const tenant = newEntityId(),
        member = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,status,kind) VALUES($1,'Isolated company','active','organization')",
        [tenant]
      );
      await pool.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
      VALUES($1,$2,'member@example.test','Isolated member','active','[]','',now(),now())`,
        [member, tenant]
      );
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [member, owner.account_id, tenant]
      );
      await pool.query(
        `INSERT INTO enterprise_resource_grants(id,tenant_id,kind,resource_id,scope,subject_id,granted_by_account_id)
          VALUES ($1,$2,'Plugin','directory','tenant',$2,$3)`,
        [newEntityId(), tenant, owner.account_id]
      );
      run.input.approvalMode = 'full_access';
      const policy = createRunToolApprovalPolicy(
        { getRun: async () => run },
        { waiver: async () => null },
        permissions,
        permissionControl
      );
      const args = {
        runId,
        tenantId: run.tenantId,
        capabilityId: 'organization.people.search',
        toolName: 'organization.people.search',
        mandatoryReason: 'Confirm directory access',
        arguments: {},
        sideEffect: 'none' as const,
        signal: new AbortController().signal
      };
      // An enterprise grant does not admit an unbound call. Exercise the real
      // preparation fence before the host requests the mandatory confirmation.
      const cookieHeader = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0]! : String(cookieHeader)).split(
        ';'
      )[0]!;
      await allowWebApplication(pool, api.app, cookie, owner.account_id, 'directory', [
        'directory.read'
      ]);
      expect(await policy(args)).toMatchObject({
        kind: 'deny',
        reason: expect.stringContaining('application_call_declaration_required')
      });
      await bindWebTools(pool, run, ['organization.people.search']);
      const runtimeSessionId = newEntityId(),
        writerFence = newEntityId();
      await pool.query("UPDATE agent_runs SET execution_kind='harness' WHERE id=$1", [run.id]);
      await pool.query(
        `INSERT INTO agent_session_mappings
        (run_id,runtime_session_id,tenant_id,conversation_id,publication_id,generation_id,writer_fence,lease_expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '1 minute')`,
        [
          run.id,
          runtimeSessionId,
          run.tenantId,
          newEntityId(),
          newEntityId(),
          newEntityId(),
          writerFence
        ]
      );
      const prepared = {
        ...args,
        preparation: {
          kind: 'native-tool-preparation' as const,
          runId: run.id,
          callId: 'tool:people',
          runtimeSessionId,
          writerFence,
          generation: run.leaseGeneration,
          bindingDigest: run.binding!.closureDigest
        }
      };
      expect(await policy(prepared)).toMatchObject({
        kind: 'ask',
        approvalReason: 'mandatory-confirmation'
      });
      const enterprise = (await permissions.offer(run, 'organization.people.search', {}))!;
      expect(enterprise.canRemember).toBe(false);
      await pool.query(
        'UPDATE enterprise_resource_grants SET revoked_at=now(), revoked_by_account_id=$2 WHERE tenant_id=$1',
        [tenant, owner.account_id]
      );
      expect(await policy(prepared)).toMatchObject({ kind: 'deny' });
    } finally {
      await api?.app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  90000
);
