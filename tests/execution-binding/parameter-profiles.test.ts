import { describe, expect, it } from 'vitest';
import { definitionSchema } from '@keeco/automation/contracts';
import type { AgentLifecycleService } from '@keeco/plugins/agents';
import { newEntityId } from '@keeco/ids';
import { NativeAutomationExecution } from '../../packages/execution-plane/src/automation.js';
import { executionPreferenceProfile, reasoningProfile } from '../fixtures/model-parameters.js';
import {
  AGENT_IDS,
  bindingOf,
  claimRun,
  makeAuthority,
  MODEL_A,
  PRINCIPAL,
  refusalOf,
  releaseView,
  SCOPE,
  submit,
  VIEW_A
} from './fixtures.js';

describe('parameter profile binding lifecycle', () => {
  it.each([
    { profile: reasoningProfile, speed: undefined },
    { profile: executionPreferenceProfile, speed: 'fast' }
  ])(
    'prepares owner review with the authorized model profile $profile.revision',
    async ({ profile, speed }) => {
      const release = releaseView();
      const fixture = makeAuthority({ release });
      fixture.state.resolvedViews.set(MODEL_A, {
        ...VIEW_A,
        protocolCapabilities: { parameterProfile: profile }
      });
      const execution = new NativeAutomationExecution({
        records: {
          get: async () => null,
          record: async () => {
            throw new Error('Preparation must not create execution records');
          }
        },
        sessionEntry: () => null,
        deliveryContext: async () => '[]',
        validateDelivery: async () => {},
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
      });
      const now = new Date().toISOString();
      const prepared = await execution.prepare({
        run: {
          id: newEntityId(),
          tenantId: SCOPE.tenantId,
          ownerUserId: PRINCIPAL.subject.id,
          taskId: newEntityId(),
          status: 'pending',
          scheduledAt: now,
          startedAt: null,
          finishedAt: null,
          agentExecutionId: null,
          reason: 'source_changed',
          createdAt: now
        },
        input: definitionSchema.parse({
          agentId: AGENT_IDS.agentId,
          name: 'Owner review',
          prompt: 'Summarize the supplied records.',
          targetSessionId: newEntityId(),
          deliveryPolicy: 'owner_review',
          schedule: {
            kind: 'change',
            source: 'sessions.waiting@1',
            resource: 'owner',
            timezone: 'UTC'
          }
        }),
        prepared: null,
        fence: 'review',
        attempts: 1
      });
      expect(prepared).toMatchObject({
        submission: { tools: [] },
        binding: {
          tools: [],
          model: { identifier: MODEL_A, parameterProfileRevision: profile.revision }
        }
      });
      expect((prepared.submission as { speedPreference?: string }).speedPreference).toBe(speed);
      expect(fixture.state.modelCalls).toEqual([]);
    }
  );

  it('refuses explicit neutral preferences without declared controls before creating a run', async () => {
    const fixture = makeAuthority();
    for (const preferences of [
      { thinkingEffort: 'standard' as const },
      { speedPreference: 'balanced' as const }
    ]) {
      expect(
        await fixture.service.submit(
          {
            idempotencyKey: 'unsupported-preferences',
            prompt: 'hello',
            ...preferences
          },
          { principal: PRINCIPAL }
        )
      ).toMatchObject({
        outcome: 'refused',
        reason: 'model_parameters_invalid'
      });
    }
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: reasoningProfile }
    });
    expect(
      await fixture.service.submit(
        {
          idempotencyKey: 'unsupported-speed',
          prompt: 'hello',
          thinkingEffort: 'high',
          speedPreference: 'balanced'
        },
        { principal: PRINCIPAL }
      )
    ).toMatchObject({
      outcome: 'refused',
      reason: 'model_parameters_invalid'
    });
    expect(await fixture.store.listRuns(SCOPE, { limit: 10 })).toEqual([]);
    expect(fixture.target.modelRequests).toHaveLength(0);
  });

  it('captures defaults, rejects parameter changes in continuations and refuses drift before dispatch', async () => {
    const fixture = makeAuthority();
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: reasoningProfile }
    });
    const binding = bindingOf(await submit(fixture));
    expect(binding.model?.parameters).toEqual({ 'reasoning.effort': 'medium' });
    expect(binding.model?.parameterProfileRevision).toBe('profile-1');
    expect(
      refusalOf(
        await submit(fixture, {
          existing: binding,
          submission: {
            idempotencyKey: 'changed-parameter',
            prompt: 'hello',
            modelParameters: { 'reasoning.effort': 'high' }
          }
        })
      ).reason
    ).toBe('model_parameters_invalid');
    expect(
      refusalOf(
        await submit(fixture, {
          submission: {
            idempotencyKey: 'unknown-parameter',
            prompt: 'hello',
            modelParameters: { 'unknown.control': true }
          }
        })
      ).reason
    ).toBe('model_parameters_invalid');
    const claim = await claimRun(fixture);
    const changed = structuredClone(reasoningProfile);
    changed.controls[0]!.default = 'high';
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: changed }
    });
    expect(await fixture.authority.revalidateForDispatch(claim)).toMatchObject({
      ok: false,
      reason: 'model_parameter_profile_drift'
    });
    expect(refusalOf(await submit(fixture, { existing: binding })).reason).toBe(
      'model_parameter_profile_drift'
    );
    expect(fixture.state.modelCalls).toEqual([]);
    fixture.state.resolvedViews.set(MODEL_A, VIEW_A);
    expect(refusalOf(await submit(fixture, { existing: binding })).reason).toBe(
      'model_parameter_profile_drift'
    );
  });

  it('projects explicit parameters from persisted authority into actual model invocation', async () => {
    const fixture = makeAuthority({ responses: [{ content: 'done', toolCalls: [] }] });
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: reasoningProfile }
    });
    const result = await fixture.service.submit(
      {
        idempotencyKey: 'explicit-parameter',
        prompt: 'hello',
        modelParameters: { 'reasoning.effort': 'high' },
        modelParameterProfileRevision: 'profile-1'
      },
      { principal: PRINCIPAL }
    );
    expect(result.outcome).toBe('created');
    await fixture.service.dispatchAll();
    expect(fixture.model?.requests[0]?.invocation).toMatchObject({
      modelParameters: { 'reasoning.effort': 'high' },
      modelParameterProfileDigest: expect.stringMatching(/^sha256:/)
    });
  });
});

