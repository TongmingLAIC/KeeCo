import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { LocalTrustedTarget, type ExecutionPrincipal } from '@keeco/agent-runtime';
import { InMemoryModelCatalogStore, ProviderCredentialResolver } from '@keeco/model-gateway';
import { SecretsBox } from '@keeco/secrets';
import {
  callDecisionFrom,
  CapabilityPermissions,
  createPersonalLocalSubmissionResolver,
  createSessionToolApprovalPolicy,
  createRunToolApprovalPolicy,
  type CapabilityPermissionStorage
} from '@keeco/execution-plane';
import { officeUseAuthorizer } from '@keeco/plugins/documents';
import { createLocalPlatformRuntime } from '../apps/api/src/runtime.js';
import { sqliteEngine } from '@keeco/storage/driver';

it('uses current capability authorization for direct local delegation, rechecks revocation and retains other approvals', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-local-delegation-approval-'));
  let runtime: Awaited<ReturnType<typeof createLocalPlatformRuntime>> | undefined;
  const tenantId = newEntityId(),
    userId = newEntityId(),
    accountId = newEntityId();
  const scope = { tenantId, workspaceId: 'isolated-delegation' };
  const principal: ExecutionPrincipal = {
    ...scope,
    subject: { kind: 'user', id: userId },
    source: 'trusted-local',
    delegatedBy: null
  };
  const capability = 'external.codex.run';
  const invoke = vi.fn(async () => ({ state: 'completed', output: 'delegated' }));
  const target = new LocalTrustedTarget(
    {
      id: 'isolated-unused-model',
      generate: async () => {
        throw new Error('No model needed');
      }
    },
    [
      {
        id: capability,
        version: '1',
        sideEffect: 'external-unknown',
        inputSchema: {
          type: 'object',
          properties: { prompt: { type: 'string' } },
          required: ['prompt']
        },
        run: invoke
      }
    ]
  );
  // Only persistence is in memory; grant scope and live checks use the production authority.
  const settings: Awaited<ReturnType<CapabilityPermissionStorage['settings']>> = [];
  let registered = true;
  const storage: CapabilityPermissionStorage = {
    identity: async (source) => {
      if (source !== userId) throw new Error('account_authentication_required');
      return {
        accountId,
        contexts: [
          {
            id: userId,
            tenantId,
            name: 'isolated',
            kind: 'personal',
            state: 'active',
            requiresEnterpriseAuthentication: false
          }
        ]
      };
    },
    settings: async () => settings,
    resourceAccess: async () => [],
    updateSettings: async (_account, updates, enabled, verify) => {
      await verify();
      const changes = updates.map((update) => {
        const row = {
          capability: update.capability,
          enabled,
          revision: update.revision + 1,
          authorization_scope: update.scope
        };
        const index = settings.findIndex((s) => s.capability === row.capability);
        if (index < 0) settings.push(row);
        else settings[index] = row;
        return row;
      });
      return { changes };
    },
    executors: async () => [],
    list: async () => [],
    getRun: async (id) => runtime!.context.personalLocalRuns!.store.getRun(id)
  };
  const permissions = new CapabilityPermissions(storage, () => [
    {
      id: capability,
      capability,
      title: 'Codex',
      description: 'Delegate a task',
      domain: '外部智能体',
      sideEffect: 'external-unknown',
      schema: target.describeCapability(capability)!.inputSchema!,
      registered
    }
  ]);
  let policy: ReturnType<typeof createSessionToolApprovalPolicy>;
  try {
    runtime = await createLocalPlatformRuntime({
      sqliteFilename: join(directory, 'owner.sqlite'),
      monitorCapacity: 100,
      admissionRuns: true,
      harnessExecution: true,
      // The host bundle owner enables this row in the full personal host.
      patches: [{ id: 'keeco-permission-control', disabled: false }],
      runScope: async () => scope,
      modelTarget: async () => target,
      approvalPolicy: {
        decide: (input) =>
          callDecisionFrom(
            createRunToolApprovalPolicy(
              runtime!.context.personalLocalRuns!.store,
              policy,
              undefined,
              runtime!.context.get('permissionControl')
            )
          ).decide(input)
      },
      submissionResolver: async () =>
        createPersonalLocalSubmissionResolver({
          catalog: new InMemoryModelCatalogStore(),
          credentials: new ProviderCredentialResolver(new SecretsBox({ allowDevFallback: true })),
          identity: { getUser: async (id) => (id === userId ? { status: 'active' } : null) },
          targets: [target],
          scope
        })
    });
    const { store } = runtime.context.personalLocalRuns!;
    policy = createSessionToolApprovalPolicy({
      runs: store,
      officeUse: officeUseAuthorizer(sqliteEngine(runtime.context.sqliteDatabase)),
      permissions
    });
    const service = (await runtime.context.personalLocalRuns!.agent())!;
    const submit = async (mode: 'on_demand' | 'always_ask' = 'on_demand') => {
      const result = await service.submit(
        {
          idempotencyKey: newEntityId(),
          prompt: '你好',
          tools: [capability],
          approvalMode: mode,
          budget: { maxCalls: 3, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 }
        },
        { principal }
      );
      expect(result.outcome).toBe('created');
      if (result.outcome !== 'created') throw new Error('submission refused');
      const calls = await store.listCalls(result.run.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        capabilityId: capability,
        sideEffect: 'external-unknown',
        input: { toolCallId: `direct:${result.run.id}` }
      });
      return { run: result.run, call: calls[0]! };
    };
    const approve = async ({ run, call }: Awaited<ReturnType<typeof submit>>) => {
      expect(call.approval).toMatchObject({ status: 'pending', decidedBy: null });
      const decision = await store.decideApproval({
        runId: run.id,
        callId: call.id,
        requestDigest: call.approval!.requestDigest,
        decision: 'approved',
        principal,
        now: new Date()
      });
      expect(decision.outcome).toBe('decided');
    };
    let revision = (await permissions.setResourceAccess(userId, capability, true, 0)).revision;
    for (const mode of ['on_demand', 'always_ask'] as const) {
      const { run, call } = await submit(mode);
      // Capability permission does not waive approval for external side effects.
      await service.dispatchReady();
      expect(invoke).toHaveBeenCalledTimes(mode === 'on_demand' ? 0 : 1);
      await approve({ run, call });
      await service.dispatchReady();
      await expect.poll(async () => (await store.getRun(run.id))?.status).toBe('succeeded');
    }
    expect(invoke).toHaveBeenCalledTimes(2);
    const pending = await submit();
    await approve(pending);
    revision = (await permissions.setResourceAccess(userId, capability, false, revision)).revision;
    await service.dispatchReady();
    expect(invoke).toHaveBeenCalledTimes(2);
    await expect
      .poll(async () => (await store.listCalls(pending.run.id))[0]?.error)
      .toMatchObject({
        code: 'capability_grant_revoked'
      });
    const disabled = await submit();
    expect(disabled.call.approval).toMatchObject({ status: 'rejected' });
    const input = {
      runId: pending.run.id,
      tenantId,
      mode: 'on_demand' as const,
      capabilityId: capability,
      arguments: { prompt: '你好' }
    };
    await permissions.setResourceAccess(userId, capability, true, revision);
    const unavailable = await submit();
    await approve(unavailable);
    vi.spyOn(storage, 'settings').mockRejectedValueOnce(
      new Error('injected_authority_unavailable')
    );
    await service.dispatchReady();
    await expect
      .poll(async () => (await store.listCalls(unavailable.run.id))[0]?.error)
      .toMatchObject({ code: 'capability_grant_revoked' });
    expect(invoke).toHaveBeenCalledTimes(2);
    registered = false;
    expect(await policy.waiver(input)).toBe('authorization-denied');
    registered = true;
    expect(await policy.waiver({ ...input, tenantId: newEntityId() })).toBe(
      'authorization-required'
    );
    expect(await policy.waiver({ ...input, capabilityId: 'external.codex.file.write' })).toBeNull();
    expect(
      await policy.waiver({
        ...input,
        capabilityId: 'office.use',
        arguments: { operation: 'confirm' }
      })
    ).toBe('confirmation-required');
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
