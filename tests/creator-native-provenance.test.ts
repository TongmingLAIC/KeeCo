import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore, PgMirroringSessionLedgerQueries } from '@keeco/agent-runtime';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform';
import { openSqliteSessionStore } from '@keeco/session';
import { openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { createCreatorNativeTools, creatorMcpTools } from '@keeco/plugins/authoring';
import {
  createCreatorNativeProvenanceReader,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
import { seedToolCreationDispatch } from './helpers/agent-creation-provenance.js';
import { creatorNativeHost } from './helpers/creator-native-host.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});
async function fixture(legacy = false, local = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-native-'));
  close.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  close.push(() => db.close());
  const sessions = await openSqliteSessionStore(db);
  const store = await SqliteRunStore.open(db, {
    sessions: new PgMirroringSessionLedgerQueries(db)
  });
  const owners = local ? await openTestLocalOwner(db) : undefined;
  let principal: ExecutionPrincipal | undefined;
  if (owners) {
    const owner = await owners.ensure();
    const ceiling = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication) throw new Error('Owner missing');
    principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: ceiling.facts.localOwnerAuthentication
    };
  }
  const jobs = (await openSqliteCreatorStore(db)).jobs;
  const agents = await openSqliteAgentPlatformStore(db);
  const host = creatorNativeHost(jobs, agents);
  const capability = 'agent_creator_create';
  const { schema } = creatorMcpTools(host, 'agent-creator').find(
    (tool) => tool.name === capability
  )!;
  const f = await seedToolCreationDispatch(store, new SqliteRunLedgerPort(db), {
    ...(principal ? { principal } : {}),
    legacy,
    runtimeCallIds: true,
    capability,
    schema,
    args: {
      requestKey: 'native-origin',
      input: {
        name: 'Creator draft',
        description: 'Private draft',
        instruction: 'Keep data private.',
        examples: [{ input: 'Hello', expectation: 'Keep data private.' }]
      }
    }
  });
  const sessionId = newEntityId();
  await sessions.createSession({
    sessionId,
    tenantId: f.run.tenantId,
    workspaceId: f.run.workspaceId,
    ownerType: 'human',
    ownerId: f.principal.subject.id,
    title: 'Creator provenance',
    now: new Date()
  });
  await sessions.bindRun(
    { tenantId: f.run.tenantId },
    { sessionId, runId: f.run.id, runRole: 'root', stopEpoch: 0 },
    new Date()
  );
  const run = (await store.getRun(f.run.id))!;
  expect(run.sessionId).toBe(sessionId);
  const principalOf = owners
    ? createRunPrincipalReader({
        store,
        hostAuthority: 'device',
        proofActive: async (proof) => {
          const owner = await owners.current().catch(() => null);
          return (
            !!owner &&
            owner.ownerId === proof.localOwnerAuthentication?.ownerId &&
            owner.deviceId === proof.localOwnerAuthentication.deviceId &&
            owner.userId === proof.subject.id &&
            owner.tenantId === proof.tenantId
          );
        }
      })
    : f.identity.principalOf;
  const creation = createCreatorNativeProvenanceReader({ store, principalOf });
  const tool = createCreatorNativeTools({ ...host, creation }, ['agent-creator']).find(
    (entry) => entry.id === f.capability
  )!;
  const actor = { tenantId: run.tenantId, userId: f.principal.subject.id, sessionId };
  return { ...f, db, sessions, run, jobs, agents, host, actor, creation, tool, schema };
}

it('refuses native Creator creation when no trusted dispatch reader is assembled', async () => {
  const f = await fixture();
  const tool = createCreatorNativeTools(f.host, ['agent-creator']).find(
    (entry) => entry.id === f.capability
  )!;
  await expect(tool.run(f.args, f.run, undefined, f.dispatch)).rejects.toThrow(
    'creator_creation_origin_unavailable'
  );
  expect(await f.jobs.list(f.actor)).toHaveLength(0);
});

it('uses the actual local owner authority and refuses a later inactive owner without creating an account', async () => {
  const f = await fixture(false, true);
  await f.tool.run(f.args, f.run, undefined, f.dispatch);
  const [job] = await f.jobs.list(f.actor);
  expect(job?.creation).toMatchObject({
    creator: { kind: 'local-owner', id: f.principal.localOwnerAuthentication!.ownerId },
    deviceId: f.principal.localOwnerAuthentication!.deviceId
  });
  expect((await f.db.query('SELECT count(*) AS count FROM identity_accounts')).rows[0]?.count).toBe(
    0
  );
  await f.db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [f.actor.userId]);
  await expect(f.tool.run(f.args, f.run, undefined, f.dispatch)).rejects.toThrow(
    'creator_creation_execution_unverifiable'
  );
  expect((await f.jobs.list(f.actor))[0]?.creation).toEqual(job?.creation);
});

it('captures nested input before waiting for identity verification', async () => {
  const f = await fixture();
  const args = structuredClone(f.args);
  const creation = createCreatorNativeProvenanceReader({
    store: f.store,
    principalOf: async (id) => {
      args.input.instruction = 'Changed while identity was being checked';
      return f.identity.principalOf(id);
    }
  });
  const tool = createCreatorNativeTools({ ...f.host, creation }, ['agent-creator']).find(
    (entry) => entry.id === f.capability
  )!;
  await tool.run(args, f.run, undefined, f.dispatch);
  expect((await f.jobs.list(f.actor))[0]?.input['instruction']).toBe(f.args.input.instruction);
});

