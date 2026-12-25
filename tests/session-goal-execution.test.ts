import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { SessionGoalExecution, LocalOwnerExecutionProof } from '@keeco/contracts';
import { AgentRunService, InMemoryRunStore } from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation,
  type SessionExecutionPort
} from '@keeco/session';
import { authorizeGoalExecution } from '../packages/execution-plane/src/session-goal-execution.js';

type Input = Parameters<SessionExecutionPort['preflight']>[0];
async function fixture(
  selection?: Partial<SessionGoalExecution>,
  localOwnerAuthentication?: LocalOwnerExecutionProof
) {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core),
    admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor = {
    type: 'human' as const,
    id: newEntityId(),
    ...(localOwnerAuthentication ? { authorityCeiling: { localOwnerAuthentication } } : {})
  };
  const sessions = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'created', runId: newEntityId() }),
      cancelRun: async () => true
    }
  });
  const draft = await sessions.createDraft(scope.tenantId, actor);
  const source = await sessions.submit(scope, actor, {
    submissionToken: draft.submissionToken,
    kind: 'context',
    text: '修复项目并验证'
  });
  if (!source.ok) throw Error(source.message);
  const execution: SessionGoalExecution = {
    modelId: 'selected',
    plugins: [{ installationId: 'installed', controlVersion: 1, operations: ['read'] }],
    connectors: [{ connectorId: 'github', connectionId: newEntityId(), operations: ['read'] }],
    skills: [{ skillId: 'development', revisionId: 'fixed' }],
    attachmentVersionIds: ['attachment'],
    knowledgeBaseIds: ['knowledge'],
    resourceReferences: [{ resourceId: 'resource', versionRef: 'version' }],
    executionOptions: { taskMode: 'execute', approvalMode: 'always_ask' },
    ...selection
  };
  const engine = new SessionGoalContinuation({ store, goals: store, sessions });
  const now = new Date();
  const goal = await engine.createGoal(scope, source.sessionId, {
    goalId: newEntityId(),
    actor,
    objective: '修复项目并验证',
    stopEpoch: 0,
    now,
    nextWake: now,
    quota: { maxWakes: 3, maxElapsedMs: 60_000, maxTokens: 100000 },
    execution,
    sourceInput: { inputId: source.inputId, inputSeq: source.inputSeq }
  });
  const session = (await store.getSession(scope, source.sessionId))!;
  const input: Input = {
    ...(Object.fromEntries(
      Object.entries(execution).filter(([, value]) => value !== undefined)
    ) as Pick<Input, keyof SessionGoalExecution>),
    kind: 'advance',
    sessionId: session.id,
    idempotencyKey: `session-preflight:goal:${goal.id}:wake:1`,
    prompt: `[goal continuation 1] ${goal.objective}`,
    actor: {
      type: 'service',
      id: 'goal-continuation',
      authorityCeiling: {
        ...scope,
        ...(localOwnerAuthentication ? { localOwnerAuthentication } : {}),
        onBehalfOf: { userId: actor.id, source: 'automation' },
        historyFromInputSeq: goal.authorization!.historyFromInputSeq,
        goalContinuation: {
          goalId: goal.id,
          revision: goal.revision,
          wake: 1,
          policyRevision: session.policyRevision,
          controlRevision: session.controlRevision
        }
      }
    }
  };
  const valid = (candidate = input, clock = now) =>
    authorizeGoalExecution(store, candidate, scope.workspaceId, clock);
  return { store, admission, scope, actor, engine, goal, input, now, valid };
}

it('uses current durable human choices without relabeling the service actor or trusting request-only consent', async () => {
  const f = await fixture();
  expect(await f.valid()).toBe(true);
  expect(await authorizeGoalExecution(undefined, f.input, f.scope.workspaceId)).toBe(false);
  expect(await authorizeGoalExecution(f.store, f.input, 'different-workspace')).toBe(false);
  const missing = { ...f.input, actor: { type: 'service' as const, id: 'goal-continuation' } };
  expect(await f.valid(missing)).toBe(false);
});

