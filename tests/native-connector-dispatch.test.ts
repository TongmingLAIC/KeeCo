import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  ConnectionRequestDismissed,
  InMemoryRunStore,
  SqliteRunStore,
  buildExecutionBinding,
  modelFacingToolSchema,
  executionValueDigest
} from '@keeco/agent-runtime';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import { connectorToolCapabilities } from '@keeco/connections';
import {
  AgentRunBridge,
  CapabilityPermissions,
  ConnectorConnectionInteractions,
  ConnectorToolPreparation,
  ConnectorToolTarget,
  HarnessBootstrap,
  SystemCapabilityCatalog,
  createConnectorRunAuthority,
  createRunToolApprovalPolicy,
  sessionPluginComposition,
  defineNativeToolDefinitions
} from '@keeco/execution-plane';
import { nativeToolDispatchOf } from '../packages/execution-plane/dist/harness/tool-dispatch-reference.js';
import { defineNativeToolDefinitions as defineSourceNativeToolDefinitions } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import {
  AgentRunBridge as DistAgentRunBridge,
  HarnessBootstrap as DistHarnessBootstrap
} from '../packages/execution-plane/dist/harness/index.js';
import {
  FixtureSessionTable,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';
import { AgentRunService } from '@keeco/agent-runtime';
import { Context } from '@keeco/cordis';
import { PgMirroringSessionLedgerQueries } from '@keeco/agent-runtime';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Isolated native fixture cleanup failed');
});
async function seeded() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-connector-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'ledger.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await db.query(
    'CREATE TABLE session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const principal = {
    tenantId: newEntityId(),
    workspaceId: 'personal',
    subject: { kind: 'user' as const, id: newEntityId() },
    source: 'http-session' as const,
    delegatedBy: null,
    accountAuthentication: {
      kind: 'account-session' as const,
      accountId: newEntityId(),
      sessionId: newEntityId()
    }
  };
  const capability = 'connector.fixture.read';
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    skills: [],
    budget,
    tools: [
      {
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: ['read'],
        connector: {
          connectorId: 'fixture',
          connectionId: null,
          unbound: true,
          ownerAccountId: null,
          visibility: 'personal',
          accountLabel: null,
          grantedOperations: ['read']
        }
      }
    ],
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const runId = newEntityId();
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: [capability],
    budget,
    binding,
    principal,
    history: null,
    executionKind: 'harness',
    now: new Date()
  });
  const ledger = localRunLedger(db);
  return { db, store, ledger, binding, capability, runId, principal, root };
}
async function fixture(sideEffect: 'none' | 'external-unknown' = 'none') {
  const { db, store, ledger, binding, capability, runId, principal, root } = await seeded();
  const runtimeSessionId = newEntityId();
  const claim = await ledger.claimQueuedRun({
    runId,
    runtimeSessionId,
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    conversationId: newEntityId(),
    publicationId: 'isolated',
    generationId: 'isolated-generation',
    createdAt: new Date().toISOString()
  });
  expect(claim.claimed).toBe(true);
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
  const reference: NativeToolDispatchReference = {
    kind: 'native-tool',
    runId,
    runtimeSessionId,
    writerFence: ownership.writerFence,
    generation: (await store.getRun(runId))!.leaseGeneration,
    bindingDigest: binding.closureDigest,
    callId: `tool:${newEntityId()}`,
    attemptId: newEntityId()
  };
  const intent = {
    executionPin: { capability },
    arguments: { query: 'original' },
    sideEffect,
    schemaDigest:
      'sha256:' +
      createHash('sha256')
        .update(
          JSON.stringify(modelFacingToolSchema({ additionalProperties: false }, binding.tools[0]!))
        )
        .digest('hex')
  };
  expect(
    await ledger.beginDispatch({
      ownership,
      callId: reference.callId,
      attemptId: reference.attemptId,
      providerOrTool: capability,
      kind: 'tool',
      intent
    })
  ).toMatchObject({ state: 'new' });
  expect(await store.listCalls(runId)).toEqual([]);
  return { db, store, ledger, ownership, reference, binding, intent, capability, principal, root };
}
it('reads only an admitted native connector dispatch under its original live writer', async () => {
  const f = await fixture();
  expect(await f.store.readNativeToolDispatch(f.reference)).toMatchObject({
    reference: f.reference,
    bindingDigest: f.binding.closureDigest,
    capabilityId: f.capability,
    capabilityVersion: '1.0.0',
    arguments: f.intent.arguments,
    sideEffect: 'none',
    schemaDigest: f.intent.schemaDigest
  });
  await f.ledger.releaseWriter(f.ownership);
  expect(await f.store.readNativeToolDispatch(f.reference)).toBeNull();
});
it.each(['writerFence', 'runtimeSessionId', 'attemptId', 'callId', 'bindingDigest'] as const)(
  'refuses another %s without a legacy fallback',
  async (field) => {
    const f = await fixture();
    expect(
      await f.store.readNativeToolDispatch({ ...f.reference, [field]: newEntityId() })
    ).toBeNull();
  }
);
it.each([
  [
    "UPDATE agent_session_mappings SET lease_expires_at='2000-01-01T00:00:00Z' WHERE run_id=?",
    'expired lease'
  ],
  ["UPDATE agent_session_mappings SET tenant_id='foreign' WHERE run_id=?", 'foreign tenant'],
  [
    "UPDATE agent_runs SET barrier=json_set(barrier,'$.active',json('true')) WHERE id=?",
    'active barrier'
  ],
  [
    "UPDATE agent_runs SET binding=json_set(binding,'$.principal.subject.id','changed') WHERE id=?",
    'changed binding'
  ],
  [
    "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id','changed') WHERE id=?",
    'changed input principal'
  ],
  [
    "UPDATE agent_call_correlations SET intent=json_set(intent,'$.notDispatched',json('true')) WHERE run_id=?",
    'refused intent'
  ],
  [
    "UPDATE agent_call_correlations SET intent=json_set(intent,'$.executionPin.capability','unbound') WHERE run_id=?",
    'unbound capability'
  ],
  [
    "UPDATE agent_call_correlations SET intent=json_set(intent,'$.schemaDigest','invalid') WHERE run_id=?",
    'invalid schema digest'
  ],
  [
    "UPDATE agent_call_correlations SET intent=json_set(intent,'$.sideEffect','invalid') WHERE run_id=?",
    'invalid effect'
  ]
])('refuses invalid native authority: %s (%s)', async (sql) => {
  const f = await fixture();
  await f.db.query(sql, [f.reference.runId]);
  expect(await f.store.readNativeToolDispatch(f.reference)).toBeNull();
});
it('refuses another composition owner and never falls back to the memory ledger', async () => {
  const f = await fixture();
  const foreign = new SqliteRunStore(f.db, { scope: 'foreign', localPublicationId: null });
  await expect(foreign.readNativeToolDispatch(f.reference)).rejects.toThrow(
    'Published plugin composition'
  );
  const { InMemoryRunStore } = await import('@keeco/agent-runtime');
  expect(await new InMemoryRunStore().readNativeToolDispatch(f.reference)).toBeNull();
});
it('refuses completed correlations and canceled runs', async () => {
  const f = await fixture();
  await f.ledger.recordReceipt(
    {
      runId: f.reference.runId,
      callId: f.reference.callId,
      attemptId: f.reference.attemptId,
      providerOrTool: f.capability,
      writerFence: f.reference.writerFence,
      kind: 'tool',
      intent: f.intent
    },
    { outcome: 'succeeded', result: {} }
  );
  expect(await f.store.readNativeToolDispatch(f.reference)).toBeNull();
  await f.store.cancelRun(f.reference.runId, new Date());
  expect(await f.store.readNativeToolDispatch(f.reference)).toBeNull();
});
it('does not relabel an old native dispatch with a rewound run generation', async () => {
  const f = await fixture();
  const run = (await f.store.getRun(f.reference.runId))!;
  const checkpoint = await f.store.saveCheckpoint({
    id: newEntityId(),
    runId: run.id,
    generation: run.leaseGeneration,
    state: run.driverState,
    reason: 'before-rewind',
    now: new Date()
  });
  expect((await f.store.rewindRun(run.id, checkpoint.id, new Date())).outcome).toBe('rewound');
  expect(await f.store.readNativeToolDispatch(f.reference)).toBeNull();
});

