import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serialize } from 'node:v8';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { authorizationSnapshotDigest } from '@keeco/identity';
import type { Principal } from '@keeco/contracts';
import {
  AgentAuthoringService,
  InMemoryAgentPlatformStore,
  agentCreationBasis,
  validateAgentCreationEvidence,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { registerAgentPlatformRoutes } from '../apps/api/src/agent-platform.js';

function creator() {
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Principal = {
    kind: 'account',
    accountId: newEntityId(),
    scope,
    proof: { kind: 'session', sessionId: newEntityId() }
  };
  return { scope, principal };
}

it('refuses a trusted creation principal that does not match the command scope before creating anything', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  const create = service.createAgent.bind(service);
  await expect(
    create({ tenantId: newEntityId(), actor: scope.userId, name: 'Spoofed creator' }, principal)
  ).rejects.toThrow();
  expect(await store.listAgents(scope.tenantId)).toEqual([]);
});

it('persists the authoritative account creator separately from author labels and legacy user ids', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  const create = service.createAgent.bind(service);
  const { agent } = await create(
    { tenantId: scope.tenantId, actor: scope.userId, name: 'Created locally' },
    principal
  );
  expect(await store.getCreationEvidence(scope.tenantId, agent.id)).toMatchObject({
    agentId: agent.id,
    scope,
    creator: { kind: 'account', id: principal.accountId },
    authority: 'account'
  });
});

it('preserves a legacy account reference resolved by the identity authority without inventing a replacement id', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const accountId = 'acct:existing-authority-account';
  const { agent } = await new AgentAuthoringService(store).createAgent(
    { tenantId: scope.tenantId, actor: scope.userId, name: 'Existing account' },
    { ...principal, accountId }
  );
  expect((await store.getCreationEvidence(scope.tenantId, agent.id))?.creator).toEqual({
    kind: 'account',
    id: accountId
  });
});

it('keeps legacy creation incomplete even after a proven retry and rejects another account replay', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  const command = {
    tenantId: scope.tenantId,
    actor: scope.userId,
    name: 'Legacy',
    idempotencyKey: 'legacy-create'
  };
  const legacy = await service.createAgent(command);
  expect(await store.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
  expect((await service.createAgent(command, principal)).replayed).toBe(true);
  expect(await store.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
  // Display-name uniqueness: the native-path agent is a second creation in
  // the tenant, so it carries its own name.
  const nativeCommand = { ...command, name: 'Native', idempotencyKey: 'native-create' };
  const native = await service.createAgent(nativeCommand, principal);
  const before = await store.getCreationEvidence(scope.tenantId, native.agent.id);
  expect((await service.createAgent(nativeCommand, principal)).replayed).toBe(true);
  await expect(
    service.createAgent(nativeCommand, { ...principal, accountId: newEntityId() })
  ).rejects.toMatchObject({ code: 'agent_creation_identity_invalid' });
  expect(await store.getCreationEvidence(scope.tenantId, native.agent.id)).toEqual(before);
});

it('concurrent retries commit one agent and one creation root', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  const command = {
    tenantId: scope.tenantId,
    actor: scope.userId,
    name: 'Concurrent',
    idempotencyKey: 'concurrent-create'
  };
  const results = await Promise.all([
    service.createAgent(command, principal),
    service.createAgent(command, principal)
  ]);
  expect(new Set(results.map((result) => result.agent.id)).size).toBe(1);
  expect(results.filter((result) => result.replayed)).toHaveLength(1);
  expect(await store.listAgents(scope.tenantId)).toHaveLength(1);
  expect(store.snapshot().creationEvidence?.size).toBe(1);
});

it('keeps creation evidence immutable across edits and rejects unknown fields or corrupted content', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  const { agent } = await service.createAgent(
    { tenantId: scope.tenantId, actor: scope.userId, name: 'Original' },
    principal
  );
  const evidence = (await store.getCreationEvidence(scope.tenantId, agent.id))!;
  const draft = await service.getDraft(scope.tenantId, agent.id);
  await service.updateDraft({
    tenantId: scope.tenantId,
    agentId: agent.id,
    actor: scope.userId,
    expectedVersion: draft.version,
    spec: { ...draft.spec, metadata: { ...draft.spec.metadata, name: 'Renamed' } }
  });
  expect(await store.getCreationEvidence(scope.tenantId, agent.id)).toEqual(evidence);
  expect(agentCreationBasis(evidence)).toMatchObject({
    id: evidence.id,
    domain: 'agent',
    revision: '1',
    contentDigest: evidence.contentDigest
  });
  expect(() =>
    validateAgentCreationEvidence({ ...evidence, author: 'forged', token: 'secret-sentinel' })
  ).toThrow();
  expect(() =>
    validateAgentCreationEvidence({
      ...evidence,
      creator: { ...evidence.creator, id: newEntityId() }
    })
  ).toThrow();
  evidence.creator.id = newEntityId();
  expect((await store.getCreationEvidence(scope.tenantId, agent.id))?.creator.id).toBe(
    principal.accountId
  );
});

it('ignores body identity claims and refuses a missing host identity through the actual route', async () => {
  const { scope, principal } = creator();
  const store = new InMemoryAgentPlatformStore();
  const app = Fastify();
  let current: Principal | null = principal;
  registerAgentPlatformRoutes(app, {
    service: new AgentAuthoringService(store),
    resolveActor: () => scope,
    creationPrincipalOf: () => current
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: {
        name: 'Body claim',
        actor: 'forged',
        creationPrincipal: { ...principal, accountId: newEntityId() },
        source: { verified: true },
        license: 'public'
      }
    });
    expect(response.statusCode).toBe(201);
    const [agent] = await store.listAgents(scope.tenantId);
    expect((await store.getCreationEvidence(scope.tenantId, agent!.id))?.creator.id).toBe(
      principal.accountId
    );
    current = null;
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: { name: 'Missing identity', creationPrincipal: principal }
    });
    expect(refused.statusCode).toBe(503);
    expect(await store.listAgents(scope.tenantId)).toHaveLength(1);
  } finally {
    await app.close();
  }
});

