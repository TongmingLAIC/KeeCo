import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import {
  buildExecutionBinding,
  type ExecutionPrincipal,
  type BoundTool
} from '@keeco/agent-runtime';
import {
  composeExecutionWorker,
  webTodoRuntime,
  type NativeAgentTools
} from '@keeco/execution-plane';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { postgresEngine } from '@keeco/storage';

it('binds an account Todo to the installed Web host and consumes the original native approvals on an independent Worker', async () => {
  const w = await cloudCredentialWorld();
  let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
  try {
    const post = (url: string, payload: object, cookie = '') =>
      w.app.inject({
        method: 'POST',
        url,
        payload,
        headers: { cookie, host: 'localhost', origin: 'http://localhost' }
      });
    const signup = await post('/api/v1/auth/register', {
      email: 'agent@todos.example.test',
      password: 'Isolated-Account-Todo-2026'
    });
    expect(signup.statusCode, signup.body).toBe(201);
    const cookie = w.cookieOf(signup);
    const identity = (
      await w.pool.query<{ id: string; owner_user_id: string; tenant_id: string; session: string }>(
        `SELECT a.id,a.owner_user_id,u.tenant_id,s.id AS session FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id
     JOIN identity_account_sessions s ON s.account_id=a.id JOIN identity_account_credentials c ON c.account_id=a.id WHERE c.email=$1`,
        ['agent@todos.example.test']
      )
    ).rows[0]!;
    const principal: ExecutionPrincipal = {
      source: 'http-session',
      delegatedBy: null,
      subject: { kind: 'user', id: identity.owner_user_id },
      tenantId: identity.tenant_id,
      workspaceId: 'default',
      accountAuthentication: {
        kind: 'account-session',
        accountId: identity.id,
        sessionId: identity.session
      }
    };
    const components = (
      await webTodoRuntime(w.pool, w.runtime.harness.capabilityCatalog.list, () =>
        w.runtime.context.get('personalTodos')
      )
    ).components;
    const create: BoundTool = {
      capability: 'todos.create',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: ['todos.create']
    };
    const read: BoundTool = { ...create, capability: 'todos.read', operations: ['todos.read'] };
    expect(await components.resolve(principal, create)).toBeNull();
    // Ordinary authenticated startup prepares the built-in; the user never installs it.
    const visible = () =>
      w.app.inject({ method: 'GET', url: '/api/v1/personal-todos', headers: { cookie } });
    const firstViews = await Promise.all(Array.from({ length: 4 }, visible));
    for (const firstView of firstViews) expect(firstView.statusCode, firstView.body).toBe(200);
    await expect
      .poll(async () => (await components.resolve(principal, create))?.componentId)
      .toBe('host');
    const pin = (await components.resolve(principal, create))!;
    expect(await components.resolve(principal, read)).toEqual(pin);
    const bound = [create, read].map((tool) => ({ ...tool, component: pin }));
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      tools: bound,
      skills: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 600000 },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const store = w.runStore;
    if (!store) throw new Error('Missing API RunStore');
    const input = {
      runId: newEntityId(),
      taskId: newEntityId(),
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      authority: 'test',
      idempotencyKey: newEntityId(),
      idempotencyDigest: 'isolated-account-todos',
      prompt: 'Test native ledger authorization',
      tools: bound.map((t) => t.capability),
      executionKind: 'harness' as const,
      approvalMode: 'always_ask' as const,
      principal,
      history: null,
      now: new Date(),
      budget: binding.budget,
      binding
    };
    const authority = w.runtime.context.executionBinding;
    await expect(
      authority.withBindingCommitGuard(
        binding,
        async () => {
          await store.submitRun(input);
          expect(await store.getRun(input.runId)).not.toBeNull();
          throw Error('late denial');
        },
        { newAdmission: true }
      )
    ).rejects.toThrow('late denial');
    expect(await store.getRun(input.runId)).toBeNull();
    await authority.withBindingCommitGuard(binding, () => store.submitRun(input), {
      newAdmission: true
    });
    await w.pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [input.runId]);
    const run = (await store.getRun(input.runId))!;
    let workerTarget: NativeAgentTools | undefined;
    worker = await composeExecutionWorker({
      context: new Context(),
      config: { ...w.config, artifacts: null },
      capabilityCatalog: w.runtime.harness.capabilityCatalog.list,
      mountCapability: async (scope, registration) => {
        const fiber = scope.plugin(registration.plugin, registration.config);
        await fiber;
        if (registration.name === '@keeco/execution-plane/native-tools')
          workerTarget = scope.nativeAgentTools.target;
        return fiber;
      }
    });
    if (!workerTarget) throw Error('Independent worker has no native tool owner');
    const resources = workerTarget;
    const runtimeSessionId = newEntityId(),
      writerFence = newEntityId();
    await w.pool.query(
      `INSERT INTO agent_session_mappings(tenant_id,conversation_id,run_id,runtime_session_id,publication_id,generation_id,writer_fence,lease_expires_at,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '3 minutes',now(),now())`,
      [
        principal.tenantId,
        newEntityId(),
        run.id,
        runtimeSessionId,
        newEntityId(),
        newEntityId(),
        writerFence
      ]
    );
    const approvals = new SqlRunToolApprovalPort(postgresEngine(w.pool));
    const dispatch = async (capability: string, args: Record<string, unknown>) => {
      const callId = newEntityId(),
        ref: NativeToolDispatchReference = {
          kind: 'native-tool',
          runId: run.id,
          callId: 'tool:' + callId,
          attemptId: newEntityId(),
          runtimeSessionId,
          writerFence,
          bindingDigest: binding.closureDigest,
          generation: run.leaseGeneration
        };
      const def = w.runtime.harness.capabilityCatalog
        .list(capability)
        .find((v) => v.id === capability)!;
      const intent = {
        executionPin: binding.tools.find((t) => t.capability === capability),
        arguments: args,
        sideEffect: def.sideEffect,
        schemaDigest:
          'sha256:' + createHash('sha256').update(JSON.stringify(def.schema)).digest('hex')
      };
      await w.pool.query(
        `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,writer_fence) values($1,$2,$3,'tool',$4,'in-flight',$5,$6)`,
        [run.id, ref.callId, ref.attemptId, capability, intent, writerFence]
      );
      return {
        invoke: (target = resources, actual = args) =>
          target.invokeTool(capability, actual, run, undefined, { callId, native: ref }),
        approve: async () => {
          const digest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
          await approvals.recordPendingApproval({
            runId: run.id,
            runtimeSessionId,
            callId,
            toolName: capability,
            argumentsDigest: digest,
            argumentsJson: JSON.stringify(args),
            reason: 'test requested approval',
            writerFence,
            expiresAt: new Date(Date.now() + 60000)
          });
          expect(
            (
              await approvals.decideApproval({
                runId: run.id,
                callId,
                requestDigest: digest,
                decision: 'approved',
                decidedBy: principal.subject.id,
                now: new Date()
              })
            ).outcome
          ).toBe('decided');
        }
      };
    };
    const first = await dispatch('todos.create', { title: 'Approved worker todo' });
    await expect(first.invoke()).rejects.toThrow();
    await first.approve();
    await expect(first.invoke(resources, { title: 'Changed after approval' })).rejects.toThrow();
    const retries = await Promise.all(Array.from({ length: 5 }, () => first.invoke()));
    for (const retry of retries)
      expect(retry).toMatchObject({ todo: { title: 'Approved worker todo' } });
    expect((await visible()).json().todos).toHaveLength(1);
    const list = await dispatch('todos.read', {});
    await expect(list.invoke()).rejects.toThrow();
    await list.approve();
    // A second native owner on the API consumes the same sealed call and domain.
    expect(await list.invoke(w.runtime.context.nativeAgentTools.target)).toMatchObject({
      todos: [{ title: 'Approved worker todo' }]
    });
    const second = await dispatch('todos.create', { title: 'Must not commit' });
    await second.approve();
    const installationPath = '/api/v1/standard-plugins/installations/' + pin.installationId;
    const currentInstallation = await w.app.inject({
      url: installationPath,
      headers: { cookie, host: 'localhost', origin: 'http://localhost' }
    });
    expect(currentInstallation.statusCode, currentInstallation.body).toBe(200);
    const stopped = await post(
      installationPath + '/disable',
      { expectedControlVersion: currentInstallation.json().installation.controlVersion },
      cookie
    );
    expect(stopped.statusCode, stopped.body).toBe(200);
    // The independent worker must reject a previously approved, sealed dispatch.
    await expect(second.invoke()).rejects.toThrow();
    await expect(list.invoke()).rejects.toThrow();
    expect((await visible()).statusCode).toBe(503);
    expect(
      (
        await post(
          '/api/v1/personal-todos',
          { title: 'Stopped host', commandKey: 'after-stop' },
          cookie
        )
      ).statusCode
    ).toBe(503);
    expect((await w.pool.query('SELECT title FROM personal_todos ORDER BY title')).rows).toEqual([
      { title: 'Approved worker todo' }
    ]);
    await w.restart();
    expect((await visible()).statusCode).toBe(503);
    const restarted = (
      await webTodoRuntime(w.pool, w.runtime.harness.capabilityCatalog.list, () =>
        w.runtime.context.get('personalTodos')
      )
    ).components;
    expect(await restarted.resolve(principal, create)).toBeNull();
    const saved = await w.pool.query(
      'SELECT desired_state,observed_state,control_version FROM plugin_installations WHERE id=$1',
      [pin.installationId]
    );
    expect(saved.rows[0]).toMatchObject({
      desired_state: 'disabled',
      observed_state: 'installed_disabled'
    });
    expect(Number(saved.rows[0].control_version)).toBeGreaterThan(pin.controlVersion);
  } finally {
    await worker?.close();
    await w.close();
  }
}, 120000);