it('carries the SQLite bridge claim into a separately loaded tool definition', async () => {
  const f = await seeded();
  // A pinned Worker archive loads its own module-local dispatch reference map.
  // Assemble the definition in a second module instance, and use only the
  // actual dispatching bridge's read-only lookup to receive its durable fence.
  const table = new FixtureSessionTable();
  const host = new DistHarnessBootstrap({ role: 'api', ownerId: 'isolated-native-connector' });
  cleanup.push(() => host.close());
  const generation = await host.mount({
    role: 'api',
    ownerId: 'isolated-native-connector',
    publicationId: 'isolated',
    entries: [{ id: 'persistence', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
    )
  });
  const tools = generation
    .internalContext()
    .get('tools') as import('@keeco/harness/runtime/tools').ToolRuntime;
  let reference: NativeToolDispatchReference | undefined;
  let evidence: unknown;
  tools.register(
    defineSourceNativeToolDefinitions({
      dispatchOf: nativeToolDispatchOf,
      specs: [
        {
          id: f.capability,
          description: 'Read',
          schema: { type: 'object', properties: {} },
          sideEffect: 'none'
        }
      ],
      runFor: async () => (await f.store.getRun(f.runId))!,
      invoke: async (_id, _args, _run, _signal, dispatch) => {
        reference = dispatch?.native;
        evidence = reference ? await f.store.readNativeToolDispatch(reference) : null;
        return {};
      }
    })[0]!
  );
  const bridge = new DistAgentRunBridge(generation, f.ledger, {
    port: { listApprovals: async () => [] } as never,
    policy: async () => ({ kind: 'allow' })
  });
  cleanup.push(() => bridge.dispose());
  const initial = (await f.store.getRun(f.runId))!.leaseGeneration;
  const run = await bridge.start({
    executionBinding: f.binding,
    executionGeneration: initial,
    ownership: {
      runId: f.runId,
      runtimeSessionId: newEntityId(),
      tenantId: f.principal.tenantId,
      workspaceId: f.principal.workspaceId,
      conversationId: newEntityId(),
      publicationId: 'isolated',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'not-used', model: 'not-used' },
    resume: false
  });
  expect(
    (
      await tools.execute({
        callId: 'actual-claim' as never,
        name: f.capability,
        arguments: {},
        agent: run.agent,
        signal: new AbortController().signal
      })
    ).isError
  ).toBe(false);
  const claimed = (await f.store.getRun(f.runId))!.leaseGeneration;
  expect(claimed).toBeGreaterThan(initial);
  expect(reference).toMatchObject({ generation: claimed, bindingDigest: f.binding.closureDigest });
  expect(evidence).toMatchObject({ reference, generation: claimed, capabilityId: f.capability });
  expect(await f.store.listCalls(f.runId)).toEqual([]);
});
it.each(['generation', 'bindingDigest'] as const)(
  'refuses a routed %s that changed before the writer claim without taking a lease',
  async (field) => {
    const f = await seeded();
    const initial = (await f.store.getRun(f.runId))!.leaseGeneration;
    const runtimeSessionId = newEntityId();
    const result = await f.ledger.claimQueuedRun(
      {
        runId: f.runId,
        runtimeSessionId,
        tenantId: f.principal.tenantId,
        conversationId: newEntityId(),
        publicationId: 'isolated',
        generationId: 'fixture',
        createdAt: new Date().toISOString()
      },
      {
        expectedExecution: {
          generation: field === 'generation' ? initial + 7 : initial,
          bindingDigest: field === 'bindingDigest' ? 'changed' : f.binding.closureDigest
        }
      }
    );
    expect(result).toEqual({ claimed: false, reason: 'binding-changed' });
    expect(await f.ledger.resolveRunForSession(runtimeSessionId)).toBeNull();
    expect(await f.store.getRun(f.runId)).toMatchObject({
      status: 'pending',
      leaseGeneration: initial
    });
  }
);

it('rolls back writer admission when a SQLite writer changes generation outside the shared coordinate', async () => {
  const f = await seeded();
  const run = (await f.store.getRun(f.runId))!;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The claim reads the run inside its own transaction, which no outside
  // writer can enter: the outside write lands before the claim begins.
  const transact = f.db.transact.bind(f.db);
  let held = false;
  const spy = vi.spyOn(f.db, 'transact').mockImplementation((async (work) => {
    if (!held) {
      held = true;
      enter();
      await gate;
    }
    return transact(work);
  }) as typeof f.db.transact);
  const runtimeSessionId = newEntityId();
  const pending = f.ledger.claimQueuedRun(
    {
      runId: f.runId,
      runtimeSessionId,
      tenantId: f.principal.tenantId,
      conversationId: newEntityId(),
      publicationId: 'isolated',
      generationId: 'fixture',
      createdAt: new Date().toISOString()
    },
    {
      expectedExecution: { generation: run.leaseGeneration, bindingDigest: f.binding.closureDigest }
    }
  );
  try {
    await entered;
    // Actual SQLite mutation without the host's in-process coordinate.
    await f.db.query('UPDATE agent_runs SET lease_generation=lease_generation+1 WHERE id=?', [
      run.id
    ]);
    release();
    expect(await pending).toEqual({ claimed: false, reason: 'binding-changed' });
    expect(await f.ledger.resolveRunForSession(runtimeSessionId)).toBeNull();
    expect((await f.store.getRun(run.id))!.leaseGeneration).toBe(run.leaseGeneration + 1);
  } finally {
    release();
    await pending.catch(() => undefined);
    spy.mockRestore();
  }
});

it('rolls back the writer lease if the same claim fails to advance the run', async () => {
  const f = await seeded();
  await f.db.query(
    "CREATE TRIGGER reject_native_claim BEFORE UPDATE OF lease_generation ON agent_runs BEGIN SELECT RAISE(ABORT, 'isolated-claim-write-failure'); END"
  );
  const runtimeSessionId = newEntityId();
  const input = {
    runId: f.runId,
    runtimeSessionId,
    tenantId: f.principal.tenantId,
    conversationId: newEntityId(),
    publicationId: 'isolated',
    generationId: 'fixture',
    createdAt: new Date().toISOString()
  };
  await expect(f.ledger.claimQueuedRun(input)).rejects.toThrow();
  expect(await f.ledger.resolveRunForSession(runtimeSessionId)).toBeNull();
  await f.db.query('DROP TRIGGER reject_native_claim');
  expect((await f.ledger.claimQueuedRun(input)).claimed).toBe(true);
});

it('pins native connections in the existing run ledger and preserves the first winner', async () => {
  const f = await fixture();
  const selection = { kind: 'local' as const, connectionId: newEntityId() };
  const input = {
    ...f.reference,
    native: f.reference,
    connectorId: 'fixture',
    selection
  };
  expect(await f.store.bindRunConnection(input)).toEqual(selection);
  expect(
    await f.store.bindRunConnection({
      ...input,
      selection: { ...selection, connectionId: newEntityId() }
    })
  ).toEqual(selection);
  expect(await f.store.getRunConnection(f.reference.runId, 'fixture')).toEqual(selection);
  expect(await f.store.listCalls(f.reference.runId)).toEqual([]);
  await f.ledger.releaseWriter(f.ownership);
  expect(await f.store.bindRunConnection(input)).toBeNull();
  expect(await f.store.getRunConnection(f.reference.runId, 'fixture')).toEqual(selection);
});

it('shares an unknown native write with workflows only on the selected connection', async () => {
  const f = await fixture('external-unknown');
  const selection = { kind: 'local' as const, connectionId: newEntityId() };
  const declaration = { scope: 'fixture.record', objectFields: ['query'], checkTool: '' };
  const input = {
    ...f.reference,
    native: f.reference,
    connectorId: 'fixture',
    selection,
    businessOperation: declaration
  };
  expect(await f.store.bindRunConnection(input)).toEqual(selection);
  await expect(f.store.bindRunConnection(input)).rejects.toMatchObject({ state: 'blocked' });
  await f.ledger.recordReceipt(
    {
      ...f.reference,
      providerOrTool: f.capability,
      kind: 'tool',
      intent: f.intent
    },
    { outcome: 'external-unknown', reason: 'lost response' }
  );
  const bindWorkflow = async (connectionId: string) => {
    const runId = newEntityId();
    const now = new Date();
    await f.store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: f.principal.tenantId,
      workspaceId: f.principal.workspaceId,
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [f.capability],
      budget: f.binding.budget,
      binding: f.binding,
      principal: f.principal,
      history: null,
      now
    });
    await f.store.advanceDriver(runId, 0, { status: 'running' }, now);
    await f.store.createCall({
      runId,
      callId: newEntityId(),
      kind: 'tool',
      capabilityId: f.capability,
      capabilityVersion: '1.0.0',
      input: { query: 'original', note: 'different', graphRequest: { nodeId: 'other' } },
      idempotencyKey: newEntityId(),
      sideEffect: 'external-unknown',
      approvalVerdict: { kind: 'allow' },
      deadlineAt: null,
      now
    });
    const claim = await f.store.claimDispatch({ workerId: 'fixture', leaseTtlMs: 30_000, now });
    if (!claim) throw new Error('missing workflow dispatch');
    const winner = await f.store.bindRunConnection({
      runId,
      callId: claim.call.id,
      attemptId: claim.attempt.id,
      generation: claim.attempt.generation,
      bindingDigest: f.binding.closureDigest,
      connectorId: 'fixture',
      selection: { kind: 'local', connectionId },
      businessOperation: declaration
    });
    await f.store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'succeeded'
      },
      now: new Date()
    });
    return winner;
  };
  await expect(bindWorkflow(selection.connectionId)).rejects.toMatchObject({ state: 'blocked' });
  const other = newEntityId();
  expect(await bindWorkflow(other)).toEqual({ kind: 'local', connectionId: other });
  // A later Run may independently authorize sending the same attachment again.
  expect(await bindWorkflow(other)).toEqual({ kind: 'local', connectionId: other });
});
it('refuses mismatched native connection pins and historical runs without the binding protocol', async () => {
  const f = await fixture();
  const input = {
    ...f.reference,
    native: f.reference,
    connectorId: 'fixture',
    selection: { kind: 'local' as const, connectionId: newEntityId() }
  };
  for (const altered of [
    { ...input, callId: newEntityId() },
    { ...input, generation: input.generation + 1 },
    { ...input, bindingDigest: 'sha256:' + 'b'.repeat(64) },
    { ...input, connectorId: 'different' },
    { ...input, native: { ...f.reference, writerFence: 'different' } }
  ])
    expect(await f.store.bindRunConnection(altered)).toBeNull();
  await f.db.query('DELETE FROM agent_run_connection_protocols WHERE run_id=?', [
    f.reference.runId
  ]);
  expect(await f.store.bindRunConnection(input)).toBeNull();
  expect(await f.store.getRunConnection(f.reference.runId, 'fixture')).toBeNull();
});

it.each(['binding', 'input', 'writer'])(
  'rejects a native %s change made before the binding transaction',
  async (field) => {
    const f = await fixture();
    const input = {
      ...f.reference,
      native: f.reference,
      connectorId: 'fixture',
      selection: { kind: 'local' as const, connectionId: newEntityId() }
    };
    const transact = f.db.transact.bind(f.db);
    const change = {
      binding:
        "UPDATE agent_runs SET binding=json_set(binding,'$.principal.subject.id','changed') WHERE id=?",
      input:
        "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id','changed') WHERE id=?",
      writer: "UPDATE agent_session_mappings SET released_at='2000-01-01T00:00:00Z' WHERE run_id=?"
    }[field]!;
    const spy = vi.spyOn(f.db, 'transact').mockImplementationOnce(async (work) => {
      await f.db.query(change, [f.reference.runId]);
      return transact(work);
    });
    try {
      expect(await f.store.bindRunConnection(input)).toBeNull();
      expect(await f.store.getRunConnection(f.reference.runId, 'fixture')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  }
);

async function nativeTargetFixture(unknownEffect = false) {
  const f = await fixture();
  const {
    ConnectionInvocationService,
    ConnectorRegistry,
    openSqliteConnectionCoreStore,
    EgressService
  } = await import('@keeco/connections');
  const { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } = await import('@keeco/identity');
  const { InMemoryCredentialStore } = await import('@keeco/credentials');
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const core = await openSqliteConnectionCoreStore(f.db);
  const run = (await f.store.getRun(f.reference.runId))!;
  const connection = await core.insertConnection({
    connectionId: newEntityId(),
    tenantId: run.tenantId,
    userId: run.input.principal!.subject.id,
    providerId: 'fixture-provider',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: [],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  const operation = {
    id: 'read',
    version: '1.0.0',
    title: 'Read',
    effect: unknownEffect ? ('idempotent' as const) : ('none' as const),
    requiredScopes: [],
    dataClasses: [],
    resourceType: 'fixture.resource',
    inputSchema: {},
    timeoutMs: 1000
  };
  const registry = new ConnectorRegistry();
  registry.provider({
    id: 'fixture-provider',
    title: 'Fixture',
    appTypes: ['product'],
    clientTypes: ['public'],
    authMethods: ['secret-input'],
    scopes: {},
    endpoints: { origins: ['https://fixture.invalid'] },
    hooks: {}
  });
  let executions = 0;
  registry.connector({
    id: 'fixture',
    provider: 'fixture-provider',
    version: '1.0.0',
    operations: [operation],
    invoke: async (_operation, input, exec) => {
      executions++;
      if (unknownEffect) {
        exec.markEffectStarted();
        throw new Error('isolated transport failed after sending');
      }
      return { received: input };
    }
  });
  const authority = createConnectorRunAuthority({
    store: f.store,
    hostAuthority: 'account',
    proofActive: async () => true,
    operationOf: () => operation
  });
  const authorization = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  authorization.evaluator(DELEGATION_RESOURCE_TYPE, authority.evaluator);
  authorization.evaluator('fixture.resource', {
    authority: 'account',
    evaluate: async () => ({
      effect: 'allow',
      decisionId: newEntityId(),
      policyVersion: 'fixture-resource',
      expiresAt: null,
      obligations: []
    })
  });
  const hostFacts = {
    profile: 'desktop',
    platform: 'darwin',
    arch: 'arm64',
    clis: {},
    publicIngress: false,
    loopbackCallback: true,
    keystore: 'keychain'
  } as const;
  const lane = new ConnectionInvocationService({
    registry,
    store: core,
    credentials: new InMemoryCredentialStore(),
    egress: new EgressService(ctx),
    authorization,
    hostFacts
  });
  const target = new ConnectorToolTarget({
    store: f.store,
    connections: () => null,
    connectionInvocation: () => lane,
    connectionPrincipalOf: ({ runId }) => authority.principalOf(runId)
  });
  cleanup.push(() => target.close());
  return {
    ...f,
    target,
    core,
    run,
    connection,
    executions: () => executions,
    authorization,
    lane,
    hostFacts,
    registry,
    authority
  };
}
it('invokes a native connector through unified authority and the persistent connection pin without legacy calls', async () => {
  const f = await nativeTargetFixture();
  expect(
    await f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
      callId: f.reference.callId.slice(5),
      native: f.reference
    })
  ).toEqual({ received: f.intent.arguments });
  expect(f.executions()).toBe(1);
  expect(await f.store.getRunConnection(f.run.id, 'fixture')).toEqual({
    kind: 'local',
    connectionId: f.connection.connectionId
  });
  expect(await f.store.listCalls(f.run.id)).toEqual([]);
  await f.ledger.releaseWriter(f.ownership);
  await expect(
    f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
      callId: f.reference.callId.slice(5),
      native: f.reference
    })
  ).rejects.toMatchObject({ code: 'connector_call_invalid' });
  expect(f.executions()).toBe(1);
});
it.each(['arguments', 'fence', 'schema', 'effect', 'missing'] as const)(
  'refuses a changed native %s before connector execution',
  async (change) => {
    const f = await nativeTargetFixture();
    if (change === 'schema' || change === 'effect')
      await f.db.query(
        `UPDATE agent_call_correlations SET intent=json_set(intent,?,?) WHERE run_id=?`,
        [
          change === 'schema' ? '$.schemaDigest' : '$.sideEffect',
          change === 'schema' ? 'sha256:' + 'b'.repeat(64) : 'external-unknown',
          f.run.id
        ]
      );
    await expect(
      f.target.invokeTool(
        f.capability,
        change === 'arguments' ? { query: 'changed' } : f.intent.arguments,
        f.run,
        undefined,
        {
          callId: f.reference.callId.slice(5),
          ...(change === 'missing'
            ? {}
            : {
                native:
                  change === 'fence' ? { ...f.reference, writerFence: 'foreign' } : f.reference
              })
        }
      )
    ).rejects.toThrow();
    expect(f.executions()).toBe(0);
    expect(await f.store.getRunConnection(f.run.id, 'fixture')).toBeNull();
  }
);

