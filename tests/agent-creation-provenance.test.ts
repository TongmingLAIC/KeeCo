import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore, executionValueDigest } from '@keeco/agent-runtime';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform';
import {
  AgentAuthoringService,
  validateAgentCreationEvidence,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { agentAuthoringTools } from '@keeco/plugins/agents';
import {
  createAgentCreationProvenanceReader,
  createConnectorRunAuthority
} from '@keeco/execution-plane';
import { openSqliteLocalOwnerStore, openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { seedAgentCreationDispatch } from './helpers/agent-creation-provenance.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Creation fixture cleanup failed');
});
async function fixture(legacy = false, displayName?: string, runtimeCallIds = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creation-provenance-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.sqlite');
  const db = await SqliteDatabase.open(path);
  cleanups.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await db.query(
    'CREATE TABLE session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const f = await seedAgentCreationDispatch(store, new SqliteRunLedgerPort(db), {
    legacy,
    runtimeCallIds,
    ...(displayName === undefined ? {} : { displayName })
  });
  const agents = await openSqliteAgentPlatformStore(db);
  const service = new AgentAuthoringService(agents);
  const create = agentAuthoringTools({
    agents: service,
    actor: async () => ({ tenantId: f.principal.tenantId, actor: f.principal.subject.id }),
    creation: f.creation
  }).find((entry) => entry.id === 'agent-authoring.create')!;
  return { ...f, db, path, agents, service, create };
}

it('retains actual native runtime correlations without requiring entity UUIDs', async () => {
  const f = await fixture(false, undefined, true);
  await f.create.run(f.args, f.run, undefined, f.dispatch);
  const [agent] = await f.agents.listAgents(f.principal.tenantId);
  expect(await f.agents.getCreationEvidence(f.principal.tenantId, agent!.id)).toMatchObject({
    execution: {
      kind: 'native-tool',
      callId: f.native!.reference.callId,
      attemptId: f.native!.reference.attemptId
    }
  });
  expect(f.dispatch.callId).not.toBe(f.native!.reference.callId);
  expect(f.native!.reference.attemptId).toMatch(/^tool:/);
});

it.each([false, true])(
  'creates an immutable execution root from real dispatches (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy);
    await f.create.run(f.args, f.run, undefined, f.dispatch);
    const [agent] = await f.agents.listAgents(f.principal.tenantId);
    expect(agent).toBeDefined();
    const evidence = await f.agents.getCreationEvidence(f.principal.tenantId, agent!.id);
    expect(evidence).toMatchObject({
      schemaVersion: 2,
      creator: { kind: 'account', id: f.principal.accountAuthentication!.accountId },
      execution: {
        kind: legacy ? 'ledger-tool' : 'native-tool',
        runId: f.runId,
        delegationId: f.binding.bindingId,
        callId: f.dispatch.callId,
        bindingDigest: f.binding.closureDigest,
        argumentsDigest: executionValueDigest(f.args)
      }
    });
    expect(validateAgentCreationEvidence(evidence)).toEqual(evidence);
    const text = JSON.stringify(evidence);
    expect(text).not.toContain('sessionId');
    expect(text).not.toContain('writerFence');
    expect(text).not.toContain(f.args.displayName);
    expect(await f.create.run(f.args, f.run, undefined, f.dispatch)).toMatchObject({
      replayed: true
    });
    expect(await f.agents.listAgents(f.principal.tenantId)).toHaveLength(1);
    expect(await f.agents.getCreationEvidence(f.principal.tenantId, agent!.id)).toEqual(evidence);
    await f.db.close();
    const reopened = await SqliteDatabase.open(f.path);
    cleanups.push(() => reopened.close());
    expect(
      await (
        await openSqliteAgentPlatformStore(reopened)
      ).getCreationEvidence(f.principal.tenantId, agent!.id)
    ).toEqual(evidence);
  }
);

