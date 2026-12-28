import { expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { AgentAuthoringService, type AgentPlatformStore } from '@keeco/agent-platform';
import {
  creatorDigest,
  captureCreatorCreation,
  type CreatorStore,
  type CreatorDraftInput
} from '@keeco/creator-runtime';
import { createCreatorAgentOriginReader } from '@keeco/execution-plane';
import { creatorEvidenceJob, creatorEvidenceContext } from './creator-creation-evidence.js';

/** Real stores and authoring service; this path does not call a model. */
export async function creatorAgentOriginContract(jobs: CreatorStore, agents: AgentPlatformStore) {
  const job = creatorEvidenceJob();
  const admission = creatorEvidenceContext(job);
  admission.subject.creator = { kind: 'local-owner', id: newEntityId() };
  admission.subject.deviceId = newEntityId();
  job.creation = await captureCreatorCreation(job, admission);
  await jobs.create(job);
  const input: CreatorDraftInput = {
    actor: { tenantId: job.tenantId, userId: job.userId, sessionId: job.sessionId },
    creation: job.creation,
    operationKey: `${job.id}:${job.generation}:draft:agent`,
    content: { instruction: 'retained content' },
    prepared: { key: 'retained context' },
    dependencies: []
  };
  await jobs.locked(job, job.id, async (current, checkpoint) => {
    current.state = 'drafting';
    await checkpoint({
      kind: 'draft',
      artifactKey: 'agent',
      operationKey: input.operationKey,
      draft: {
        kind: 'agent',
        content: input.content,
        prepared: input.prepared!,
        dependencies: [],
        examples: []
      }
    });
  });
  let permitted = true;
  let afterAuthorize: (() => Promise<void>) | undefined;
  const originReader = createCreatorAgentOriginReader(jobs, async () => {
    if (!permitted) throw new Error('current authorization denied');
    await afterAuthorize?.();
  });
  const origin = await originReader(input, 'create');
  const service = new AgentAuthoringService(agents);
  const command = {
    tenantId: job.tenantId,
    actor: job.userId,
    name: 'Creator root',
    idempotencyKey: 'creator-origin'
  };
  const { agent } = await service.createAgent(command, undefined, undefined, origin);
  const root = await agents.getCreationEvidence(job.tenantId, agent.id);
  expect(root).toMatchObject({ schemaVersion: 3, origin: 'creator-job', source: origin.source });
  expect((await service.createAgent(command, undefined, undefined, origin)).replayed).toBe(true);
  await expect(service.createAgent(command)).rejects.toThrow('创建来源不匹配。');
  await expect(
    service.createAgent(command, undefined, undefined, {
      ...origin,
      source: { ...origin.source, creationId: newEntityId() }
    })
  ).rejects.toThrow('创建来源不匹配。');
  for (const changed of [
    { ...input, operationKey: `${job.id}:2:draft:agent` },
    { ...input, content: { instruction: 'substituted' } },
    { ...input, prepared: { key: 'substituted' } },
    { ...input, actor: { ...input.actor, sessionId: newEntityId() } }
  ])
    await expect(originReader(changed, 'create')).rejects.toThrow(
      'creator_creation_evidence_invalid'
    );

  permitted = false;
  await expect(
    service.createAgent({ ...command, idempotencyKey: 'revoked' }, undefined, undefined, origin)
  ).rejects.toThrow('current authorization denied');
  permitted = true;
  // The current authorizer may await remote state. Re-read the actual intent after it returns.
  afterAuthorize = async () => {
    afterAuthorize = undefined;
    await jobs.locked(job, job.id, async (current, checkpoint) => {
      current.activeStep!.draft!.prepared = { key: 'changed during authorization' };
      await checkpoint();
    });
  };
  await expect(origin.assertCurrent()).rejects.toThrow('creator_creation_evidence_invalid');
  await jobs.locked(job, job.id, async (current, checkpoint) => {
    current.activeStep!.draft!.prepared = input.prepared!;
    await checkpoint();
  });
  await jobs.requestCancellation(job, job.id, {
    requestedAt: new Date().toISOString(),
    actorUserId: job.userId,
    source: { kind: 'button', id: newEntityId() }
  });
  await expect(origin.assertCurrent()).rejects.toThrow('creator_cancelled');
  await expect(originReader(input, 'recover')).resolves.toMatchObject({ source: origin.source });
  const recovery = await originReader(input, 'recover');
  await expect(
    service.createAgent(
      { ...command, idempotencyKey: 'recovery-is-read-only' },
      undefined,
      undefined,
      recovery
    )
  ).rejects.toThrow('创建来源不明确。');
  expect(await agents.getCreationEvidence(job.tenantId, agent.id)).toEqual(root);
  expect(await agents.listAgents(job.tenantId)).toHaveLength(1);
  expect(creatorDigest(input.operationKey)).toBe(origin.source.operationKeyDigest);
  return { job, agent, root };
}