it.each([false, true])(
  'executes and replays the real Harness connector definition (unknown effect: %s)',
  async (unknownEffect) => {
    const f = await nativeTargetFixture(unknownEffect);
    await f.ledger.recordReceipt(
      {
        runId: f.run.id,
        callId: f.reference.callId,
        attemptId: f.reference.attemptId,
        writerFence: f.reference.writerFence,
        providerOrTool: f.capability,
        kind: 'tool',
        intent: f.intent
      },
      { outcome: 'succeeded', result: {} }
    );
    await f.ledger.releaseWriter(f.ownership);
    const runId = newEntityId();
    await f.store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: f.run.tenantId,
      workspaceId: f.run.workspaceId,
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [f.capability],
      approvalMode: unknownEffect ? 'full_access' : 'on_risk',
      budget: f.run.budget,
      binding: f.binding,
      principal: f.run.input.principal!,
      history: null,
      executionKind: 'harness',
      now: new Date()
    });
    f.run = (await f.store.getRun(runId))!;
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'isolated-native-target' });
    cleanup.push(() => host.close());
    const generation = await host.mount({
      role: 'api',
      ownerId: 'isolated-native-target',
      publicationId: 'isolated',
      entries: [{ id: 'persistence', name: 'persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'persistence',
            createMemoryPersistencePlugin('persistence', [], new FixtureSessionTable())
          ]
        ])
      )
    });
    for (const plugin of await sessionPluginComposition(
      f.binding,
      [f.target],
      async () => (await f.store.getRun(f.run.id))!,
      async () => {
        throw new Error('No installed fixture plugins');
      }
    ))
      await generation.internalContext().plugin(plugin);
    await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() });
    const preparation = new ConnectorToolPreparation({
      store: f.store,
      invocation: () => f.lane,
      principalOf: (runId) => f.authority.principalOf(runId),
      pollIntervalMs: 10
    });
    const catalog = new SystemCapabilityCatalog(undefined, () =>
      connectorToolCapabilities(f.registry, f.hostFacts)
    );
    const permissions = new CapabilityPermissions(
      {
        identity: async () => ({
          accountId: f.principal.accountAuthentication.accountId,
          contexts: [
            {
              id: f.principal.subject.id,
              tenantId: f.principal.tenantId,
              name: 'Test account',
              kind: 'personal',
              state: 'active',
              requiresEnterpriseAuthentication: false
            }
          ]
        }),
        settings: async () => [],
        resourceAccess: async () => [],
        updateSettings: vi.fn(),
        executors: async () => [],
        list: async () => [],
        getRun: (id) => f.store.getRun(id)
      },
      catalog.list
    );
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(f.db));
    const bridge = new AgentRunBridge(
      generation,
      f.ledger,
      {
        port: approvals,
        policy: createRunToolApprovalPolicy(
          f.store,
          { waiver: async () => null },
          permissions,
          permissionControl
        )
      },
      undefined,
      undefined,
      preparation
    );
    cleanup.push(() => bridge.dispose());
    const active = await bridge.start({
      executionBinding: f.binding,
      executionGeneration: f.run.leaseGeneration,
      ownership: {
        runId: f.run.id,
        runtimeSessionId: newEntityId(),
        tenantId: f.run.tenantId,
        workspaceId: f.run.workspaceId,
        conversationId: newEntityId(),
        publicationId: 'isolated',
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'not-used', model: 'not-used' },
      resume: false
    });
    const tools = generation
      .internalContext()
      .get('tools') as import('@keeco/harness/runtime/tools').ToolRuntime;
    const input = {
      callId: 'native-target-call' as never,
      name: f.capability,
      arguments: {},
      agent: active.agent,
      signal: new AbortController().signal
    };
    const running = tools.execute(input);
    let request: import('@keeco/agent-runtime').RunConnectionRequestRecord | undefined;
    await vi.waitFor(async () => {
      const rows = await f.db.query(
        'SELECT call_id,details FROM agent_run_connection_requests WHERE run_id=?',
        [f.run.id]
      );
      expect(rows.rows).toHaveLength(1);
      const reference = JSON.parse(String(rows.rows[0]!.details)).firstReference;
      const observed = await f.store.readPreparedConnectionRequest(reference);
      if (observed?.kind === 'request') request = observed.request;
      expect(request?.status).toBe('pending');
    });
    expect(await f.ledger.loadCorrelations(f.run.id)).toEqual([]);
    expect(f.executions()).toBe(0);
    expect(
      await f.store.respondConnectionRequest({
        requestId: request!.id,
        expectedRevision: request!.revision,
        actor: request!.owner,
        preparation: {
          reference: request!.firstReference,
          capabilityId: request!.capabilityId,
          argumentsDigest: request!.argumentsDigest,
          schemaDigest: request!.schemaDigest,
          sideEffect: request!.sideEffect,
          requirement: request!.requirement,
          expiresAt: request!.expiresAt
        },
        response: {
          kind: 'selected',
          selection: { kind: 'local', connectionId: f.connection.connectionId }
        }
      })
    ).not.toBeNull();
    const result = await running;
    expect(result, JSON.stringify(result)).toMatchObject(
      unknownEffect
        ? { isError: true, error: { info: { code: 'EXTERNAL_UNKNOWN' } } }
        : { isError: false }
    );
    const recorded = (
      await f.db.query(
        'SELECT dispatch_state,receipt FROM agent_call_correlations WHERE run_id=? AND call_id=?',
        [f.run.id, 'tool:native-target-call']
      )
    ).rows[0]!;
    expect(recorded.dispatch_state).toBe(unknownEffect ? 'external-unknown' : 'completed');
    expect(JSON.parse(String(recorded.receipt)).outcome).toBe(
      unknownEffect ? 'external-unknown' : 'succeeded'
    );
    expect(f.executions()).toBe(1);
    expect(await f.store.getRunConnection(f.run.id, 'fixture')).toEqual({
      kind: 'local',
      connectionId: f.connection.connectionId
    });
    const replay = await tools.execute(input);
    if (unknownEffect) expect(replay.isError).toBe(true);
    else expect(replay).toEqual(result);
    expect(f.executions()).toBe(1);
    expect(await f.store.listCalls(f.run.id)).toEqual([]);
    if (!unknownEffect) {
      expect(
        await tools.execute({ ...input, callId: 'already-connected-read' as never })
      ).toMatchObject({ isError: false });
      expect(f.executions()).toBe(2);
      expect(
        await f.db.query('SELECT id FROM agent_run_connection_requests WHERE run_id=?', [f.run.id])
      ).toMatchObject({ rows: [expect.anything()] });
    }
    expect(await approvals.listApprovals(f.run.id)).toEqual([]);
  }
);

it.each(['arguments', 'writer', 'settled'] as const)(
  'rechecks native %s after connection selection at unified authorization',
  async (change) => {
    const f = await nativeTargetFixture();
    const authorize = f.authorization.authorize.bind(f.authorization);
    const spy = vi.spyOn(f.authorization, 'authorize').mockImplementationOnce(async (request) => {
      if (change === 'arguments')
        await f.db.query(
          "UPDATE agent_call_correlations SET intent=json_set(intent,'$.arguments.query','changed') WHERE run_id=?",
          [f.run.id]
        );
      else if (change === 'writer') await f.ledger.releaseWriter(f.ownership);
      else
        await f.ledger.recordReceipt(
          {
            runId: f.run.id,
            callId: f.reference.callId,
            attemptId: f.reference.attemptId,
            writerFence: f.reference.writerFence,
            providerOrTool: f.capability,
            kind: 'tool',
            intent: f.intent
          },
          { outcome: 'succeeded', result: {} }
        );
      return authorize(request);
    });
    try {
      await expect(
        f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
          callId: f.reference.callId.slice(5),
          native: f.reference
        })
      ).rejects.toMatchObject({ code: 'authorization_refused' });
      expect(f.executions()).toBe(0);
      expect(await f.store.listCalls(f.run.id)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }
);

