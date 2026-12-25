import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteLocalOwnerStore, openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  SqliteRunStore,
  buildExecutionBinding,
  executionValueDigest,
  type ExecutionPrincipal,
  type DispatchClaim
} from '@keeco/agent-runtime';
import { createConnectorRunAuthority } from '@keeco/execution-plane';
import {
  pluginPermissionConnectorId,
  type PluginComponentBinding,
  type AuthorizationRequest,
  type OperationManifest
} from '@keeco/contracts';

// Actual isolated persistent run/call/attempt ledger. No model or external service calls.
let root: string;
let db: SqliteDatabase;
let store: SqliteRunStore;
let claim: DispatchClaim;
let proofActive: boolean;
let connectionId: string;
const accountId = newEntityId();
const sessionId = newEntityId();
const principal: ExecutionPrincipal = {
  tenantId: newEntityId(),
  workspaceId: 'default',
  subject: { kind: 'user', id: newEntityId() },
  source: 'http-session',
  delegatedBy: null,
  accountAuthentication: { kind: 'account-session', accountId, sessionId }
};
const operation: OperationManifest = {
  id: 'read',
  version: '1.0.0',
  title: 'Read',
  effect: 'none',
  requiredScopes: [],
  dataClasses: [],
  resourceType: 'fixture.resource',
  inputSchema: {},
  timeoutMs: 1000
};
const capability = 'connector.fixture.read';
const make = () =>
  createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async () => proofActive,
    operationOf: (connectorId, operationId) =>
      connectorId === 'fixture' && operationId === 'read' ? operation : null
  });

beforeEach(async () => {
  proofActive = true;
  root = await mkdtemp(join(tmpdir(), 'keeco-run-authority-'));
  db = await SqliteDatabase.open(join(root, 'authority.sqlite'));
  store = await SqliteRunStore.open(db);
  await seedRun(principal);
});

async function seedRun(principal: ExecutionPrincipal, plugin?: PluginComponentBinding) {
  const capabilityId = plugin ? 'plugin.native-' + plugin.installationId : capability;

  const now = new Date();
  const runId = newEntityId();
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [
      {
        capability: capabilityId,
        capabilityVersion: '1.0.0',
        plugin: plugin
          ? {
              installationId: plugin.installationId,
              installationControlVersion: plugin.controlVersion,
              packageKey: plugin.packageKey,
              packageVersion: '1.0.0',
              packageDigest: plugin.packageDigest
            }
          : null,
        operations: ['read'],
        ...(!plugin
          ? {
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
          : {})
      }
    ],
    skills: [],
    budget,
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: [capabilityId],
    budget,
    binding,
    principal,
    history: null,
    now
  });
  await store.advanceDriver(runId, 0, { status: 'running' }, now);
  const call = await store.createCall({
    runId,
    callId: newEntityId(),
    kind: 'tool',
    capabilityId,
    capabilityVersion: '1.0.0',
    input: plugin ? { operation: 'read', arguments: { document: 'A' } } : {},
    idempotencyKey: newEntityId(),
    sideEffect: 'none',
    deadlineAt: new Date(now.getTime() + 30_000),
    now
  });
  if (call.outcome !== 'created') throw new Error('call fixture failed');
  const dispatched = await store.claimDispatch({ workerId: 'fixture', leaseTtlMs: 30_000, now });
  if (!dispatched) throw new Error('claim fixture failed');
  claim = dispatched;
  connectionId = newEntityId();
  if (plugin) return;
  await store.bindRunConnection({
    runId: claim.run.id,
    callId: claim.call.id,
    attemptId: claim.attempt.id,
    generation: claim.run.leaseGeneration,
    bindingDigest: claim.run.binding!.closureDigest,
    connectorId: 'fixture',
    selection: { kind: 'local', connectionId }
  });
}
afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

async function request(authority = make()): Promise<AuthorizationRequest> {
  const subject = await authority.principalOf(claim.run.id);
  if (!subject) throw new Error('principal fixture unavailable');
  return {
    principal: subject,
    action: 'connector.invoke',
    resource: {
      type: 'fixture.resource',
      id: connectionId,
      scope: { tenantId: principal.tenantId, userId: principal.subject.id }
    },
    context: {
      capabilityId: capability,
      operation: 'read',
      operationVersion: '1.0.0',
      callId: claim.call.id,
      attemptId: claim.attempt.id,
      generation: claim.run.leaseGeneration
    }
  };
}

