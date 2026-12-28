import { AgentRunService } from '@keeco/agent-runtime';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  AGENT_IDS,
  driveAgentRun,
  PRINCIPAL,
  refusalOf,
  SCOPE,
  sha,
  SKILL_IDS,
  skillAuthorityFixture,
  skillView,
  submit
} from './fixtures.js';

// ---------------------------------------------------------------------------
// Round-5 item 4: verified skill instruction CONTENT reaches the model
// ---------------------------------------------------------------------------

describe('execution-binding authority: skill instructions reach the model (round-5 item 4)', () => {
  it('two agents with different skills produce different captured model calls', async () => {
    const textA = 'Skill A: answer with method alpha.';
    const textB = 'Skill B: answer with method beta.';
    const fixtureA = skillAuthorityFixture({
      text: textA,
      responses: [{ content: 'a-done', toolCalls: [] }]
    });
    const resultA = await driveAgentRun(fixtureA, 'r5-skill-a-0001');
    expect(resultA.run.status).toBe('succeeded');
    const requestA = fixtureA.model?.requests[0];
    if (!requestA) throw new Error('no captured model request for agent A');
    expect(requestA.instructions).toEqual([textA]);
    // Instructions are system-level content, never transcript entries.
    expect(requestA.transcript.some((entry) => entry.content.includes('method alpha'))).toBe(false);

    const fixtureB = skillAuthorityFixture({
      text: textB,
      responses: [{ content: 'b-done', toolCalls: [] }]
    });
    const resultB = await driveAgentRun(fixtureB, 'r5-skill-b-0001');
    expect(resultB.run.status).toBe('succeeded');
    const requestB = fixtureB.model?.requests[0];
    if (!requestB) throw new Error('no captured model request for agent B');
    expect(requestB.instructions).toEqual([textB]);
    expect(requestB.instructions).not.toEqual(requestA.instructions);
    expect(requestB.transcript.some((entry) => entry.content.includes('method beta'))).toBe(false);
  });

  it('missing, bad and revoked bytes refuse the submission — zero model requests', async () => {
    const agent = { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId };
    // Missing: the instruction plane cannot read any bytes.
    const missing = skillAuthorityFixture({ text: 'declared text' });
    missing.state.instructionFailure = 'skill_bytes_missing';
    const missingRefusal = refusalOf(await submit(missing, { agent }));
    expect(missingRefusal.reason).toBe('skill_bytes_missing');
    expect(missing.state.modelCalls).toEqual([]);
    expect(missing.target.modelRequests).toEqual([]);

    // Bad: bytes exist but do not digest-match the pinned entry digest.
    const bad = skillAuthorityFixture({ text: 'declared text' });
    bad.state.skillTexts.set(SKILL_IDS.revisionId, 'tampered different bytes');
    const badRefusal = refusalOf(await submit(bad, { agent }));
    expect(badRefusal.reason).toBe('skill_bytes_missing');
    expect(bad.state.modelCalls).toEqual([]);

    // Revoked: the revision died between one run and this submission.
    const revoked = skillAuthorityFixture({ text: 'declared text' });
    revoked.state.skills.set(
      SKILL_IDS.revisionId,
      skillView({ revoked: true, entryContentDigest: sha('declared text') })
    );
    expect(refusalOf(await submit(revoked, { agent })).reason).toBe('skill_revoked');
    expect(revoked.state.modelCalls).toEqual([]);
  });

  it('instructions are re-derived identically after a restart (recovery)', async () => {
    const text = 'Skill R: the restart-stable instruction document.';
    const clock = { now: new Date('2026-09-19T00:00:00.000Z') };
    const fixture = skillAuthorityFixture({
      text,
      responses: [{ content: 'restarted answer', toolCalls: [] }],
      now: () => clock.now
    });
    const submitted = await fixture.service.submit(
      { idempotencyKey: 'r5-skill-restart-0001', prompt: 'hello' },
      { principal: PRINCIPAL, agent: AGENT }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const deadClaim = await fixture.store.claimDispatch({
      workerId: 'w-dead',
      leaseTtlMs: 60_000,
      now: clock.now,
      selectTarget: () => ({ id: 'harness-target', kind: 'local-trusted' })
    });
    expect(deadClaim).not.toBeNull();
    clock.now = new Date(clock.now.getTime() + 61_000);
    await fixture.service.recover();
    await fixture.service.dispatchAll();
    const run = await fixture.store.getRun(submitted.run.id);
    expect(run?.status).toBe('succeeded');
    const request = fixture.model?.requests.at(-1);
    if (!request) throw new Error('no model request after restart');
    // The SAME verified content, from the SAME sealed pins — a restart never
    // widens tool permissions or drifts instruction bytes.
    expect(request.instructions).toEqual([text]);
    expect(request.tools).toEqual([]);
  });

  it('a skill-pinned binding without an instruction provider fails closed at the model call', async () => {
    const fixture = skillAuthorityFixture({ text: 'irrelevant' });
    // Rebuild the service WITHOUT the instruction provider (a worker that
    // assembles no instruction authority).
    const bareService = new AgentRunService({
      store: fixture.store,
      targets: [
        {
          id: 'harness-target',
          kind: 'local-trusted',
          trusted: true,
          canExecute: (capabilityId) => fixture.target.canExecute(capabilityId),
          describeCapability: (capabilityId) => fixture.target.describeCapability(capabilityId),
          execute: (command) => fixture.target.execute(command)
        }
      ],
      authority: 'harness',
      scope: SCOPE,
      workerId: 'w-bare',
      resolver: fixture.authority,
      revalidator: fixture.authority
    });
    const submitted = await bareService.submit(
      { idempotencyKey: 'r5-skill-noprovider-0001', prompt: 'hello' },
      { principal: PRINCIPAL, agent: AGENT }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    await bareService.dispatchAll();
    const run = await fixture.store.getRun(submitted.run.id);
    expect(run?.status).toBe('failed');
    expect(run?.failure?.code).toBe('model_unavailable');
    expect(run?.failure?.message).toContain('技能指令授权服务暂不可用');
    expect(fixture.state.modelCalls).toEqual([]);
  });
});