it.each([
  ['ready', false],
  ['cancel', false],
  ['dismiss', false],
  ['denied', false],
  ['ready', true],
  ['cancel', true]
] as const)(
  'waits for connection preparation before native intent and honors cancellation (%s, per-run %s)',
  async (mode, perRun) => {
    const cancel = mode === 'cancel';
    const f = await seeded();
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'isolated-connection-wait' });
    cleanup.push(() => host.close());
    const generation = await host.mount({
      role: 'api',
      ownerId: 'isolated-connection-wait',
      publicationId: 'isolated',
      entries: [{ id: 'persistence', name: 'persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'persistence',
            createMemoryPersistencePlugin('persistence', [], new FixtureSessionTable())
          ]
        ])
      )
    });
    const tools = generation
      .internalContext()
      .get('tools') as import('@keeco/harness/runtime/tools').ToolRuntime;
    let executions = 0;
    let preparations = 0;
    let enter!: () => void, executed!: () => void, resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const body = new Promise<void>((resolve) => {
      executed = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    tools.register(
      defineNativeToolDefinitions({
        specs: [{ id: f.capability, description: 'Read', schema: {}, sideEffect: 'none' }],
        runFor: async () => (await f.store.getRun(f.runId))!,
        invoke: async () => {
          executions++;
          executed();
          return {};
        }
      })[0]!
    );
    let reference: unknown;
    const preparation: import('@keeco/execution-plane').BridgeToolPreparation = {
      async prepare(input) {
        preparations++;
        reference = input.reference;
        enter();
        const abort = new Promise<void>((resolve) => {
          input.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await Promise.race([waiting, abort]);
        if (mode === 'dismiss') return { kind: 'cancel', reason: '用户已取消这次账号授权' };
        return input.signal.aborted ? { kind: 'cancel' } : { kind: 'allow' };
      }
    };
    const bridge = new AgentRunBridge(
      generation,
      f.ledger,
      {
        port: { listApprovals: async () => [] } as never,
        policy: async () =>
          mode === 'denied' ? { kind: 'deny', reason: 'isolated-policy-denial' } : { kind: 'allow' }
      },
      undefined,
      undefined,
      perRun ? undefined : preparation
    );
    cleanup.push(() => bridge.dispose());
    cleanup.push(async () => {
      resume();
    });
    const initial = (await f.store.getRun(f.runId))!.leaseGeneration;
    const active = await bridge.start({
      ...(perRun ? { toolPreparation: preparation } : {}),
      executionBinding: f.binding,
      executionGeneration: initial,
      ownership: {
        runId: f.runId,
        runtimeSessionId: newEntityId(),
        tenantId: f.principal.tenantId,
        conversationId: newEntityId(),
        publicationId: 'isolated',
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'not-used', model: 'not-used' },
      resume: false
    });
    const controller = new AbortController();
    const pending = tools.execute({
      callId: 'needs-connection' as never,
      name: f.capability,
      arguments: {},
      agent: active.agent,
      signal: controller.signal
    });
    await Promise.race([entered, body]);
    expect(executions).toBe(0);
    expect(await f.ledger.loadCorrelations(f.runId)).toEqual([]);
    expect(reference).toMatchObject({
      kind: 'native-tool-preparation',
      runId: f.runId,
      generation: initial + 1,
      bindingDigest: f.binding.closureDigest,
      callId: 'tool:needs-connection'
    });
    if (cancel) controller.abort();
    else resume();
    const result = await pending;
    expect(result.isError).toBe(mode !== 'ready');
    if (mode === 'dismiss')
      expect(result).toMatchObject({
        error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } },
        content: [{ text: expect.stringContaining('用户已取消这次账号授权') }]
      });
    expect(executions).toBe(mode === 'ready' ? 1 : 0);
    if (mode === 'ready') {
      expect(
        (
          await tools.execute({
            callId: 'needs-connection' as never,
            name: f.capability,
            arguments: {},
            agent: active.agent,
            signal: controller.signal
          })
        ).isError
      ).toBe(false);
      expect(preparations).toBe(1);
      expect(executions).toBe(1);
    }
  }
);

function connectionRequest(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    reference: {
      kind: 'native-tool-preparation' as const,
      runId: f.reference.runId,
      runtimeSessionId: f.reference.runtimeSessionId,
      writerFence: f.reference.writerFence,
      callId: 'tool:waiting-for-connection',
      generation: f.reference.generation,
      bindingDigest: f.reference.bindingDigest
    },
    capabilityId: f.capability,
    argumentsDigest: executionValueDigest(f.intent.arguments),
    schemaDigest: f.intent.schemaDigest,
    sideEffect: 'none' as const,
    requirement: {
      providerId: 'fixture-provider',
      providerTitle: 'Fixture',
      connectorId: 'fixture',
      operationId: 'read',
      operationTitle: 'Read',
      operationVersion: '1.0.0',
      requestedScopes: ['read'],
      reason: 'none' as const,
      candidates: []
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
}
it('persists one connection request per native call and refuses changed operation evidence', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  const created = await f.store.recordConnectionRequest(input);
  expect(created).toMatchObject({
    status: 'pending',
    revision: 1,
    runId: f.reference.runId,
    callId: input.reference.callId,
    requirement: input.requirement
  });
  expect(created!.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(await f.store.recordConnectionRequest(input)).toEqual(created);
  expect(
    await f.store.recordConnectionRequest({ ...input, argumentsDigest: 'sha256:' + 'b'.repeat(64) })
  ).toBeNull();
  expect(
    await f.store.recordConnectionRequest({
      ...input,
      requirement: { ...input.requirement, requestedScopes: ['write'] }
    })
  ).toBeNull();
  expect(await f.store.listCalls(f.reference.runId)).toEqual([]);
});
it('keeps a pending connection request across a writer replacement without lending the new fence to the old process', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  const request = await f.store.recordConnectionRequest(input);
  await f.ledger.releaseWriter(f.ownership);
  expect(await f.store.recordConnectionRequest(input)).toBeNull();
  expect((await f.ledger.claimQueuedRun(f.ownership)).claimed).toBe(true);
  const current = (await f.ledger.resolveRunForSession(f.reference.runtimeSessionId))!;
  const resumed = await f.store.recordConnectionRequest({
    ...input,
    reference: {
      ...input.reference,
      writerFence: current.writerFence,
      generation: (await f.store.getRun(f.reference.runId))!.leaseGeneration
    }
  });
  expect(resumed?.id).toBe(request?.id);
  expect(resumed?.status).toBe('pending');
  expect(await f.store.recordConnectionRequest(input)).toBeNull();
});
it('persists a dismissal by operation and account, cancels matching parallel waits and leaves other accounts alone', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  const id = newEntityId();
  const request = (callId: string, connectionId = id) => ({
    ...input,
    reference: { ...input.reference, callId },
    argumentsDigest: executionValueDigest({ query: callId }),
    requirement: {
      ...input.requirement,
      reason: 'reauth' as const,
      candidates: [{ kind: 'local' as const, connectionId, label: callId }]
    }
  });
  const preparation = request('tool:first');
  const first = (await f.store.recordConnectionRequest(preparation))!;
  const parallel = (await f.store.recordConnectionRequest(request('tool:parallel')))!;
  const other = (await f.store.recordConnectionRequest(request('tool:other', newEntityId())))!;
  await f.store.respondConnectionRequest({
    preparation,
    requestId: first.id,
    expectedRevision: 1,
    actor: first.owner,
    response: { kind: 'dismissed' }
  });
  await f.db.close();
  const db = await SqliteDatabase.open(join(f.root, 'ledger.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await expect(store.recordConnectionRequest(request('tool:retry'))).rejects.toBeInstanceOf(
    ConnectionRequestDismissed
  );
  const rows = await store.listConnectionRequests(f.reference.runId);
  expect(rows).toHaveLength(3);
  expect(rows.find((row) => row.id === parallel.id)).toMatchObject({
    status: 'cancelled',
    revision: 2,
    response: null
  });
  expect(rows.find((row) => row.id === other.id)).toEqual(other);
  expect(
    await store.recordConnectionRequest(request('tool:another-account', newEntityId()))
  ).toMatchObject({ status: 'pending' });
});
it('never creates a connection wait for an admitted call or expired preparation', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  expect(
    await f.store.recordConnectionRequest({
      ...input,
      reference: { ...input.reference, callId: f.reference.callId }
    })
  ).toBeNull();
  expect(
    await f.store.recordConnectionRequest({ ...input, expiresAt: '2000-01-01T00:00:00Z' })
  ).toBeNull();
  await f.db.query(
    "UPDATE agent_session_mappings SET lease_expires_at='2000-01-01T00:00:00Z' WHERE run_id=?",
    [f.reference.runId]
  );
  expect(await f.store.recordConnectionRequest(input)).toBeNull();
});