it('SQLite persists local-owner creation, isolates tenants, and rolls back the whole create on a failed commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-creation-'));
  const path = join(root, 'agents.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    let store = await openSqliteAgentPlatformStore(db);
    const scope = { tenantId: newEntityId(), userId: newEntityId() };
    const principal: Principal = {
      kind: 'local-owner',
      ownerId: scope.userId,
      deviceId: newEntityId(),
      scope,
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    };
    const command = { tenantId: scope.tenantId, actor: scope.userId, name: 'Local root' };
    const { agent } = await new AgentAuthoringService(store).createAgent(command, principal);
    const evidence = await store.getCreationEvidence(scope.tenantId, agent.id);
    expect(evidence).toMatchObject({
      creator: { kind: 'local-owner', id: principal.ownerId },
      authority: 'device',
      deviceId: principal.deviceId
    });
    await db.query(
      "CREATE TRIGGER deny_creation BEFORE INSERT ON agent_creation_evidence BEGIN SELECT RAISE(ABORT,'injected commit failure'); END"
    );
    await expect(
      new AgentAuthoringService(store).createAgent({ ...command, name: 'Failed root' }, principal)
    ).rejects.toThrow();
    expect(await store.listAgents(scope.tenantId)).toHaveLength(1);
    await db.query('DROP TRIGGER deny_creation');
    await db.close();
    db = await SqliteDatabase.open(path);
    store = await openSqliteAgentPlatformStore(db);
    expect(await store.getCreationEvidence(scope.tenantId, agent.id)).toEqual(evidence);
    expect(await store.getCreationEvidence(newEntityId(), agent.id)).toBeNull();
    expect(await store.listAgents(scope.tenantId)).toHaveLength(1);
    const unsupported: Principal = {
      kind: 'service',
      serviceAccountId: newEntityId(),
      scope,
      proof: { kind: 'service', credentialId: newEntityId() }
    };
    await expect(
      new AgentAuthoringService(store).createAgent(command, unsupported)
    ).rejects.toMatchObject({ code: 'agent_creation_identity_invalid' });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects an evidence-to-agent mismatch before any memory store mutation', async () => {
  const { scope, principal } = creator();
  const origin = new InMemoryAgentPlatformStore();
  const { agent } = await new AgentAuthoringService(origin).createAgent(
    { tenantId: scope.tenantId, actor: scope.userId, name: 'Prepared' },
    principal
  );
  const root = (await origin.getCreationEvidence(scope.tenantId, agent.id))!;
  const { contentDigest: _digest, ...snapshot } = root;
  const altered = { ...snapshot, agentId: newEntityId() };
  const target = new InMemoryAgentPlatformStore();
  const draft = (await origin.getDraft(scope.tenantId, agent.id))!;
  const editor = (await origin.getEditorDocument(scope.tenantId, agent.id))!;
  await expect(
    Promise.resolve().then(() =>
      target.createAgent(agent, draft, editor, {
        ...altered,
        contentDigest: authorizationSnapshotDigest(altered)
      })
    )
  ).rejects.toThrow();
  expect(await target.getAgent(scope.tenantId, agent.id)).toBeNull();
  expect(await target.getCreationEvidence(scope.tenantId, agent.id)).toBeNull();
});

it('upgrades a pre-evidence SQLite checkpoint without inventing roots or losing prior agents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-creation-upgrade-'));
  const db = await SqliteDatabase.open(join(root, 'agents.sqlite'));
  try {
    const { scope, principal } = creator();
    const legacyStore = new InMemoryAgentPlatformStore();
    const legacy = await new AgentAuthoringService(legacyStore).createAgent({
      tenantId: scope.tenantId,
      actor: scope.userId,
      name: 'Prior agent'
    });
    const maps = legacyStore.snapshot();
    delete maps.creationEvidence;
    maps.drafts = new Map(
      [...maps.drafts!].map(([key, value]) => {
        const { sourceEvidence: _ignoredSource, ...draft } = value as Record<string, unknown>;
        return [key, draft];
      })
    );
    await openSqliteAgentPlatformStore(db);
    await db.query('INSERT INTO agent_platform_state VALUES(1,1,?)', [
      serialize({ schema: 3, maps })
    ]);
    const store = await openSqliteAgentPlatformStore(db);
    expect(await store.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
    expect((await store.getDraft(scope.tenantId, legacy.agent.id))?.sourceEvidence).toBeUndefined();
    const current = await new AgentAuthoringService(store).createAgent(
      { tenantId: scope.tenantId, actor: scope.userId, name: 'Current agent' },
      principal
    );
    expect(await store.getAgent(scope.tenantId, legacy.agent.id)).toMatchObject({
      id: legacy.agent.id,
      name: legacy.agent.name
    });
    expect(await store.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
    expect(
      Number((await db.query('SELECT count(*) AS n FROM agent_creation_evidence')).rows[0]!.n)
    ).toBe(1);
    const reopened = await openSqliteAgentPlatformStore(db);
    expect((await reopened.getCreationEvidence(scope.tenantId, current.agent.id))?.creator.id).toBe(
      principal.accountId
    );
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
