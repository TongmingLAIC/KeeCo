import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  SqliteRunStore,
  createPluginTarget,
  type CallDecisionPolicy,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { createMcpPluginExecutorResolver } from '@keeco/protocol-mcp';
import {
  callDecisionFrom,
  createRunToolApprovalPolicyCore
} from '../packages/execution-plane/src/harness/approval-core.js';
import { createAuthoringPluginExecution } from '../packages/execution-plane/src/authoring-plugins.js';
import { permissionControl } from './helpers/permission-policy.js';
import { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import {
  activate,
  actor,
  principal,
  harness,
  loopbackPeer
} from './fixtures/mcp-installed/helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(requireApproval = false, asynchronousPrincipal = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-authoring-plugin-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  const peer = await loopbackPeer();
  cleanup.push(peer.close);
  const h = harness();
  cleanup.push(() => h.owner.close());
  const installed = await activate(h, peer);
  const target = createPluginTarget([], 'standard-mcp', [createMcpPluginExecutorResolver(h.owner)]);
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    target,
    principal.workspaceId
  );
  const user: ExecutionPrincipal = {
    tenantId: actor.tenantId,
    workspaceId: principal.workspaceId,
    subject: { kind: 'user', id: actor.subjectId },
    source: 'http-session',
    delegatedBy: null
  };
  const creatorActor = {
    tenantId: actor.tenantId,
    userId: actor.subjectId,
    sessionId: newEntityId()
  };
  const selection = (await session.catalog(creatorActor))[0]!.sessionExecution!.selection;
  selection.operations = ['mcp:remote#echo'];
  const model = {
    modelCatalogId: newEntityId(),
    routeId: newEntityId(),
    providerId: newEntityId(),
    routeProtocol: 'openai.chat',
    upstreamModelId: 'fixture',
    providerBaseUrl: 'http://unused.invalid'
  };
  const authority = new ExecutionBindingAuthority({
    account: { userById: async () => ({ status: 'active' }) },
    services: null,
    agents: null,
    skills: null,
    plugins: null,
    model: { resolveAuthorized: async () => model, defaultIdentifier: async () => 'fixture' },
    targets: [target],
    scope: { tenantId: actor.tenantId, workspaceId: principal.workspaceId },
    sessionPlugins: async (p, selections) =>
      (await Promise.all(selections.map((s) => session.compose(p, s)))).flat()
  });
  // Explicit prior fixture approval; with `requireApproval` the policy asks instead
  // and a person has to answer before the call runs.
  const decision: CallDecisionPolicy = {
    decide: async () =>
      requireApproval ? { kind: 'ask', reason: 'operation-confirmation' } : { kind: 'allow' }
  };
  const runs = new AgentRunService({
    store,
    targets: [target],
    authority: 'isolated-acceptance',
    scope: { tenantId: actor.tenantId, workspaceId: principal.workspaceId },
    resolver: authority,
    revalidator: authority,
    approvalPolicy: decision
  });
  cleanup.push(() => runs.quiesce({ abort: true }));
  let allowed = true;
  const port = createAuthoringPluginExecution({
    store,
    runs: async () => runs,
    targets: () => [target],
    principal: asynchronousPrincipal ? async () => user : () => user,
    authorize: async () => {
      if (!allowed) throw new Error('revoked');
    },
    selections: async () => [selection],
    compose: async (p, selections) => ({
      tools: (await Promise.all(selections.map((s) => session.compose(p, s)))).flat()
    }),
    approval: decision
  });
  const described = (await port.catalog(creatorActor)).tools[0]!;
  expect(described.inputSchema).toHaveProperty('properties.operation');
  const capability = described.id;
  return {
    root,
    db,
    store,
    peer,
    h,
    installed,
    port,
    session,
    target,
    user,
    model,
    actor: creatorActor,
    selection,
    capability,
    revoke: () => {
      allowed = false;
    }
  };
}
it('awaits the trusted host principal before composition and sealing an authoring run', async () => {
  const f = await setup(false, true);
  const environment = await f.port.open({
    actor: f.actor,
    policy: { plugins: [f.selection], tools: [f.capability], maxToolCalls: 2 },
    signal: AbortSignal.timeout(10_000)
  });
  try {
    const run = await f.store.getRun(environment.id);
    expect(run?.binding?.principal).toEqual(f.user);
    expect(run?.input.principal).toEqual(f.user);
    expect(await f.store.listCalls(environment.id)).toEqual([]);
  } finally {
    await environment.close();
  }
});
it('executes a real approved MCP package through the authoritative SQLite Run/Call/Attempt ledger and prevents ungranted operations', async () => {
  const f = await setup();
  const signal = AbortSignal.timeout(15_000);
  const environment = await f.port.open({
    actor: f.actor,
    policy: { plugins: [f.selection], tools: [f.capability], maxToolCalls: 3 },
    signal
  });
  try {
    const result = await environment.invoke(
      f.capability,
      { operation: 'echo', arguments: { value: 'authoring-mcp-verified' } },
      'echo-1',
      signal
    );
    expect(JSON.stringify(result)).toContain('authoring-mcp-verified');
    expect(f.peer.calls).toEqual([
      { name: 'echo', arguments: { value: 'authoring-mcp-verified' } }
    ]);
    const run = await f.store.getRun(environment.id);
    expect(run?.binding?.tools[0]?.plugin?.installationId).toBe(f.installed.row.id);
    const calls = await f.store.listCalls(environment.id);
    expect(calls[0]).toMatchObject({ status: 'succeeded', capabilityId: f.capability });
    expect(
      (await f.db.query('SELECT * FROM agent_attempts WHERE call_id=?', [calls[0]!.id])).rows
    ).toHaveLength(1);
    await expect(
      environment.invoke(f.capability, { operation: 'whoami', arguments: {} }, 'forbidden', signal)
    ).rejects.toThrow();
    expect(f.peer.calls).toHaveLength(1);
  } finally {
    await environment.close();
  }
}, 20_000);
it('rechecks revocation before dispatch and retains failed/cancelled audit evidence', async () => {
  const f = await setup();
  const signal = AbortSignal.timeout(10_000);
  const environment = await f.port.open({
    actor: f.actor,
    policy: { plugins: [f.selection], tools: [f.capability], maxToolCalls: 2 },
    signal
  });
  await f.h.service.disable(actor, f.installed.row.id, f.installed.row.controlVersion);
  try {
    await expect(
      environment.invoke(
        f.capability,
        { operation: 'echo', arguments: { value: 'denied' } },
        'deny',
        signal
      )
    ).rejects.toThrow();
  } finally {
    await environment.close();
  }
  expect(f.peer.calls).toHaveLength(0);
  expect((await f.store.getRun(environment.id))?.binding?.tools[0]?.plugin?.installationId).toBe(
    f.installed.row.id
  );
}, 15_000);