it('retains the original connection request and expiry after SQLite close and reopen', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  const request = await f.store.recordConnectionRequest(input);
  expect(request).not.toBeNull();
  await f.db.close();
  const db = await SqliteDatabase.open(join(f.root, 'ledger.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  expect(
    await store.recordConnectionRequest({
      ...input,
      expiresAt: new Date(Date.now() + 120_000).toISOString()
    })
  ).toEqual(request);
  await db.query(
    "UPDATE agent_run_connection_requests SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",
    [request!.id]
  );
  expect(await store.recordConnectionRequest(input)).toMatchObject({
    id: request!.id,
    status: 'expired',
    revision: 2
  });
  expect(await store.recordConnectionRequest(input)).toMatchObject({
    id: request!.id,
    status: 'expired',
    revision: 2
  });
});
it('rolls back a connection request when its writer changes between preparation and the transaction', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  const original = f.db.transact.bind(f.db);
  const spy = vi.spyOn(f.db, 'transact').mockImplementationOnce(async (work) => {
    await f.db.query(
      'UPDATE agent_session_mappings SET writer_fence=writer_fence+1 WHERE run_id=?',
      [f.reference.runId]
    );
    return original(work);
  });
  try {
    expect(await f.store.recordConnectionRequest(input)).toBeNull();
    expect((await f.db.query('SELECT * FROM agent_run_connection_requests')).rows).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
it('accepts only the original owner and the first response for a live connection request', async () => {
  const f = await fixture();
  const preparation = connectionRequest(f);
  const request = (await f.store.recordConnectionRequest(preparation))!;
  const response = {
    kind: 'selected' as const,
    selection: { kind: 'local' as const, connectionId: newEntityId() }
  };
  const input = {
    preparation,
    requestId: request.id,
    expectedRevision: request.revision,
    actor: request.owner,
    response
  };
  expect(
    await f.store.respondConnectionRequest({
      ...input,
      actor: { ...input.actor, id: newEntityId() }
    })
  ).toBeNull();
  const answered = await f.store.respondConnectionRequest(input);
  expect(answered).toMatchObject({ id: request.id, revision: 2, status: 'selected', response });
  expect(await f.store.respondConnectionRequest(input)).toEqual(answered);
  expect(
    await f.store.respondConnectionRequest({ ...input, response: { kind: 'dismissed' } })
  ).toBeNull();
  expect(
    await f.store.respondConnectionRequest({
      ...input,
      response: { kind: 'selected', selection: { kind: 'local', connectionId: newEntityId() } }
    })
  ).toBeNull();
});
it('refuses late connection responses after expiry, cancellation or writer replacement', async () => {
  for (const change of ['expiry', 'cancel', 'writer'] as const) {
    const f = await fixture();
    const preparation = connectionRequest(f);
    const request = (await f.store.recordConnectionRequest(preparation))!;
    if (change === 'expiry')
      await f.db.query(
        "UPDATE agent_run_connection_requests SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",
        [request.id]
      );
    if (change === 'cancel')
      await f.db.query("UPDATE agent_runs SET status='canceling' WHERE id=?", [f.reference.runId]);
    if (change === 'writer') await f.ledger.releaseWriter(f.ownership);
    expect(
      await f.store.respondConnectionRequest({
        preparation,
        requestId: request.id,
        expectedRevision: 1,
        actor: request.owner,
        response: { kind: 'dismissed' }
      })
    ).toBeNull();
    expect(
      (
        await f.db.query('SELECT response FROM agent_run_connection_requests WHERE id=?', [
          request.id
        ])
      ).rows[0]?.response
    ).toBeNull();
  }
});

it('rolls back the connection response if the writer changes after its update', async () => {
  const f = await fixture();
  const preparation = connectionRequest(f);
  const request = (await f.store.recordConnectionRequest(preparation))!;
  await f.db
    .query(`CREATE TRIGGER change_connection_writer AFTER UPDATE ON agent_run_connection_requests
    BEGIN UPDATE agent_session_mappings SET writer_fence=writer_fence+1 WHERE run_id=NEW.run_id; END`);
  expect(
    await f.store.respondConnectionRequest({
      preparation,
      requestId: request.id,
      expectedRevision: 1,
      actor: request.owner,
      response: { kind: 'dismissed' }
    })
  ).toBeNull();
  expect(
    (
      await f.db.query(
        'SELECT status,revision,response FROM agent_run_connection_requests WHERE id=?',
        [request.id]
      )
    ).rows[0]
  ).toMatchObject({ status: 'pending', revision: 1, response: null });
});
it('reads a preparation request only under the original live writer and distinguishes absence', async () => {
  const f = await fixture();
  const input = connectionRequest(f);
  expect(await f.store.readPreparedConnectionRequest(input.reference)).toEqual({ kind: 'absent' });
  const request = await f.store.recordConnectionRequest(input);
  expect(await f.store.readPreparedConnectionRequest(input.reference)).toEqual({
    kind: 'request',
    request,
    expired: false
  });
  await f.ledger.releaseWriter(f.ownership);
  expect(await f.store.readPreparedConnectionRequest(input.reference)).toBeNull();
});
it.each(['selected', 'pending', 'dismissed', 'expired', 'arguments', 'schema', 'effect'] as const)(
  'consumes a connection choice only for its matching native dispatch: %s',
  async (mode) => {
    const f = await fixture();
    expect(await f.store.readNativeConnectionChoice(f.reference)).toEqual({ kind: 'absent' });
    const preparation = connectionRequest(f);
    const request = (await f.store.recordConnectionRequest(preparation))!;
    const selection = { kind: 'local' as const, connectionId: newEntityId() };
    if (mode !== 'pending')
      expect(
        await f.store.respondConnectionRequest({
          preparation,
          requestId: request.id,
          expectedRevision: 1,
          actor: request.owner,
          response: mode === 'dismissed' ? { kind: 'dismissed' } : { kind: 'selected', selection }
        })
      ).not.toBeNull();
    if (mode === 'expired')
      await f.db.query(
        "UPDATE agent_run_connection_requests SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",
        [request.id]
      );
    const reference = {
      ...f.reference,
      callId: preparation.reference.callId,
      attemptId: newEntityId()
    };
    expect(
      await f.ledger.beginDispatch({
        ownership: f.ownership,
        callId: reference.callId,
        attemptId: reference.attemptId,
        providerOrTool: f.capability,
        kind: 'tool',
        intent: {
          ...f.intent,
          ...(mode === 'arguments' ? { arguments: { query: 'changed' } } : {}),
          ...(mode === 'schema' ? { schemaDigest: 'sha256:' + 'd'.repeat(64) } : {}),
          ...(mode === 'effect' ? { sideEffect: 'external-unknown' } : {})
        }
      })
    ).toMatchObject({ state: 'new' });
    expect(await f.store.readPreparedConnectionRequest(preparation.reference)).toBeNull();
    expect(await f.store.readNativeConnectionChoice(reference)).toEqual(
      mode === 'selected' ? { kind: 'selected', selection, expiresAt: request.expiresAt } : null
    );
  }
);
it.each(['selected', 'pending', 'dismissed', 'pin-conflict', 'pin-race'] as const)(
  'uses the connection interaction outcome in the native target without default fallback: %s',
  async (mode) => {
    const f = await nativeTargetFixture();
    const preparation = connectionRequest(f);
    const request = (await f.store.recordConnectionRequest(preparation))!;
    const selected =
      mode === 'selected' || mode === 'pin-conflict' || mode === 'pin-race'
        ? await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() })
        : f.connection;
    if (mode !== 'pending')
      expect(
        await f.store.respondConnectionRequest({
          preparation,
          requestId: request.id,
          expectedRevision: 1,
          actor: request.owner,
          response:
            mode === 'dismissed'
              ? { kind: 'dismissed' }
              : {
                  kind: 'selected',
                  selection: { kind: 'local', connectionId: selected.connectionId }
                }
        })
      ).not.toBeNull();
    if (mode === 'pin-conflict')
      expect(
        await f.store.bindRunConnection({
          ...f.reference,
          native: f.reference,
          connectorId: 'fixture',
          selection: { kind: 'local', connectionId: f.connection.connectionId }
        })
      ).not.toBeNull();
    const reference = {
      ...f.reference,
      callId: preparation.reference.callId,
      attemptId: newEntityId()
    };
    expect(
      await f.ledger.beginDispatch({
        ownership: f.ownership,
        callId: reference.callId,
        attemptId: reference.attemptId,
        providerOrTool: f.capability,
        kind: 'tool',
        intent: f.intent
      })
    ).toMatchObject({ state: 'new' });
    if (mode === 'selected') {
      expect(
        await f.store.bindRunConnection({
          ...reference,
          native: reference,
          connectorId: 'fixture',
          selection: { kind: 'local', connectionId: f.connection.connectionId }
        })
      ).toBeNull();
    }
    if (mode === 'pin-race') {
      const bind = f.store.bindRunConnection.bind(f.store);
      vi.spyOn(f.store, 'bindRunConnection').mockImplementationOnce(async (input) => {
        expect(
          await bind({
            ...f.reference,
            native: f.reference,
            connectorId: input.connectorId,
            selection: { kind: 'local', connectionId: f.connection.connectionId }
          })
        ).not.toBeNull();
        return bind(input);
      });
    }
    const result = f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
      callId: reference.callId.slice(5),
      native: reference
    });
    if (mode === 'selected') {
      await expect(result).resolves.toEqual({ received: f.intent.arguments });
      expect(await f.store.getRunConnection(f.run.id, 'fixture')).toEqual({
        kind: 'local',
        connectionId: selected.connectionId
      });
      expect(f.executions()).toBe(1);
    } else {
      await expect(result).rejects.toThrow();
      expect(f.executions()).toBe(0);
    }
  }
);
it('rechecks the answered connection request at unified authorization after selection', async () => {
  const f = await nativeTargetFixture();
  const preparation = connectionRequest(f);
  const request = (await f.store.recordConnectionRequest(preparation))!;
  expect(
    await f.store.respondConnectionRequest({
      preparation,
      requestId: request.id,
      expectedRevision: 1,
      actor: request.owner,
      response: {
        kind: 'selected',
        selection: { kind: 'local', connectionId: f.connection.connectionId }
      }
    })
  ).not.toBeNull();
  const reference = {
    ...f.reference,
    callId: preparation.reference.callId,
    attemptId: newEntityId()
  };
  expect(
    await f.ledger.beginDispatch({
      ownership: f.ownership,
      callId: reference.callId,
      attemptId: reference.attemptId,
      providerOrTool: f.capability,
      kind: 'tool',
      intent: f.intent
    })
  ).toMatchObject({ state: 'new' });
  const authorize = f.authorization.authorize.bind(f.authorization);
  const spy = vi.spyOn(f.authorization, 'authorize').mockImplementationOnce(async (input) => {
    await f.db.query(
      "UPDATE agent_run_connection_requests SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",
      [request.id]
    );
    return authorize(input);
  });
  try {
    await expect(
      f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
        callId: reference.callId.slice(5),
        native: reference
      })
    ).rejects.toMatchObject({ code: 'authorization_refused' });
    expect(f.executions()).toBe(0);
  } finally {
    spy.mockRestore();
  }
});
it('preserves the connection choice when JSON storage reorders equivalent argument keys', async () => {
  const f = await fixture();
  const original = { zz: 'original', a: { long: 2, b: 1 } };
  const reordered = { a: { b: 1, long: 2 }, zz: 'original' };
  const preparation = { ...connectionRequest(f), argumentsDigest: executionValueDigest(original) };
  const request = (await f.store.recordConnectionRequest(preparation))!;
  const selection = { kind: 'local' as const, connectionId: newEntityId() };
  expect(
    await f.store.respondConnectionRequest({
      preparation,
      requestId: request.id,
      expectedRevision: 1,
      actor: request.owner,
      response: { kind: 'selected', selection }
    })
  ).not.toBeNull();
  const reference = {
    ...f.reference,
    callId: preparation.reference.callId,
    attemptId: newEntityId()
  };
  expect(
    await f.ledger.beginDispatch({
      ownership: f.ownership,
      callId: reference.callId,
      attemptId: reference.attemptId,
      providerOrTool: f.capability,
      kind: 'tool',
      intent: { ...f.intent, arguments: reordered }
    })
  ).toMatchObject({ state: 'new' });
  expect(await f.store.readNativeConnectionChoice(reference)).toMatchObject({
    kind: 'selected',
    selection
  });
});

