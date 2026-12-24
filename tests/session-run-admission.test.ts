import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore, prepareSessionSubmission, SessionService } from '@keeco/session';
import { sessionSubmissionRequestSchema } from '@keeco/contracts/session-inputs';
import {
  AgentRunService,
  PgMirroringSessionLedgerQueries,
  SqliteRunStore,
  buildExecutionBinding,
  executionValueDigest,
  invocationOf,
  isBindingIntact,
  nativeSessionInstructions,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import {
  createAgentRunSessionExecutionPort,
  createGoalModelBudgetResolver
} from '@keeco/execution-plane';
import { localAdmissionRunPort, localSessionAdmission } from './helpers/local-stores.js';
import { executionPreferenceProfile, reasoningProfile } from './fixtures/model-parameters.js';
import {
  AGENT_IDS,
  MODEL_A,
  VIEW_A,
  EMPTY_SPEC,
  PRINCIPAL,
  SCOPE,
  echoCapability,
  releaseView,
  makeAuthority,
  submit
} from './execution-binding/fixtures.js';

const principal: ExecutionPrincipal = PRINCIPAL;
const request = {
  idempotencyKey: 'session-admission',
  kind: 'advance' as const,
  prompt: 'inspect',
  plugins: [] as const,
  actor: { type: 'human' as const, id: principal.subject.id, authorityCeiling: principal },
  sessionId: newEntityId()
};
const hostTools = [
  'tools.load',
  'workspace.files.read',
  'git.diff',
  'workspace.files.edit',
  'project.process.run',
  'browser.open',
  'session.delegate'
];

/** Re-seal a real binding after a deliberate edit; the digest then matches. */
function reseal(
  binding: ExecutionBinding,
  patch: Pick<
    Partial<ExecutionBinding>,
    'tools' | 'principal' | 'graph' | 'model' | 'agentDebug' | 'sessionPreset'
  > = {}
): ExecutionBinding {
  const {
    bindingId: _bindingId,
    createdAt: _createdAt,
    schemaVersion: _schemaVersion,
    closureDigest: _closureDigest,
    ...rest
  } = binding;
  return buildExecutionBinding({ ...rest, ...patch });
}

function host(
  extra: {
    sessionGuidanceVersion?: 1 | 2 | 3;
    commands?: Parameters<typeof createAgentRunSessionExecutionPort>[0]['commands'];
    graphRuns?: Parameters<typeof createAgentRunSessionExecutionPort>[0]['graphRuns'];
  } = {}
) {
  // REAL ExecutionBindingAuthority + AgentRunService: the admission below runs
  // the production resolver, including inheritanceRefusal and
  // verifyBindingFacts, instead of a stubbed prepareSessionExecution.
  const fixture = makeAuthority({
    deps: () => ({ sessionGuidanceVersion: extra.sessionGuidanceVersion })
  });
  for (const capability of hostTools)
    fixture.target.register({ ...echoCapability, id: capability });
  const targetRuns = new Map<string, RunRecord>();
  const getRun = vi.fn(async (id: string) => targetRuns.get(id) ?? null);
  const runStore = {
    getRun,
    revalidateSessionRun: async () => ({ ok: true })
  } satisfies Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  const plugins = vi.fn(async () => []);
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs: fixture.service,
    workspaceId: principal.workspaceId,
    nativeTools: hostTools,
    defaultSessionPlugins: plugins,
    resolveAgent: async (_tenantId, agentId) => ({ agentId, installationId: newEntityId() }),
    ...(extra.commands ? { commands: extra.commands } : {}),
    ...(extra.graphRuns ? { graphRuns: extra.graphRuns } : {}),
    messages: {
      reconcile: async () => {},
      getMessage: async () => null,
      getCall: async () => null,
      recoverableEffects: async () => true
    },
    runStore
  });
  return {
    port,
    fixture,
    plugins,
    getRun,
    setTarget(
      binding: ExecutionBinding,
      patch: {
        sessionId?: string;
        workspaceId?: string;
        tenantId?: string;
        status?: string;
        externalAgent?: 'codex';
        discussionReview?: { inputId: string; policyRevision: number };
      } = {}
    ) {
      const id = newEntityId();
      targetRuns.set(id, {
        id,
        tenantId: patch.tenantId ?? principal.tenantId,
        binding,
        status: patch.status ?? 'failed',
        barrier: { active: false },
        workspaceId: patch.workspaceId ?? principal.workspaceId,
        input: {
          principal,
          sessionContext: {
            sessionId: patch.sessionId ?? request.sessionId,
            ...(patch.externalAgent ? { externalAgent: patch.externalAgent } : {}),
            ...(patch.discussionReview
              ? {
                  discussionReview: patch.discussionReview,
                  policyRevision: patch.discussionReview.policyRevision
                }
              : {})
          }
        }
      } as unknown as RunRecord);
      return id;
    }
  };
}

