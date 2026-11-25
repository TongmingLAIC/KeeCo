import { describe, expect, it } from 'vitest';
import { sessionExecutionOptionsSchema } from '@keeco/contracts';
import { permissionControl } from './helpers/permission-policy.js';

const levels = ['always_ask', 'on_demand', 'on_risk', 'full_access'] as const;
type Effect = 'none' | 'idempotent' | 'external-unknown';

/** Whether each level asks for an authorized call with this effect, in `levels` order. */
const asks = async (sideEffect: Effect): Promise<boolean[]> => {
  const verdicts = await Promise.all(
    levels.map((mode) =>
      permissionControl.decide({
        mode,
        revision: 0,
        sideEffect,
        risk: sideEffect === 'none' ? 'read' : 'modify',
        authorization: { kind: 'granted' }
      })
    )
  );
  return verdicts.map(({ decision }) => decision.kind !== 'allow');
};

describe('four approval levels', () => {
  it('accepts risk-only approval at session admission', () => {
    expect(sessionExecutionOptionsSchema.parse({ approvalMode: 'on_risk' })).toEqual({
      approvalMode: 'on_risk'
    });
  });
  it.each([
    ['files.read', 'none', [true, false, false, false]],
    ['files.write', 'idempotent', [true, true, true, false]],
    ['files.create', 'idempotent', [true, true, true, false]],
    ['files.delete', 'idempotent', [true, true, true, false]],
    ['credentials.set', 'idempotent', [true, true, true, false]],
    ['permissions.update', 'idempotent', [true, true, true, false]],
    ['external.records.update', 'idempotent', [true, true, true, false]],
    ['mail.send', 'idempotent', [true, true, true, false]],
    ['shell.run', 'external-unknown', [true, true, true, false]],
    ['plugin.unknown', 'idempotent', [true, true, true, false]],
    ['files.write', 'external-unknown', [true, true, true, false]]
  ] as const)('applies all levels to %s (%s)', async (_capability, sideEffect, expected) => {
    // The policy sees the effect the host reports; the capability's name plays no part.
    expect(await asks(sideEffect)).toEqual(expected);
  });
  it('judges an unknown or destructive operation by its effect, with no reviewer to lower it', async () => {
    expect((await asks('idempotent'))[2]).toBe(true);
  });
  it('never waives explicit authorization or mandatory confirmation', async () => {
    for (const mode of levels) {
      for (const standing of [
        { authorization: { kind: 'missing' as const, reason: '尚未授权给当前智能体。' } },
        { mandatoryReason: '此操作必须由你逐次确认。' }
      ]) {
        const { decision } = await permissionControl.decide({
          mode,
          revision: 0,
          sideEffect: 'none',
          risk: 'read',
          authorization: { kind: 'granted' },
          ...standing
        });
        expect(decision.kind).toBe('ask');
      }
    }
  });
});

// Exercise the registered provider path too: saved access is not permission
// to skip risk confirmation, and model arguments cannot change the registration.
it.each([
  ['update', true, false, 'ask'],
  ['delete', true, false, 'ask'],
  ['send', true, false, 'ask'],
  ['update', false, false, 'deny'],
  ['update', true, true, 'ask']
] as const)(
  'keeps provider authorization and operation confirmation separate (%s, %s, %s)',
  async (operation, authorized, mandatory, kind) => {
    const { createRunToolApprovalPolicyCore } =
      await import('../packages/execution-plane/src/harness/approval-core.js');
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: {
        approvalMode: 'on_risk',
        principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } }
      }
    } as unknown as import('@keeco/agent-runtime').RunRecord;
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => run },
      { waiver: async () => 'resource-authorized' },
      {
        definition: () => ({ id: 'plugin.provider', operation, sideEffect: 'idempotent' }) as never,
        offer: async () =>
          ({
            providerEnabled: true,
            requiresConfirmation: mandatory,
            scope: { kind: 'resources' }
          }) as never,
        allows: async () => authorized
      },
      undefined,
      permissionControl
    );
    expect(
      await policy({
        runId: run.id,
        tenantId: run.tenantId,
        toolName: 'plugin.provider',
        capabilityId: 'plugin.provider',
        arguments: { operation: 'update' },
        sideEffect: 'idempotent',
        signal: new AbortController().signal
      })
    ).toMatchObject({ kind });
  }
);

it.each([
  ['always_ask', 'none', 'ask'],
  ['always_ask', 'idempotent', 'ask'],
  ['on_demand', 'none', 'allow'],
  ['on_demand', 'idempotent', 'ask'],
  ['on_risk', 'none', 'allow'],
  ['on_risk', 'idempotent', 'ask'],
  ['full_access', 'none', 'allow'],
  ['full_access', 'idempotent', 'allow']
] as const)(
  'enforces %s on an installed provider with effect %s',
  async (mode, sideEffect, kind) => {
    const { createRunToolApprovalPolicyCore } =
      await import('../packages/execution-plane/src/harness/approval-core.js');
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: {
        approvalMode: mode,
        principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } }
      }
    } as unknown as import('@keeco/agent-runtime').RunRecord;
    const store = { getRun: async () => run };
    const input = {
      runId: run.id,
      tenantId: run.tenantId,
      capabilityId: 'provider.action',
      toolName: 'provider.action',
      arguments: {},
      sideEffect,
      signal: new AbortController().signal
    };
    const policy = createRunToolApprovalPolicyCore(
      store,
      { waiver: async () => null },
      {
        definition: () => ({ id: 'provider.action', sideEffect }) as never,
        offer: async () => ({ providerEnabled: true, scope: { kind: 'resources' } }) as never,
        allows: async () => true
      },
      undefined,
      permissionControl
    );
    expect(await policy(input)).toMatchObject({
      kind,
      ...(kind === 'ask' ? { approvalReason: 'operation-confirmation' } : {})
    });
    if (sideEffect === 'idempotent' && mode === 'on_demand')
      expect(await policy({ ...input, sideEffect: 'none' })).toMatchObject({ kind: 'ask' });
    const missing = createRunToolApprovalPolicyCore(
      store,
      {
        waiver: async () => 'authorization-required'
      },
      undefined,
      undefined,
      permissionControl
    );
    expect(await missing(input)).toMatchObject({
      kind: 'ask',
      requiresAuthorization: true,
      approvalReason: 'delegation-required'
    });
  }
);
