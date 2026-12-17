import { historicalAgentStore } from './helpers/historical-agent-store.js';
import { addCurrentAgentColumns } from './helpers/legacy-agent-schema.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  verifyNativeCandidate,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const actor = { tenantId: 'personal', userId: 'person' };
const spec = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'native-entry', name: 'Native entry' },
  instructions: { system: 'Write the report.' },
  executionRequirements: {
    deploymentTarget: 'platform',
    networkPolicy: 'isolated',
    sandboxProvider: ''
  },
  graph: { nodes: [], controlEdges: [] },
  triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
};
async function seed(store: AgentPlatformStore) {
  const author = new AgentAuthoringService(store);
  const { agent } = await author.createAgent({
    tenantId: actor.tenantId,
    name: 'Native entry',
    spec,
    actor: actor.userId
  });
  const draft = await author.getDraft(actor.tenantId, agent.id);
  const builder = new NativeAgentBuildService(
    store,
    async (who, target) => who.userId === target.createdBy
  );
  return {
    store,
    author,
    agent,
    draft,
    builder,
    input: { agentId: agent.id, expectedDraftVersion: draft.version, idempotencyKey: 'request-1' }
  };
}
async function database(migrationDirectory = resolve('migrations')) {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `native_entry_${randomBytes(8).toString('hex')}`;
  const config = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(config, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, migrationDirectory, schema);
  return { pool, config };
}

function contract(make: () => Promise<AgentPlatformStore>) {
  it('atomically persists a real build and all inspection/source facts; concurrent retries return one run without editing the draft', async () => {
    const h = await seed(await make());
    const results = await Promise.all(
      Array.from({ length: 8 }, () => h.builder.construct(actor, h.input))
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    const run = results[0]!.run;
    expect(run).toMatchObject({ status: 'succeeded', createdBy: actor.userId });
    expect(await h.store.getDraft(actor.tenantId, h.agent.id)).toEqual(h.draft);
    expect(await h.store.getConstructionInput(actor.tenantId, run.id)).toMatchObject({
      baseDraftVersion: h.draft.version,
      source: { kind: 'native', version: 'native/v1', native: { spec: h.draft.spec } }
    });
    const candidate = (await h.store.getCandidate(actor.tenantId, run.candidateId!))!;
    const artifact = (await h.store.getArtifactRevisionForConstruction(actor.tenantId, run.id))!;
    verifyNativeCandidate(candidate, artifact, true);
    expect(await h.store.getCandidateArtifactRevision(actor.tenantId, candidate.id)).toEqual(
      artifact
    );
    expect(await h.store.getCandidateSourceBindingByRun(actor.tenantId, run.id)).toMatchObject({
      sourceSnapshotId: run.sourceSnapshotId,
      candidateId: candidate.id
    });
    expect(await h.store.listConstructionSteps(actor.tenantId, run.id)).toMatchObject([
      { stage: 'succeeded', outputDigest: candidate.candidateDigest }
    ]);
    expect(
      await new AgentLifecycleService(h.store).admissionStatus(actor.tenantId, candidate.id)
    ).toBe('pending');
    const second = await h.builder.construct(actor, {
      ...h.input,
      idempotencyKey: 'another-request'
    });
    expect(second.replayed).toBe(false);
    expect(second.run.id).not.toBe(run.id);
    expect(second.run.candidateId).toBe(candidate.id);
  });

  it('replays the original result after edits and service recreation; binds actor/version/agent and rechecks authorization', async () => {
    const h = await seed(await make());
    const original = await h.builder.construct(actor, h.input);
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      actor: actor.userId,
      expectedVersion: h.draft.version,
      spec: {
        ...h.draft.spec,
        instructions: { ...h.draft.spec.instructions, system: 'Changed after build.' }
      }
    });
    const restarted = new NativeAgentBuildService(h.store, async () => true);
    expect(await restarted.construct(actor, h.input)).toEqual({ ...original, replayed: true });
    for (const [who, request] of [
      [actor, { ...h.input, expectedDraftVersion: 2 }],
      [{ ...actor, userId: 'other-author' }, h.input]
    ] as const)
      await expect(restarted.construct(who, request)).rejects.toMatchObject({
        code: 'construction_idempotency_conflict'
      });
    const other = await h.author.createAgent({
      tenantId: actor.tenantId,
      name: 'Other',
      // Display-name uniqueness: the second agent needs its own draft name.
      spec: { ...spec, metadata: { ...spec.metadata, name: 'Other' } },
      actor: actor.userId
    });
    await expect(
      restarted.construct(actor, { ...h.input, agentId: other.agent.id })
    ).rejects.toMatchObject({ code: 'construction_idempotency_conflict' });
    await expect(
      restarted.construct(actor, { ...h.input, idempotencyKey: 'stale-new-key' })
    ).rejects.toMatchObject({ code: 'construction_draft_version_conflict' });
    const denied = new NativeAgentBuildService(h.store, async () => false);
    await expect(denied.construct(actor, h.input)).rejects.toMatchObject({
      code: 'native_build_forbidden'
    });
    await expect(
      restarted.construct({ ...actor, tenantId: 'elsewhere' }, h.input)
    ).rejects.toMatchObject({ code: 'agent_not_found' });
    expect(
      await h.store.findConstructionRunByIdempotencyKey(actor.tenantId, 'stale-new-key')
    ).toBeNull();
    const next = await restarted.construct(actor, {
      ...h.input,
      expectedDraftVersion: 2,
      idempotencyKey: 'next'
    });
    expect(next.run.candidateId).not.toBe(original.run.candidateId);
  });

  it('does not revive old asynchronous runs or reinterpret their request keys', async () => {
    const h = await seed(await make());
    const current = await h.builder.construct(actor, h.input);
    const old = {
      ...current.run,
      id: 'legacy-run',
      idempotencyKey: 'legacy-key',
      idempotencyFingerprint: `sha256:${'a'.repeat(64)}`,
      status: 'accepted' as const,
      candidateId: null
    };
    await h.store.insertConstructionRun(old);
    await expect(
      h.builder.construct(actor, { ...h.input, idempotencyKey: 'legacy-key' })
    ).rejects.toMatchObject({ code: 'construction_idempotency_conflict' });
    expect(await h.store.getConstructionRun(actor.tenantId, old.id)).toEqual(old);
  });
}