it('accepts only model limits on fresh metered Session work', async () => {
  const budget = {
    maxModelCalls: 10,
    maxModelTokens: 9000,
    modelSpend: { currency: 'USD', maxMicros: 8455 }
  };
  const body = { submissionToken: newEntityId(), text: 'Inspect', kind: 'advance', budget };
  for (const patch of [
    { kind: 'context' },
    { kind: 'steer', sessionId: newEntityId(), targetRunId: newEntityId() },
    { sessionId: newEntityId(), retryRunId: newEntityId() },
    { budget: {} },
    { budget: { maxModelCalls: 0 } },
    { budget: { maxModelTokens: 0 } },
    { budget: { modelSpend: { currency: 'USD', maxMicros: -1 } } },
    { budget: { ...budget, maxCalls: 500 } }
  ])
    expect(sessionSubmissionRequestSchema.safeParse({ ...body, ...patch }).success).toBe(false);
  expect(sessionSubmissionRequestSchema.parse({ ...body, kind: 'queue' }).budget).toEqual(budget);
  const { port } = host();
  expect(
    await port.preflight({
      ...request,
      actor: { type: 'service', id: 'goal-continuation' },
      budget
    })
  ).toMatchObject({
    ok: false,
    reason: 'model_budget_unsupported'
  });
});

async function admittedSession(
  check: (ports: {
    sessions: SessionService;
    store: Awaited<ReturnType<typeof openSqliteSessionStore>>;
    runStore: SqliteRunStore;
    submissionToken: string;
    admission: ReturnType<typeof localSessionAdmission>;
  }) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-session-budget-'));
  const db = await SqliteDatabase.open(join(directory, 'session.sqlite'));
  try {
    const store = await openSqliteSessionStore(db);
    const admission = localSessionAdmission(db, localAdmissionRunPort(db));
    const runStore = await SqliteRunStore.open(db, {
      sessions: new PgMirroringSessionLedgerQueries(db)
    });
    const { target, authority } = makeAuthority();
    target.register({ ...echoCapability, id: 'office.open' });
    const runs = new AgentRunService({
      store: runStore,
      targets: [target],
      authority: 'harness',
      scope: SCOPE,
      workerId: 'test',
      resolver: authority,
      revalidator: authority,
      instructions: authority
    });
    const execution = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs,
      runStore,
      workspaceId: SCOPE.workspaceId,
      nativeTools: ['office.open'],
      session: {
        store,
        admission,
        attachments: {
          read: async (_actor, id) => ({
            id,
            name: 'draft.docx',
            mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            content: Buffer.from('data')
          })
        }
      }
    });
    const sessions = new SessionService({ store, admission, execution });
    const { submissionToken } = await sessions.createDraft(SCOPE.tenantId, request.actor);
    await check({ sessions, store, runStore, submissionToken, admission });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it('keeps attachment entry points outside accepted execution options', async () => {
  await admittedSession(async ({ sessions, store, runStore, submissionToken }) => {
    const body = prepareSessionSubmission(
      sessionSubmissionRequestSchema.parse({
        submissionToken,
        kind: 'advance',
        text: 'Inspect',
        attachmentVersionIds: [newEntityId()]
      })
    );
    if (body instanceof Error) throw body;
    const accepted = await sessions.submit(SCOPE, request.actor, body);
    if (!accepted.ok) throw new Error(accepted.message);
    const session = await store.getSession(SCOPE, accepted.sessionId);
    const context = (await runStore.getRun(session!.mainRunId!))!.input.sessionContext!;
    expect(context.visibleToolNames).toContain('office.open');
    expect(context.executionOptions?.initialTools).toBeUndefined();
  });
});

