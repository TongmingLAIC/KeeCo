import { expect, it, vi } from 'vitest';
import { definitionSchema } from '@keeco/automation/contracts';
import type { AgentLifecycleService } from '@keeco/plugins/agents';
import { newEntityId } from '@keeco/ids';
import { NativeAutomationExecution } from '../../packages/execution-plane/src/automation.js';
import { AGENT_IDS, makeAuthority, PRINCIPAL, releaseView, SCOPE } from './fixtures.js';

it('seals the verified local owner for a scheduled agent without changing its lane or grants', async () => {
  const release = releaseView();
  const fixture = makeAuthority({ release });
  const now = new Date().toISOString();
  const proof = {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: now }
  } as const;
  const resolveLocalOwnerProof = vi.fn().mockResolvedValueOnce(proof).mockResolvedValue(undefined);
  const options = {
    records: { get: vi.fn(), record: vi.fn() },
    ledger: fixture.store,
    runs: fixture.service,
    resolver: fixture.authority,
    lifecycle: {
      resolveInstalledConfig: async () => ({
        ...release,
        installation: { ...release.installation, agentId: AGENT_IDS.agentId },
        canonicalSpec: { instructions: { system: '' } }
      })
    } as unknown as AgentLifecycleService,
    workspaceId: SCOPE.workspaceId
  };
  const work = {
    run: {
      id: newEntityId(),
      tenantId: SCOPE.tenantId,
      ownerUserId: PRINCIPAL.subject.id,
      taskId: newEntityId(),
      status: 'pending' as const,
      scheduledAt: now,
      startedAt: null,
      finishedAt: null,
      agentExecutionId: null,
      reason: null,
      createdAt: now
    },
    input: definitionSchema.parse({
      agentId: AGENT_IDS.agentId,
      name: 'Scheduled agent',
      prompt: 'Prepare a summary.',
      schedule: { kind: 'once', runAt: now, timezone: 'UTC' }
    }),
    prepared: null,
    fence: 'first',
    attempts: 1
  };
  const local = new NativeAutomationExecution({ ...options, resolveLocalOwnerProof });
  const scheduled = await local.prepare(work);
  expect(resolveLocalOwnerProof).toHaveBeenCalledWith({
    tenantId: SCOPE.tenantId,
    userId: PRINCIPAL.subject.id
  });
  const principal = { ...PRINCIPAL, source: 'automation' };
  expect(scheduled).toMatchObject({
    submission: { approvalMode: 'always_ask' },
    binding: { principal: { ...principal, localOwnerAuthentication: proof }, tools: [] }
  });
  await expect(local.prepare(work)).rejects.toThrow('local_owner_required');
  const other = await new NativeAutomationExecution(options).prepare(work);
  expect(other.binding).toMatchObject({ principal, tools: [] });
  expect(other.binding).not.toHaveProperty('principal.localOwnerAuthentication');
  expect(options.records.record).not.toHaveBeenCalled();
});