it.runIf(process.platform === 'darwin')(
  'executes a published Agent model/plugin loop through the real graph sandbox and normal MCP dispatcher',
  async () => {
    const { SandboxedGraphRuntime } = await import('@keeco/agent-runtime/graph');
    const { LocalTrustedTarget } = await import('@keeco/agent-runtime');
    const { creatorAgentSpec } = await import('@keeco/agent-creator');
    const { compileNativeBuild, readNativeGraphPlan } = await import('@keeco/agent-platform');
    const { NativeGraphExecutionPort } = await import('@keeco/execution-plane');
    const f = await setup();
    const revisionDigest = `sha256:${'a'.repeat(64)}`;
    const agentId = newEntityId();
    const source = creatorAgentSpec({
      key: 'plugin-sandbox',
      content: {
        name: 'Plugin Sandbox',
        description: 'Isolated acceptance',
        instruction: 'Call echo and return its receipt.',
        sandbox: true,
        existingSkillIds: [],
        pluginSelections: [],
        authoringExecution: {
          plugins: [{ ...f.selection, versionPolicy: 'pinned' }],
          tools: [f.capability],
          maxToolCalls: 4
        }
      },
      resources: {
        plugins: [],
        skills: [],
        model: { id: f.model.modelCatalogId, catalogId: f.model.modelCatalogId, revisionDigest }
      },
      newSkills: []
    });
    const now = new Date();
    const built = compileNativeBuild(
      {
        id: newEntityId(),
        tenantId: actor.tenantId,
        agentId,
        spec: source,
        digest: '',
        version: 1,
        createdBy: actor.subjectId,
        updatedBy: actor.subjectId,
        createdAt: now,
        updatedAt: now
      },
      { tenantId: actor.tenantId, agentId, expectedDraftVersion: 1, actor: actor.subjectId, now }
    );
    const plan = readNativeGraphPlan(built.candidate, built.artifact)!;
    let turns = 0;
    const modelTarget = new LocalTrustedTarget(
      {
        id: 'isolated-model-fixture',
        async generate(request) {
          turns++;
          expect(request.tools?.some((t) => t.id === f.capability)).toBe(true);
          return turns === 1
            ? {
                content: '',
                toolCalls: [
                  {
                    id: 'mcp-echo',
                    name: f.capability,
                    arguments: JSON.stringify({
                      operation: 'echo',
                      arguments: { value: 'sandbox-plugin-verified' }
                    })
                  }
                ],
                usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 }
              }
            : {
                content: 'sandbox-plugin-verified',
                toolCalls: [],
                usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 }
              };
        }
      },
      []
    );
    const broker = {
      id: 'test-resource-broker',
      kind: 'local-trusted' as const,
      trusted: true,
      canExecute: (id: string) => modelTarget.canExecute(id) || f.target.canExecute(id),
      describeCapability: (id: string) => f.target.describeCapability(id),
      execute: (
        command: import('@keeco/contracts').ExecutionCommand,
        context?: import('@keeco/agent-runtime').ExecutionRuntimeContext
      ) =>
        (f.target.canExecute(command.capabilityId) ? f.target : modelTarget).execute(
          command,
          context
        )
    };
    const sandbox = new SandboxedGraphRuntime(broker);
    cleanup.push(() => sandbox.close());
    const installationId = newEntityId(),
      releaseId = newEntityId(),
      revisionId = newEntityId();
    const view: import('@keeco/agent-runtime').InstalledReleaseView = {
      installation: { id: installationId, version: 1, releaseId },
      release: { id: releaseId, revisionId, revisionDigest },
      revision: { id: revisionId, revisionDigest, candidateId: built.candidate.id },
      candidate: built.candidate,
      decision: { id: newEntityId() },
      spec: built.candidate.canonicalSpec,
      graph: {
        plan,
        artifactRevisionDigest: built.artifact.revisionDigest,
        runtimeRequirements: {
          networkPolicy: 'denied',
          deploymentTarget: 'sandbox',
          sandboxProvider: sandbox.target.id
        }
      },
      configuration: {
        models: [
          {
            dependencyId: source.dependencyRequirements.find((d) => d.kind === 'model')!.id,
            revisionDigest,
            modelId: f.model.modelCatalogId,
            ...f.model
          }
        ],
        skills: [],
        plugins: []
      }
    };
    const pins = { resolveInstalledRelease: async () => view };
    const authority = new ExecutionBindingAuthority({
      account: { userById: async () => ({ status: 'active' }) },
      services: null,
      agents: pins,
      skills: null,
      plugins: null,
      model: {
        resolveAuthorized: async () => f.model,
        defaultIdentifier: async () => f.model.modelCatalogId
      },
      targets: [sandbox.target, modelTarget, f.target],
      scope: { tenantId: actor.tenantId, workspaceId: principal.workspaceId },
      sandbox: () => ({ id: sandbox.target.id, osIsolation: sandbox.available, capabilityIds: [] }),
      sessionPlugins: async (p, selections) =>
        (await Promise.all(selections.map((s) => f.session.compose(p, s)))).flat()
    });
    const graph = new NativeGraphExecutionPort({
      agentPins: pins,
      interactions: { poll: async () => null },
      sandboxDriver: (p) => sandbox.driver(p),
      sandboxAgentStep: (args, signal) => sandbox.nextAgentStep(args, signal),
      prepareAgentModel: (...args) => service.prepareGraphAgentModel(...args)
    });
    const service: AgentRunService = new AgentRunService({
      store: f.store,
      targets: [sandbox.target, modelTarget, f.target],
      authority: 'sandbox-acceptance',
      scope: { tenantId: actor.tenantId, workspaceId: principal.workspaceId },
      resolver: authority,
      revalidator: authority,
      instructions: authority,
      graph,
      // This case checks the pending → explicit approval transition below: under 修改时询问
      // the effectful call asks, and a person has to answer.
      approvalPolicy: callDecisionFrom(
        createRunToolApprovalPolicyCore(
          f.store,
          { waiver: async () => null },
          undefined,
          undefined,
          permissionControl
        )
      )
    });
    cleanup.push(() => service.quiesce({ abort: true }));
    const submitted = await service.submit(
      { idempotencyKey: newEntityId(), prompt: '{"question":"verify"}', approvalMode: 'on_demand' },
      { principal: f.user, agent: { agentId, installationId } }
    );
    expect(submitted, JSON.stringify(submitted)).toMatchObject({ outcome: 'created' });
    if (submitted.outcome !== 'created') throw new Error('not admitted');
    await service.drain();
    const pending = (await f.store.listCalls(submitted.run.id)).find(
      (c) => c.approval?.status === 'pending'
    )!;
    expect(f.peer.calls).toHaveLength(0);
    expect(
      (
        await f.store.decideApproval({
          runId: submitted.run.id,
          callId: pending.id,
          requestDigest: pending.approval!.requestDigest,
          decision: 'approved',
          principal: f.user,
          now: new Date()
        })
      ).outcome
    ).toBe('decided');
    await service.drain();
    const run = await f.store.getRun(submitted.run.id);
    expect(
      run,
      JSON.stringify({
        failure: run?.failure,
        state: run?.driverState,
        calls: await f.store.listCalls(submitted.run.id)
      })
    ).toMatchObject({ status: 'succeeded', output: '{"answer":"sandbox-plugin-verified"}' });
    expect(turns).toBe(2);
    expect(f.peer.calls).toEqual([
      { name: 'echo', arguments: { value: 'sandbox-plugin-verified' } }
    ]);
    const attempts = (
      await f.db.query('SELECT target_id FROM agent_attempts WHERE run_id=?', [run!.id])
    ).rows;
    expect(attempts).toHaveLength(3);
    expect(attempts.every((a) => a.target_id === sandbox.target.id)).toBe(true);
  },
  90_000
);