it('restores the sealed identity and grants only its live dispatched capability after reopening SQLite', async () => {
  await db.close();
  db = await SqliteDatabase.open(join(root, 'authority.sqlite'));
  store = await SqliteRunStore.open(db);
  const input = await request();
  expect(input.principal).toMatchObject({
    kind: 'agent-run',
    runId: claim.run.id,
    delegationId: claim.run.binding!.bindingId,
    initiator: { kind: 'account', accountId, proof: { kind: 'session', sessionId: sessionId } }
  });
  expect(await make().evaluator.evaluate(input)).toMatchObject({
    effect: 'allow',
    obligations: [{ kind: 'audit' }]
  });
  expect(await store.getAttempt(claim.attempt.id)).toMatchObject({
    callId: claim.call.id,
    status: 'in-flight'
  });
});

it.each([
  'connection',
  'capability',
  'version',
  'call',
  'attempt',
  'generation',
  'scope',
  'initiator',
  'delegation',
  'action'
] as const)(
  'refuses a forged %s instead of using the account authority directly',
  async (field) => {
    const input = { ...structuredClone(await request()) };
    if (field === 'connection') input.resource = { ...input.resource, id: newEntityId() };
    if (field === 'capability')
      input.context = { ...input.context, capabilityId: 'connector.other.read' };
    if (field === 'version') input.context = { ...input.context, operationVersion: '2.0.0' };
    if (field === 'call') input.context = { ...input.context, callId: newEntityId() };
    if (field === 'attempt') input.context = { ...input.context, attemptId: newEntityId() };
    if (field === 'generation')
      input.context = { ...input.context, generation: claim.run.leaseGeneration + 1 };
    if (field === 'scope')
      input.resource = {
        ...input.resource,
        scope: { ...input.resource.scope, userId: newEntityId() }
      };
    if (field === 'action') input.action = 'connection.delete';
    if (input.principal.kind === 'agent-run') {
      if (field === 'initiator')
        input.principal = {
          ...input.principal,
          initiator: {
            kind: 'account',
            accountId: newEntityId(),
            scope: input.resource.scope,
            proof: { kind: 'session', sessionId: newEntityId() }
          }
        };
      if (field === 'delegation')
        input.principal = { ...input.principal, delegationId: newEntityId() };
    }
    expect(await make().evaluator.evaluate(input)).toMatchObject({ effect: 'deny' });
  }
);

it('refuses revoked identity proof, cancelled runs and expired attempt leases', async () => {
  const input = await request();
  proofActive = false;
  expect(await make().principalOf(claim.run.id)).toBeNull();
  expect(await make().evaluator.evaluate(input)).toMatchObject({ effect: 'deny' });
  proofActive = true;
  await db.query(
    "UPDATE agent_attempts SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
    [claim.attempt.id]
  );
  expect(await make().evaluator.evaluate(input)).toMatchObject({ effect: 'deny' });
  await store.cancelRun(claim.run.id, new Date());
  expect(await make().principalOf(claim.run.id)).toBeNull();
});

it('does not restore a run cancelled while its identity proof was being checked', async () => {
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    operationOf: () => operation,
    proofActive: async () => {
      await store.cancelRun(claim.run.id, new Date());
      return true;
    }
  });
  expect(await authority.principalOf(claim.run.id)).toBeNull();
});

it('returns unavailable when the live proof authority cannot be reached', async () => {
  const input = await request();
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    operationOf: () => operation,
    proofActive: async () => {
      throw new Error('identity storage offline');
    }
  });
  expect(await authority.evaluator.evaluate(input)).toMatchObject({
    effect: 'unavailable',
    reason: 'authority_offline'
  });
});

it('refuses cancellation after reading a dispatched call but before deciding its delegation', async () => {
  const input = await request();
  const getAttempt = store.getAttempt.bind(store);
  vi.spyOn(store, 'getAttempt').mockImplementation(async (id) => {
    const attempt = await getAttempt(id);
    await store.cancelRun(claim.run.id, new Date());
    return attempt;
  });
  const authority = make();
  expect(await authority.evaluator.evaluate(input)).toMatchObject({ effect: 'deny' });
});

it.each(['missing-proof', 'device-proof'] as const)(
  'restores only supported persistent identity facts: %s',
  async (kind) => {
    const run = (await store.getRun(claim.run.id))!;
    const { accountAuthentication: _proof, ...withoutProof } = principal;
    const deviceId = newEntityId();
    const changed: ExecutionPrincipal =
      kind === 'missing-proof'
        ? withoutProof
        : {
            ...withoutProof,
            source: 'http-device',
            accountAuthentication: { kind: 'device-resource', accountId, deviceId, generation: 4 }
          };
    const binding = buildExecutionBinding({ ...run.binding!, principal: changed });
    await db.query('UPDATE agent_runs SET binding=?, input=? WHERE id=?', [
      JSON.stringify(binding),
      JSON.stringify({ ...run.input, principal: changed }),
      run.id
    ]);
    const subject = await make().principalOf(run.id);
    if (kind === 'missing-proof') expect(subject).toBeNull();
    else
      expect(subject).toMatchObject({
        kind: 'agent-run',
        initiator: {
          kind: 'device',
          deviceId,
          onBehalfOf: { kind: 'account', accountId },
          proof: { kind: 'device', keyId: `${deviceId}:4`, verifiedBy: 'device-registry' }
        }
      });
  }
);

