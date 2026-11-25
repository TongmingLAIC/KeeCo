import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  buildExecutionBinding,
  SqliteRunStore,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy,
  permissionDigest
} from '@keeco/execution-plane';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import Fastify from 'fastify';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { registerRunRoutes } from '../apps/api/src/runs.js';
import { permissionControl } from './helpers/permission-policy.js';

it('the real local composition exposes pre-dispatch authorization in session items', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-approval-projection-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let taskApi: ReturnType<typeof Fastify> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_approval_projection'
        },
        logging: { level: 'silent' }
      }),
      { admissionRuns: true, hostKey: isolatedHostKey() }
    );
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-approval'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_approval_projection=${boot.token}`
    };
    const identity = await host.app.inject({ url: '/api/v1/me', headers });
    expect(identity.statusCode, identity.body).toBe(200);
    const me = identity.json();
    const capabilityResponse = await host.app.inject({
      url: '/api/v1/account/permission-activity',
      headers
    });
    expect(capabilityResponse.statusCode).toBe(200);
    const retiredActivity = await host.app.inject({
      url: '/api/v1/account/capability-authorizations',
      headers
    });
    expect(retiredActivity.statusCode).toBe(410);
    const allActivity = await host.app.inject({
      url: '/api/v1/account/permission-activity?scope=all',
      headers
    });
    expect(allActivity.statusCode).toBe(200);
    expect(allActivity.json().capabilities).toEqual(expect.any(Array));

    expect(capabilityResponse.json().capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'tools.load',
          configured: false,
          defaultAllowed: true,
          enabled: false
        }),
        expect.objectContaining({
          id: 'session.resource.read',
          configured: false,
          defaultAllowed: false,
          enabled: false
        })
      ])
    );

    expect(
      capabilityResponse
        .json()
        .capabilities.some((entry: { id: string }) => entry.id === 'files.read')
    ).toBe(false);
    const db = host.runtime.context.sqliteDatabase;
    const resourceCapability = capabilityResponse
      .json()
      .capabilities.find((entry: { id: string }) => entry.id === 'session.resource.read');
    const setMode = (mode: string, revision: number) =>
      host!.app.inject({
        method: 'POST',
        url: '/api/v1/account/capability-settings/mode',
        headers,
        payload: {
          capability: resourceCapability.id,
          definitionDigest: resourceCapability.definitionDigest,
          mode,
          revision
        }
      });
    for (const mode of ['allow', 'deny', 'unset']) {
      const retired = await setMode(mode, 0);
      expect(retired.statusCode, retired.body).toBe(410);
      expect(retired.json().error.code).toBe('capability_settings_retired');
    }
    expect((await db.query('SELECT id FROM account_capability_setting_events')).rows).toEqual([]);
    const { ownerId } = (await host.owners.current())!;
    await db.query(
      "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,updated_at) VALUES (?,'system:keeco','session.resource.read',0,5,'deny',?)",
      [ownerId, new Date().toISOString()]
    );
    const sessions = host.runtime.context.personalLocalSessions.store;
    const sessionId = newEntityId(),
      runId = newEntityId(),
      callId = 'approval-test-call';
    await sessions.createSession({
      sessionId,
      tenantId: me.scope.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: me.scope.userId,
      title: 'Temporary approval',
      now: new Date()
    });
    const principal: ExecutionPrincipal = {
      tenantId: me.scope.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: me.scope.userId },
      source: 'http-session',
      delegatedBy: null
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 };
    const tools = ['session.resource.read', 'office.create'];
    await host.runs!.store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: me.scope.tenantId,
      workspaceId: 'default',
      authority: 'isolated-test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'Read selected session resource',
      tools,
      budget,
      principal,
      approvalMode: 'on_risk',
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
        budget,
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: '1'
      }),
      history: null,
      now: new Date()
    });
    await db.query(
      "UPDATE agent_runs SET status='running', execution_kind='harness', run_role='root' WHERE id=?",
      [runId]
    );
    await sessions.setMainRun({ tenantId: me.scope.tenantId }, sessionId, runId);
    await new SqlRunToolApprovalPort(sqliteEngine(db)).recordPendingApproval({
      runId,
      runtimeSessionId: sessionId,
      callId,
      toolName: 'session.resource.read',
      argumentsDigest: 'a'.repeat(64),
      argumentsJson: '{"resourceId":"selected-resource","versionRef":"v1"}',
      reason: 'delegation-required',
      writerFence: 'isolated-projection',
      expiresAt: new Date(Date.now() + 60000)
    });
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, host.runs!.store),
      () => [resourceCapability]
    );
    const policy = createRunToolApprovalPolicy(
      host.runs!.store,
      createSessionApprovalPolicy({ createdInSession: async () => false }),
      permissions,
      permissionControl
    );
    const input = {
      runId,
      tenantId: me.scope.tenantId,
      capabilityId: 'session.resource.read',
      toolName: 'session.resource.read',
      arguments: { resourceId: 'selected-resource', versionRef: 'v1' },
      sideEffect: 'none' as const,
      signal: new AbortController().signal
    };
    expect(await policy(input)).toMatchObject({ kind: 'allow' });
    await db.query('UPDATE agent_runs SET approval_policy=? WHERE id=?', [
      JSON.stringify({
        mode: 'always_ask',
        revision: 3,
        updatedBy: me.scope.userId,
        updatedAt: new Date().toISOString()
      }),
      runId
    ]);
    expect(await policy(input)).toMatchObject({
      kind: 'ask',
      approvalReason: 'operation-confirmation'
    });
    const port = new SqlRunToolApprovalPort(sqliteEngine(db));
    await port.recordPendingApproval({
      runId,
      runtimeSessionId: sessionId,
      callId,
      toolName: 'session.resource.read',
      argumentsDigest: 'a'.repeat(64),
      argumentsJson: JSON.stringify(input.arguments),
      reason: 'operation-confirmation',
      policyRevision: 3,
      policySideEffect: 'none',
      writerFence: 'isolated-projection',
      expiresAt: new Date(Date.now() + 60000)
    });
    const response = await host.app.inject({ url: `/api/v1/sessions/${sessionId}/items`, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            tool: 'session.resource.read',
            approval: expect.objectContaining({
              callId,
              status: 'pending',
              requestDigest: 'a'.repeat(64),
              reason: 'operation-confirmation'
            })
          })
        })
      ])
    );
    const current = (await host.runs!.store.getRun(runId))!;
    const offer = (await permissions.offer(current, 'session.resource.read', input.arguments))!;
    expect(offer.canAllowTask).toBe(false);
    const approvalPath = `/api/v1/runs/${runId}/approvals/${callId}`;
    const taskOffer = await host.app.inject({ url: approvalPath + '/task-authorization', headers });
    expect(taskOffer.statusCode, taskOffer.body).toBe(200);
    expect(taskOffer.json()).toEqual({ offer: null, offerDigest: null });
    const retiredOffer = await host.app.inject({
      url: approvalPath + '/persistent-offer',
      headers
    });
    expect(retiredOffer.statusCode, retiredOffer.body).toBe(410);
    const rememberUrl = approvalPath + '/remember';
    const retired = await host.app.inject({
      method: 'POST',
      url: rememberUrl,
      headers,
      payload: {
        decision: 'approved',
        requestDigest: 'a'.repeat(64),
        offerDigest: permissionDigest(offer)
      }
    });
    expect(retired.statusCode, retired.body).toBe(410);
    expect((await port.listApprovals(runId)).find((row) => row.callId === callId)?.status).toBe(
      'pending'
    );
    expect((await db.query('SELECT id FROM account_capability_setting_events')).rows).toEqual([]);
    await permissions.reject(current, callId, 'a'.repeat(64), principal);
    expect((await port.listApprovals(runId)).find((row) => row.callId === callId)?.status).toBe(
      'rejected'
    );
    expect(
      await permissions.offer(current, 'session.resource.read', input.arguments)
    ).not.toBeNull();
    const child = {
      ...current,
      id: newEntityId(),
      parentRunId: runId,
      approvalPolicy: { ...current.approvalPolicy!, mode: 'full_access' as const, revision: 1 }
    };
    const childOffer = (await permissions.offer(child, 'session.resource.read', {}))!;
    expect(await permissions.allowsTaskDelegation(child, childOffer)).toBe(false);
    await db.query('UPDATE agent_runs SET approval_policy=? WHERE id=?', [
      JSON.stringify({ ...current.approvalPolicy, mode: 'full_access', revision: 4 }),
      runId
    ]);
    expect(await permissions.allowsTaskDelegation(child, childOffer)).toBe(true);
    await db.query('UPDATE agent_runs SET approval_policy=? WHERE id=?', [
      JSON.stringify({ ...current.approvalPolicy, mode: 'on_demand', revision: 5 }),
      runId
    ]);
    expect(await permissions.allowsTaskDelegation(child, childOffer)).toBe(false);
    const automation = {
      ...child,
      parentRunId: null,
      input: {
        ...child.input,
        principal: { ...child.input.principal!, source: 'automation' as const }
      }
    };
    expect(await permissions.allowsTaskDelegation(automation, childOffer)).toBe(false);
    await db.query("UPDATE agent_runs SET status='cancelled',approval_policy=? WHERE id=?", [
      JSON.stringify({ ...current.approvalPolicy, mode: 'full_access', revision: 6 }),
      runId
    ]);
    expect(await permissions.allowsTaskDelegation(child, childOffer)).toBe(false);
    // The historical snapshot gets its own database. A fresh host has no legacy account.
    expect((await db.query('SELECT id FROM identity_accounts')).rows).toEqual([]);
    const historical = await SqliteDatabase.open(join(root, 'pre-owner.sqlite'));
    try {
      const legacy = await openSqliteAccountIdentityStore(historical, {
        sessionTtlMs: 60000,
        rememberMeTtlMs: 60000
      });
      const previous = await legacy.localDefault({ ip: null, userAgent: null });
      const accountId = previous.login.principal.authentication.accountId;
      const migratedOwner = await ensureTestLocalOwner(historical);
      const historicalRuns = await SqliteRunStore.open(historical);
      await SqliteCapabilityPermissionStorage.open(historical, historicalRuns);
      await historical.query(
        `INSERT INTO legacy_account_capability_settings(account_id,capability,enabled,revision,mode,updated_at)
      VALUES(?,'session.resource.read',1,1,'allow',?)`,
        [accountId, new Date().toISOString()]
      );
      const installed = [{ key: `agent:${newEntityId()}`, name: 'Existing installation' }];
      const upgrade = await SqliteCapabilityPermissionStorage.open(
        historical,
        historicalRuns,
        async () => installed
      );
      const authority = new CapabilityPermissions(upgrade, () => [resourceCapability]);
      expect(
        (await authority.contexts(migratedOwner.userId, 'session.resource.read', installed[0]!.key))
          .mode
      ).toBe('unset');
      expect(
        (await historical.query('SELECT mode FROM legacy_account_capability_settings')).rows
      ).toEqual([{ mode: 'allow' }]);
      expect((await historical.query('SELECT * FROM account_capability_settings')).rows).toEqual(
        []
      );
    } finally {
      await historical.close();
    }
    // The same native approval transaction stores a bounded PPT bundle, never a permanent switch.
    const pptPermissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, host.runs!.store),
      () => host!.runtime.harness.capabilityCatalog.list()
    );
    await db.query("UPDATE agent_runs SET status='running',approval_policy=? WHERE id=?", [
      JSON.stringify({
        mode: 'on_demand',
        revision: 7,
        updatedBy: me.scope.userId,
        updatedAt: new Date().toISOString()
      }),
      runId
    ]);
    const pptRun = (await host.runs!.store.getRun(runId))!;
    pptRun.input.sessionContext = {
      sessionId,
      sourceInputSeq: 1,
      answeringInputSeq: 1
    } as NonNullable<typeof pptRun.input.sessionContext>;
    await db.query('UPDATE agent_runs SET input=? WHERE id=?', [
      JSON.stringify(pptRun.input),
      runId
    ]);
    const pptArgs = { arguments: { format: 'pptx', title: 'Isolated scope' } };
    const pptOffer = (await pptPermissions.offer(pptRun, 'office.create', pptArgs))!;
    expect(pptOffer.taskScope).toBeDefined();
    const approvalPort = new SqlRunToolApprovalPort(sqliteEngine(db));
    await approvalPort.recordPendingApproval({
      runId,
      runtimeSessionId: sessionId,
      callId: 'ppt-create',
      toolName: 'office.create',
      argumentsDigest: 'd'.repeat(64),
      argumentsJson: JSON.stringify(pptArgs),
      reason: 'operation-confirmation',
      writerFence: 'isolated',
      expiresAt: new Date(Date.now() + 60000)
    });
    await expect(
      pptPermissions.approveTask(
        pptRun,
        'ppt-create',
        'd'.repeat(64),
        pptRun.input.principal!,
        'e'.repeat(64)
      )
    ).rejects.toThrow();
    expect(
      (
        await db.query(
          "SELECT id FROM capability_task_delegations WHERE capability='office.create'"
        )
      ).rows
    ).toHaveLength(0);
    expect(
      (await approvalPort.listApprovals(runId)).find((a) => a.callId === 'ppt-create')!.status
    ).toBe('pending');
    const taskPath = `/api/v1/runs/${runId}/approvals/ppt-create/task-authorization`;
    // Exercise the HTTP contract with the bounded Office test authority used above.
    taskApi = Fastify();
    const unexpectedRunCommand = async () => {
      throw new Error('Unexpected run command in approval fixture');
    };
    registerRunRoutes(taskApi, {
      capabilityPermissions: pptPermissions,
      bridgedApprovals: approvalPort,
      bindInteractions: false,
      service: {
        submit: unexpectedRunCommand,
        cancel: unexpectedRunCommand,
        rewind: unexpectedRunCommand
      },
      store: host.runs!.store,
      principalOf: () => principal,
      scope: { tenantId: principal.tenantId, workspaceId: principal.workspaceId },
      monitor: host.runtime.monitor,
      kickExecution: () => {}
    });
    const taskOption = await taskApi.inject({ url: taskPath });
    expect(taskOption.statusCode, taskOption.body).toBe(200);
    expect(taskOption.json()).toMatchObject({
      offer: {
        capability: 'office.create',
        taskScope: pptOffer.taskScope
      },
      offerDigest: permissionDigest(pptOffer)
    });
    expect(taskOption.json().offer).not.toHaveProperty('canRemember');
    expect(taskOption.json().offer).not.toHaveProperty('settingsRevision');

    const approveTask = (payload: object) =>
      taskApi!.inject({ method: 'POST', url: taskPath, payload });
    const command = { requestDigest: 'd'.repeat(64), offerDigest: taskOption.json().offerDigest };
    const invalid = await approveTask({ ...command, taskOnly: true });
    expect(invalid.statusCode, invalid.body).toBe(400);
    const stale = await approveTask({ ...command, offerDigest: 'e'.repeat(64) });
    expect(stale.statusCode, stale.body).toBe(409);
    const concurrent = await Promise.all([1, 2, 3].map(() => approveTask(command)));
    for (const response of concurrent) expect(response.statusCode, response.body).toBe(200);
    const taskSaved = concurrent[0]!.json().authorization;
    expect(concurrent.every((response) => response.json().authorization.id === taskSaved.id)).toBe(
      true
    );
    expect(
      await pptPermissions.approveTask(
        pptRun,
        'ppt-create',
        'd'.repeat(64),
        pptRun.input.principal!,
        permissionDigest(pptOffer)
      )
    ).toEqual(taskSaved);
    const revocation = await host.app.inject({
      method: 'POST',
      url: `/api/v1/account/office-task-authorizations/${taskSaved.id}/revoke`,
      headers
    });
    expect(revocation.statusCode, revocation.body).toBe(200);
    await pptPermissions.approveTask(
      pptRun,
      'ppt-create',
      'd'.repeat(64),
      pptRun.input.principal!,
      permissionDigest(pptOffer)
    );
    const savedScope = JSON.parse(
      String(
        (await db.query('SELECT scope FROM capability_task_delegations WHERE id=?', [taskSaved.id]))
          .rows[0]!.scope
      )
    );
    expect(savedScope.officeTask.revokedAt).toBeTruthy();
    expect(
      (await approvalPort.listApprovals(runId)).find((a) => a.callId === 'ppt-create')!.status
    ).toBe('approved');
    await expect(
      pptPermissions.assertCall(pptRun, 'office.create', pptArgs, 'ppt-create')
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await taskApi?.close();
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
