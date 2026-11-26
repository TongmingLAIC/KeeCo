import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  executionValueDigest,
  isBindingIntact,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  nativeSessionPresets,
  recordedSessionPreset,
  type SessionInputRecord
} from '@keeco/plugins/sessions';
import type { SessionPresetId } from '@keeco/contracts';
import { PRINCIPAL, echoCapability, makeAuthority } from './execution-binding/fixtures.js';

const principal: ExecutionPrincipal = PRINCIPAL;
const request = {
  idempotencyKey: 'preset',
  kind: 'advance' as const,
  prompt: 'inspect',
  plugins: [] as const,
  actor: { type: 'human' as const, id: principal.subject.id, authorityCeiling: principal },
  sessionId: newEntityId()
};
const hostTools = [
  'tools.load',
  'project.files.read',
  'project.git.diff',
  'project.files.edit',
  'project.process.run',
  'browser.open',
  'session.delegate'
];

/** Re-seal a real binding after a deliberate edit; the digest then matches. */
function reseal(
  binding: ExecutionBinding,
  patch: Pick<
    Partial<ExecutionBinding>,
    'tools' | 'principal' | 'graph' | 'model' | 'agentDebug'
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
    commands?: Parameters<typeof createAgentRunSessionExecutionPort>[0]['commands'];
    graphRuns?: Parameters<typeof createAgentRunSessionExecutionPort>[0]['graphRuns'];
  } = {}
) {
  // REAL ExecutionBindingAuthority + AgentRunService: the admission below runs
  // the production resolver, including inheritanceRefusal and
  // verifyBindingFacts, instead of a stubbed prepareSessionExecution.
  const fixture = makeAuthority();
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

it.each<[SessionPresetId, string[]]>([
  ['code-review', ['tools.load', 'project.files.read', 'project.git.diff']],
  ['development', hostTools.slice(0, 5)],
  ['web-development', hostTools.slice(0, 6)],
  ['standard', hostTools]
])('resolves %s against the host and pins only admitted initial tools', async (id, expected) => {
  const { port, plugins } = host();
  const result = await port.preflight({
    ...request,
    executionOptions: { preset: id, taskMode: 'plan' }
  });
  expect(result).toMatchObject({
    ok: true,
    executionBinding: {
      sessionPreset: { id, revision: executionValueDigest(nativeSessionPresets[id]) }
    }
  });
  if (!result.ok) throw new Error(result.reason);
  const binding = result.executionBinding as ExecutionBinding;
  expect(isBindingIntact(binding)).toBe(true);
  expect(binding.tools.map((t) => t.capability).sort()).toEqual([...expected].sort());
  expect(binding.sessionPreset!.initialTools).toEqual(
    nativeSessionPresets[id].initialTools.filter((t) => hostTools.includes(t))
  );
  expect(plugins.mock.calls).toHaveLength(id === 'standard' ? 1 : 0);
});
it('preserves the binding on a steer and refuses to widen the running task', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
  if (!accepted.ok) throw new Error(accepted.reason);
  const binding = accepted.executionBinding as ExecutionBinding;
  const steer = { ...request, kind: 'steer' as const, targetRunId: setTarget(binding) };
  expect(await port.preflight(steer)).toMatchObject({
    ok: true,
    executionBinding: { closureDigest: binding.closureDigest }
  });
  const retry = { ...request, retryRunId: steer.targetRunId };
  expect(await port.preflight(retry)).toMatchObject({
    ok: true,
    executionBinding: { closureDigest: binding.closureDigest }
  });
  expect(
    await port.preflight({ ...steer, executionOptions: { preset: 'development' } })
  ).toMatchObject({ ok: false });
});
it('refuses additional plugin grants outside a restricted preset before resolving tools', async () => {
  const { port, fixture } = host();
  const extra = { installationId: newEntityId(), controlVersion: 1, operations: ['write'] };
  expect(
    await port.preflight({
      ...request,
      plugins: [extra],
      executionOptions: { preset: 'code-review' }
    })
  ).toMatchObject({ ok: false });
  // Nothing reached the binding authority (the guard runs before resolution).
  expect(fixture.state.modelLog).toEqual([]);
});
it('clears only target session-plugin tools for a queued selection without plugins', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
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
  // The target run still pins the capability preset and route.
  expect(queuedBinding.sessionPreset?.id).toBe('code-review');
  expect(queuedBinding.model?.identifier).toBe(acceptedBinding.model?.identifier);
});
it('keeps a restricted preset ceiling for a queued selection that clears plugins', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
  if (!accepted.ok) throw new Error(accepted.reason);
  const acceptedBinding = accepted.executionBinding as ExecutionBinding;
  const targetRunId = setTarget(acceptedBinding);

  const queued = await port.preflight({
    ...request,
    kind: 'queue',
    targetRunId,
    plugins: []
  });
  if (!queued.ok) throw new Error(queued.reason);

  const queuedBinding = queued.executionBinding as ExecutionBinding;
  expect(queuedBinding.sessionPreset?.id).toBe('code-review');
  expect(queuedBinding.model?.identifier).toBe(acceptedBinding.model?.identifier);
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain('project.files.edit');
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain('project.process.run');
});
it('keeps the pinned preset for a queued selection with a multi-agent selection', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
  if (!accepted.ok) throw new Error(accepted.reason);
  const acceptedBinding = accepted.executionBinding as ExecutionBinding;
  const targetRunId = setTarget(acceptedBinding);

  const queued = await port.preflight({
    ...request,
    kind: 'queue',
    targetRunId,
    plugins: [],
    agents: [{ agentId: 'review-agent' }]
  });
  if (!queued.ok) throw new Error(queued.reason);

  // `agents` makes the turn non-ordinaryNative; the preset must still ride the
  // sealed binding instead of widening to every native tool.
  const queuedBinding = queued.executionBinding as ExecutionBinding;
  expect(queuedBinding.sessionPreset?.id).toBe('code-review');
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain('project.files.edit');
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain('project.process.run');
});
it('keeps the pinned preset for a queued selection with a command binding', async () => {
  // The head run cannot itself be command-bound with a restricted preset
  // (command-bound turns require the general preset), so the target binding is
  // admitted plainly and the queued turn arrives through the command lane.
  const acceptedHost = host();
  const accepted = await acceptedHost.port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
  if (!accepted.ok) throw new Error(accepted.reason);
  const acceptedBinding = accepted.executionBinding as ExecutionBinding;
  const { port, setTarget } = host({
    commands: {
      resolve: async () => ({ id: 'session-command' }),
      accept: async () => 'session-command'
    }
  });
  const targetRunId = setTarget(acceptedBinding);

  const queued = await port.preflight({
    ...request,
    kind: 'queue',
    targetRunId,
    plugins: []
  });
  if (!queued.ok) throw new Error(queued.reason);

  const queuedBinding = queued.executionBinding as ExecutionBinding;
  expect(queuedBinding.sessionPreset?.id).toBe('code-review');
  expect(queuedBinding.tools.map((tool) => tool.capability)).not.toContain('project.files.edit');
});
it('refuses a target run from another session, workspace, principal or a tampered binding', async () => {
  const { port, setTarget } = host();
  const accepted = await port.preflight({
    ...request,
    executionOptions: { preset: 'code-review' }
  });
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
    plugins: [],
    executionOptions: { preset: 'code-review' }
  });
  if (!result.ok) throw new Error(result.reason);
  const binding = result.executionBinding as ExecutionBinding;
  expect(isBindingIntact(binding)).toBe(true);
  expect(binding.sessionPreset?.id).toBe('code-review');
  expect(binding.tools.map((tool) => tool.capability).sort()).toEqual(
    ['tools.load', 'project.files.read', 'project.git.diff'].sort()
  );
  // Host defaults are skipped for the explicit empty selection.
  expect(plugins).not.toHaveBeenCalled();
});
it('restores a member’s latest visible selection across intervening inputs and handles legacy sessions', async () => {
  const row = (inputSeq: number, id?: SessionPresetId, patch: Partial<SessionInputRecord> = {}) =>
    ({
      inputSeq,
      kind: 'advance',
      status: 'processed',
      actorType: 'human',
      actorId: principal.subject.id,
      authorityCeiling: { executionBinding: id ? { sessionPreset: { id } } : {} },
      ...patch
    }) as SessionInputRecord;
  const rows = [
    row(1, 'code-review'),
    row(2, 'development', { status: 'withdrawn' }),
    row(3, 'development', { actorId: newEntityId() })
  ];
  const session = { id: request.sessionId, tenantId: principal.tenantId, nextInputSeq: 4 };
  const admission = {
    listInputs: vi.fn(
      async (_scope: unknown, _id: string, q?: { afterSeq?: number; limit?: number }) =>
        rows.filter((r) => r.inputSeq > (q?.afterSeq ?? 0)).slice(0, q?.limit)
    )
  };
  expect(await recordedSessionPreset(admission, session, principal.subject.id, 1)).toBe(
    'code-review'
  );
  expect(await recordedSessionPreset(admission, session, principal.subject.id, 2)).toBe('standard');
  rows.push(row(4));
  expect(
    await recordedSessionPreset(admission, { ...session, nextInputSeq: 5 }, principal.subject.id, 1)
  ).toBe('standard');
});