it.each(['select', 'cancel', 'dismiss', 'writer'] as const)(
  'waits durably for the original connection request in preparation: %s',
  async (mode) => {
    const f = await nativeTargetFixture();
    await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() });
    const service = new ConnectorToolPreparation({
      store: f.store,
      invocation: () => f.lane,
      principalOf: (runId) => f.authority.principalOf(runId),
      pollIntervalMs: 10
    });
    const input = connectionRequest(f);
    const controller = new AbortController();
    const args = {
      reference: input.reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: f.intent.arguments,
      schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
      sideEffect: 'none' as const,
      signal: controller.signal
    };
    const prepared = service.prepare(args);
    let request: import('@keeco/agent-runtime').RunConnectionRequestRecord | undefined;
    await vi.waitFor(async () => {
      const observed = await f.store.readPreparedConnectionRequest(input.reference);
      expect(observed?.kind).toBe('request');
      if (observed?.kind === 'request') request = observed.request;
    });
    expect(f.executions()).toBe(0);
    expect(
      (await f.ledger.loadCorrelations(f.run.id)).some(
        (row) => row.callId === input.reference.callId
      )
    ).toBe(false);
    if (mode === 'cancel') controller.abort();
    else if (mode === 'writer') await f.ledger.releaseWriter(f.ownership);
    else
      expect(
        await f.store.respondConnectionRequest({
          preparation: {
            ...input,
            requirement: request!.requirement,
            expiresAt: request!.expiresAt
          },
          requestId: request!.id,
          expectedRevision: request!.revision,
          actor: request!.owner,
          response:
            mode === 'dismiss'
              ? { kind: 'dismissed' }
              : {
                  kind: 'selected',
                  selection: { kind: 'local', connectionId: f.connection.connectionId }
                }
        })
      ).not.toBeNull();
    if (mode === 'dismiss') {
      expect(await prepared).toMatchObject({
        kind: 'cancel',
        reason: expect.stringContaining('用户已取消')
      });
      const retry = {
        ...args,
        reference: { ...args.reference, callId: 'tool:retry' },
        arguments: { query: 'retry' }
      };
      expect(await service.prepare(retry)).toMatchObject({
        kind: 'cancel',
        reason: expect.stringContaining('请勿再次请求授权')
      });
      const memory = new ConnectorToolPreparation({
        store: new InMemoryRunStore(),
        invocation: () => f.lane,
        principalOf: (id) => f.authority.principalOf(id)
      });
      expect(await memory.prepare(retry)).toEqual({ kind: 'cancel' });
    } else expect(await prepared).toMatchObject({ kind: mode === 'select' ? 'allow' : 'cancel' });
    expect(f.executions()).toBe(0);
    expect((await f.db.query('SELECT id FROM agent_run_connection_requests')).rows).toHaveLength(1);
  }
);
it('resumes the same pending connection request after the waiting service and writer are replaced', async () => {
  const f = await nativeTargetFixture();
  await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() });
  const options = {
    store: f.store,
    invocation: () => f.lane,
    principalOf: (runId: string) => f.authority.principalOf(runId),
    pollIntervalMs: 10
  };
  const preparation = connectionRequest(f);
  const stopped = new AbortController();
  const args = {
    reference: preparation.reference,
    capabilityId: f.capability,
    toolName: f.capability,
    arguments: f.intent.arguments,
    schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
    sideEffect: 'none' as const
  };
  const first = new ConnectorToolPreparation(options).prepare({ ...args, signal: stopped.signal });
  let original: import('@keeco/agent-runtime').RunConnectionRequestRecord | undefined;
  await vi.waitFor(async () => {
    const view = await f.store.readPreparedConnectionRequest(preparation.reference);
    if (view?.kind === 'request') original = view.request;
    expect(original).toBeDefined();
  });
  stopped.abort();
  expect(await first).toEqual({ kind: 'cancel' });
  await f.ledger.releaseWriter(f.ownership);
  expect((await f.ledger.claimQueuedRun(f.ownership)).claimed).toBe(true);
  const current = (await f.ledger.resolveRunForSession(f.reference.runtimeSessionId))!;
  const reference = {
    ...preparation.reference,
    writerFence: current.writerFence,
    generation: (await f.store.getRun(f.run.id))!.leaseGeneration
  };
  const second = new ConnectorToolPreparation(options).prepare({
    ...args,
    reference,
    signal: new AbortController().signal
  });
  expect(
    await f.store.respondConnectionRequest({
      preparation: {
        ...preparation,
        reference,
        requirement: original!.requirement,
        expiresAt: original!.expiresAt
      },
      requestId: original!.id,
      expectedRevision: 1,
      actor: original!.owner,
      response: {
        kind: 'selected',
        selection: { kind: 'local', connectionId: f.connection.connectionId }
      }
    })
  ).not.toBeNull();
  expect(await second).toEqual({ kind: 'allow' });
  const view = await f.store.readPreparedConnectionRequest(reference);
  expect(view?.kind === 'request' && view.request).toMatchObject({
    id: original!.id,
    expiresAt: original!.expiresAt,
    firstReference: original!.firstReference
  });
  expect((await f.db.query('SELECT id FROM agent_run_connection_requests')).rows).toHaveLength(1);
});
it('retains the selected connection while waiting for that connection to be reauthorized', async () => {
  const f = await nativeTargetFixture();
  const preparation = connectionRequest(f);
  preparation.requirement.requestedScopes = [];
  const request = (await f.store.recordConnectionRequest(preparation))!;
  expect(
    await f.store.respondConnectionRequest({
      preparation,
      requestId: request.id,
      expectedRevision: 1,
      actor: request.owner,
      response: {
        kind: 'selected',
        selection: { kind: 'local', connectionId: f.connection.connectionId }
      }
    })
  ).not.toBeNull();
  await f.core.updateConnection(f.connection.connectionId, { status: 'reauth_required' });
  const inspect = vi.spyOn(f.lane, 'prepare');
  let settled = false;
  const waiting = new ConnectorToolPreparation({
    store: f.store,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId),
    pollIntervalMs: 10
  })
    .prepare({
      reference: preparation.reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: f.intent.arguments,
      schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
      sideEffect: 'none',
      signal: new AbortController().signal
    })
    .then((result) => {
      settled = true;
      return result;
    });
  await vi.waitFor(async () => {
    expect(inspect.mock.results.length).toBeGreaterThan(0);
    expect(await inspect.mock.results[0]!.value).toMatchObject({
      kind: 'required',
      requirement: { reason: 'reauth' }
    });
  });
  expect(settled).toBe(false);
  await f.core.updateConnection(f.connection.connectionId, { status: 'active' });
  expect(await waiting).toEqual({ kind: 'allow' });
  expect((await f.db.query('SELECT id FROM agent_run_connection_requests')).rows).toHaveLength(1);
});
it.each(['abort', 'deadline', 'run-deadline'] as const)(
  'ends connection preparation while identity lookup is pending: %s',
  async (mode) => {
    const f = await nativeTargetFixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const controller = new AbortController();
    const service = new ConnectorToolPreparation({
      store: f.store,
      invocation: () => f.lane,
      principalOf: async (runId) => {
        entered = true;
        await held;
        return f.authority.principalOf(runId);
      },
      timeoutMs: mode === 'deadline' ? 150 : 10000
    });
    if (mode === 'run-deadline')
      await f.db.query(
        "UPDATE agent_runs SET budget=json_set(budget,'$.runDeadlineMs',?) WHERE id=?",
        [Date.now() - f.run.createdAt.getTime() + 150, f.run.id]
      );
    const preparation = connectionRequest(f);
    const running = service.prepare({
      reference: preparation.reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: f.intent.arguments,
      schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
      sideEffect: 'none',
      signal: controller.signal
    });
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      if (mode === 'abort') controller.abort();
      expect(
        await Promise.race([
          running,
          new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 600))
        ])
      ).toEqual({ kind: 'cancel' });
      expect((await f.db.query('SELECT id FROM agent_run_connection_requests')).rows).toHaveLength(
        0
      );
    } finally {
      release();
    }
  }
);
it('fixes the sole ready account before native dispatch and rejects a changed subject without an interaction', async () => {
  const f = await nativeTargetFixture();
  const service = new ConnectorToolPreparation({
    store: f.store,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId)
  });
  expect(
    await service.prepare({
      reference: connectionRequest(f).reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: f.intent.arguments,
      schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
      sideEffect: 'none',
      signal: new AbortController().signal
    })
  ).toEqual({ kind: 'allow' });
  expect((await f.db.query('SELECT id FROM agent_run_connection_requests')).rows).toHaveLength(0);
  vi.spyOn(f.core, 'connectionOf').mockResolvedValue({
    ...f.connection,
    externalAccountId: newEntityId()
  });
  await expect(
    f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
      callId: f.reference.callId.slice(5),
      native: f.reference
    })
  ).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.executions()).toBe(0);
});
it('projects current authentication scopes onto old requests without changing readiness or their stored decision', async () => {
  const f = await nativeTargetFixture();
  const preparation = connectionRequest(f);
  preparation.requirement.requestedScopes = [];
  const request = (await f.store.recordConnectionRequest(preparation))!;
  const provider = f.registry.providerOf('fixture-provider')!;
  Object.assign(provider, {
    authorizationScopes: ['offline_access'],
    scopes: { offline_access: { title: '离线访问', dataClasses: [] } }
  });
  const service = new ConnectorConnectionInteractions({
    store: f.store,
    ledger: f.ledger,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId),
    actorActive: async () => true
  });
  const actor = { runId: f.run.id, principal: f.run.input.principal! };
  expect((await service.list(actor))![0]).toMatchObject({
    requestDigest: request.requestDigest,
    revision: request.revision,
    requirement: {
      requestedScopes: [],
      authorizationScopes: ['offline_access'],
      scopeTitles: { offline_access: '离线访问' }
    }
  });
  const answer = await service.respond({
    ...actor,
    requestId: request.id,
    requestDigest: request.requestDigest,
    expectedRevision: request.revision,
    response: {
      kind: 'selected',
      selection: { kind: 'local', connectionId: f.connection.connectionId }
    }
  });
  expect(answer).toMatchObject({
    ok: true,
    interaction: {
      ready: true,
      requestDigest: request.requestDigest,
      requirement: { authorizationScopes: ['offline_access'] }
    }
  });
  Object.assign(provider, { authorizationScopes: [] });
  expect((await service.list(actor))![0]).toMatchObject({
    ready: true,
    status: 'selected',
    selection: { connectionId: f.connection.connectionId },
    requirement: { requestedScopes: [], authorizationScopes: [] }
  });
  const stored = (await f.store.listConnectionRequests(f.run.id))[0]!;
  expect(stored.requirement).toEqual(request.requirement);
  expect(stored.requestDigest).toBe(request.requestDigest);
  expect(f.executions()).toBe(0);
});
it.each([
  { requested: ['read'], accepted: true },
  { requested: ['all'], accepted: true },
  { requested: ['read', 'other'], accepted: false },
  { requested: [], accepted: false },
  { requested: ['other'], accepted: false }
])(
  'checks the exact declared scope group when answering and resuming a connection request ($requested)',
  async ({ requested, accepted }) => {
    const f = await nativeTargetFixture();
    Object.assign(f.lane.operationOf('fixture', 'read')!, {
      requiredScopeAlternatives: [['read'], ['all']]
    });
    await f.core.updateConnection(f.connection.connectionId, { grantedScopes: ['all'] });
    const input = connectionRequest(f);
    input.requirement.requestedScopes = requested;
    const request = (await f.store.recordConnectionRequest(input))!;
    const options = {
      store: f.store,
      invocation: () => f.lane,
      principalOf: (runId: string) => f.authority.principalOf(runId)
    };
    const interactions = new ConnectorConnectionInteractions({
      ...options,
      ledger: f.ledger,
      actorActive: async () => true
    });
    const answer = await interactions.respond({
      runId: f.run.id,
      requestId: request.id,
      principal: f.run.input.principal!,
      requestDigest: request.requestDigest,
      expectedRevision: request.revision,
      response: {
        kind: 'selected',
        selection: { kind: 'local', connectionId: f.connection.connectionId }
      }
    });
    expect(answer.ok).toBe(accepted);
    const result = await new ConnectorToolPreparation(options).prepare({
      reference: input.reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: f.intent.arguments,
      schema: modelFacingToolSchema({ additionalProperties: false }, f.binding.tools[0]!),
      sideEffect: 'none',
      signal: AbortSignal.timeout(3000)
    });
    expect(result.kind).toBe(accepted ? 'allow' : 'deny');
  }
);
async function pendingAccountChoice(
  f: Awaited<ReturnType<typeof nativeTargetFixture>>,
  scopes: string[]
) {
  const input = connectionRequest(f);
  input.requirement.requestedScopes = scopes;
  const request = (await f.store.recordConnectionRequest(input))!;
  const service = new ConnectorConnectionInteractions({
    store: f.store,
    ledger: f.ledger,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId),
    actorActive: async () => true
  });
  const actor = { runId: f.run.id, principal: f.run.input.principal! };
  return {
    list: async () => (await service.list(actor))![0]!,
    choose: (connectionId: string) =>
      service.respond({
        ...actor,
        requestId: request.id,
        requestDigest: request.requestDigest,
        expectedRevision: request.revision,
        response: { kind: 'selected', selection: { kind: 'local', connectionId } }
      })
  };
}
it('projects only the relevant scope alternative for a choice and still verifies it before accepting', async () => {
  const f = await nativeTargetFixture();
  Object.assign(f.lane.operationOf('fixture', 'read')!, {
    requiredScopeAlternatives: [
      ['read', 'metadata'],
      ['all', 'profile']
    ]
  });
  const id = f.connection.connectionId;
  await f.core.updateConnection(id, { grantedScopes: ['profile', 'private-scope'] });
  const ready = await f.core.insertConnection({
    ...f.connection,
    connectionId: newEntityId(),
    grantedScopes: ['read', 'metadata']
  });
  const disabled = await f.core.insertConnection({
    ...f.connection,
    connectionId: newEntityId(),
    enabledOperations: ['other']
  });
  const choice = await pendingAccountChoice(f, ['read', 'metadata']);
  const { requirement } = await choice.list();
  expect(requirement.reason).toBe('choose');
  expect(requirement.candidates.find((c) => c.connectionId === id)).toMatchObject({
    authorization: { reason: 'scope', requestedScopes: ['all', 'profile'] }
  });
  for (const row of [ready, disabled])
    expect(
      requirement.candidates.find((c) => c.connectionId === row.connectionId)
    ).not.toHaveProperty('authorization');
  expect(JSON.stringify(requirement)).not.toContain('private-scope');
  expect((await choice.choose(id)).ok).toBe(false);
  await f.core.updateConnection(id, { grantedScopes: ['all', 'profile'] });
  expect((await choice.choose(id)).ok).toBe(true);
  expect(f.executions()).toBe(0);
});
it('constrains a later pending call to the original account, including after reauthorization', async () => {
  const f = await nativeTargetFixture();
  await f.target.invokeTool(f.capability, f.intent.arguments, f.run, undefined, {
    callId: f.reference.callId.slice(5),
    native: f.reference
  });
  const id = f.connection.connectionId;
  await f.core.updateConnection(id, { status: 'reauth_required' });
  const other = await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() });
  const choice = await pendingAccountChoice(f, []);
  expect(await choice.list()).toMatchObject({
    status: 'pending',
    selection: null,
    pinnedConnectionId: id,
    requirement: { reason: 'reauth', candidates: [{ connectionId: id }] }
  });
  expect((await choice.choose(other.connectionId)).ok).toBe(false);
  await f.core.updateConnection(id, { status: 'active' });
  expect(await choice.list()).toMatchObject({ status: 'pending', pinnedConnectionId: id });
  vi.spyOn(f.core, 'connectionOf').mockResolvedValueOnce({
    ...f.connection,
    externalAccountId: newEntityId()
  });
  expect(await choice.choose(id)).toMatchObject({
    ok: false,
    reason: '外部账号已变更，请重新连接原账号'
  });
  expect((await choice.choose(id)).ok).toBe(true);
  expect(f.executions()).toBe(1);
});
it('lists only the original owner connection interaction and accepts a verified usable choice', async () => {
  const f = await nativeTargetFixture();
  const preparation = connectionRequest(f);
  preparation.requirement.requestedScopes = [];
  const request = (await f.store.recordConnectionRequest(preparation))!;
  const service = new ConnectorConnectionInteractions({
    store: f.store,
    ledger: f.ledger,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId),
    actorActive: async () => true
  });
  const principal = f.run.input.principal!;
  const views = await service.list({ runId: f.run.id, principal });
  expect(views).toHaveLength(1);
  expect(views![0]).toMatchObject({
    id: request.id,
    status: 'pending',
    ready: false,
    requirement: {
      reason: 'choose',
      candidates: [{ kind: 'local', connectionId: f.connection.connectionId }]
    }
  });
  expect(JSON.stringify(views)).not.toMatch(
    /writerFence|firstReference|argumentsDigest|schemaDigest|accountAuthentication/
  );
  const result = await service.respond({
    runId: f.run.id,
    requestId: request.id,
    principal,
    requestDigest: request.requestDigest,
    expectedRevision: request.revision,
    response: {
      kind: 'selected',
      selection: { kind: 'local', connectionId: f.connection.connectionId }
    }
  });
  expect(result).toMatchObject({
    ok: true,
    interaction: { id: request.id, status: 'selected', ready: true }
  });
  expect(f.executions()).toBe(0);
  expect(
    await service.list({
      runId: f.run.id,
      principal: {
        ...principal,
        accountAuthentication: {
          kind: 'account-session',
          accountId: newEntityId(),
          sessionId: newEntityId()
        }
      }
    })
  ).toBeNull();
});
it.each(['actor', 'inactive', 'digest', 'revision', 'connection', 'writer'] as const)(
  'refuses unverified connection interaction answers: %s',
  async (change) => {
    const f = await nativeTargetFixture();
    const preparation = connectionRequest(f);
    preparation.requirement.requestedScopes = [];
    const request = (await f.store.recordConnectionRequest(preparation))!;
    const service = new ConnectorConnectionInteractions({
      store: f.store,
      ledger: f.ledger,
      invocation: () => f.lane,
      principalOf: (runId) => f.authority.principalOf(runId),
      actorActive: async () => change !== 'inactive'
    });
    const principal = f.run.input.principal!;
    if (change === 'writer') await f.ledger.releaseWriter(f.ownership);
    const result = await service.respond({
      runId: f.run.id,
      requestId: request.id,
      principal:
        change === 'actor'
          ? { ...principal, subject: { kind: 'user', id: newEntityId() } }
          : principal,
      requestDigest: change === 'digest' ? 'sha256:' + 'd'.repeat(64) : request.requestDigest,
      expectedRevision: change === 'revision' ? 2 : 1,
      response: {
        kind: 'selected',
        selection: {
          kind: 'local',
          connectionId: change === 'connection' ? newEntityId() : f.connection.connectionId
        }
      }
    });
    expect(result.ok).toBe(false);
    expect(
      (
        await f.db.query('SELECT status FROM agent_run_connection_requests WHERE id=?', [
          request.id
        ])
      ).rows[0]?.status
    ).toBe('pending');
    expect(f.executions()).toBe(0);
  }
);
it('serves connection decisions through Genui routes without accepting browser authority fields', async () => {
  const f = await nativeTargetFixture();
  const preparation = connectionRequest(f);
  preparation.requirement.requestedScopes = [];
  const request = (await f.store.recordConnectionRequest(preparation))!;
  const { MonitorService } = await import('@keeco/monitor');
  const { default: Fastify } = await import('fastify');
  const { registerRunRoutes } = await import('../apps/api/src/runs.js');
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const app = Fastify({ logger: false });
  cleanup.push(() => app.close());
  const principal = f.run.input.principal!;
  const foreign = { ...principal, subject: { kind: 'user' as const, id: newEntityId() } };
  const scope = { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId };
  const interactions = new ConnectorConnectionInteractions({
    store: f.store,
    ledger: f.ledger,
    invocation: () => f.lane,
    principalOf: (runId) => f.authority.principalOf(runId),
    actorActive: async () => true
  });
  registerRunRoutes(app, {
    store: f.store,
    service: new AgentRunService({
      store: f.store,
      targets: [f.target],
      authority: 'isolated',
      scope
    }),
    scope,
    monitor: new MonitorService(ctx, { capacity: 64 }),
    kickExecution: () => {},
    connectionInteractions: interactions,
    principalOf: (req) => (req.headers['x-fixture-actor'] === 'foreign' ? foreign : principal)
  });
  const url = `/api/v1/genui/runs/${f.run.id}/connection-requests/${request.id}`;
  const body = {
    requestDigest: request.requestDigest,
    expectedRevision: 1,
    response: {
      kind: 'selected',
      selection: { kind: 'local', connectionId: f.connection.connectionId }
    }
  };
  const listing = await app.inject({
    method: 'GET',
    url: `/api/v1/runs/${f.run.id}/connection-requests`
  });
  expect(listing.statusCode).toBe(200);
  expect(listing.json().interactions).toHaveLength(1);
  expect(listing.body).not.toMatch(
    /writerFence|firstReference|argumentsDigest|accountAuthentication/
  );
  expect(
    (
      await app.inject({
        method: 'POST',
        url,
        headers: { 'x-fixture-actor': 'foreign' },
        payload: body
      })
    ).statusCode
  ).toBe(404);
  expect(
    (
      await app.inject({
        method: 'POST',
        url,
        payload: { ...body, actor: request.owner, writerFence: f.reference.writerFence }
      })
    ).statusCode
  ).toBe(400);
  const accepted = await app.inject({ method: 'POST', url, payload: body });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(accepted.json().interaction).toMatchObject({
    id: request.id,
    status: 'selected',
    ready: true
  });
  expect((await app.inject({ method: 'POST', url, payload: body })).statusCode).toBe(200);
  expect(f.executions()).toBe(0);
});
it.each(['before', 'during'] as const)(
  'rechecks actual Session membership for a connection answer: %s',
  async (when) => {
    const f = await nativeTargetFixture();
    const { openSqliteSessionStore } = await import('@keeco/session');
    // Replace the empty minimal fixture table with the actual Session domain schema.
    await f.db.query('DROP TABLE session_aliases');
    const sessions = await openSqliteSessionStore(f.db);
    const sessionId = newEntityId();
    await sessions.createSession({
      sessionId,
      tenantId: f.run.tenantId,
      workspaceId: f.run.workspaceId,
      ownerType: 'human',
      ownerId: f.run.input.principal!.subject.id,
      title: 'Isolated connection permission',
      now: new Date()
    });
    await f.db.query(
      "UPDATE agent_runs SET session_id=?,session_stop_epoch=0,run_role='root',input=json_set(input,'$.sessionContext',json(?)) WHERE id=?",
      [sessionId, JSON.stringify({ sessionId, sourceInputSeq: 0 }), f.run.id]
    );
    const store = await SqliteRunStore.open(f.db, {
      sessions: new PgMirroringSessionLedgerQueries(f.db)
    });
    const authority = createConnectorRunAuthority({
      store,
      hostAuthority: 'account',
      proofActive: async () => true,
      operationOf: (connector, operation) => f.lane.operationOf(connector, operation)
    });
    const preparation = connectionRequest(f);
    preparation.requirement.requestedScopes = [];
    const request = (await store.recordConnectionRequest(preparation))!;
    const service = new ConnectorConnectionInteractions({
      store,
      ledger: f.ledger,
      invocation: () => f.lane,
      principalOf: authority.principalOf,
      actorActive: async () => true
    });
    const input = { runId: f.run.id, principal: f.run.input.principal! };
    expect(await service.list(input)).toHaveLength(1);
    const revoke = () =>
      f.db.query('DELETE FROM session_memberships WHERE session_id=?', [sessionId]);
    if (when === 'before') await revoke();
    else {
      const prepare = f.lane.prepare.bind(f.lane);
      vi.spyOn(f.lane, 'prepare').mockImplementationOnce(async (args) => {
        const result = await prepare(args);
        await revoke();
        return result;
      });
    }
    expect(
      await service.respond({
        ...input,
        requestId: request.id,
        requestDigest: request.requestDigest,
        expectedRevision: 1,
        response: {
          kind: 'selected',
          selection: { kind: 'local', connectionId: f.connection.connectionId }
        }
      })
    ).toMatchObject({ ok: false });
    expect(
      (
        await f.db.query('SELECT status FROM agent_run_connection_requests WHERE id=?', [
          request.id
        ])
      ).rows[0]?.status
    ).toBe('pending');
  }
);
it.each(['actor-revoked', 'writer-replaced'] as const)(
  'refuses a connection answer whose authority changes during preparation: %s',
  async (change) => {
    const f = await nativeTargetFixture();
    const preparation = connectionRequest(f);
    preparation.requirement.requestedScopes = [];
    const request = (await f.store.recordConnectionRequest(preparation))!;
    let active = true;
    const service = new ConnectorConnectionInteractions({
      store: f.store,
      ledger: f.ledger,
      invocation: () => f.lane,
      principalOf: (runId) => f.authority.principalOf(runId),
      actorActive: async () => active
    });
    const prepare = f.lane.prepare.bind(f.lane);
    vi.spyOn(f.lane, 'prepare').mockImplementationOnce(async (input) => {
      const result = await prepare(input);
      if (change === 'actor-revoked') active = false;
      else {
        await f.ledger.releaseWriter(f.ownership);
        expect((await f.ledger.claimQueuedRun(f.ownership)).claimed).toBe(true);
      }
      return result;
    });
    expect(
      await service.respond({
        runId: f.run.id,
        requestId: request.id,
        principal: f.run.input.principal!,
        requestDigest: request.requestDigest,
        expectedRevision: 1,
        response: {
          kind: 'selected',
          selection: { kind: 'local', connectionId: f.connection.connectionId }
        }
      })
    ).toMatchObject({ ok: false });
    expect(
      (
        await f.db.query('SELECT status FROM agent_run_connection_requests WHERE id=?', [
          request.id
        ])
      ).rows[0]?.status
    ).toBe('pending');
  }
);