it.each([false, true])(
  'binds normalized arguments to their original ledger digest (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy, '  Trimmed name  ');
    await f.create.run({ displayName: 'Trimmed name' }, f.run, undefined, f.dispatch);
    const [agent] = await f.agents.listAgents(f.principal.tenantId);
    expect(agent!.name).toBe('Trimmed name');
    expect(await f.agents.getCreationEvidence(f.principal.tenantId, agent!.id)).toMatchObject({
      execution: { argumentsDigest: executionValueDigest(f.args) }
    });
  }
);

it.each([false, true])(
  'refuses forged arguments, call identity and scope without creating a root (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy);
    for (const input of [
      { run: f.run, arguments: { displayName: 'Forged' }, dispatch: f.dispatch },
      { run: f.run, arguments: f.args, dispatch: { ...f.dispatch, callId: newEntityId() } },
      { run: { ...f.run, tenantId: newEntityId() }, arguments: f.args, dispatch: f.dispatch }
    ])
      await expect(f.creation(input)).rejects.toThrow('agent_creation_execution_unverifiable');
    await expect(
      f.create.run({ ...f.args, actor: newEntityId() }, f.run, undefined, f.dispatch)
    ).rejects.toThrow();
    expect(await f.agents.listAgents(f.principal.tenantId)).toEqual([]);
  }
);

it.each(['writerFence', 'runtimeSessionId', 'attemptId', 'bindingDigest'] as const)(
  'refuses forged native %s even when a legacy attempt is supplied',
  async (field) => {
    const f = await fixture();
    const native = { ...f.native!.reference, [field]: newEntityId() };
    await expect(
      f.creation({
        run: f.run,
        arguments: f.args,
        dispatch: { callId: native.callId, native, attemptId: native.attemptId }
      })
    ).rejects.toThrow('agent_creation_execution_unverifiable');
  }
);

it.each([
  "UPDATE agent_call_correlations SET intent=json_set(intent,'$.schemaDigest',?) WHERE run_id=?",
  "UPDATE agent_call_correlations SET intent=json_set(intent,'$.sideEffect',?) WHERE run_id=?"
])('refuses a changed native execution contract (%s)', async (sql) => {
  const f = await fixture();
  await f.db.query(sql, [
    sql.includes('schemaDigest') ? 'sha256:' + 'b'.repeat(64) : 'none',
    f.runId
  ]);
  await expect(f.create.run(f.args, f.run, undefined, f.dispatch)).rejects.toThrow(
    'agent_creation_execution_unverifiable'
  );
  expect(await f.agents.listAgents(f.principal.tenantId)).toEqual([]);
});

it.each([false, true])(
  'rechecks dispatch after an asynchronous identity check (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy);
    let reads = 0;
    const creation = createAgentCreationProvenanceReader({
      store: f.store,
      principalOf: async (runId) => {
        const principal = await f.identity.principalOf(runId);
        if (++reads === 2) {
          if (f.native) await f.ledger.releaseWriter(f.native.ownership);
          else
            await f.db.query(
              "UPDATE agent_attempts SET lease_expires_at='2000-01-01T00:00:00Z' WHERE id=?",
              [f.dispatch.attemptId!]
            );
        }
        return principal;
      }
    });
    await expect(creation({ run: f.run, arguments: f.args, dispatch: f.dispatch })).rejects.toThrow(
      'agent_creation_execution_unverifiable'
    );
  }
);

it.each(['proof', 'cancel', 'writer'] as const)(
  'refuses a captured context after %s revocation',
  async (reason) => {
    const f = await fixture();
    const context = await f.creation({ run: f.run, arguments: f.args, dispatch: f.dispatch });
    if (reason === 'proof') f.revokeProof();
    if (reason === 'cancel') await f.store.cancelRun(f.runId, new Date());
    if (reason === 'writer') await f.ledger.releaseWriter(f.native!.ownership);
    await expect(
      f.service.createAgent(
        {
          tenantId: f.principal.tenantId,
          actor: f.principal.subject.id,
          name: f.args.displayName
        },
        context.principal,
        context.execution
      )
    ).rejects.toThrow('agent_creation_execution_unverifiable');
    expect(await f.agents.listAgents(f.principal.tenantId)).toEqual([]);
  }
);

