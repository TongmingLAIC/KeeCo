import { expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { pgProjectFiles, pgProjects } from '@keeco/session';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { bindResourceRun } from './helpers/bound-resource-run.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { killResourceWriter } from './helpers/probe-resource-process.js';

it('withdraws the enterprise membership from a bound Run across restart while the same account keeps its personal resources', async () => {
  const w = await cloudCredentialWorld({ executionAuthority: 'isolated-membership-recovery' });
  try {
    const email = 'membership-recovery@example.test';
    const signup = await w.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'Isolated-membership-2026' }
    });
    expect(signup.statusCode, signup.body).toBe(201);
    const headers = { cookie: w.cookieOf(signup), host: 'localhost', origin: 'http://localhost' };
    const installed = await w.app.inject({
      url: '/api/v1/standard-plugins/installations',
      headers
    });
    expect(installed.statusCode, installed.body).toBe(200);
    const post = async (url: string, payload: object) =>
      w.app.inject({ method: 'POST', url, headers, payload });
    const accountId = signup.json().accountId as string;
    const personal = (
      await w.pool.query(
        'SELECT u.id AS "userId",u.tenant_id AS "tenantId",s.id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id JOIN identity_account_sessions s ON s.account_id=a.id WHERE a.id=$1',
        [accountId]
      )
    ).rows[0]!;
    const account = { kind: 'account-session' as const, accountId, sessionId: String(personal.id) };
    const member = { tenantId: newEntityId(), userId: newEntityId() };
    await w.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Recovery organization','organization','active')",
      [member.tenantId]
    );
    await w.pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'member@example.test','Member','active','[]','!',now(),now())",
      [member.userId, member.tenantId]
    );
    await w.pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [member.userId, accountId, member.tenantId]
    );
    // Enterprise tool use requires the tenant's explicit policy as well as the call approval.
    await w.pool.query(
      `INSERT INTO capability_enterprise_policies
         (tenant_id,capability,allow_use,allow_delegation,allow_persistent,require_confirmation,updated_by)
       VALUES($1,'workspace.files.write',true,true,false,true,$2),($1,'memory.write',true,true,false,true,$2)`,
      [member.tenantId, member.userId]
    );
    const projects = pgProjects(w.pool);
    const orgProject = await projects.create(member, {
      name: 'Organization project',
      description: '',
      commandKey: 'org'
    });
    const ownProject = await projects.create(personal, {
      name: 'Personal project',
      description: '',
      commandKey: 'own'
    });
    const org = await bindResourceRun(w, member, account, orgProject.id, [
      'workspace.files.write',
      'memory.write'
    ]);
    const own = await bindResourceRun(w, personal, account, ownProject.id, [
      'workspace.files.write',
      'memory.write'
    ]);
    const write = (resource: typeof org, expectedVersion: number, content: string) =>
      resource.dispatch(
        'workspace.files.write',
        { path: 'report.txt', expectedVersion, content },
        true
      );
    const commit = (call: Awaited<ReturnType<typeof write>>) =>
      killResourceWriter({ config: w.config, call, point: 'after-commit' });
    const file = async (projectId: string) =>
      (
        await w.pool.query(
          "SELECT version,convert_from(content,'utf8') AS content FROM project_files WHERE project_id=$1 AND path='report.txt'",
          [projectId]
        )
      ).rows;
    const original = await write(org, 0, 'Original');
    await commit(original);
    expect(await file(orgProject.id)).toEqual([{ version: 1, content: 'Original' }]);
    const projectMemory = {
      scope: 'project',
      scopeId: orgProject.id,
      text: 'Original project memory'
    };
    await commit(await org.dispatch('memory.write', projectMemory, true));
    const readProjectMemory = () =>
      w.app.inject({
        method: 'GET',
        url: '/api/v1/memory/document',
        query: { kind: 'project', id: orgProject.id },
        headers
      });
    const readable = await readProjectMemory();
    expect(readable.statusCode, readable.body).toBe(200);
    expect(readable.body).toContain(projectMemory.text);
    const interrupted = await write(org, 1, 'Withdrawn');
    await killResourceWriter({
      config: w.config,
      call: interrupted,
      point: 'before-commit',
      expiringLeaseMs: 1500
    });
    expect(await file(orgProject.id)).toEqual([{ version: 1, content: 'Original' }]);
    const ledger = new PgRunLedgerPort(w.pool);
    // Hold the project row until we can observe both database waiters. The file
    // writer must hold the membership while the exit request waits behind it.
    const locker = await w.pool.connect();
    const files = pgProjectFiles(w.pool);
    let leaving: ReturnType<typeof post>;
    let writing: ReturnType<typeof files.write> | undefined;
    try {
      await locker.query('BEGIN');
      const locked = await locker.query(
        'SELECT pg_backend_pid() AS pid FROM projects WHERE id=$1 FOR UPDATE',
        [orgProject.id]
      );
      const blockedBy = async (pid: number) =>
        (
          await w.pool.query(
            'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
            [pid]
          )
        ).rows;
      writing = files.write(member, orgProject.id, {
        path: 'before-exit.txt',
        expectedVersion: 0,
        content: 'Submitted before departure'
      });
      await expect.poll(async () => (await blockedBy(locked.rows[0].pid)).length).toBe(1);
      const writer = (await blockedBy(locked.rows[0].pid))[0].pid;
      leaving = post('/api/v1/account/contexts/leave', { contextId: member.userId });
      await expect.poll(async () => (await blockedBy(writer)).length).toBeGreaterThan(0);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      if (writing) await writing;
    }
    const leave = await leaving;
    expect(leave.statusCode, leave.body).toBe(200);
    expect(leave.json()).toMatchObject({ state: 'left' });
    const recheck = async () => {
      expect(await w.runStore!.revalidateSessionRun(org.runId, org.sessionId)).toMatchObject({
        ok: false,
        reason: 'enterprise_membership_revoked'
      });
      expect((await w.runStore!.revalidateSessionRun(own.runId, own.sessionId)).ok).toBe(true);
      const hidden = await readProjectMemory();
      expect(hidden.statusCode, hidden.body).toBe(403);
      expect(hidden.body).not.toContain(projectMemory.text);
      const denied = await post('/api/v1/memory/document', {
        scope: { kind: 'project', id: orgProject.id },
        expectedRevision: readable.json().revision,
        commandId: newEntityId(),
        memory: { text: 'Attempt after exit' },
        enabled: true,
        private: false
      });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(
        (
          await w.pool.query(
            "SELECT body,revision FROM memory_records WHERE scope_kind='project' AND scope_id=$1",
            [orgProject.id]
          )
        ).rows
      ).toEqual([{ body: projectMemory.text, revision: readable.json().revision }]);
      await expect(
        pgProjectFiles(w.pool).write(member, orgProject.id, {
          path: 'report.txt',
          expectedVersion: 1,
          content: 'After departure'
        })
      ).rejects.toMatchObject({ code: 'project_denied' });
    };
    await recheck();
    const expiration = await w.pool.query(
      'SELECT GREATEST(0,EXTRACT(EPOCH FROM lease_expires_at-clock_timestamp())*1000)::int AS ms FROM agent_session_mappings WHERE run_id=$1',
      [org.runId]
    );
    await delay(expiration.rows[0]!.ms + 10);
    const claim = await ledger.claimQueuedRun(org.ownership);
    expect(claim).toMatchObject({
      claimed: true,
      executionSeal: { generation: org.run.leaseGeneration + 1 }
    });
    const successor = (await ledger.resolveRunForSession(org.runtimeSessionId))!;
    expect(successor.writerFence).not.toBe(org.ownership.writerFence);
    const [pending] = await ledger.loadCorrelations(org.runId, [interrupted.native.callId]);
    const begin = {
      ownership: successor,
      kind: 'tool' as const,
      callId: pending!.callId,
      attemptId: pending!.attemptId,
      providerOrTool: pending!.providerOrTool,
      intent: pending!.intent!
    };
    expect(await ledger.beginDispatch({ ...begin, reviewedResourceInputIds: [] })).toMatchObject({
      state: 'refused',
      reason: 'enterprise_membership_revoked'
    });
    expect(
      await ledger.beginDispatch({
        ...begin,
        callId: 'tool:' + newEntityId(),
        attemptId: newEntityId()
      })
    ).toMatchObject({ state: 'refused', reason: 'enterprise_membership_revoked' });
    expect(
      (await ledger.loadCorrelations(org.runId, [pending!.callId]))[0]?.receipt
    ).toBeUndefined();
    expect(await file(orgProject.id)).toEqual([{ version: 1, content: 'Original' }]);
    await w.restart();
    await recheck();
    await commit(await write(own, 0, 'Still personal'));
    expect(await file(ownProject.id)).toEqual([{ version: 1, content: 'Still personal' }]);
    const memory = await own.dispatch(
      'memory.write',
      { scope: 'personal', text: 'Personal memory after departure' },
      true
    );
    await commit(memory);
    expect(
      (
        await w.pool.query(
          "SELECT body FROM memory_records WHERE scope_kind='personal' AND scope_id=$1",
          [accountId]
        )
      ).rows
    ).toEqual([{ body: 'Personal memory after departure' }]);
    expect(await file(orgProject.id)).toEqual([{ version: 1, content: 'Original' }]);
    expect(
      (await ledger.loadCorrelations(org.runId, [interrupted.native.callId]))[0]?.receipt
    ).toBeUndefined();
    expect(
      (await ledger.loadCorrelations(own.runId, [memory.native.callId]))[0]?.receipt?.outcome
    ).toBe('succeeded');
  } finally {
    await w.close();
  }
}, 150000);