it('seals Session model limits through admission, durable run creation and live budget lookup', async () => {
  await admittedSession(async ({ sessions, store, runStore, submissionToken, admission }) => {
    const budget = {
      maxModelCalls: 10,
      maxModelTokens: 9000,
      modelSpend: { currency: 'USD', maxMicros: 8455 }
    };
    const body = prepareSessionSubmission(
      sessionSubmissionRequestSchema.parse({
        submissionToken,
        kind: 'advance',
        text: 'Inspect',
        budget
      })
    );
    if (body instanceof Error) throw body;
    const accepted = await sessions.submit(SCOPE, request.actor, body);
    if (!accepted.ok) throw new Error(accepted.message);
    const session = await store.getSession(SCOPE, accepted.sessionId);
    const run = await runStore.getRun(session!.mainRunId!);
    expect(run?.budget).toMatchObject(budget);
    expect(run?.binding?.budget).toMatchObject(budget);
    const lookup = createGoalModelBudgetResolver({ runs: runStore, admission, goals: store });
    const context = invocationOf(
      {
        run: run!,
        call: { id: newEntityId() },
        command: { capabilityId: 'model.generate' }
      },
      { id: newEntityId(), generation: 1 }
    );
    expect(await lookup(context)).toEqual({
      tenantId: SCOPE.tenantId,
      root: { runId: run!.id, ...budget }
    });
    expect(
      await sessions.submit(SCOPE, request.actor, { ...body, budget: { maxModelTokens: 9001 } })
    ).toMatchObject({ ok: false });
  });
});

it('seals shorter guidance only on fresh native execution and preserves historical bindings', async () => {
  const { port, setTarget } = host({ sessionGuidanceVersion: 2 });
  const current = await port.preflight(request);
  if (!current.ok) throw new Error(current.reason);
  const binding = current.executionBinding as ExecutionBinding;
  expect(isBindingIntact(binding)).toBe(true);
  expect(binding.sessionGuidanceVersion).toBe(4);
  for (const coordinate of [false, true]) {
    const direct = nativeSessionInstructions(binding.sessionGuidanceVersion, coordinate);
    expect(Buffer.byteLength(direct)).toBeLessThan(
      Buffer.byteLength(nativeSessionInstructions(2, coordinate))
    );
  }
  const plan = await port.preflight({ ...request, executionOptions: { taskMode: 'plan' } });
  if (!plan.ok) throw new Error(plan.reason);
  const previous = plan.executionBinding as ExecutionBinding;
  expect(previous.sessionGuidanceVersion).toBe(2);
  expect(await port.preflight({ ...request, retryRunId: setTarget(previous) })).toMatchObject({
    ok: true,
    executionBinding: { sessionGuidanceVersion: 2, closureDigest: previous.closureDigest }
  });
});