it.each(['approved', 'rejected'] as const)(
  'waits for an explicit %s decision and never duplicates an authoring call',
  async (decision) => {
    const f = await setup(true);
    const signal = AbortSignal.timeout(15_000);
    const environment = await f.port.open({
      actor: f.actor,
      policy: { plugins: [f.selection], tools: [f.capability], maxToolCalls: 2 },
      signal
    });
    const invocation = environment
      .invoke(
        f.capability,
        { operation: 'echo', arguments: { value: 'approved-fixture' } },
        'approval-fixture',
        signal
      )
      .then(
        (value) => ({ value }),
        (error) => ({ error })
      );
    let waiting: Awaited<ReturnType<typeof f.store.listCalls>>[number] | undefined;
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = (await f.store.listCalls(environment.id)).find(
        (c) => c.approval?.status === 'pending'
      );
      if (!waiting) await new Promise((r) => setTimeout(r, 10));
    }
    expect(waiting).toBeDefined();
    expect(f.peer.calls).toHaveLength(0);
    const restarted = await SqliteRunStore.open(f.db);
    expect(
      (
        await restarted.decideApproval({
          runId: environment.id,
          callId: waiting!.id,
          requestDigest: waiting!.approval!.requestDigest,
          decision,
          principal: f.user,
          now: new Date()
        })
      ).outcome
    ).toBe('decided');
    const result = await invocation;
    expect('error' in result).toBe(decision === 'rejected');
    await environment.close();
    expect(f.peer.calls).toHaveLength(decision === 'approved' ? 1 : 0);
    expect(await f.store.listCalls(environment.id)).toHaveLength(1);
    expect((await f.store.getRun(environment.id))?.status).toBe(
      decision === 'approved' ? 'succeeded' : 'canceled'
    );
  },
  20_000
);