it('retains trusted local owner proof and refuses a substituted or missing wake identity', async () => {
  const proof: LocalOwnerExecutionProof = {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
  };
  const f = await fixture(undefined, proof);
  expect(f.goal.authorization?.localOwnerAuthentication).toEqual(proof);
  expect(await f.valid()).toBe(true);
  for (const altered of [
    undefined,
    { ...proof, ownerId: newEntityId() },
    { ...proof, deviceId: newEntityId() }
  ]) {
    const input = structuredClone(f.input);
    (input.actor.authorityCeiling as Record<string, unknown>).localOwnerAuthentication = altered;
    expect(await f.valid(input)).toBe(false);
  }
});

const mutations: [string, (input: Input) => Input][] = [
  ['model', (i) => ({ ...i, modelId: 'other' })],
  ['agent', (i) => ({ ...i, agentId: 'other' })],
  [
    'plugin',
    (i) => ({
      ...i,
      plugins: [{ installationId: 'installed', controlVersion: 1, operations: ['write'] }]
    })
  ],
  ['connector', (i) => ({ ...i, connectors: [{ ...i.connectors![0]!, operations: ['write'] }] })],
  ['skill', (i) => ({ ...i, skills: [{ skillId: 'development', revisionId: 'other' }] })],
  ['attachment', (i) => ({ ...i, attachmentVersionIds: ['other'] })],
  ['knowledge', (i) => ({ ...i, knowledgeBaseIds: ['other'] })],
  [
    'resource',
    (i) => ({ ...i, resourceReferences: [{ resourceId: 'resource', versionRef: 'other' }] })
  ],
  ['runtime', (i) => ({ ...i, runtimeMode: { id: 'other', revision: 'other' } })],
  [
    'approval',
    (i) => ({ ...i, executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' } })
  ],
  ['prompt', (i) => ({ ...i, prompt: 'unrecorded objective' })],
  ['token', (i) => ({ ...i, idempotencyKey: 'unrecorded token' })],
  ['session', (i) => ({ ...i, sessionId: newEntityId() })],
  ['queue', (i) => ({ ...i, kind: 'queue' })],
  ['external', (i) => ({ ...i, externalAgent: 'codex' })],
  ['delegation', (i) => ({ ...i, parentRunId: newEntityId() })],
  ['agents', (i) => ({ ...i, agents: [{ agentId: 'other' }] })],
  ['lane', (i) => ({ ...i, actor: { ...i.actor, id: 'channel' } })],
  [
    'principal',
    (i) => ({
      ...i,
      actor: {
        ...i.actor,
        authorityCeiling: {
          ...(i.actor.authorityCeiling as object),
          onBehalfOf: { userId: 'other', source: 'automation' }
        }
      }
    })
  ],
  [
    'tenant',
    (i) => ({
      ...i,
      actor: {
        ...i.actor,
        authorityCeiling: { ...(i.actor.authorityCeiling as object), tenantId: 'other' }
      }
    })
  ]
];
it.each(mutations)(
  'refuses a changed %s before looking up execution resources',
  async (_name, mutate) => {
    const f = await fixture();
    expect(await f.valid(mutate(f.input))).toBe(false);
  }
);

it('refuses paused, stale, expired and revoked grants', async () => {
  const f = await fixture();
  expect(await f.valid(f.input, new Date(f.now.getTime() + 60001))).toBe(false);
  const paused = await f.engine.controlGoal(f.scope, f.actor, f.goal.sessionId, f.goal.id, {
    expectedRevision: f.goal.revision,
    status: 'paused'
  });
  expect(await f.valid()).toBe(false);
  await f.engine.controlGoal(f.scope, f.actor, f.goal.sessionId, f.goal.id, {
    expectedRevision: paused.revision,
    status: 'active'
  });
  expect(await f.valid()).toBe(false);
  const other = newEntityId();
  await f.store.addMembership({
    ...f.scope,
    sessionId: f.goal.sessionId,
    principalType: 'human',
    principalId: other,
    role: 'owner',
    historyGrant: true,
    now: f.now
  });
  await f.store.removeMembership(f.scope, f.goal.sessionId, 'human', f.actor.id, f.now);
  const current = (await f.store.getGoal(f.scope, f.goal.sessionId, f.goal.id))!;
  const ceiling = f.input.actor.authorityCeiling as { goalContinuation: object };
  f.input.actor.authorityCeiling = {
    ...ceiling,
    goalContinuation: { ...ceiling.goalContinuation, revision: current.revision }
  };
  expect(await f.valid(f.input, new Date())).toBe(false);
});

it('treats empty optional selections as no selection', async () => {
  const f = await fixture({
    plugins: [],
    skills: [],
    knowledgeBaseIds: [],
    resourceReferences: []
  });
  const input = { ...f.input };
  delete input.plugins;
  delete input.skills;
  delete input.knowledgeBaseIds;
  delete input.resourceReferences;
  expect(await f.valid(input)).toBe(true);
});

it('rechecks resources and execution authority using the owner with automation provenance', async () => {
  const f = await fixture();
  const runStore = new InMemoryRunStore();
  const runs = new AgentRunService({
    store: runStore,
    targets: [],
    authority: 'goal-test',
    scope: f.scope,
    workerId: 'goal-test',
    makeId: () => newEntityId()
  });
  const prepare = vi
    .spyOn(runs, 'prepareSessionExecution')
    .mockResolvedValue({ outcome: 'refused', reason: 'model_revoked', message: '模型授权已撤销' });
  const describe = vi.fn<(...args: unknown[]) => Promise<{ digest: string }>>(async () => ({
    digest: 'digest'
  }));
  const retrieve = vi.fn(async () => []);
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore,
    workspaceId: f.scope.workspaceId,
    nativeTools: [],
    session: { store: f.store, admission: f.admission, resources: { describe } as never },
    knowledge: { authorize: async () => {}, retrieve }
  });
  expect(await port.preflight(f.input)).toEqual({ ok: false, reason: 'model_revoked' });
  expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.calls[0]?.[1]).toMatchObject({
    principal: { subject: { kind: 'user', id: f.actor.id }, source: 'automation' },
    plugins: f.input.plugins,
    connectors: f.input.connectors,
    skills: f.input.skills
  });
  expect(describe.mock.calls[0]?.[1]).toEqual({ type: 'human', id: f.actor.id });
  expect(retrieve).toHaveBeenCalledWith(f.scope.tenantId, f.actor.id, 'knowledge', f.input.prompt);
  expect(await port.preflight({ ...f.input, modelId: 'changed' })).toEqual({
    ok: false,
    reason: 'goal_execution_not_authorized'
  });
  expect(prepare).toHaveBeenCalledOnce();
  expect(describe).toHaveBeenCalledOnce();
  expect(retrieve).toHaveBeenCalledOnce();
});