it.each([1, 2, 3] as const)(
  'prefers supported low effort only for a new brief lookup without an explicit choice (guidance %i)',
  async (sessionGuidanceVersion) => {
    const { port, fixture } = host({ sessionGuidanceVersion });
    const read = async (prompt: string, thinkingEffort?: 'high') => {
      const admission = await port.preflight({
        ...request,
        prompt,
        ...(thinkingEffort ? { executionOptions: { thinkingEffort } } : {})
      });
      if (!admission.ok) throw new Error(admission.reason);
      const binding = admission.executionBinding as ExecutionBinding;
      expect(isBindingIntact(binding)).toBe(true);
      if (thinkingEffort) expect(binding.sessionGuidanceVersion).toBe(sessionGuidanceVersion);
      return binding.model?.parameters?.['reasoning.effort'];
    };
    const question = '帮我看看今天的天气预报';
    expect(await read(question)).toBeUndefined();
    const { default: _default, ...control } = executionPreferenceProfile.controls[0]!;
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: { revision: 'brief', controls: [control] } }
    });
    expect(await read(question)).toBe('low');
    expect(await read(question, 'high')).toBe('high');
    expect(await read('调研并分析今天的科技新闻')).toBeUndefined();
    expect(await read('帮我看看今天的日程')).toBeUndefined();
    fixture.state.resolvedViews.set(MODEL_A, {
      ...VIEW_A,
      protocolCapabilities: { parameterProfile: reasoningProfile }
    });
    expect(await read(question)).toBe('medium');
  }
);

async function legacyReviewBinding(port: ReturnType<typeof host>['port']) {
  const accepted = await port.preflight(request);
  if (!accepted.ok) throw new Error(accepted.reason);
  const binding = accepted.executionBinding as ExecutionBinding;
  const initialTools = ['workspace.files.read', 'git.diff'];
  return reseal(binding, {
    tools: binding.tools.filter(
      (tool) => tool.capability === 'tools.load' || initialTools.includes(tool.capability)
    ),
    sessionPreset: {
      id: 'code-review',
      revision: executionValueDigest({ id: 'code-review', initialTools }),
      initialTools,
      instruction: 'Read the change and report findings.'
    }
  });
}

it('admits new tasks with the default authorized tools and no preset', async () => {
  const { port, plugins } = host();
  const result = await port.preflight({
    ...request,
    executionOptions: { taskMode: 'plan' }
  });
  if (!result.ok) throw new Error(result.reason);
  const binding = result.executionBinding as ExecutionBinding;
  expect(isBindingIntact(binding)).toBe(true);
  expect(binding.sessionPreset).toBeUndefined();
  expect(binding.tools.map((tool) => tool.capability).sort()).toEqual([...hostTools].sort());
  expect(plugins).toHaveBeenCalledOnce();
});

it('preserves the sealed tools when steering or retrying a historical run', async () => {
  const { port, setTarget } = host();
  const binding = await legacyReviewBinding(port);
  const targetRunId = setTarget(binding);
  expect(await port.preflight({ ...request, kind: 'steer', targetRunId })).toMatchObject({
    ok: true,
    executionBinding: { closureDigest: binding.closureDigest }
  });
  expect(await port.preflight({ ...request, retryRunId: targetRunId })).toMatchObject({
    ok: true,
    executionBinding: { closureDigest: binding.closureDigest }
  });
  expect(
    await port.preflight({
      ...request,
      kind: 'queue',
      targetRunId,
      plugins: [{ installationId: newEntityId(), controlVersion: 1, operations: ['write'] }]
    })
  ).toEqual({ ok: false, reason: 'steer_cannot_expand_plugin_authority' });
  expect(
    await port.preflight({
      ...request,
      parentRunId: targetRunId,
      actor: {
        type: 'service',
        id: 'delegation',
        authorityCeiling: {
          ...principal,
          onBehalfOf: { userId: principal.subject.id, source: 'http-session' }
        }
      }
    })
  ).toEqual({
    ok: false,
    reason: '此运行沿用已接纳的工具权限。需要使用其他工具时，请发送新任务。'
  });
});