it('binds both hosts to a Cordis-owned delegation evaluator and retracts the bridge on disposal', async () => {
  const { Context } = await import('@keeco/cordis');
  const { AuthorizationPortService } = await import('@keeco/identity');
  const { createConnectorRunAuthorityPlugin } = await import('@keeco/execution-plane');
  const {
    ConnectorRegistry,
    EgressService,
    openSqliteConnectionCoreStore,
    createConnectionsPlugin
  } = await import('@keeco/connections');
  const { InMemoryCredentialStore } = await import('@keeco/credentials');
  const ctx = new Context();
  const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  const core = await openSqliteConnectionCoreStore(db);
  const registry = new ConnectorRegistry();
  registry.provider({
    id: 'fixture',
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
    provider: 'fixture',
    version: '1.0.0',
    operations: [operation],
    invoke: async () => ({})
  });
  try {
    await ctx.plugin(
      createConnectionsPlugin({
        store: new InMemoryCredentialStore(),
        resolveAccountId: async () => accountId,
        registry,
        coreStore: core,
        egress: new EgressService(new Context()),
        authorization: port,
        evaluatorPort: null,
        hostFacts: {
          profile: 'worker',
          platform: 'linux',
          arch: 'arm64',
          publicIngress: false,
          loopbackCallback: false,
          keystore: 'server-kms',
          clis: {}
        }
      })
    );
    port.evaluator(operation.resourceType, {
      authority: 'account',
      evaluate: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'fixture-owner',
        expiresAt: null,
        obligations: []
      })
    });
    const bridge = createConnectorRunAuthorityPlugin({
      store,
      hostAuthority: 'account',
      proofActive: async () => true
    });
    expect(await bridge.principalOf(claim.run.id)).toBeNull();
    const fiber = await ctx.plugin(bridge.plugin);
    expect(await bridge.principalOf(claim.run.id)).toMatchObject({
      kind: 'agent-run',
      runId: claim.run.id
    });
    expect(bridge.invocationOf()).not.toBeNull();
    const input = await request();
    expect(await port.authorize(input)).toMatchObject({ effect: 'allow' });
    await fiber.dispose();
    expect(await bridge.principalOf(claim.run.id)).toBeNull();
    expect(bridge.invocationOf()).toBeNull();
    expect(await port.authorize(input)).toMatchObject({
      effect: 'unavailable',
      reason: 'no_evaluator'
    });
  } finally {
    await ctx.fiber.dispose();
  }
});

it('refuses a settled attempt even if the run remains running during the final proof check', async () => {
  const input = await request();
  let checks = 0;
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    operationOf: () => operation,
    proofActive: async () => {
      if (++checks === 2)
        await db.query("UPDATE agent_attempts SET status='succeeded' WHERE id=?", [
          claim.attempt.id
        ]);
      return true;
    }
  });
  expect(await authority.evaluator.evaluate(input)).toMatchObject({ effect: 'deny' });
});

it('refuses a run cancelled while the initiator resource evaluator was waiting', async () => {
  const { Context } = await import('@keeco/cordis');
  const { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } = await import('@keeco/identity');
  const input = await request();
  const port = new AuthorizationPortService(new Context(), { hostAuthority: 'account' });
  port.evaluator(DELEGATION_RESOURCE_TYPE, make().evaluator);
  port.evaluator(operation.resourceType, {
    authority: 'account',
    evaluate: async () => {
      await store.cancelRun(claim.run.id, new Date());
      return {
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'owner',
        expiresAt: null,
        obligations: []
      };
    }
  });
  expect(await port.authorize(input)).toMatchObject({ effect: 'deny' });
});

async function localOwnerAuthority() {
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const owners = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 60000,
    deviceName: 'isolated-run-owner',
    sealer: {
      activeKeyId: async () => 'isolated',
      seal: async (text, aad) => box.encrypt(text, Buffer.from(aad ?? [])),
      unseal: async (text, aad) => box.decrypt(text, Buffer.from(aad ?? []))
    }
  });
  const owner = await owners.ensure();
  const source = await openSqliteAuthorityCeilingSource(db);
  const outcome = await source.ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: 'default'
  });
  if (!outcome.ok) throw new Error('owner ceiling unavailable');
  if (!outcome.facts.localOwnerAuthentication) throw new Error('Missing owner proof');
  expect(outcome.facts.localOwnerAuthentication).toMatchObject({
    ownerId: owner.ownerId,
    deviceId: owner.deviceId
  });
  const accepted: ExecutionPrincipal = {
    tenantId: owner.tenantId,
    workspaceId: 'default',
    subject: { kind: 'user', id: owner.userId },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: outcome.facts.localOwnerAuthentication
  };
  await seedRun(accepted);
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'device',
    operationOf: () => operation,
    proofActive: async (principal) => {
      const current = await owners.current().catch(() => null);
      return (
        !!current &&
        current.ownerId === principal.localOwnerAuthentication?.ownerId &&
        current.deviceId === principal.localOwnerAuthentication.deviceId &&
        current.userId === principal.subject.id &&
        current.tenantId === principal.tenantId
      );
    }
  });
  return { owner, accepted, authority };
}

