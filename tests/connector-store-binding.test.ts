import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } from '@keeco/identity';
import {
  sessionConnectorSelectionSchema,
  type NativeToolDispatchReference
} from '@keeco/contracts';
import {
  SqliteRunStore,
  buildExecutionBinding,
  modelFacingToolSchema,
  type BoundConnectorTool
} from '@keeco/agent-runtime';
import { ConnectorToolTarget, createConnectorRunAuthority } from '@keeco/execution-plane';
import {
  ConnectionInvocationService,
  ConnectionInvokeError,
  ConnectorRegistry,
  openSqliteConnectionCoreStore,
  EgressService
} from '@keeco/connections';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

// Isolated real SQLite Run/dispatch/connection ledgers and original invocation/authorization services.
// The deterministic connector tests authorization and protocol only; no model or network call occurs.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const installationPin = () => ({
  installationId: newEntityId(),
  itemId: newEntityId(),
  revisionId: newEntityId(),
  versionId: newEntityId(),
  artifactDigest: 'sha256:' + 'a'.repeat(64)
});
async function fixture(
  options: {
    unbound?: boolean;
    validator?: boolean;
    prepareOnly?: boolean;
    legacyBound?: boolean;
  } = {}
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-store-connector-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await db.query(
    'CREATE TABLE session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const core = await openSqliteConnectionCoreStore(db);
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
  const insert = () =>
    core.insertConnection({
      connectionId: newEntityId(),
      tenantId: principal.tenantId,
      userId: principal.subject.id,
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
  const connection = await insert();
  const other = options.unbound ? null : await insert();
  const pin = installationPin();
  const connector: BoundConnectorTool = options.unbound
    ? {
        connectorId: 'fixture',
        connectionId: null,
        unbound: true,
        ownerAccountId: null,
        visibility: 'personal',
        accountLabel: null,
        grantedOperations: ['read']
      }
    : {
        connectorId: 'fixture',
        connectionId: connection.connectionId,
        ownerAccountId: principal.accountAuthentication.accountId,
        visibility: 'personal',
        accountLabel: 'explicit selection',
        grantedOperations: ['read'],
        ...(options.legacyBound ? {} : { storeBinding: pin })
      };
  const capability = 'connector.fixture.read';
  const operation = {
    id: 'read',
    version: '1.0.0',
    title: 'Read',
    effect: 'none' as const,
    requiredScopes: [],
    dataClasses: [],
    resourceType: 'fixture.resource',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      additionalProperties: false
    },
    timeoutMs: 1000
  };
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
  const input = {
    principal,
    agent: null,
    model: null,
    skills: [],
    budget,
    tools: [
      { capability, capabilityVersion: '1.0.0', plugin: null, operations: ['read'], connector }
    ],
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  };
  const binding = buildExecutionBinding(input);
  const originalBinding = JSON.stringify(binding);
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
  const ledger = localRunLedger(db),
    runtimeSessionId = newEntityId();
  expect(
    (
      await ledger.claimQueuedRun({
        runId,
        runtimeSessionId,
        tenantId: principal.tenantId,
        workspaceId: principal.workspaceId,
        conversationId: newEntityId(),
        publicationId: 'isolated',
        generationId: 'isolated',
        createdAt: new Date().toISOString()
      })
    ).claimed
  ).toBe(true);
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!,
    run = (await store.getRun(runId))!;
  const reference: NativeToolDispatchReference = {
    kind: 'native-tool',
    runId,
    runtimeSessionId,
    writerFence: ownership.writerFence,
    generation: run.leaseGeneration,
    bindingDigest: binding.closureDigest,
    callId: 'tool:original',
    attemptId: newEntityId()
  };
  const args = { query: 'original' };
  if (!options.prepareOnly)
    await ledger.beginDispatch({
      ownership,
      callId: reference.callId,
      attemptId: reference.attemptId,
      providerOrTool: capability,
      kind: 'tool',
      intent: {
        executionPin: { capability },
        arguments: args,
        sideEffect: 'none',
        schemaDigest:
          'sha256:' +
          createHash('sha256')
            .update(JSON.stringify(modelFacingToolSchema(operation.inputSchema, binding.tools[0]!)))
            .digest('hex')
      }
    });
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const state = {
    installed: true,
    allowed: true,
    executions: 0,
    validations: 0,
    afterInvoke: async () => {}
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
  registry.connector({
    id: 'fixture',
    provider: 'fixture-provider',
    version: '1.0.0',
    operations: [operation],
    invoke: async (_op, input) => {
      state.executions++;
      await state.afterInvoke();
      return { received: input };
    }
  });
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async () => true,
    operationOf: () => operation
  });
  const authorization = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  authorization.evaluator(DELEGATION_RESOURCE_TYPE, authority.evaluator);
  authorization.evaluator('fixture.resource', {
    authority: 'account',
    evaluate: async () =>
      state.allowed
        ? {
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion: 'fixture',
            expiresAt: null,
            obligations: []
          }
        : { effect: 'deny', decisionId: newEntityId(), reason: 'revoked' }
  });
  const lane = new ConnectionInvocationService({
    registry,
    store: core,
    credentials: new InMemoryCredentialStore(),
    egress: new EgressService(ctx),
    authorization,
    hostFacts: {
      profile: 'desktop',
      platform: 'darwin',
      arch: 'arm64',
      clis: {},
      publicIngress: false,
      loopbackCallback: true,
      keystore: 'keychain'
    }
  });
  const target = new ConnectorToolTarget({
    store,
    connections: () => null,
    connectionInvocation: () => lane,
    connectionPrincipalOf: ({ runId }) => authority.principalOf(runId),
    ...(options.validator === false
      ? {}
      : {
          validateInstalledBinding: async ({ run: trusted, tool, authority: context }) => {
            state.validations++;
            expect(await store.getRun(trusted.id)).toEqual(trusted);
            expect(tool).toEqual(binding.tools[0]);
            expect(tool.connector?.storeBinding).toEqual(pin);
            expect(context.connection.connectionId).toBe(connection.connectionId);
            if (!state.installed)
              throw new ConnectionInvokeError('authorization_refused', 'installation revoked');
          }
        })
  });
  cleanup.push(() => target.close());
  const invoke = () =>
    target.invokeTool(capability, args, run, undefined, {
      callId: reference.callId.slice(5),
      native: reference
    });
  return {
    db,
    core,
    store,
    ledger,
    ownership,
    run,
    binding,
    input,
    originalBinding,
    pin,
    connection,
    other,
    reference,
    invoke,
    state,
    lane,
    target,
    authority,
    capability,
    principal,
    operation
  };
}

it('preserves the optional UUIDv7 Session selection and seals validated installation references without changing legacy pins', async () => {
  const id = newEntityId();
  const selection = {
    connectorId: 'fixture',
    connectionId: id,
    operations: ['read'],
    storeInstallationId: newEntityId()
  };
  expect(sessionConnectorSelectionSchema.parse(selection)).toEqual(selection);
  expect(() =>
    sessionConnectorSelectionSchema.parse({ ...selection, storeInstallationId: 'not-an-id' })
  ).toThrow();
  const f = await fixture();
  expect(f.binding.tools[0]?.connector?.storeBinding).toEqual(f.pin);
  for (const field of [
    'installationId',
    'itemId',
    'revisionId',
    'versionId',
    'artifactDigest'
  ] as const)
    expect(() =>
      buildExecutionBinding({
        ...f.input,
        tools: [
          {
            ...f.input.tools[0]!,
            connector: {
              ...f.input.tools[0]!.connector,
              storeBinding: { ...f.pin, [field]: 'invalid' }
            }
          }
        ]
      })
    ).toThrow();
  expect(() =>
    buildExecutionBinding({
      ...f.input,
      tools: [
        {
          ...f.input.tools[0]!,
          connector: {
            connectorId: 'fixture',
            connectionId: null,
            unbound: true,
            ownerAccountId: null,
            visibility: 'personal',
            accountLabel: null,
            grantedOperations: ['read'],
            storeBinding: f.pin
          }
        }
      ]
    })
  ).toThrow();
});

it('uses the exact sealed connection through the original native invocation and run connection ledger', async () => {
  const f = await fixture();
  expect(await f.invoke()).toEqual({ received: { query: 'original' } });
  expect(f.state.validations).toBeGreaterThan(0);
  expect(f.state.executions).toBe(1);
  expect(await f.store.getRunConnection(f.run.id, 'fixture')).toEqual({
    kind: 'local',
    connectionId: f.connection.connectionId
  });
  expect(JSON.stringify((await f.store.getRun(f.run.id))!.binding)).toBe(f.originalBinding);
  expect(await f.store.listCalls(f.run.id)).toEqual([]);
  f.state.installed = false;
  await expect(f.invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(f.state.executions).toBe(1);
});

it('fails closed without the installation adapter and retains unbound legacy compatibility', async () => {
  const f = await fixture({ validator: false });
  await expect(f.invoke()).rejects.toMatchObject({ code: 'connector_unavailable' });
  expect(f.state.executions).toBe(0);
  expect(await f.store.getRunConnection(f.run.id, 'fixture')).toBeNull();
  const old = await fixture({ unbound: true, validator: false });
  expect(old.binding.tools[0]?.connector).not.toHaveProperty('storeBinding');
  expect(await old.invoke()).toEqual({ received: { query: 'original' } });
  expect(JSON.stringify((await old.store.getRun(old.run.id))!.binding)).toBe(old.originalBinding);
});

it('refuses wrong local or remote ledger pins and never upgrades a concrete legacy pin without storeBinding', async () => {
  const f = await fixture();
  for (const selection of [
    { kind: 'local' as const, connectionId: f.other!.connectionId },
    { kind: 'remote' as const, connectionId: f.connection.connectionId, linkId: newEntityId() }
  ])
    expect(
      await f.store.bindRunConnection({
        ...f.reference,
        native: f.reference,
        connectorId: 'fixture',
        selection
      })
    ).toBeNull();
  expect(await f.store.getRunConnection(f.run.id, 'fixture')).toBeNull();
  const old = await fixture({ legacyBound: true, validator: false });
  expect(
    await old.store.bindRunConnection({
      ...old.reference,
      native: old.reference,
      connectorId: 'fixture',
      selection: { kind: 'local', connectionId: old.connection.connectionId }
    })
  ).toBeNull();
  await expect(old.invoke()).rejects.toMatchObject({ code: 'connector_unavailable' });
  expect(old.state.executions).toBe(0);
});

it('retains the original grant checks and refuses an installation revoked before publishing a read result', async () => {
  const f = await fixture();
  f.state.allowed = false;
  await expect(f.invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(f.state.executions).toBe(0);
  f.state.allowed = true;
  f.state.afterInvoke = async () => {
    f.state.installed = false;
  };
  await expect(f.invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(f.state.executions).toBe(1);
  expect(JSON.stringify((await f.store.getRun(f.run.id))!.binding)).toBe(f.originalBinding);
});

it.each([true, false])(
  'runs actual bridge preparation without a replacement choice request (store pin: %s)',
  async (installed) => {
    const f = await fixture({ prepareOnly: true, unbound: !installed, validator: installed });
    const {
      AgentRunBridge,
      HarnessBootstrap,
      defineNativeTargetToolDefinitions,
      ConnectorToolPreparation
    } = await import('@keeco/execution-plane');
    const { FixtureSessionTable, createMemoryPersistencePlugin, fixtureResolver } =
      await import('./fixtures/dsh-run-path/helpers.js');
    const runId = newEntityId();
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
      budget: f.input.budget,
      binding: f.binding,
      principal: f.principal,
      history: null,
      executionKind: 'harness',
      now: new Date()
    });
    const queued = (await f.store.getRun(runId))!;
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'isolated-store-connector' });
    cleanup.push(() => host.close());
    const generation = await host.mount({
      role: 'api',
      ownerId: 'isolated-store-connector',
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
    tools.register(
      defineNativeTargetToolDefinitions({
        target: f.target,
        capabilityId: f.capability,
        runFor: async () => (await f.store.getRun(runId))!
      })[0]!
    );
    const preparation = new ConnectorToolPreparation({
      store: f.store,
      invocation: () => f.lane,
      principalOf: f.authority.principalOf,
      timeoutMs: 1000
    });
    const bridge = new AgentRunBridge(
      generation,
      f.ledger,
      { port: { listApprovals: async () => [] } as never, policy: async () => ({ kind: 'allow' }) },
      undefined,
      undefined,
      preparation
    );
    cleanup.push(() => bridge.dispose());
    const active = await bridge.start({
      executionBinding: f.binding,
      executionGeneration: queued.leaseGeneration,
      ownership: {
        runId,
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
    const result = await tools.execute({
      callId: 'actual-store-preflight' as never,
      name: f.capability,
      arguments: { query: 'original' },
      agent: active.agent,
      signal: new AbortController().signal
    });
    expect(result.isError, JSON.stringify(result)).toBe(false);
    expect(f.state.executions).toBe(1);
    const refused = await tools.execute({
      callId: 'wrong-operation' as never,
      name: f.capability,
      arguments: { query: 'original', operation: 'different' },
      agent: active.agent,
      signal: new AbortController().signal
    });
    expect(refused.isError).toBe(true);
    expect(f.state.executions).toBe(1);
    expect(
      (await f.ledger.loadCorrelations(runId)).find((c) => c.callId === 'tool:wrong-operation')
    ).toMatchObject({ intent: { notDispatched: true }, receipt: { outcome: 'failed' } });
    expect(
      (await f.db.query('SELECT * FROM agent_run_connection_requests WHERE run_id=?', [runId])).rows
    ).toEqual([]);
    expect(await f.store.getRunConnection(runId, 'fixture')).toEqual({
      kind: 'local',
      connectionId: f.connection.connectionId
    });
  }
);

it.each(['writer', 'schema', 'connection', 'grant-scope'] as const)(
  'refuses stale installation preparation without a replacement connection request: %s',
  async (mode) => {
    const f = await fixture({ prepareOnly: true });
    const { ConnectorToolPreparation } = await import('@keeco/execution-plane');
    const preparation = new ConnectorToolPreparation({
      store: f.store,
      invocation: () => f.lane,
      principalOf: f.authority.principalOf,
      timeoutMs: 1000
    });
    const { attemptId: _, ...base } = f.reference;
    const reference = {
      ...base,
      kind: 'native-tool-preparation' as const,
      ...(mode === 'writer' ? { writerFence: 'wrong' } : {})
    };
    if (mode === 'connection')
      await f.core.updateConnection(f.connection.connectionId, { status: 'revoked' });
    if (mode === 'grant-scope')
      await f.core.updateConnection(f.connection.connectionId, {
        enabledOperations: ['other-operation']
      });
    const result = await preparation.prepare({
      reference,
      capabilityId: f.capability,
      toolName: f.capability,
      arguments: { query: 'original' },
      schema:
        mode === 'schema'
          ? {}
          : modelFacingToolSchema(f.operation.inputSchema, f.binding.tools[0]!),
      sideEffect: 'none',
      signal: new AbortController().signal
    });
    expect(result.kind).not.toBe('allow');
    expect(f.state.executions).toBe(0);
    expect(
      (await f.db.query('SELECT * FROM agent_run_connection_requests WHERE run_id=?', [f.run.id]))
        .rows
    ).toEqual([]);
    expect(await f.ledger.loadCorrelations(f.run.id)).toEqual([]);
  }
);

it('does not let the old Session resolver discard an explicit store installation', async () => {
  const f = await fixture();
  const { resolveSessionConnectors } = await import('@keeco/execution-plane');
  let resolved = false;
  await expect(
    resolveSessionConnectors(
      () => {
        resolved = true;
        throw new Error('legacy service must not be called');
      },
      f.principal,
      [
        {
          connectorId: 'fixture',
          connectionId: f.connection.connectionId,
          operations: ['read'],
          storeInstallationId: f.pin.installationId
        }
      ]
    )
  ).rejects.toMatchObject({ code: 'connector_unauthorized' });
  expect(resolved).toBe(false);
});