it('clears only target session-plugin tools for a queued selection without plugins', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight(request);
  if (!accepted.ok) throw new Error(accepted.reason);
  const acceptedBinding = accepted.executionBinding as ExecutionBinding;
  // A real, re-sealed binding carrying a prior session plugin tool.
  const priorBinding = reseal(acceptedBinding, {
    tools: [
      ...acceptedBinding.tools,
      {
        capability: 'cordis.previous-plugin',
        capabilityVersion: '1.0.0',
        plugin: {
          installationId: newEntityId(),
          installationControlVersion: 1,
          packageKey: 'acceptance/previous-plugin',
          packageVersion: '1.0.0',
          packageDigest: `sha256:${'0'.repeat(64)}`
        },
        operations: ['read']
      }
    ]
  });
  expect(isBindingIntact(priorBinding)).toBe(true);
  const targetRunId = setTarget(priorBinding);

  const queued = await port.preflight({
    ...request,
    kind: 'queue',
    targetRunId,
    plugins: []
  });
  if (!queued.ok) throw new Error(queued.reason);

  const queuedBinding = queued.executionBinding as ExecutionBinding;
  expect(isBindingIntact(queuedBinding)).toBe(true);
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain(
    'cordis.previous-plugin'
  );
  expect(queuedBinding.tools).toEqual(acceptedBinding.tools);
  expect(queuedBinding.model?.identifier).toBe(acceptedBinding.model?.identifier);
});
it.each(['ordinary', 'multi-agent', 'command'] as const)(
  'keeps the sealed tools of a historical run when clearing plugins on a %s queue turn',
  async (selection) => {
    const { port, setTarget } = host(
      selection === 'command'
        ? {
            commands: {
              resolve: async () => ({ id: 'session-command' }),
              accept: async () => 'session-command'
            }
          }
        : {}
    );
    const binding = await legacyReviewBinding(host().port);
    const queued = await port.preflight({
      ...request,
      kind: 'queue',
      targetRunId: setTarget(binding),
      ...(selection === 'multi-agent' ? { agents: [{ agentId: 'review-agent' }] } : {})
    });
    if (!queued.ok) throw new Error(queued.reason);
    const queuedBinding = queued.executionBinding as ExecutionBinding;
    expect(isBindingIntact(queuedBinding)).toBe(true);
    expect(queuedBinding.tools).toEqual(binding.tools);
    expect(queuedBinding.sessionPreset).toEqual(binding.sessionPreset);
    expect(queuedBinding.model?.identifier).toBe(binding.model?.identifier);
  }
);
it('refuses a target run from another session, workspace, principal or a tampered binding', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight(request);
  if (!accepted.ok) throw new Error(accepted.reason);
  const binding = accepted.executionBinding as ExecutionBinding;
  const queued = { ...request, kind: 'queue' as const, plugins: [] };

  // Foreign session: the caller could otherwise inherit its executionOptions.
  expect(
    await port.preflight({
      ...queued,
      targetRunId: setTarget(binding, { sessionId: newEntityId() })
    })
  ).toEqual({ ok: false, reason: 'target_not_authorized' });

  // Foreign workspace inside the same tenant.
  expect(
    await port.preflight({
      ...queued,
      targetRunId: setTarget(
        reseal(binding, { principal: { ...principal, workspaceId: 'other' } }),
        {
          workspaceId: 'other'
        }
      )
    })
  ).toEqual({ ok: false, reason: 'target_not_authorized' });

  // Foreign principal in the same scope.
  expect(
    await port.preflight({
      ...queued,
      targetRunId: setTarget(
        reseal(binding, {
          principal: { ...principal, subject: { kind: 'user', id: newEntityId() } }
        })
      )
    })
  ).toEqual({ ok: false, reason: 'target_not_authorized' });

  // Tampered binding: the closure digest no longer covers the tools.
  const tampered = {
    ...binding,
    tools: [{ ...binding.tools[0]!, operations: ['write'] }]
  } as ExecutionBinding;
  expect(isBindingIntact(tampered)).toBe(false);
  expect(await port.preflight({ ...queued, targetRunId: setTarget(tampered) })).toEqual({
    ok: false,
    reason: 'target_not_authorized'
  });

  // Omitted sessionId cannot adopt any target run (even one belonging to the same user).
  const { sessionId: _omittedSession, ...withoutSession } = queued;
  expect(await port.preflight({ ...withoutSession, targetRunId: setTarget(binding) })).toEqual({
    ok: false,
    reason: 'target_not_authorized'
  });

  // Authorization runs before inspecting target externalAgent metadata.
  expect(
    await port.preflight({
      ...request,
      kind: 'steer',
      targetRunId: setTarget(binding, { sessionId: newEntityId(), externalAgent: 'codex' })
    })
  ).toEqual({ ok: false, reason: 'target_not_authorized' });
});
it('orders continuation and parent authorization before discussionReview origin checks and preserves failed review retries', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight(request);
  if (!accepted.ok) throw new Error(accepted.reason);
  const binding = accepted.executionBinding as ExecutionBinding;
  const discussionReview = { inputId: newEntityId(), policyRevision: 1 };
  const foreignReview = setTarget(binding, {
    sessionId: newEntityId(),
    status: 'running',
    discussionReview
  });
  const sameSessionReview = setTarget(binding, {
    status: 'running',
    discussionReview
  });
  const failedReview = setTarget(binding, {
    status: 'failed',
    discussionReview
  });
  const delegationActor = {
    type: 'service' as const,
    id: 'delegation',
    authorityCeiling: {
      ...principal,
      onBehalfOf: { userId: principal.subject.id, source: 'http-session' }
    }
  };

  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      continuationRunId: foreignReview
    })
  ).toEqual({ ok: false, reason: 'continuation_not_authorized' });
  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      continuationRunId: sameSessionReview,
      targetRunId: sameSessionReview
    })
  ).toEqual({ ok: false, reason: 'continuation_not_authorized' });
  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      parentRunId: foreignReview
    })
  ).toEqual({ ok: false, reason: 'delegation_parent_not_authorized' });
  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      parentRunId: sameSessionReview,
      targetRunId: sameSessionReview
    })
  ).toEqual({ ok: false, reason: 'delegation_parent_not_authorized' });
  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      continuationRunId: sameSessionReview
    })
  ).toEqual({ ok: false, reason: 'discussion_review_origin_required' });
  expect(
    await port.preflight({
      ...request,
      actor: delegationActor,
      parentRunId: sameSessionReview
    })
  ).toEqual({ ok: false, reason: 'discussion_review_origin_required' });
  expect(
    await port.preflight({
      ...request,
      retryRunId: failedReview
    })
  ).toMatchObject({ ok: true, recoveredReview: discussionReview });
});
it('rejects mixed run references before loading runs or probing graph steer support', async () => {
  const supportsGraphSteerInput = vi.fn(async () => false);
  const { port, getRun, setTarget } = host({
    graphRuns: () => ({ supportsGraphSteerInput }) as never
  });
  const accepted = await port.preflight(request);
  if (!accepted.ok) throw new Error(accepted.reason);
  const shaDigest = `sha256:${'a'.repeat(64)}`;
  const graphBinding = reseal(accepted.executionBinding as ExecutionBinding, {
    model: null,
    agentDebug: {
      agentId: newEntityId(),
      snapshotId: newEntityId(),
      behaviorDigest: shaDigest
    },
    graph: {
      version: 'execution-graph/v1',
      planDigest: shaDigest,
      definitionDigest: shaDigest,
      artifactRevisionDigest: shaDigest,
      models: [],
      nodes: []
    }
  });
  const continuationRunId = setTarget(graphBinding, { status: 'running' });
  const foreignTargetRunId = setTarget(accepted.executionBinding as ExecutionBinding, {
    sessionId: newEntityId(),
    status: 'running'
  });
  const delegationActor = {
    type: 'service' as const,
    id: 'delegation',
    authorityCeiling: {
      ...principal,
      onBehalfOf: { userId: principal.subject.id, source: 'http-session' }
    }
  };

  getRun.mockClear();
  expect(
    await port.preflight({
      ...request,
      kind: 'steer',
      actor: delegationActor,
      continuationRunId,
      targetRunId: foreignTargetRunId
    })
  ).toEqual({ ok: false, reason: 'continuation_not_authorized' });
  expect(
    await port.preflight({
      ...request,
      kind: 'steer',
      actor: delegationActor,
      parentRunId: continuationRunId,
      targetRunId: foreignTargetRunId
    })
  ).toEqual({ ok: false, reason: 'delegation_parent_not_authorized' });
  expect(getRun).not.toHaveBeenCalled();
  expect(supportsGraphSteerInput).not.toHaveBeenCalled();
});
it('keeps host defaults when a queue turn omits the plugin selection (channel /queue)', async () => {
  const { port, plugins } = host();
  const { plugins: _omitted, ...withoutSelection } = request;
  expect(await port.preflight({ ...withoutSelection, kind: 'queue' })).toMatchObject({
    ok: true
  });
  expect(plugins).toHaveBeenCalledOnce();
});
it('treats an explicit empty selection on an untargeted queue turn as its own admission', async () => {
  const { port, plugins } = host();
  const result = await port.preflight({
    ...request,
    kind: 'queue',
    plugins: []
  });
  if (!result.ok) throw new Error(result.reason);
  const binding = result.executionBinding as ExecutionBinding;
  expect(isBindingIntact(binding)).toBe(true);
  expect(binding.tools.map((tool) => tool.capability).sort()).toEqual([...hostTools].sort());
  // Host defaults are skipped for the explicit empty selection.
  expect(plugins).not.toHaveBeenCalled();
});

