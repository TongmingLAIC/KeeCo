import { describe, expect, it } from 'vitest';
import {
  localCapabilityDomainSchema,
  localCapabilityStateSchema,
  localRuntimeStageSchema,
  localRuntimeStatusSchema
} from '@keeco/contracts';
import { compositionScopeKey, unavailableSessionRunPorts } from '@keeco/plugins';

/**
 * T01 personal-local capability contracts — sources only, never executed
 * during development (write-only until A05's unified isolated verification).
 *
 * Pins the honest-projection invariants (interfaces.md §4): the status DTO is
 * strict (no silent shape drift), every non-available capability carries a
 * reason, and the A1 run ports are TRUE statements about a host without a
 * run ledger — never fake-accepted submissions.
 */

describe('contracts: local runtime status projection', () => {
  it('accepts the A1 honest projection with reasons', () => {
    const parsed = localRuntimeStatusSchema.parse({
      mode: 'personal-local',
      stage: 'data',
      capabilities: [
        { domain: 'sessions', state: 'available' },
        { domain: 'execution', state: 'unavailable', reason: 'execution_service_conflict' }
      ]
    });
    expect(parsed.mode).toBe('personal-local');
    expect(parsed.stage).toBe('data');
    expect(parsed.capabilities).toHaveLength(2);
  });

  it('rejects unknown domains, states and extra fields', () => {
    expect(localCapabilityDomainSchema.safeParse('billing').success).toBe(false);
    expect(localCapabilityStateSchema.safeParse('coming-soon').success).toBe(false);
    expect(
      localRuntimeStatusSchema.safeParse({
        mode: 'personal-local',
        stage: 'data',
        capabilities: [{ domain: 'sessions', state: 'available', surprise: true }]
      }).success
    ).toBe(false);
    expect(
      localRuntimeStatusSchema.safeParse({
        mode: 'personal-local',
        stage: 'execution',
        capabilities: []
      }).success
    ).toBe(true);
    expect(localRuntimeStageSchema.safeParse('beta').success).toBe(false);
  });
});

describe('A1 honest run ports', () => {
  it('admits nothing: ownsExecution=false, nothing live, no run exists', async () => {
    const ports = unavailableSessionRunPorts();
    expect(await ports.admission.ownsExecution('tenant', 'session')).toBe(false);
    if (!ports.admission.tryAdoptExecution) throw new Error('Expected unavailable adoption port');
    expect(await ports.admission.tryAdoptExecution('tenant', 'session')).toBe(false);
    expect(await ports.admission.liveRootExists('tenant', 'session')).toBe(false);
    expect(await ports.admission.targetRun('tenant', 'session')).toBeNull();
    expect(await ports.admission.liveRunIds('tenant', 'session', 'session')).toEqual([]);
    expect(await ports.admission.sessionHasLiveRuns('tenant', 'session')).toBe(false);
  });

  it('execution refuses instead of accepting', async () => {
    const ports = unavailableSessionRunPorts();
    await expect(
      ports.execution.preflight({
        idempotencyKey: 'preflight',
        prompt: 'Read the selected document',
        actor: {
          type: 'human',
          id: 'owner',
          authorityCeiling: { tenantId: 'tenant', workspaceId: 'workspace' }
        },
        plugins: []
      })
    ).resolves.toEqual({
      ok: false,
      reason: 'capability_unavailable:execution'
    });
    await expect(
      ports.execution.submitRun({
        idempotencyKey: 'submit',
        sessionId: 'session',
        inputId: 'input',
        prompt: 'Read the selected document',
        actor: {
          type: 'human',
          id: 'owner',
          authorityCeiling: { tenantId: 'tenant', workspaceId: 'workspace' }
        },
        kind: 'advance'
      })
    ).resolves.toEqual({
      outcome: 'refused',
      reason: 'capability_unavailable:execution'
    });
    await expect(ports.execution.cancelRun('tenant', 'run')).resolves.toBe(false);
    if (!ports.execution.runStatus) throw new Error('Expected unavailable status port');
    await expect(ports.execution.runStatus('tenant', 'run')).resolves.toBeNull();
  });

  it('shares the scope-lock key contract with SQLite run admission (A04)', () => {
    expect(compositionScopeKey('tenant|ws')).toBe('composition-scope:tenant|ws');
  });
});
