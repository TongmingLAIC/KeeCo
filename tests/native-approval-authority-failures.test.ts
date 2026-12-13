import { expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each(['always_ask', 'on_demand', 'on_risk', 'full_access'] as const)(
  'refuses an unavailable authorization source before approval-mode fallback (%s)',
  async (mode) => {
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: {},
      approvalPolicy: { mode }
    } as unknown as RunRecord;
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => run },
      {
        waiver: vi.fn(async () => {
          throw new Error('authorization storage unavailable');
        })
      },
      undefined,
      undefined,
      permissionControl
    );
    const result = await policy({
      runId: run.id,
      tenantId: run.tenantId,
      capabilityId: 'workspace.files.list',
      arguments: {},
      sideEffect: 'none',
      signal: new AbortController().signal
    });
    expect(result).toMatchObject({
      kind: 'deny',
      reason: 'tool_authorization_unavailable',
      info: { name: 'CapabilityPolicyError', code: 'AUTHORIZATION_UNAVAILABLE' }
    });
  }
);

it('identifies a revoked waiver as an authorization refusal for the failure loop', async () => {
  const run = {
    id: 'run',
    tenantId: 'tenant',
    status: 'running',
    barrier: { active: false },
    input: {},
    approvalPolicy: { mode: 'full_access' }
  } as unknown as RunRecord;
  const policy = createRunToolApprovalPolicyCore(
    { getRun: async () => run },
    { waiver: async () => 'authorization-denied' },
    undefined,
    undefined,
    permissionControl
  );
  expect(
    await policy({
      runId: run.id,
      tenantId: run.tenantId,
      capabilityId: 'workspace.files.list',
      arguments: {},
      sideEffect: 'none',
      signal: new AbortController().signal
    })
  ).toMatchObject({ kind: 'deny', info: { code: 'CAPABILITY_POLICY_DENIED' } });
});

it('identifies a revoked Session before offering or declaring a tool operation', async () => {
  const run = {
    id: 'run',
    tenantId: 'tenant',
    status: 'running',
    barrier: { active: false },
    input: { sessionContext: { sessionId: 'session' } }
  } as unknown as RunRecord;
  const waiver = vi.fn();
  const policy = createRunToolApprovalPolicyCore(
    {
      getRun: async () => run,
      revalidateSessionRun: async () => ({ ok: false, reason: 'revoked', message: 'revoked' })
    },
    { waiver },
    undefined,
    undefined,
    permissionControl
  );
  expect(
    await policy({
      runId: run.id,
      tenantId: run.tenantId,
      capabilityId: 'workspace.files.list',
      arguments: {},
      sideEffect: 'none',
      signal: new AbortController().signal
    })
  ).toMatchObject({ kind: 'deny', info: { code: 'SESSION_AUTHORIZATION_REVOKED' } });
  expect(waiver).not.toHaveBeenCalled();
});