async function sessionConnectionFixture() {
  const f = await nativeTargetFixture();
  const { openSqliteSessionStore } = await import('@keeco/session');
  await f.db.query('DROP TABLE session_aliases');
  const sessions = await openSqliteSessionStore(f.db);
  const principal = f.run.input.principal!;
  const sessionId = newEntityId();
  await sessions.createSession({
    sessionId,
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    ownerType: 'human',
    ownerId: principal.subject.id,
    title: 'Isolated requests',
    now: new Date()
  });
  await f.db.query(
    "UPDATE agent_runs SET session_id=?,session_stop_epoch=0,run_role='root',input=json_set(input,'$.sessionContext',json(?)) WHERE id=?",
    [sessionId, JSON.stringify({ sessionId, sourceInputSeq: 0 }), f.run.id]
  );
  const store = await SqliteRunStore.open(f.db, {
    sessions: new PgMirroringSessionLedgerQueries(f.db)
  });
  const childId = newEntityId();
  await store.submitRun({
    runId: childId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: childId,
    idempotencyDigest: childId,
    prompt: '',
    tools: [f.capability],
    budget: f.run.budget,
    binding: f.binding,
    principal,
    history: null,
    executionKind: 'harness',
    now: new Date()
  });
  const runtimeSessionId = newEntityId();
  expect(
    (
      await f.ledger.claimQueuedRun({
        runId: childId,
        runtimeSessionId,
        tenantId: principal.tenantId,
        workspaceId: principal.workspaceId,
        conversationId: newEntityId(),
        publicationId: 'isolated',
        generationId: 'isolated-generation',
        createdAt: new Date().toISOString()
      })
    ).claimed
  ).toBe(true);
  await f.db.query(
    "UPDATE agent_runs SET session_id=?,session_stop_epoch=0,run_role='child',input=json_set(input,'$.sessionContext',json(?)) WHERE id=?",
    [sessionId, JSON.stringify({ sessionId, sourceInputSeq: 0 }), childId]
  );
  await f.db.query(
    `INSERT INTO session_delegations (id,tenant_id,session_id,parent_run_id,child_run_id,kind,
      task_prompt,result_schema,context,depth,state,created_by_type,created_by_id,created_at,updated_at)
      VALUES (?,?,?,?,?,'task','','{}','{}',1,'dispatched','human',?,?,?)`,
    [
      newEntityId(),
      principal.tenantId,
      sessionId,
      f.run.id,
      childId,
      principal.subject.id,
      new Date().toISOString(),
      new Date().toISOString()
    ]
  );
  const child = (await store.getRun(childId))!;
  const childOwnership = (await f.ledger.resolveRunForSession(runtimeSessionId))!;
  const rootInput = connectionRequest(f);
  rootInput.requirement.requestedScopes = [];
  const childInput = {
    ...rootInput,
    reference: {
      ...rootInput.reference,
      runId: childId,
      runtimeSessionId,
      writerFence: childOwnership.writerFence,
      generation: child.leaseGeneration
    }
  };
  const rootRequest = (await store.recordConnectionRequest(rootInput))!;
  const childRequest = (await store.recordConnectionRequest(childInput))!;
  expect(rootRequest).not.toBeNull();
  expect(childRequest).not.toBeNull();
  expect(await store.revalidateSessionRun(childId)).toEqual({ ok: true });
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async () => true,
    operationOf: (connector, operation) => f.lane.operationOf(connector, operation)
  });
  const service = new ConnectorConnectionInteractions({
    store,
    ledger: f.ledger,
    invocation: () => f.lane,
    principalOf: authority.principalOf,
    actorActive: async () => true
  });
  return {
    ...f,
    store,
    service,
    principal,
    sessionId,
    childId,
    rootRequest,
    childRequest,
    childInput,
    childOwnership
  };
}

