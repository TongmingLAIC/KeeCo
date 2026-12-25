import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  buildExecutionBinding,
  modelSemanticDigest,
  type RunRecord,
  type SubmissionResolver
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionDelegation,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';

const scope = { tenantId: 'tenant', workspaceId: 'workspace' };

// SessionService -> production preflight adapter -> AgentRunService resolver.
// Only ledger submission is recorded here; PG question lifecycle tests cover
// persistence/reconstruction, while this checks the actual binding handoff.
async function fixture(omitRunId = false, responseMode: 'continue' | 'respond' = 'continue') {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  await store.createSession({
    ...scope,
    sessionId: 'session',
    ownerType: 'human',
    ownerId: 'owner',
    title: '',
    now: new Date()
  });
  await store.addMembership({
    tenantId: scope.tenantId,
    sessionId: 'session',
    principalType: 'human',
    principalId: 'reviewer',
    role: 'reviewer',
    historyGrant: true,
    now: new Date()
  });
  const model = {
    identifier: 'original-model',
    modelCatalogId: 'catalog',
    routeId: 'route-id',
    providerId: 'provider',
    routeProtocol: 'openai.chat' as const,
    upstreamModelId: 'original-model',
    providerBaseUrl: 'https://original.invalid'
  };
  const sealed = buildExecutionBinding({
    principal: {
      ...scope,
      subject: { kind: 'user', id: 'owner' },
      source: 'http-session',
      delegatedBy: null
    },
    agent: null,
    model: { ...model, semanticDigest: modelSemanticDigest(model) },
    tools: [
      {
        capability: 'original.plugin',
        capabilityVersion: '1',
        operations: ['read'],
        plugin: {
          installationId: 'installation',
          installationControlVersion: 2,
          packageKey: 'original-package',
          packageVersion: '1.0.0',
          packageDigest: `sha256:${'a'.repeat(64)}`
        }
      }
    ],
    skills: [
      {
        skillId: 'skill-id',
        revisionId: 'revision',
        revisionSourceDigest: `sha256:${'b'.repeat(64)}`,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
        entryContentDigest: `sha256:${'d'.repeat(64)}`
      }
    ],
    budget: { maxCalls: 4, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  let source = {
    id: 'source',
    tenantId: scope.tenantId,
    status: 'running',
    binding: sealed,
    input: {
      prompt: 'original',
      tools: ['original.plugin'],
      principal: sealed.principal,
      sessionContext: {
        sessionId: 'session',
        sourceInputSeq: 1,
        answeringInputSeq: 1,
        sections: [],
        executionOptions: {
          approvalMode: 'on_demand',
          thinkingEffort: 'high',
          speedPreference: 'balanced',
          modelParameters: { 'sampling.temperature': 0.2 }
        }
      }
    }
  } as unknown as RunRecord;
  let authorized = true;
  let revokedBinding = false;
  const resolved: Parameters<SubmissionResolver['resolveForSubmission']>[0][] = [];
  const resolver: SubmissionResolver = {
    async resolveForSubmission(input) {
      resolved.push(input);
      if (revokedBinding)
        return { ok: false, reason: 'plugin_operation_revoked', message: 'revoked' };
      if (!input.existing && responseMode !== 'respond')
        return { ok: false, reason: 'model_unavailable', message: 'No default fallback' };
      return { ok: true, binding: input.existing ?? sealed };
    }
  };
  const runs = new AgentRunService({
    store: new InMemoryRunStore(),
    targets: [],
    authority: 'test',
    scope,
    workerId: 'worker',
    resolver
  });
  let recoverable = true;
  let withheld: { fromSeq: number; throughSeq: number } | undefined;
  const listNativeDiscoveredTools = vi.fn(async (_runId: string) => ['recent.read', 'older.read']);
  const realPort = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    workspaceId: scope.workspaceId,
    nativeTools: ['different.default'],
    session: { store, admission },
    messages: {
      reconcile: async () => {},
      getMessage: async () => null,
      getCall: async () => null,
      recoverableEffects: async () => recoverable
    },
    runStore: {
      listNativeDiscoveredTools,
      readNativeHistoryBoundary: async () => (withheld ? { withheld } : {}),
      getRun: async (id) => (id === source.id ? source : null),
      reserveChildBudget: async () => ({ budget: sealed.budget, deadlineAt: Date.now() + 60_000 }),
      revalidateSessionRun: async () =>
        authorized ? { ok: true } : { ok: false, reason: 'revoked', message: 'revoked' }
    }
  });
  const submitted: Parameters<SessionExecutionPort['submitRun']>[0][] = [];
  const port: SessionExecutionPort = {
    ...realPort,
    submitRun: async (input) => {
      submitted.push(input);
      return { outcome: 'created', runId: 'continued' };
    }
  };
  const sessions = new SessionService({ store, admission, execution: port });
  const questions = () =>
    new SessionDelegation({ store, admission, delegations: store, sessions, execution: port });
  if (omitRunId) core.sessions.get('session')!.mainRunId = 'source';
  await questions().ask(scope, { type: 'human', id: 'owner', authorityCeiling: scope }, 'session', {
    questionId: 'question',
    question: 'Continue?',
    options: ['yes', 'no'],
    ...(omitRunId ? {} : { askedByRun: 'source' }),
    responseMode,
    blocking: 'run'
  });
  source = { ...source, status: 'succeeded' };
  const answer = () =>
    questions().answer(
      scope,
      { type: 'human', id: 'reviewer', authorityCeiling: scope },
      'session',
      'question',
      { answer: 'yes' }
    );
  return {
    answer,
    listNativeDiscoveredTools,
    port,
    realPort,
    runs,
    source: () => source,
    sealed,
    resolved,
    submitted,
    store,
    core,
    admission,
    sessions,
    withhold: (fromSeq: number, throughSeq: number) => {
      withheld = { fromSeq, throughSeq };
    },
    unknownEffect: () => {
      recoverable = false;
    },
    revoke: () => {
      authorized = false;
    },
    revokeBinding: () => {
      revokedBinding = true;
    },
    changeSource: (patch: Partial<RunRecord>) => {
      source = { ...source, ...patch };
    }
  };
}

describe('question continuation preserves the original capability ceiling', () => {
  it.each(['before the answer', 'while queued'])(
    'keeps the answer and refuses to repeat work when its source fails with unconfirmed effects %s',
    async (when) => {
      const h = await fixture();
      const submit = vi.spyOn(h.runs, 'submit');
      vi.spyOn(h.port, 'submitRun').mockImplementation(h.realPort.submitRun);
      if (when === 'while queued') {
        h.changeSource({ status: 'running' });
        h.core.runs.bind('source', { sessionId: 'session', runRole: 'root', parentRunId: null });
        h.core.runs.observe('source', 'running');
      } else {
        h.changeSource({ status: 'failed' });
        h.unknownEffect();
      }
      const answer = await h.answer();
      if (answer.outcome !== 'answered') throw new Error('question answer was not accepted');
      if (when === 'while queued') {
        const id = answer.followUpInputId!;
        expect(await h.admission.getInput(scope, 'session', id)).toMatchObject({
          status: 'queued'
        });
        h.changeSource({ status: 'failed' });
        h.core.runs.observe('source', 'failed');
        h.unknownEffect();
        expect(await h.sessions.resumeSession(scope, 'session')).toBe(true);
        expect(await h.admission.getInput(scope, 'session', id)).toMatchObject({
          status: 'rejected',
          blockedReason: 'unknown_side_effect'
        });
      } else {
        expect(answer.followUpInputId).toBeNull();
      }
      expect(await h.store.getQuestion(scope, 'session', 'question')).toMatchObject({
        status: 'answered',
        answer: 'yes'
      });
      const { events } = await h.store.listEvents(scope, 'session', { afterSeq: -1 });
      expect(events.filter((event) => event.type === 'question.follow_up_refused')).toEqual([
        expect.objectContaining({
          itemId: 'question:question',
          payload: expect.objectContaining({
            askedByRun: 'source',
            sourceInputSeq: 1,
            reason: 'unknown_side_effect',
            message: '回答已保存。请先核对前次操作的结果，再从输入框继续。'
          })
        })
      ]);
      expect(submit).not.toHaveBeenCalled();
    }
  );
  it.each(['finished', 'barrier', 'tenant', 'workspace', 'session', 'child', 'revoked', 'binding'])(
    'refuses explicit recovery when %s invalidates the original execution',
    async (condition) => {
      const h = await fixture();
      h.changeSource({
        status: 'failed',
        workspaceId: scope.workspaceId,
        barrier: { active: false } as RunRecord['barrier']
      });
      if (condition === 'finished') h.changeSource({ status: 'succeeded' });
      if (condition === 'barrier')
        h.changeSource({ barrier: { active: true } as RunRecord['barrier'] });
      if (condition === 'tenant') h.changeSource({ tenantId: 'another-tenant' });
      if (condition === 'workspace') h.changeSource({ workspaceId: 'another-workspace' });
      if (condition === 'session' || condition === 'child')
        h.changeSource({
          input: {
            ...h.source().input,
            sessionContext: {
              ...h.source().input.sessionContext!,
              ...(condition === 'session'
                ? { sessionId: 'another-session' }
                : { parentRunId: 'parent' })
            }
          }
        });
      if (condition === 'revoked') h.revoke();
      if (condition === 'binding') h.revokeBinding();
      expect(
        await h.realPort.preflight({
          kind: 'advance',
          idempotencyKey: 'retry',
          prompt: 'continue saved work',
          actor: { type: 'human', id: 'owner', authorityCeiling: scope },
          sessionId: 'session',
          retryRunId: 'source',
          plugins: []
        })
      ).toMatchObject({ ok: false });
      expect(h.submitted).toHaveLength(0);
    }
  );
  it('seals an explicit owner retry of a failed task and refuses unknown effects or other owners', async () => {
    const h = await fixture();
    h.changeSource({
      status: 'failed',
      workspaceId: scope.workspaceId,
      barrier: { active: false } as RunRecord['barrier']
    });
    const body = {
      kind: 'advance' as const,
      idempotencyKey: 'retry',
      prompt: 'continue saved work',
      actor: { type: 'human' as const, id: 'owner', authorityCeiling: scope },
      sessionId: 'session',
      retryRunId: 'source',
      plugins: []
    };
    expect(await h.realPort.preflight(body)).toMatchObject({
      ok: true,
      recoveryRunId: 'source',
      executionBinding: h.sealed
    });
    expect(
      await h.realPort.preflight({ ...body, actor: { ...body.actor, id: 'reviewer' } })
    ).toMatchObject({ ok: false });
    h.unknownEffect();
    expect(await h.realPort.preflight(body)).toMatchObject({
      ok: false,
      reason: 'recovery_not_authorized'
    });
  });
  it('preserves the original account authentication through answer admission and dispatch', async () => {
    const h = await fixture();
    const accountAuthentication = {
      kind: 'account-session' as const,
      accountId: 'account',
      sessionId: 'login-session'
    };
    const binding = buildExecutionBinding({
      ...h.sealed,
      principal: { ...h.sealed.principal, accountAuthentication }
    });
    h.changeSource({ binding, input: { ...h.source().input, principal: binding.principal } });
    const submit = vi.spyOn(h.runs, 'submit').mockImplementation(async (_request, context) => ({
      outcome: 'created',
      run: {
        ...h.source(),
        id: 'continued',
        createdAt: new Date(),
        input: { ...h.source().input, sessionContext: context!.sessionContext }
      } as RunRecord
    }));
    expect(await h.answer()).toMatchObject({
      outcome: 'answered',
      followUpInputId: expect.any(String)
    });
    expect(h.resolved[0]?.principal).toMatchObject({ source: 'automation', accountAuthentication });
    expect((await h.realPort.submitRun(h.submitted[0]!)).outcome).toBe('created');
    expect(submit.mock.calls[0]![1]!.principal).toMatchObject({
      source: 'automation',
      accountAuthentication
    });
  });
  it('seals exact question ancestry in the submitted Run but not in an independent request', async () => {
    const h = await fixture();
    const submit = vi.spyOn(h.runs, 'submit').mockImplementation(async (_request, context) => ({
      outcome: 'created',
      run: {
        ...h.source(),
        id: 'continued',
        createdAt: new Date(),
        input: { ...h.source().input, sessionContext: context!.sessionContext }
      } as RunRecord
    }));
    await h.answer();
    expect((await h.realPort.submitRun(h.submitted[0]!)).outcome).toBe('created');
    expect(submit.mock.calls[0]![1]!.sessionContext).toMatchObject({ continuationRunId: 'source' });
    const actor = {
      type: 'human' as const,
      id: 'owner',
      authorityCeiling: { ...scope, executionBinding: h.sealed }
    };
    const draft = await h.admission.createDraft(scope.tenantId, 'owner', 60000, new Date());
    const accepted = await h.admission.accept({
      ...scope,
      actor,
      sessionId: 'session',
      submissionToken: draft.submissionToken,
      payloadDigest: 'new',
      kind: 'advance',
      content: { text: 'new request' },
      now: new Date()
    });
    if (accepted.outcome !== 'accepted') throw new Error('missing input');
    await h.realPort.submitRun({
      ...h.submitted[0]!,
      inputId: accepted.inputId,
      actor,
      prompt: 'new request'
    });
    expect(submit.mock.calls[1]![1]!.sessionContext).not.toHaveProperty('continuationRunId');
  });
  it('keeps leaving out what the previous turn could not verify, but not that turn’s reply', async () => {
    const h = await fixture();
    for (const [seq, text] of [
      [2, 'Independent reply'],
      [4, 'Reply quoting a refused source'],
      [7, 'Reply written without it']
    ] as const)
      await h.store.foldItemEvent(scope, 'session', {
        itemId: `reply-${seq}`,
        kind: 'agent_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: seq,
        payload: { historical: true, historicalAt: `2026-01-0${seq}T00:00:00.000Z`, text },
        now: new Date()
      });
    h.core.sessions.get('session')!.mainRunId = 'source';
    h.changeSource({ workspaceId: scope.workspaceId });
    h.withhold(3, 5);
    const submit = vi.spyOn(h.runs, 'submit').mockResolvedValue({
      outcome: 'created',
      run: { ...h.source(), id: 'continued', createdAt: new Date() }
    });
    const actor = {
      type: 'human' as const,
      id: 'owner',
      authorityCeiling: { ...scope, executionBinding: h.sealed }
    };
    const draft = await h.admission.createDraft(scope.tenantId, 'owner', 60000, new Date());
    const accepted = await h.admission.accept({
      ...scope,
      actor,
      sessionId: 'session',
      submissionToken: draft.submissionToken,
      payloadDigest: 'next',
      kind: 'advance',
      content: { text: 'next request' },
      now: new Date()
    });
    if (accepted.outcome !== 'accepted') throw new Error('missing input');
    const next = {
      kind: 'advance' as const,
      idempotencyKey: `session-input:${accepted.inputId}`,
      prompt: 'next request',
      sessionId: 'session',
      inputId: accepted.inputId,
      stopEpoch: 0,
      actor
    };
    expect((await h.realPort.submitRun(next as never)).outcome).toBe('created');
    const sealed = submit.mock.calls[0]![1]!.sessionContext!;
    expect(
      sealed.sections.filter((entry) => entry.role === 'agent').map((entry) => entry.text)
    ).toEqual(['Independent reply', 'Reply written without it']);
    expect(sealed.sourceRefreshes).toEqual([{ fromSeq: 3, throughSeq: 5 }]);
  });
  it('inherits all sealed execution options when resuming an answered question', async () => {
    const h = await fixture();
    expect(await h.answer()).toMatchObject({ outcome: 'answered' });
    expect(h.submitted[0]?.actor.authorityCeiling).toMatchObject({
      executionOptions: h.source().input.sessionContext!.executionOptions
    });
    expect(h.resolved[0]?.submission).toMatchObject(
      h.source().input.sessionContext!.executionOptions!
    );
  });

  it('inherits the current permission override when continuing an answered question', async () => {
    const h = await fixture();
    h.source().approvalPolicy = {
      mode: 'full_access',
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: 'owner'
    };
    expect(await h.answer()).toMatchObject({ outcome: 'answered' });
    expect(h.resolved[0]?.submission).toMatchObject({ approvalMode: 'full_access' });
  });

  it.each([
    'task',
    'new conversational prompt',
    'owner changed',
    'history restricted',
    'not settled'
  ])('carries native tool names from sealed task questions only (%s)', async (condition) => {
    const h = await fixture(
      false,
      condition === 'new conversational prompt' ? 'respond' : 'continue'
    );
    h.changeSource({ executionKind: 'harness' });
    h.source().input.sessionContext!.continuedToolNames = ['older.read', 'original.read'];
    if (condition === 'new conversational prompt') {
      h.changeSource({ status: 'failed' });
      h.unknownEffect();
    }
    expect(await h.answer()).toMatchObject({ outcome: 'answered' });
    if (condition === 'owner changed')
      h.changeSource({
        input: {
          ...h.source().input,
          principal: {
            ...h.sealed.principal,
            subject: { kind: 'user', id: 'someone-else' }
          }
        }
      });
    if (condition === 'history restricted')
      Object.assign(h.submitted[0]!.actor.authorityCeiling!, { historyFromInputSeq: 2 });
    if (condition === 'not settled') h.changeSource({ status: 'running' });
    const submit = vi.spyOn(h.runs, 'submit').mockResolvedValue({
      outcome: 'created',
      run: { ...h.source(), id: 'continued', createdAt: new Date() }
    });
    expect((await h.realPort.submitRun(h.submitted[0]!)).outcome).toBe('created');
    const snapshot = submit.mock.calls[0]?.[1]?.sessionContext;
    expect(snapshot?.continuedToolNames).toEqual(
      condition === 'task' ? ['recent.read', 'older.read', 'original.read'] : undefined
    );
    expect(h.listNativeDiscoveredTools).toHaveBeenCalledTimes(
      condition === 'task' || condition === 'receipt lookup unavailable' ? 1 : 0
    );
  });

  it('seals plan intent across question continuation without forwarding it as a model parameter', async () => {
    const h = await fixture();
    h.source().input.sessionContext!.executionOptions = {
      ...h.source().input.sessionContext!.executionOptions,
      taskMode: 'plan'
    };
    expect(await h.answer()).toMatchObject({ outcome: 'answered' });
    expect(h.submitted[0]?.actor.authorityCeiling).toMatchObject({
      executionOptions: { taskMode: 'plan' }
    });
    expect(h.resolved[0]?.submission).not.toHaveProperty('taskMode');
    const result = await h.realPort.preflight({
      actor: {
        type: 'agent',
        id: 'owner',
        authorityCeiling: { ...scope, executionBinding: h.sealed }
      },
      sessionId: 'session',
      parentRunId: 'source',
      kind: 'advance',
      prompt: 'attempt to widen',
      plugins: [],
      idempotencyKey: 'plan-child',
      executionOptions: { taskMode: 'execute', approvalMode: 'full_access' }
    });
    expect(result).toMatchObject({ ok: true, executionOptions: { taskMode: 'plan' } });
  });

  it('seals child options and explicitly routes clarification through the parent', async () => {
    const h = await fixture();
    const submit = vi.spyOn(h.runs, 'submit').mockImplementation(async (_request, context) => ({
      outcome: 'created',
      run: {
        ...h.source(),
        id: 'child',
        createdAt: new Date(),
        input: { ...h.source().input, sessionContext: context!.sessionContext }
      } as RunRecord
    }));
    const options = h.source().input.sessionContext!.executionOptions!;
    const result = await h.realPort.submitRun({
      sessionId: 'session',
      inputId: 'delegation-child',
      idempotencyKey: 'delegation:child',
      prompt: 'work',
      kind: 'advance',
      runRole: 'child',
      parentRunId: 'source',
      actor: {
        type: 'agent',
        id: 'owner',
        authorityCeiling: { ...scope, executionBinding: h.sealed, executionOptions: options }
      }
    });
    expect(result.outcome).toBe('created');
    const snapshot = submit.mock.calls[0]?.[1]?.sessionContext;
    expect(snapshot?.executionOptions).toEqual(options);
    expect(snapshot?.budgetDeadlineAt).toBeGreaterThan(Date.now());
    expect(snapshot?.sections).toContainEqual(
      expect.objectContaining({
        role: 'notice',
        text: expect.stringContaining('由父任务向用户提问')
      })
    );
  });

  it('pins the verified mainline when an older caller omits its source run', async () => {
    const h = await fixture(true);
    expect(h.core.questions.get('session|question')?.askedByRun).toBe('source');
    expect(await h.answer()).toMatchObject({
      outcome: 'answered',
      followUpInputId: expect.any(String)
    });
    expect(h.resolved[0]?.existing).toEqual(h.sealed);
  });

  it('does not use the current mainline when an old question has no recoverable original provenance', async () => {
    const h = await fixture();
    h.core.questions.get('session|question')!.askedByRun = null;
    h.core.sessions.get('session')!.mainRunId = 'source';
    expect(await h.answer()).toMatchObject({ outcome: 'answered', followUpInputId: null });
    expect(h.submitted).toHaveLength(0);
    expect(h.resolved).toHaveLength(0);
  });
  it('recovers an older question with no run id from its original input claim and preserves its binding', async () => {
    const h = await fixture();
    const question = h.core.questions.get('session|question')!;
    question.askedByRun = null;
    const originalActor = { type: 'human' as const, id: 'owner', authorityCeiling: scope };
    const draft = await h.admission.createDraft(scope.tenantId, 'owner', 60_000, new Date());
    const accepted = await h.admission.accept({
      ...scope,
      actor: originalActor,
      sessionId: 'session',
      submissionToken: draft.submissionToken,
      payloadDigest: 'original',
      kind: 'context',
      content: { text: 'original' },
      now: new Date()
    });
    if (accepted.outcome !== 'accepted') throw new Error('input missing');
    await h.admission.markInputEvidence(
      scope,
      'session',
      accepted.inputId,
      'runtime_received',
      { claim: { claimedByRun: 'source' } },
      new Date()
    );
    expect(await h.answer()).toMatchObject({
      outcome: 'answered',
      followUpInputId: expect.any(String)
    });
    expect(h.resolved[0]?.existing).toEqual(h.sealed);
    expect(h.submitted[0]?.actor.authorityCeiling).toMatchObject({
      continuationRunId: 'source',
      executionBinding: h.sealed
    });
  });
  it('uses the production preflight and preserves plugin, skill and model pins across answer recovery', async () => {
    const h = await fixture();
    expect(await h.answer()).toMatchObject({ outcome: 'answered' });
    expect(h.resolved).toHaveLength(1);
    expect(h.resolved[0]!.existing).toEqual(h.sealed);
    expect(h.resolved[0]!.submission.tools).toEqual(['original.plugin']);
    expect(h.submitted).toHaveLength(1);
    expect(h.submitted[0]!.actor.authorityCeiling).toMatchObject({
      continuationRunId: 'source',
      executionBinding: h.sealed,
      onBehalfOf: { userId: 'owner' }
    });
    expect(await h.answer()).toMatchObject({ outcome: 'replay' });
    expect(h.submitted).toHaveLength(1);
  });

  it.each(['revoked', 'other-session', 'other-principal', 'missing-binding', 'revoked-plugin'])(
    'records the answer but refuses %s source authorization without default fallback',
    async (scenario) => {
      const h = await fixture();
      if (scenario === 'revoked') h.revoke();
      if (scenario === 'revoked-plugin') h.revokeBinding();
      if (scenario === 'other-session')
        h.changeSource({
          input: {
            prompt: 'original',
            tools: ['original.plugin'],
            principal: h.sealed.principal,
            sessionContext: {
              sessionId: 'other',
              sourceInputSeq: 1,
              policyRevision: 0,
              digest: '',
              sections: []
            }
          }
        });
      if (scenario === 'other-principal')
        h.changeSource({
          input: {
            prompt: 'original',
            tools: ['original.plugin'],
            principal: { ...h.sealed.principal, subject: { kind: 'user', id: 'other' } },
            sessionContext: {
              sessionId: 'session',
              sourceInputSeq: 1,
              policyRevision: 0,
              digest: '',
              sections: []
            }
          }
        });
      if (scenario === 'missing-binding') h.changeSource({ binding: null });
      expect(await h.answer()).toMatchObject({ outcome: 'answered' });
      expect(h.submitted).toHaveLength(0);
      expect(h.resolved).toHaveLength(scenario === 'revoked-plugin' ? 1 : 0);
      expect(await h.store.getQuestion(scope, 'session', 'question')).toMatchObject({
        answerEffectsPending: false,
        followUpInputId: null
      });
    }
  );
});

it('marks the durable internal answer input without changing its executable content', async () => {
  const h = await fixture();
  const result = await h.answer();
  expect(result.outcome).toBe('answered');
  const events = await h.store.listEvents(scope, 'session', { afterSeq: 0, limit: 100 });
  const answer = events.events.find(
    (entry) =>
      entry.type === 'input.accepted' &&
      (entry.payload as { origin?: string }).origin === 'question-answer'
  );
  expect(answer?.actor).toEqual({ type: 'service', id: 'delegation' });
  expect(answer?.payload).toMatchObject({
    questionId: expect.any(String),
    excerpt: expect.stringContaining('回应：')
  });
  expect(h.submitted).toHaveLength(1);
});