it('refuses a changed Session context after asynchronous identity verification', async () => {
  const f = await fixture();
  let reads = 0;
  const creation = createCreatorNativeProvenanceReader({
    store: f.store,
    principalOf: async (id) => {
      const principal = await f.identity.principalOf(id);
      if (++reads === 2)
        await f.db.query(
          "UPDATE agent_runs SET input=json_set(input,'$.sessionContext.answeringInputSeq',?) WHERE id=?",
          [42, id]
        );
      return principal;
    }
  });
  await expect(
    creation({
      run: f.run,
      arguments: f.args,
      dispatch: f.dispatch,
      commandName: 'agent-creator',
      schema: f.schema
    })
  ).rejects.toThrow('creator_creation_execution_unverifiable');
  expect(await f.jobs.list(f.actor)).toHaveLength(0);
});

it.each([false, true])(
  'creates a durable Creator-to-Agent chain from the actual dispatch (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy);
    const response = await f.tool.run(f.args, f.run, undefined, f.dispatch);
    const [job] = await f.jobs.list(f.actor);
    expect(job?.state).toBe('draft');
    expect(job?.creation).toMatchObject({
      creator: { kind: 'account', id: f.principal.accountAuthentication!.accountId },
      source: {
        kind: legacy ? 'ledger-tool' : 'native-tool',
        runId: f.run.id,
        callId: f.native?.reference.callId ?? f.dispatch.callId,
        capabilityId: f.capability
      }
    });
    const [agent] = await f.agents.listAgents(f.actor.tenantId);
    const root = await f.agents.getCreationEvidence(f.actor.tenantId, agent!.id);
    expect(root).toMatchObject({
      schemaVersion: 3,
      source: { jobId: job!.id, creationDigest: job!.creation!.contentDigest }
    });
    expect(response['creation']).not.toHaveProperty('creation');
    await f.tool.run(f.args, f.run, undefined, f.dispatch);
    expect(await f.jobs.list(f.actor)).toHaveLength(1);
    expect(await f.agents.listAgents(f.actor.tenantId)).toHaveLength(1);
    expect(await f.agents.getCreationEvidence(f.actor.tenantId, agent!.id)).toEqual(root);
  }
);

it.each([false, true])(
  'refuses substituted content, call, command and Session (legacy=%s)',
  async (legacy) => {
    const f = await fixture(legacy);
    await expect(
      f.tool.run(
        { ...f.args, input: { ...f.args.input, instruction: 'Substituted' } },
        f.run,
        undefined,
        f.dispatch
      )
    ).rejects.toThrow('creator_creation_execution_unverifiable');
    await expect(
      f.tool.run(f.args, f.run, undefined, { ...f.dispatch, callId: newEntityId() })
    ).rejects.toThrow('creator_creation_execution_unverifiable');
    await expect(
      f.creation({
        run: f.run,
        arguments: f.args,
        dispatch: f.dispatch,
        commandName: 'skill-creator'
      })
    ).rejects.toThrow('creator_creation_execution_unverifiable');
    const foreign = structuredClone(f.run);
    foreign.input.sessionContext!.sessionId = newEntityId();
    await expect(f.tool.run(f.args, foreign, undefined, f.dispatch)).rejects.toThrow(
      'creator_creation_execution_unverifiable'
    );
    await expect(f.tool.run(f.args, f.run)).rejects.toThrow(
      'creator_creation_execution_unverifiable'
    );
    expect(await f.jobs.list(f.actor)).toHaveLength(0);
  }
);

it.each(['proof', 'cancel', 'membership', 'unbound', 'writer'] as const)(
  'refuses a no-longer-authorized Creator dispatch (%s)',
  async (reason) => {
    const f = await fixture();
    const context = await f.creation({
      run: f.run,
      arguments: f.args,
      dispatch: f.dispatch,
      commandName: 'agent-creator',
      schema: f.schema
    });
    if (reason === 'proof') f.revokeProof();
    if (reason === 'cancel') await f.store.cancelRun(f.run.id, new Date());
    if (reason === 'membership')
      await f.db.query("UPDATE session_memberships SET status='removed' WHERE session_id=?", [
        f.actor.sessionId
      ]);
    if (reason === 'unbound')
      await f.db.query('UPDATE agent_runs SET session_id=NULL WHERE id=?', [f.run.id]);
    if (reason === 'writer') await f.ledger.releaseWriter(f.native!.ownership);
    await expect(context.assertCurrent()).rejects.toThrow(
      'creator_creation_execution_unverifiable'
    );
    await expect(f.tool.run(f.args, f.run, undefined, f.dispatch)).rejects.toThrow(
      'creator_creation_execution_unverifiable'
    );
    expect(await f.jobs.list(f.actor)).toHaveLength(0);
    expect(await f.agents.listAgents(f.actor.tenantId)).toHaveLength(0);
  }
);

it('does not upgrade an old unproven Creator job or its Agent on a proven retry', async () => {
  const f = await fixture();
  const legacy = await f.host
    .service()
    .create(f.actor, 'agent-creator', f.args.input, f.args.requestKey);
  expect(legacy.creation).toBeUndefined();
  await f.tool.run(f.args, f.run, undefined, f.dispatch);
  const [job] = await f.jobs.list(f.actor);
  expect(job?.id).toBe(legacy.id);
  expect(job?.creation).toBeUndefined();
  const [agent] = await f.agents.listAgents(f.actor.tenantId);
  expect(await f.agents.getCreationEvidence(f.actor.tenantId, agent!.id)).toBeNull();
});
