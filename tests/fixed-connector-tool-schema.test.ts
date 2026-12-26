import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { credentialKey } from '@keeco/credentials';
import {
  AuthorizationPortService,
  DELEGATION_RESOURCE_TYPE,
  openSqliteLocalOwnerStore,
  openSqliteAuthorityCeilingSource
} from '@keeco/identity';
import {
  SqliteRunStore,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import {
  ConnectionInvocationService,
  ConnectorRegistry,
  openSqliteConnectionCoreStore,
  EgressService
} from '@keeco/connections';
import {
  AgentRunBridge,
  HarnessBootstrap,
  defineNativeTargetToolDefinitions,
  ConnectorToolPreparation,
  ConnectorToolTarget,
  createConnectorRunAuthority
} from '@keeco/execution-plane';
import { createFeishuDomainReaders } from '../packages/plugins/dist/modules/feishu/provider/domain-readers.js';
import { modelFacingToolSchema } from '@keeco/agent-runtime';
import { Ajv } from 'ajv';
import {
  FixtureSessionTable,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

// Actual Feishu strict reader, isolated SQLite owner/Run/connection, native preparation and receipts.
// Only the HTTP transport is deterministic: these tests prove protocol/authorization, not Internet or model behavior.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-fixed-feishu-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const owners = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 60000,
    deviceName: 'isolated-fixed-feishu',
    sealer: {
      activeKeyId: async () => 'isolated',
      seal: async (text, aad) => box.encrypt(text, Buffer.from(aad ?? [])),
      unseal: async (text, aad) => box.decrypt(text, Buffer.from(aad ?? []))
    }
  });
  const local = await owners.ensure();
  const ceiling = await (
    await openSqliteAuthorityCeilingSource(db)
  ).ceiling({ subject: { kind: 'local-owner', ownerId: local.ownerId }, workspaceId: 'default' });
  if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication)
    throw new Error('missing owner proof');
  const principal: ExecutionPrincipal = {
    tenantId: local.tenantId,
    workspaceId: 'default',
    subject: { kind: 'user', id: local.userId },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: ceiling.facts.localOwnerAuthentication
  };
  const state = { sends: 0 };
  const actorActive = async () => {
    const current = await owners.current().catch(() => null);
    return (
      current?.ownerId === local.ownerId &&
      current.deviceId === local.deviceId &&
      current.tenantId === local.tenantId &&
      current.userId === local.userId
    );
  };
  const allow = () => ({
    effect: 'allow' as const,
    decisionId: newEntityId(),
    policyVersion: 'isolated',
    expiresAt: null,
    obligations: []
  });
  const core = await openSqliteConnectionCoreStore(db);
  const credentials = await openSqliteCredentialStore(db, box);
  const connectionId = newEntityId();
  await core.insertConnection({
    connectionId,
    tenantId: local.tenantId,
    userId: local.userId,
    providerId: 'feishu',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: ['docx:document:readonly'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  const token = 'isolated-fixed-feishu-secret';
  await credentials.modifyRecord(local.tenantId, credentialKey('connection', connectionId), () => ({
    kind: 'bearer',
    audience: 'https://open.feishu.cn',
    token
  }));
  const registry = new ConnectorRegistry();
  const provider = {
    id: 'feishu',
    title: 'Isolated Feishu transport',
    appTypes: ['personal' as const],
    clientTypes: ['public' as const],
    authMethods: ['secret-input' as const],
    scopes: {
      'docx:document:readonly': { title: 'Read document', dataClasses: ['personal-read' as const] }
    },
    endpoints: { origins: ['https://open.feishu.cn'] },
    hooks: {},
    transport: {
      prepare: async () => ({
        send: async (request: Request) => {
          state.sends++;
          expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
          return new Response(
            JSON.stringify({ code: 0, data: { content: 'actual-strict-reader' } }),
            { headers: { 'content-type': 'application/json' } }
          );
        }
      })
    }
  };
  const connector = createFeishuDomainReaders({
    identity: 'user',
    dataClasses: ['personal-read']
  }).find((entry) => entry.id === 'feishu-documents')!;
  registry.provider(provider);
  registry.connector(connector);
  const store = await SqliteRunStore.open(db);
  await db.query(
    'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const runAuthority = createConnectorRunAuthority({
    store,
    hostAuthority: 'device',
    proofActive: actorActive,
    operationOf: (_connector, operation) =>
      connector.operations.find((entry) => entry.id === operation) ?? null
  });
  const authorization = new AuthorizationPortService(ctx, { hostAuthority: 'device' });
  authorization.evaluator(DELEGATION_RESOURCE_TYPE, runAuthority.evaluator);
  authorization.evaluator('feishu.document', {
    authority: 'device',
    evaluate: async () => allow()
  });
  const lane = new ConnectionInvocationService({
    registry,
    store: core,
    credentials,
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
  const capability = 'connector.feishu-documents.read-document';
  const boundTools = [
    {
      capability,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: ['read-document'],
      connector: {
        connectorId: connector.id,
        connectionId: null,
        unbound: true as const,
        ownerAccountId: null,
        visibility: 'personal' as const,
        accountLabel: null,
        grantedOperations: ['read-document']
      }
    }
  ];
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    skills: [],
    budget,
    tools: boundTools,
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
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
  const ledger = localRunLedger(db);
  const target = new ConnectorToolTarget({
    store,
    connections: () => null,
    connectionInvocation: () => lane,
    connectionPrincipalOf: ({ runId }) => runAuthority.principalOf(runId)
  });
  cleanup.push(() => target.close());
  const harness = new HarnessBootstrap({ role: 'api', ownerId: 'isolated-fixed-feishu' });
  cleanup.push(() => harness.close());
  const generation = await harness.mount({
    role: 'api',
    ownerId: 'isolated-fixed-feishu',
    publicationId: 'isolated',
    entries: [{ id: 'persistence', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        ['persistence', createMemoryPersistencePlugin('persistence', [], new FixtureSessionTable())]
      ])
    )
  });
  const tools = generation
    .internalContext()
    .get('tools') as import('@keeco/harness/runtime/tools').ToolRuntime;
  tools.register(
    defineNativeTargetToolDefinitions({
      target,
      capabilityId: capability,
      runFor: async () => (await store.getRun(runId))!
    })[0]!
  );
  const bridge = new AgentRunBridge(
    generation,
    ledger,
    { port: { listApprovals: async () => [] } as never, policy: async () => ({ kind: 'allow' }) },
    undefined,
    undefined,
    new ConnectorToolPreparation({
      store,
      invocation: () => lane,
      principalOf: runAuthority.principalOf,
      timeoutMs: 2000
    })
  );
  cleanup.push(() => bridge.dispose());
  const runtimeSessionId = newEntityId();
  const active = await bridge.start({
    executionBinding: binding,
    executionGeneration: (await store.getRun(runId))!.leaseGeneration,
    ownership: {
      runId,
      runtimeSessionId,
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      conversationId: newEntityId(),
      publicationId: 'isolated',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'not-used', model: 'not-used' },
    resume: false
  });
  return {
    target,
    ledger,
    runtimeSessionId,
    capability,
    originalSchema: connector.operations[0]!.inputSchema!,
    binding,
    store,
    runId,
    originalBinding,
    state,
    connectionId,
    schema: target.describeCapability(capability)!.inputSchema!,
    invoke: (arguments_: Record<string, unknown>, callId = 'feishu-fixed') =>
      tools.execute({
        callId: callId as never,
        name: capability,
        arguments: arguments_,
        agent: active.agent,
        signal: new AbortController().signal
      }),
    receipt: async (callId = 'feishu-fixed') =>
      (await ledger.loadCorrelations(runId)).find((entry) => entry.callId === `tool:${callId}`)
  };
}

it('feeds the actual strict Feishu reader only arguments advertised by the fixed native tool', async () => {
  const f = await fixture();
  // Exercise a valid advertised optional field when present: the old projection invites a
  // call that ToolRuntime accepts but the actual strict connector rejects before transport.
  const args = {
    documentId: 'doc_fixture',
    ...(Object.hasOwn(f.schema.properties as object, 'operation')
      ? { operation: 'read-document' }
      : {})
  };
  const result = await f.invoke(args);
  expect(result.isError, JSON.stringify(result)).toBe(false);
  expect(f.state.sends).toBe(1);
  expect(JSON.stringify(result)).toContain('actual-strict-reader');
  expect((await f.receipt())?.receipt).toMatchObject({ outcome: 'succeeded' });
  expect(await f.store.getRunConnection(f.runId, 'feishu-documents')).toEqual({
    kind: 'local',
    connectionId: f.connectionId
  });
  expect(JSON.stringify((await f.store.getRun(f.runId))!.binding)).toBe(f.originalBinding);
  expect(f.schema.properties).not.toHaveProperty('operation');
  for (const operation of ['read-document', 'different']) {
    const invalid = await f.invoke({ documentId: 'doc_fixture', operation }, operation);
    expect(invalid.isError).toBe(true);
    expect(await f.receipt(operation)).toMatchObject({
      intent: { notDispatched: true },
      receipt: { outcome: 'failed' }
    });
  }
  expect(f.state.sends).toBe(1);
});

it('never invents operation arguments for any capability and preserves declared multiplexed constraints', () => {
  const schema = {
    type: 'object',
    properties: { documentId: { type: 'string' } },
    additionalProperties: false
  };
  const sealed = {
    capability: 'connector.feishu-documents.read-document',
    operations: ['read-document']
  };
  const projected = modelFacingToolSchema(schema, sealed);
  expect(projected).toEqual(schema);
  expect(modelFacingToolSchema(projected, sealed)).toEqual(projected);
  for (const capability of [
    'plugin.read-document',
    'connector.feishu-documents',
    'connector.feishu-documents.read-document.extra',
    'connector..read-document',
    'connector.feishu-documents.other'
  ]) {
    expect(modelFacingToolSchema(schema, { ...sealed, capability })).toEqual(schema);
  }
  expect(
    modelFacingToolSchema(schema, { ...sealed, operations: ['read-document', 'write'] }).properties
  ).not.toHaveProperty('operation');
  const declared = {
    ...schema,
    properties: { operation: { type: 'string', enum: ['read-document', 'write'] } },
    required: ['operation']
  };
  const constrained = modelFacingToolSchema(declared, sealed);
  const validate = new Ajv({ strict: false }).compile(constrained);
  expect(validate({ operation: 'read-document' })).toBe(true);
  expect(validate({ operation: 'write' })).toBe(false);
  expect(declared.properties.operation.enum).toEqual(['read-document', 'write']);
});

it('refuses the old projected schema digest without rewriting a prepared dispatch or original Run binding', async () => {
  const f = await fixture();
  const run = (await f.store.getRun(f.runId))!;
  const ownership = (await f.ledger.resolveRunForSession(f.runtimeSessionId))!;
  // Explicit historical bytes: the old projection advertised an invented selector.
  // A live projection must never be used to manufacture an old dispatch fixture.
  const oldSchema = {
    ...f.originalSchema,
    additionalProperties: false,
    properties: {
      ...(f.originalSchema.properties as Record<string, unknown>),
      operation: { type: 'string', enum: ['read-document'] }
    }
  };
  const schemaDigest =
    'sha256:' + createHash('sha256').update(JSON.stringify(oldSchema)).digest('hex');
  const callId = 'tool:already-prepared',
    attemptId = newEntityId(),
    args = { documentId: 'doc_fixture' };
  await f.ledger.beginDispatch({
    ownership,
    callId,
    attemptId,
    providerOrTool: f.capability,
    kind: 'tool',
    intent: {
      executionPin: { capability: f.capability },
      arguments: args,
      sideEffect: 'none',
      schemaDigest
    }
  });
  const before = await f.ledger.loadCorrelations(f.runId);
  await expect(
    f.target.invokeTool(f.capability, args, run, undefined, {
      callId: 'already-prepared',
      native: {
        kind: 'native-tool',
        runId: f.runId,
        runtimeSessionId: f.runtimeSessionId,
        writerFence: ownership.writerFence,
        generation: run.leaseGeneration,
        bindingDigest: f.binding.closureDigest,
        callId,
        attemptId
      }
    })
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(f.state.sends).toBe(0);
  expect(await f.ledger.loadCorrelations(f.runId)).toEqual(before);
  expect(JSON.stringify((await f.store.getRun(f.runId))!.binding)).toBe(f.originalBinding);
});