it('refuses legacy argument drift while the second identity read is waiting', async () => {
  const f = await fixture(true);
  let reads = 0;
  const creation = createAgentCreationProvenanceReader({
    store: f.store,
    principalOf: async (runId) => {
      const principal = await f.identity.principalOf(runId);
      if (++reads === 2)
        await f.db.query('UPDATE agent_calls SET input=? WHERE id=?', [
          JSON.stringify({ displayName: 'Changed ledger arguments' }),
          f.dispatch.callId
        ]);
      return principal;
    }
  });
  await expect(creation({ run: f.run, arguments: f.args, dispatch: f.dispatch })).rejects.toThrow(
    'agent_creation_execution_unverifiable'
  );
});

it('rechecks the live execution immediately before persisting the creation', async () => {
  const f = await fixture();
  const context = await f.creation({ run: f.run, arguments: f.args, dispatch: f.dispatch });
  let checks = 0;
  await expect(
    f.service.createAgent(
      {
        tenantId: f.principal.tenantId,
        actor: f.principal.subject.id,
        name: f.args.displayName
      },
      context.principal,
      {
        evidence: context.execution.evidence,
        assertCurrent: async () => {
          if (++checks === 2) await f.store.cancelRun(f.runId, new Date());
          await context.execution.assertCurrent();
        }
      }
    )
  ).rejects.toThrow('agent_creation_execution_unverifiable');
  expect(checks).toBe(2);
  expect(await f.agents.listAgents(f.principal.tenantId)).toEqual([]);
});

it('captures mutable tool arguments before awaiting the actor', async () => {
  const f = await fixture();
  const input = { ...f.args };
  const create = agentAuthoringTools({
    agents: f.service,
    creation: f.creation,
    actor: async () => {
      input.displayName = 'Changed while waiting';
      return { tenantId: f.principal.tenantId, actor: f.principal.subject.id };
    }
  }).find((entry) => entry.id === 'agent-authoring.create')!;
  await create.run(input, f.run, undefined, f.dispatch);
  expect((await f.agents.listAgents(f.principal.tenantId))[0]?.name).toBe(f.args.displayName);
});

it('uses the actual local owner authority without introducing an account', async () => {
  const base = await fixture();
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const owners = await openSqliteLocalOwnerStore(base.db, {
    sessionTtlMs: 60_000,
    deviceName: 'isolated-agent-creator',
    sealer: {
      activeKeyId: async () => 'isolated',
      seal: async (text, aad) => box.encrypt(text, Buffer.from(aad ?? [])),
      unseal: async (text, aad) => box.decrypt(text, Buffer.from(aad ?? []))
    }
  });
  const owner = await owners.ensure();
  const ceiling = await (
    await openSqliteAuthorityCeilingSource(base.db)
  ).ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: 'personal'
  });
  if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication)
    throw new Error('Missing local identity');
  const f = await seedAgentCreationDispatch(base.store, base.ledger, {
    principal: {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: ceiling.facts.localOwnerAuthentication
    }
  });
  const authority = createConnectorRunAuthority({
    store: f.store,
    hostAuthority: 'device',
    operationOf: () => null,
    proofActive: async (principal) => {
      const current = await owners.current();
      return (
        !!current &&
        current.ownerId === principal.localOwnerAuthentication?.ownerId &&
        current.deviceId === principal.localOwnerAuthentication.deviceId &&
        current.tenantId === principal.tenantId &&
        current.userId === principal.subject.id
      );
    }
  });
  const context = await createAgentCreationProvenanceReader({
    store: f.store,
    principalOf: authority.principalOf
  })({
    run: f.run,
    arguments: f.args,
    dispatch: f.dispatch
  });
  const result = await base.service.createAgent(
    {
      tenantId: owner.tenantId,
      actor: owner.userId,
      name: f.args.displayName
    },
    context.principal,
    context.execution
  );
  expect(await base.agents.getCreationEvidence(owner.tenantId, result.agent.id)).toMatchObject({
    authority: 'device',
    creator: { kind: 'local-owner', id: owner.ownerId },
    deviceId: owner.deviceId,
    execution: { runId: f.runId }
  });
});