it('keeps removed team Runs revoked after the same member rejoins, including Runs admitted before membership stamps', async () => {
  const w = await cloudCredentialWorld({ executionAuthority: 'isolated-team-rejoin' });
  try {
    const signup = async (email: string) => {
      const result = await w.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'Isolated-membership-2026' }
      });
      expect(result.statusCode, result.body).toBe(201);
      return { accountId: String(result.json().accountId), cookie: w.cookieOf(result) };
    };
    const owner = await signup('team-owner@example.test');
    const guest = await signup('team-member@example.test');
    const post = async (cookie: string, url: string, status: number, payload?: object) => {
      const result = await w.app.inject({
        method: 'POST',
        url,
        headers: { cookie, host: 'localhost', origin: 'http://localhost' },
        ...(payload === undefined ? {} : { payload })
      });
      expect(result.statusCode, result.body).toBe(status);
      return result.json();
    };
    const team = await post(owner.cookie, '/api/v1/team-spaces', 201, { name: 'Recovery team' });
    const join = async () => {
      const invite = await post(
        owner.cookie,
        `/api/v1/team-spaces/${team.id}/invitations`,
        201,
        {}
      );
      return post(guest.cookie, '/api/v1/team-spaces/invitations/accept', 200, {
        token: invite.token
      });
    };
    const member = { tenantId: String(team.id), userId: String((await join()).contextId) };
    const session = (
      await w.pool.query('SELECT id FROM identity_account_sessions WHERE account_id=$1', [
        guest.accountId
      ])
    ).rows[0];
    const proof = {
      kind: 'account-session' as const,
      accountId: guest.accountId,
      sessionId: String(session.id)
    };
    const project = await pgProjects(w.pool).create(member, {
      name: 'Team project',
      description: '',
      commandKey: 'team'
    });
    const bind = () => bindResourceRun(w, member, proof, project.id, ['workspace.files.write']);
    const sealed = await bind();
    const historical = await bind();
    await w.pool.query("UPDATE agent_runs SET input=input-'enterpriseMembership' WHERE id=$1", [
      historical.runId
    ]);
    const check = (run: typeof sealed) =>
      w.runStore!.revalidateSessionRun(run.runId, run.sessionId);
    expect(await check(historical)).toEqual({ ok: true });
    await post(owner.cookie, `/api/v1/team-spaces/${team.id}/members/${member.userId}/remove`, 200);
    const refused = { ok: false, reason: 'enterprise_membership_revoked' };
    expect(await check(sealed)).toMatchObject(refused);
    expect(await check(historical)).toMatchObject(refused);
    expect((await join()).contextId).toBe(member.userId);
    const fresh = await bind();
    expect(fresh.run.input.enterpriseMembership?.accountId).toBe(guest.accountId);
    expect(fresh.run.input.enterpriseMembership?.linkedAt).not.toBe(
      sealed.run.input.enterpriseMembership?.linkedAt
    );
    // An internal submit that already passed preflight must still check its
    // source before binding a new child to the rejoined member.
    const childOf = async (parent: typeof fresh) => {
      const id = newEntityId();
      const binding = parent.run.binding!;
      return w.runtime.context.executionBinding.withBindingCommitGuard(
        binding,
        () =>
          w.runStore!.submitRun({
            runId: id,
            taskId: newEntityId(),
            tenantId: member.tenantId,
            workspaceId: 'default',
            authority: 'test',
            idempotencyKey: id,
            idempotencyDigest: id,
            prompt: 'Delegate project work',
            tools: parent.run.input.tools,
            principal: binding.principal,
            history: null,
            executionKind: 'harness',
            binding,
            budget: binding.budget,
            now: new Date(),
            sessionContext: parent.run.input.sessionContext!,
            sessionAdmission: {
              sessionId: parent.sessionId,
              inputId: parent.accepted.inputId,
              role: 'child',
              parentRunId: parent.runId,
              stopEpoch: 0
            }
          }),
        { newAdmission: true }
      );
    };
    await expect(childOf(sealed)).rejects.toMatchObject({ reason: 'session_input_unavailable' });
    expect((await childOf(fresh)).outcome).toBe('created');
    await w.restart();
    expect(await check(sealed)).toMatchObject(refused);
    expect(await check(historical)).toMatchObject(refused);
    expect(await check(fresh)).toEqual({ ok: true });
  } finally {
    await w.close();
  }
}, 90000);