it('allows a fresh Run in the same Session to retry a dismissed connection request', async () => {
  const f = await sessionConnectionFixture();
  const { rootRequest: request } = f;
  expect(
    await f.service.respond({
      runId: request.runId,
      principal: f.principal,
      requestId: request.id,
      requestDigest: request.requestDigest,
      expectedRevision: 1,
      response: { kind: 'dismissed' }
    })
  ).toMatchObject({ ok: true });
  const retry = {
    ...f.childInput,
    reference: { ...f.childInput.reference, callId: 'tool:another-task' }
  };
  expect(await f.store.recordConnectionRequest(retry)).toMatchObject({
    runId: f.childId,
    status: 'pending'
  });
});
it('serializes conflicting account choices across Runs of one Session and isolates another authenticated account', async () => {
  const f = await sessionConnectionFixture();
  const other = await f.core.insertConnection({ ...f.connection, connectionId: newEntityId() });
  const requests = [f.rootRequest, f.childRequest];
  const rows = [f.connection, other];
  const replies = await Promise.all(
    requests.map((request, i) =>
      f.service.respond({
        runId: request.runId,
        principal: f.principal,
        requestId: request.id,
        requestDigest: request.requestDigest,
        expectedRevision: 1,
        response: {
          kind: 'selected',
          selection: { kind: 'local', connectionId: rows[i]!.connectionId }
        }
      })
    )
  );
  expect(replies.filter((reply) => reply.ok)).toHaveLength(1);
  const winner = rows[replies.findIndex((reply) => reply.ok)]!;
  const scope = f.lane.connectionScopeOf('fixture')!;
  for (const request of requests) {
    expect(await f.store.getRunConnectionPin(request.runId, 'fixture', scope)).toMatchObject({
      selection: { kind: 'local', connectionId: winner.connectionId },
      subject: expect.any(String)
    });
  }
  const principal = {
    ...f.principal,
    accountAuthentication: {
      kind: 'account-session' as const,
      accountId: newEntityId(),
      sessionId: newEntityId()
    }
  };
  const binding = buildExecutionBinding({ ...f.binding, principal });
  const runId = newEntityId();
  await f.store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: [f.capability],
    budget: f.run.budget,
    binding,
    principal,
    history: null,
    executionKind: 'harness',
    now: new Date()
  });
  await f.db.query(
    "UPDATE agent_runs SET session_id=?,session_stop_epoch=0,run_role='child',input=json_set(input,'$.sessionContext',json(?)) WHERE id=?",
    [f.sessionId, JSON.stringify({ sessionId: f.sessionId, sourceInputSeq: 0 }), runId]
  );
  expect(await f.store.getRunConnectionPin(runId, 'fixture', scope)).toBeNull();
  expect(f.executions()).toBe(0);
});

it('lists root and delegated child connection requests in their Session and answers the original child', async () => {
  const f = await sessionConnectionFixture();
  const input = { sessionId: f.sessionId, principal: f.principal };
  const views = await f.service.listSession(input);
  expect(views?.map((view) => view.id).sort()).toEqual(
    [f.rootRequest.id, f.childRequest.id].sort()
  );
  expect(await f.service.listSession({ ...input, sessionId: newEntityId() })).toEqual([]);
  expect(
    await f.service.listSession({
      ...input,
      principal: { ...f.principal, subject: { kind: 'user', id: newEntityId() } }
    })
  ).toEqual([]);
  expect(
    await f.service.listSession({ ...input, principal: { ...f.principal, workspaceId: 'foreign' } })
  ).toEqual([]);
  expect(
    await f.service.respond({
      runId: f.childId,
      principal: f.principal,
      requestId: f.childRequest.id,
      requestDigest: f.childRequest.requestDigest,
      expectedRevision: 1,
      response: {
        kind: 'selected',
        selection: { kind: 'local', connectionId: f.connection.connectionId }
      }
    })
  ).toMatchObject({ ok: true, interaction: { runId: f.childId, status: 'selected' } });
  expect((await f.store.listConnectionRequests(f.run.id))[0]?.status).toBe('pending');
  expect(f.executions()).toBe(0);
  await f.db.query("UPDATE session_delegations SET state='canceled' WHERE child_run_id=?", [
    f.childId
  ]);
  expect((await f.service.listSession(input))?.map((view) => view.id)).toEqual([f.rootRequest.id]);
});

it('discards Session connection views if membership is revoked while preparing another run', async () => {
  const f = await sessionConnectionFixture();
  const prepare = f.lane.prepare.bind(f.lane);
  let reads = 0;
  vi.spyOn(f.lane, 'prepare').mockImplementation(async (args) => {
    const result = await prepare(args);
    if (++reads === 2)
      await f.db.query('DELETE FROM session_memberships WHERE session_id=?', [f.sessionId]);
    return result;
  });
  expect(await f.service.listSession({ sessionId: f.sessionId, principal: f.principal })).toEqual(
    []
  );
});

it('removes a connection request from Session discovery after native dispatch begins', async () => {
  const f = await sessionConnectionFixture();
  const scope = {
    tenantId: f.principal.tenantId,
    workspaceId: f.principal.workspaceId,
    userId: f.principal.subject.id,
    sessionId: f.sessionId
  };
  expect((await f.store.listSessionConnectionRequestRunIds(scope)).sort()).toEqual(
    [f.run.id, f.childId].sort()
  );
  expect(
    (
      await f.ledger.beginDispatch({
        ownership: f.childOwnership,
        callId: f.childInput.reference.callId,
        attemptId: newEntityId(),
        providerOrTool: f.capability,
        kind: 'tool',
        intent: f.intent
      })
    ).state
  ).toBe('new');
  expect(await f.store.listSessionConnectionRequestRunIds(scope)).toEqual([f.run.id]);
});

it('serves Session connection aggregation through Genui using only the server principal', async () => {
  const f = await sessionConnectionFixture();
  const { MonitorService } = await import('@keeco/monitor');
  const { default: Fastify } = await import('fastify');
  const { registerRunRoutes } = await import('../apps/api/src/runs.js');
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const app = Fastify({ logger: false });
  cleanup.push(() => app.close());
  const scope = { tenantId: f.principal.tenantId, workspaceId: f.principal.workspaceId };
  registerRunRoutes(app, {
    store: f.store,
    service: new AgentRunService({
      store: f.store,
      targets: [f.target],
      authority: 'isolated',
      scope
    }),
    scope,
    monitor: new MonitorService(ctx, { capacity: 64 }),
    kickExecution: () => {},
    connectionInteractions: f.service,
    principalOf: (req) =>
      req.headers['x-fixture-actor'] === 'foreign'
        ? { ...f.principal, subject: { kind: 'user', id: newEntityId() } }
        : f.principal
  });
  const url = `/api/v1/sessions/${f.sessionId}/connection-requests`;
  const result = await app.inject({ method: 'GET', url });
  expect(result.statusCode, result.body).toBe(200);
  expect(
    result
      .json()
      .interactions.map((view: { id: string }) => view.id)
      .sort()
  ).toEqual([f.rootRequest.id, f.childRequest.id].sort());
  expect(result.body).not.toMatch(
    /writerFence|firstReference|argumentsDigest|accountAuthentication/
  );
  const foreign = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-fixture-actor': 'foreign' }
  });
  expect(foreign.statusCode).toBe(200);
  expect(foreign.json().interactions).toEqual([]);
  vi.spyOn(f.lane, 'prepare').mockRejectedValueOnce(new Error('isolated read failure'));
  expect((await app.inject({ method: 'GET', url })).statusCode).toBe(503);
});