it('resolves installed-latest for new tests, pins a comparison series and never repins an open run', async () => {
  const f = await setup();
  const selection = { ...f.selection, versionPolicy: 'installed-latest' as const };
  const policy = { plugins: [selection], tools: [f.capability], maxToolCalls: 2 };
  const pinned = await f.port.pin!(f.actor, policy);
  const signal = AbortSignal.timeout(15_000);
  const old = await f.port.open({ actor: f.actor, policy, signal });
  const disabled = await f.h.service.disable(
    actor,
    f.installed.row.id,
    f.installed.row.controlVersion
  );
  const enabled = await f.h.service.enable(actor, disabled.id, disabled.controlVersion);
  await expect(f.port.validate(f.actor, pinned)).rejects.toThrow('MCP 安装选择已变化。');
  await expect(
    old.invoke(f.capability, { operation: 'echo', arguments: { value: 'stale' } }, 'stale', signal)
  ).rejects.toThrow();
  await old.close();
  expect(f.peer.calls).toHaveLength(0);
  const fresh = await f.port.open({ actor: f.actor, policy, signal });
  try {
    await fresh.invoke(
      f.capability,
      { operation: 'echo', arguments: { value: 'current' } },
      'current',
      signal
    );
    const binding = (await f.store.getRun(fresh.id))!.binding!.tools[0]!.sessionPlugin!;
    expect('installationId' in binding && binding.controlVersion).toBe(enabled.controlVersion);
    expect((await f.store.getRun(old.id))!.binding!.tools[0]!.sessionPlugin).toMatchObject({
      controlVersion: f.installed.row.controlVersion
    });
  } finally {
    await fresh.close();
  }
  expect(f.peer.calls).toEqual([{ name: 'echo', arguments: { value: 'current' } }]);
}, 20_000);
