import { describe, expect, it } from 'vitest';
import { InMemoryAgentPlatformStore } from '../../../../../agent-platform/src/memory.js';
import { AgentAuthoringService } from '../../../../../agent-platform/src/service.js';
import { AgentPlatformError } from '../../../../../agent-platform/src/types.js';

function service() {
  return new AgentAuthoringService(new InMemoryAgentPlatformStore());
}

const TENANT = 'tenant-1';

async function create(service: AgentAuthoringService, name: string) {
  return service.createAgent({ tenantId: TENANT, name, actor: 'user-1' });
}

async function errorCode(task: () => Promise<unknown>): Promise<string> {
  try {
    await task();
  } catch (error) {
    if (error instanceof AgentPlatformError) return error.code;
    throw error;
  }
  throw new Error('expected AgentPlatformError');
}

describe('AgentAuthoringService display-name uniqueness', () => {
  it('rejects a create whose trimmed, case-folded name matches an existing agent', async () => {
    const authoring = service();
    await create(authoring, '  办公助手 ');
    expect(await errorCode(() => create(authoring, '办公助手 '))).toBe('agent_name_conflict');
    await create(authoring, '  Office Assistant ');
    expect(await errorCode(() => create(authoring, 'OFFICE ASSISTANT'))).toBe(
      'agent_name_conflict'
    );
    const second = await create(authoring, '完全不同的名字');
    expect(second.replayed).toBe(false);
  });

  it('serializes concurrent creates with the same normalized name', async () => {
    const authoring = service();
    const results = await Promise.allSettled([
      create(authoring, 'Concurrent'),
      create(authoring, ' concurrent ')
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter(
        (result) => result.status === 'rejected' && result.reason?.code === 'agent_name_conflict'
      )
    ).toHaveLength(1);
  });

  it('rename through the draft conflicts with another agent but not with itself', async () => {
    const authoring = service();
    const first = (await create(authoring, 'Alpha')).agent;
    const second = (await create(authoring, 'Beta')).agent;
    const draft = await authoring.getDraft(TENANT, second.id);
    const renamed = structuredClone(draft.spec);
    renamed.metadata = { ...renamed.metadata, name: 'alpha' };
    expect(
      await errorCode(() =>
        authoring.updateDraft({
          tenantId: TENANT,
          agentId: second.id,
          expectedVersion: draft.version,
          spec: renamed,
          actor: 'user-1'
        })
      )
    ).toBe('agent_name_conflict');
    const keepOwn = structuredClone(draft.spec);
    keepOwn.metadata = { ...keepOwn.metadata, name: 'Beta' };
    await authoring.updateDraft({
      tenantId: TENANT,
      agentId: second.id,
      expectedVersion: draft.version,
      spec: keepOwn,
      actor: 'user-1'
    });
    const moved = structuredClone(draft.spec);
    moved.metadata = { ...moved.metadata, name: 'Gamma' };
    await authoring.updateDraft({
      tenantId: TENANT,
      agentId: second.id,
      expectedVersion: draft.version + 1,
      spec: moved,
      actor: 'user-1'
    });
    expect((await authoring.getAgent(TENANT, first.id)).name).toBe('Alpha');
  });

  it('the renamed draft metadata is the name space: the abandoned creation name frees up', async () => {
    const authoring = service();
    const first = (await create(authoring, 'Alpha')).agent;
    const draft = await authoring.getDraft(TENANT, first.id);
    const moved = structuredClone(draft.spec);
    moved.metadata = { ...moved.metadata, name: 'Beta' };
    await authoring.updateDraft({
      tenantId: TENANT,
      agentId: first.id,
      expectedVersion: draft.version,
      spec: moved,
      actor: 'user-1'
    });
    // 'Alpha' now only lives in first agent's creation row, not its draft — free again.
    const reborn = (await create(authoring, 'Alpha')).agent;
    expect(reborn.id).not.toBe(first.id);
    expect(await errorCode(() => create(authoring, 'beta'))).toBe('agent_name_conflict');
  });
});