it('restores the actual host owner proof from a sealed local run and refuses after owner deactivation', async () => {
  const { owner, authority } = await localOwnerAuthority();
  const input = await request(authority);
  const localInput = {
    ...input,
    resource: { ...input.resource, scope: { tenantId: owner.tenantId, userId: owner.userId } }
  };
  expect(input.principal).toMatchObject({
    kind: 'agent-run',
    initiator: {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      proof: { kind: 'loopback', channel: 'trusted-host' }
    }
  });
  expect(await authority.evaluator.evaluate(localInput)).toMatchObject({ effect: 'allow' });
  await db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [owner.userId]);
  expect(await authority.principalOf(claim.run.id)).toBeNull();
  expect(await authority.evaluator.evaluate(localInput)).toMatchObject({ effect: 'deny' });
});

it('does not reinterpret a cloud account proof as device owner authority', async () => {
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'device',
    proofActive: async () => true,
    operationOf: () => operation
  });
  expect(await authority.principalOf(claim.run.id)).toBeNull();
});

it('does not infer a historical owner proof from trusted-local provenance or an owner user ID', async () => {
  const { accepted, authority } = await localOwnerAuthority();
  const { localOwnerAuthentication: _proof, ...legacy } = accepted;
  await seedRun(legacy);
  expect(await authority.principalOf(claim.run.id)).toBeNull();
});

it('authorizes a resource request against the original native tool call, sealed arguments and live attempt', async () => {
  const binding = {
    componentId: 'host',
    controlVersion: 1,
    installationId: newEntityId(),
    packageId: newEntityId(),
    resourceId: newEntityId(),
    packageKey: 'archive',
    packageDigest: 'sha256:' + 'a'.repeat(64)
  };
  await seedRun(principal, binding);
  const id = pluginPermissionConnectorId(binding.installationId, binding.packageDigest, 'read', 0);
  const authority = createConnectorRunAuthority({
    store,
    hostAuthority: 'account',
    proofActive: async () => proofActive,
    operationOf: (c, op) =>
      c === id && op === 'use' ? { ...operation, id: 'use', resourceType: id } : null
  });
  const original = await request(authority);
  const req = {
    ...original,
    resource: { ...original.resource, type: id },
    context: {
      ...original.context,
      pluginComponent: binding,
      operation: 'use',
      capabilityId: 'connector.' + id + '.use',
      bundlePermission: {
        operation: 'read',
        argumentsDigest: executionValueDigest({ document: 'A' }),
        index: 0
      }
    }
  };
  expect((await authority.evaluator.evaluate(req)).effect).toBe('deny');
  const input = {
    runId: claim.run.id,
    callId: claim.call.id,
    attemptId: claim.attempt.id,
    generation: claim.run.leaseGeneration,
    bindingDigest: claim.run.binding!.closureDigest,
    connectorId: id,
    selection: { kind: 'local' as const, connectionId },
    account: {
      scope: { providerId: 'archive', connectorIds: [id], installationId: binding.installationId },
      subject: 'verified'
    },
    bundlePermission: req.context.bundlePermission
  };
  expect(
    await store.bindRunConnection({
      ...input,
      bundlePermission: { ...input.bundlePermission, index: 1 }
    })
  ).toBeNull();
  expect(await store.bindRunConnection(input)).toEqual(input.selection);
  expect((await authority.evaluator.evaluate(req)).effect).toBe('allow');
  expect(
    (
      await authority.evaluator.evaluate({
        ...req,
        resource: { ...req.resource, id: newEntityId() }
      })
    ).effect
  ).toBe('deny');
  expect(
    (
      await authority.evaluator.evaluate({
        ...req,
        context: {
          ...req.context,
          bundlePermission: {
            ...req.context.bundlePermission!,
            argumentsDigest: executionValueDigest({ document: 'B' })
          }
        }
      })
    ).effect
  ).toBe('deny');
  proofActive = false;
  expect((await authority.evaluator.evaluate(req)).effect).toBe('deny');
});