it('uses the published model for a parameter-only submission through current admission and dispatch', async () => {
  const { AGENT, EMPTY_SPEC, MODEL_B, VIEW_B, digest, releaseView } = await import('./fixtures.js');
  const { executionPreferenceProfile } = await import('../fixtures/model-parameters.js');
  const fixture = makeAuthority({
    responses: [{ content: 'done', toolCalls: [] }],
    release: releaseView({
      spec: {
        ...EMPTY_SPEC,
        dependencyRequirements: [{ id: 'dep_model00001', kind: 'model', revisionDigest: digest(4) }]
      },
      configuration: {
        models: [
          { ...VIEW_B, dependencyId: 'dep_model00001', modelId: MODEL_B, revisionDigest: digest(4) }
        ],
        skills: [],
        plugins: []
      }
    })
  });
  fixture.state.resolvedViews.set(MODEL_B, {
    ...VIEW_B,
    protocolCapabilities: { parameterProfile: executionPreferenceProfile }
  });
  const outcome = await fixture.service.submit(
    {
      idempotencyKey: 'current-parameter-only',
      prompt: 'Use publication',
      modelParameters: { 'reasoning.effort': 'high' }
    },
    { principal: PRINCIPAL, agent: AGENT }
  );
  expect(outcome.outcome).toBe('created');
  expect(fixture.state.modelLog).toEqual([`resolve:${MODEL_B}`]);
  await fixture.service.dispatchAll();
  expect(fixture.model?.requests[0]?.invocation).toMatchObject({
    modelIdentifier: MODEL_B,
    modelParameters: { 'reasoning.effort': 'high' }
  });
});