it('uses the same capability facts for an opted-in conversation Agent as the ordinary Session', async () => {
  const plugin = {
    installationId: newEntityId(),
    controlVersion: 1,
    versionPolicy: 'pinned' as const,
    operations: ['read']
  };
  const h = makeAuthority({
    release: releaseView({
      spec: { ...EMPTY_SPEC, capabilityPolicy: 'session' }
    }),
    deps: () => ({
      components: {
        context: async () => new Map(),
        resolve: async () => null,
        revalidate: async () => {},
        withCommitGuard: async (_principal, _tools, task) => task()
      },
      sessionPlugins: async () => [
        {
          capability: 'test.product',
          capabilityVersion: '1.0.0',
          plugin: {
            installationId: plugin.installationId,
            installationControlVersion: plugin.controlVersion,
            packageKey: '@test/optional',
            packageVersion: '1.0.0',
            packageDigest: 'sha256:' + '1'.repeat(64)
          },
          operations: plugin.operations,
          sessionPlugin: plugin
        }
      ]
    })
  });
  h.target.register(echoCapability);
  h.target.register({ ...echoCapability, id: 'tools.load' });
  const submission = {
    idempotencyKey: 'session-capability-policy',
    prompt: 'Read',
    tools: [echoCapability.id, 'tools.load']
  };
  const common = {
    submission,
    principal: PRINCIPAL,
    scope: SCOPE,
    existing: null,
    onDemandPluginContext: true,
    automaticPlugins: [plugin]
  };
  const selection = { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId };
  const ordinary = await h.authority.resolveForSubmission({ ...common, agent: null });
  const selected = await h.authority.resolveForSubmission({
    ...common,
    agent: { ...selection, sessionCapabilities: true }
  });
  expect(ordinary.ok && selected.ok).toBe(true);
  if (!ordinary.ok || !selected.ok) return;
  expect(selected.binding.tools).toEqual(ordinary.binding.tools);
  expect(selected.binding.onDemandPluginContext).toBe(true);
  expect(selected.binding.agent).toMatchObject({ ...selection, capabilityPolicy: 'session' });
  expect(await h.authority.availableAutomaticTools(selected.binding)).toEqual(
    new Set(['test.product'])
  );
  expect(await submit(h, { submission, agent: selection })).toMatchObject({
    ok: false,
    reason: 'unknown_capability'
  });
});