it('resolves the retained native agent again and respects a revoked publication', async () => {
  const f = await fixture({
    agentId: 'selected-agent',
    modelId: undefined,
    plugins: [],
    connectors: [],
    skills: [],
    knowledgeBaseIds: [],
    resourceReferences: []
  });
  const runStore = new InMemoryRunStore();
  const runs = new AgentRunService({
    store: runStore,
    targets: [],
    authority: 'goal-test',
    scope: f.scope,
    workerId: 'goal-test',
    makeId: () => newEntityId()
  });
  const resolveAgent = vi.fn(async () => {
    throw Object.assign(new Error('revoked'), { code: 'agent_publication_revoked' });
  });
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore,
    workspaceId: f.scope.workspaceId,
    nativeTools: [],
    resolveAgent,
    session: { store: f.store, admission: f.admission }
  });
  expect(await port.preflight(f.input)).toEqual({ ok: false, reason: 'agent_publication_revoked' });
  expect(resolveAgent).toHaveBeenCalledWith(f.scope.tenantId, 'selected-agent');
  expect(await port.preflight({ ...f.input, agentId: 'other' })).toEqual({
    ok: false,
    reason: 'goal_execution_not_authorized'
  });
  expect(resolveAgent).toHaveBeenCalledOnce();
});