describe('native construction (memory)', () =>
  contract(async () => new InMemoryAgentPlatformStore()));
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('native construction (isolated PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );

  it('preserves old source bindings on upgrade while allowing repeated construction of the same content', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-native-construction-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    for (const name of await readdir('migrations'))
      if (/^\d{4}_.*\.sql$/.test(name) && name < '0102')
        await cp(join('migrations', name), join(directory, name));
    const { pool, config } = await database(directory);
    const h = await seed(await historicalAgentStore(pool));
    const first = await h.builder.construct(actor, h.input);
    const before = (await pool.query('SELECT * FROM agent_candidate_sources')).rows;
    // This test owns a disposable schema and intentionally rehearses a data-rewriting upgrade.
    await cp(
      'migrations/0102_native_construction_sources.sql',
      join(directory, '0102_native_construction_sources.sql')
    );
    await migrate(pool, directory, config.schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    expect((await pool.query('SELECT * FROM agent_candidate_sources')).rows).toEqual(before);
    const second = await h.builder.construct(actor, { ...h.input, idempotencyKey: 'new-request' });
    expect(second.run.candidateId).toBe(first.run.candidateId);
    expect(second.run.id).not.toBe(first.run.id);
    expect((await pool.query('SELECT * FROM agent_candidate_sources')).rowCount).toBe(2);
    expect(await h.store.getConstructionRun(actor.tenantId, first.run.id)).toEqual(first.run);
  });

  it('rolls back every record on a late write failure, then survives new connections and services', async () => {
    const { pool, config } = await database();
    const h = await seed(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    await pool.query(`CREATE FUNCTION fail_native_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected completion failure'; END $$;
      CREATE TRIGGER fail_native_completion BEFORE INSERT ON agent_construction_step_evidence FOR EACH ROW EXECUTE FUNCTION fail_native_completion()`);
    await expect(h.builder.construct(actor, h.input)).rejects.toThrow(
      'injected completion failure'
    );
    for (const table of [
      'agent_candidates',
      'agent_artifact_revisions',
      'agent_candidate_artifacts',
      'agent_construction_runs',
      'agent_construction_inputs',
      'agent_candidate_sources',
      'agent_construction_artifacts',
      'agent_source_snapshots',
      'agent_construction_step_evidence'
    ])
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    expect(await h.store.getDraft(actor.tenantId, h.agent.id)).toEqual(h.draft);
    await pool.query('DROP TRIGGER fail_native_completion ON agent_construction_step_evidence');
    const first = await h.builder.construct(actor, h.input);
    const newPool = createPool(config, () => {});
    cleanup.push(() => newPool.end());
    const restarted = new NativeAgentBuildService(
      new SqlAgentPlatformStore(postgresEngine(newPool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      async () => true
    );
    expect(await restarted.construct(actor, h.input)).toEqual({ ...first, replayed: true });
  });

  it('preserves personal authoring after joining/leaving a team, rejects context switching and survives app restart', async () => {
    const { pool, config: databaseConfig } = await database();
    const config = configSchema.parse({ database: databaseConfig, logging: { level: 'silent' } });
    let app = (await buildApp(config)).app;
    cleanup.push(() => app.close());
    const register = async (name: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: `${name}@example.test`, password: 'construction-password-123' }
      });
      expect(response.statusCode, response.body).toBe(201);
      const raw = response.headers['set-cookie'];
      const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
      const contexts = (
        await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })
      ).json();
      return { cookie, contextId: contexts.contexts[0].id as string };
    };
    const owner = await register('owner');
    const person = await register('person');
    await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [person.contextId]);
    await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [person.contextId]);
    const createAgent = async (headers: Record<string, string>) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers,
        payload: { name: 'My work', spec }
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().id as string;
    };
    const personal = { cookie: person.cookie };
    const personalAgent = await createAgent(personal);
    const payload = {
      expectedDraftVersion: 1,
      idempotencyKey: 'page-request',
      source: { kind: 'native', version: 'native/v1', native: {} }
    };
    const url = (id: string) => `/api/v1/agents/construction-runs?agentId=${id}`;
    expect(
      (await app.inject({ method: 'POST', url: url(personalAgent), payload })).statusCode
    ).toBe(401);
    for (const source of [
      { kind: 'native', version: 'native/v2', native: {} },
      { kind: 'native', version: 'native/v1', native: { spec } }
    ]) {
      const invalid = await app.inject({
        method: 'POST',
        url: url(personalAgent),
        headers: personal,
        payload: { ...payload, source }
      });
      expect(invalid.statusCode, invalid.body).toBe(422);
    }
    const own = await app.inject({
      method: 'POST',
      url: url(personalAgent),
      headers: personal,
      payload
    });
    expect(own.statusCode, own.body).toBe(202);
    expect(own.json().status).toBe('succeeded');
    const createdTeam = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces',
      headers: { cookie: owner.cookie },
      payload: { name: 'Research' }
    });
    expect(createdTeam.statusCode, createdTeam.body).toBe(201);
    const team = createdTeam.json();
    const invited = await app.inject({
      method: 'POST',
      url: `/api/v1/team-spaces/${team.id}/invitations`,
      headers: { cookie: owner.cookie },
      payload: {}
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces/invitations/accept',
      headers: personal,
      payload: { token: invited.json().token }
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const member = {
      cookie: person.cookie,
      'x-keeco-context': accepted.json().contextId as string
    };
    const switched = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: member,
      payload: { name: 'My work', spec }
    });
    expect(switched.statusCode, switched.body).toBe(403);
    expect(switched.json().error.code).toBe('context_switching_removed');
    const afterJoining = await app.inject({
      method: 'POST',
      url: url(personalAgent),
      headers: personal,
      payload
    });
    expect(afterJoining.statusCode, afterJoining.body).toBe(200);
    expect(afterJoining.json().id).toBe(own.json().id);
    const foreign = await createAgent({ cookie: owner.cookie });
    const forbidden = await app.inject({
      method: 'POST',
      url: url(foreign),
      headers: personal,
      payload: { ...payload, idempotencyKey: 'other-agent' }
    });
    expect(forbidden.statusCode, forbidden.body).toBe(403);
    expect(forbidden.json().error.code).toBe('resource_denied');
    const left = await app.inject({
      method: 'POST',
      url: '/api/v1/account/contexts/leave',
      headers: personal,
      payload: { contextId: member['x-keeco-context'] }
    });
    expect(left.statusCode, left.body).toBe(200);
    await app.close();
    app = (await buildApp(config)).app;
    const replay = await app.inject({
      method: 'POST',
      url: url(personalAgent),
      headers: personal,
      payload
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().id).toBe(own.json().id);
    const revoked = await app.inject({
      method: 'POST',
      url: url(personalAgent),
      headers: member,
      payload
    });
    expect(revoked.statusCode, revoked.body).toBe(403);
    const detail = await app.inject({
      url: `/api/v1/agents/construction-runs/detail?agentId=${personalAgent}&runId=${own.json().id}`,
      headers: personal
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      status: 'succeeded',
      source: { kind: 'native', version: 'native/v1' }
    });
  });
});
