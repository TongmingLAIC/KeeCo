import { historicalAgentStore } from './helpers/historical-agent-store.js';
import { addCurrentAgentColumns } from './helpers/legacy-agent-schema.js';
import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { SqliteDatabase, postgresEngine } from '@keeco/storage';
import { SqlAgentPlatformStore, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  NATIVE_ARTIFACT_DEPENDENCY,
  NATIVE_VALIDATION_SUITES,
  verifyNativeCandidate,
  validateArtifactRevision,
  type AgentPlatformStore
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
  metadata: { key: 'native', name: 'Native Agent' },
  instructions: { system: 'Help with the report.' },
  executionRequirements: {
    deploymentTarget: 'platform',
    networkPolicy: 'isolated',
    sandboxProvider: ''
  },
  graph: { nodes: [], controlEdges: [] },
  evaluationPolicy: { requiredSuites: ['custom-user-policy'] },
  triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
};

async function seed(store: AgentPlatformStore) {
  const author = new AgentAuthoringService(store);
  const created = await author.createAgent({
    tenantId: actor.tenantId,
    name: 'Native Agent',
    spec,
    actor: actor.userId
  });
  const builder = new NativeAgentBuildService(
    store,
    async (who, agent) => who.userId === agent.createdBy
  );
  const draft = await author.getDraft(actor.tenantId, created.agent.id);
  const input = { agentId: created.agent.id, expectedDraftVersion: draft.version };
  return { ...created, draft, store, author, builder, input };
}

async function database(migrationDirectory = resolve('migrations')) {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `native_build_${randomBytes(8).toString('hex')}`;
  const config = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(config, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, migrationDirectory, schema);
  return { pool, config };
}

function contract(make: () => Promise<AgentPlatformStore>) {
  it('builds exact bytes and real scoped reports without mutating the draft; concurrent retries reuse the candidate', async () => {
    const h = await seed(await make());
    const results = await Promise.all(
      Array.from({ length: 8 }, () => h.builder.build(actor, h.input))
    );
    expect(new Set(results.map((r) => r.candidate.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.artifact.id)).size).toBe(1);
    const { candidate, artifact } = results[0]!;
    expect(await h.store.getDraft(actor.tenantId, h.agent.id)).toEqual(h.draft);
    expect(candidate.requiredSuites).toEqual(
      [...NATIVE_VALIDATION_SUITES, 'custom-user-policy'].sort()
    );
    expect(candidate.canonicalSpec.dependencyRequirements).toContainEqual({
      id: NATIVE_ARTIFACT_DEPENDENCY,
      kind: 'artifact',
      revisionDigest: artifact.revisionDigest
    });
    expect(artifact.sourceKind).toBe('native');
    expect(artifact.artifactDigest).toBe(
      `sha256:${createHash('sha256').update(artifact.nativeBundle!).digest('hex')}`
    );
    const bundle = JSON.parse(artifact.nativeBundle!);
    expect(bundle.spec.dependencyRequirements).toEqual([]);
    for (const name of ['signature', 'vulnerability', 'license']) {
      expect(bundle.reports[name].result).toBe('not-applicable');
      expect(bundle.reports[name].scope).toBe('native-declaration-only');
    }
    expect(bundle.reports.conformance.result).toBe('passed');
    validateArtifactRevision(artifact);
    verifyNativeCandidate(candidate, artifact, true);
    const configuration = await new CandidateConfigurationService(
      h.store
    ).resolveCandidateConfiguration(actor, { agentId: h.agent.id, candidateId: candidate.id });
    expect(configuration.artifactRevisionId).toBe(artifact.id);
  });

  it('rejects unauthorized authors, cross-space input and stale draft versions before writes', async () => {
    const h = await seed(await make());
    await expect(h.builder.build({ ...actor, userId: 'outsider' }, h.input)).rejects.toMatchObject({
      code: 'native_build_forbidden'
    });
    await expect(h.builder.build({ ...actor, tenantId: 'other' }, h.input)).rejects.toMatchObject({
      code: 'agent_not_found'
    });
    await expect(
      h.builder.build(actor, { ...h.input, expectedDraftVersion: 999 })
    ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    expect(await h.store.listCandidates(actor.tenantId, h.agent.id)).toEqual([]);
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      expectedVersion: h.draft.version,
      actor: actor.userId,
      spec: {
        ...h.draft.spec,
        instructions: { ...h.draft.spec.instructions, system: 'New instructions.' }
      }
    });
    await expect(h.builder.build(actor, h.input)).rejects.toMatchObject({
      code: 'agent_version_conflict'
    });
    const built = await h.builder.build(actor, {
      ...h.input,
      expectedDraftVersion: h.draft.version + 1
    });
    expect(built.candidate.canonicalSpec.instructions.system).toBe('New instructions.');
  });

  it('rejects altered bytes, reports, suite policy and candidate bindings', async () => {
    const h = await seed(await make());
    const { candidate, artifact } = await h.builder.build(actor, h.input);
    for (const bad of [
      { ...artifact, nativeBundle: artifact.nativeBundle!.replace('Help with', 'Tamper with') },
      { ...artifact, evidence: { ...artifact.evidence, conformance: `sha256:${'a'.repeat(64)}` } },
      { ...artifact, agentId: 'other-agent' }
    ])
      expect(() => verifyNativeCandidate(candidate, bad)).toThrow();
    expect(() => verifyNativeCandidate({ ...candidate, requiredSuites: [] }, artifact)).toThrow();
    expect(() =>
      verifyNativeCandidate(
        {
          ...candidate,
          canonicalSpec: {
            ...candidate.canonicalSpec,
            instructions: { ...candidate.canonicalSpec.instructions, system: 'tampered' }
          }
        },
        artifact
      )
    ).toThrow();
  });

  it('bounds declaration bytes and rejects external artifact claims in native source', async () => {
    const h = await seed(await make());
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      expectedVersion: 1,
      actor: actor.userId,
      spec: {
        ...h.draft.spec,
        instructions: { ...h.draft.spec.instructions, system: 'x'.repeat(2097152) }
      }
    });
    await expect(
      h.builder.build(actor, { ...h.input, expectedDraftVersion: 2 })
    ).rejects.toMatchObject({ code: 'native_build_too_large' });
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      expectedVersion: 2,
      actor: actor.userId,
      spec: {
        ...h.draft.spec,
        dependencyRequirements: [
          { id: 'external', kind: 'artifact', revisionDigest: `sha256:${'a'.repeat(64)}` }
        ]
      }
    });
    await expect(
      h.builder.build(actor, { ...h.input, expectedDraftVersion: 3 })
    ).rejects.toMatchObject({ code: 'native_build_artifact_conflict' });
    expect(await h.store.listCandidates(actor.tenantId, h.agent.id)).toEqual([]);
  });

  it('records unsupported execution semantics honestly and refuses them even with a fixture approval', async () => {
    const h = await seed(await make());
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      expectedVersion: h.draft.version,
      actor: actor.userId,
      spec: {
        ...h.draft.spec,
        executionRequirements: {
          ...h.draft.spec.executionRequirements,
          deploymentTarget: 'external'
        }
      }
    });
    const { candidate, artifact } = await h.builder.build(actor, {
      ...h.input,
      expectedDraftVersion: 2
    });
    expect(artifact.inspectionChecks.find((r) => r.key === 'conformance')!.outcome).toBe('failed');
    expect(() => verifyNativeCandidate(candidate, artifact, true)).toThrow();
    const lifecycle = new AgentLifecycleService(h.store);
    // Explicit lower-level approval fixture; this does not prove real admission.
    const { revision } = await lifecycle.recordDecision({
      tenantId: actor.tenantId,
      candidateId: candidate.id,
      outcome: 'approved',
      evidenceSetDigest: artifact.revisionDigest,
      waiverSetDigest: `sha256:${'0'.repeat(64)}`,
      policyRevision: 'fixture',
      attestationKeyId: 'fixture',
      attestation: 'TEST-ONLY',
      actor: actor.userId
    });
    await expect(
      lifecycle.publishRelease({
        tenantId: actor.tenantId,
        agentId: h.agent.id,
        revisionId: revision!.id,
        channel: 'stable',
        actor: actor.userId
      })
    ).rejects.toMatchObject({ code: 'agent_approval_unverified' });
  });
}

describe('native Agent build (memory)', () =>
  contract(async () => new InMemoryAgentPlatformStore()));
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('native Agent build (PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );

  it('preserves historical external artifact columns while adding native byte storage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'native-build-upgrade-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    for (const name of await readdir('migrations')) {
      if (/^\d{4}_.*\.sql$/.test(name) && name < '0098')
        await cp(join('migrations', name), join(directory, name));
    }
    const db = await database(directory);
    await addCurrentAgentColumns(db.pool);
    const h = await seed(historicalAgentStore(db.pool));
    // Historical metadata fixture only; it is not an executable OCI proof.
    const digest = `sha256:${'a'.repeat(64)}`;
    await db.pool.query(
      `INSERT INTO agent_artifact_revisions(id,tenant_id,agent_id,source_kind,source_revision,source_digest,
      build_request_digest,build_plan_digest,artifact_reference,artifact_digest,runtime_manifest,manifest_digest,evidence,
      inspection_checks,policy_revision,environment_fingerprint,builder_identity,revision_digest,created_by,created_at)
      VALUES ('legacy',$1,$2,'oci',$3,$3,$3,$3,'registry.example.test/legacy@'||$3,$3,'{}',$3,'{}','[]','legacy',$3,'legacy',$3,'historical-author','2020-01-01T00:00:00Z')`,
      [actor.tenantId, h.agent.id, digest]
    );
    const before = (await db.pool.query("SELECT * FROM agent_artifact_revisions WHERE id='legacy'"))
      .rows[0];
    // This test owns a disposable schema and intentionally rehearses a data-rewriting upgrade.
    await cp(
      'migrations/0098_native_agent_artifacts.sql',
      join(directory, '0098_native_agent_artifacts.sql')
    );
    await migrate(db.pool, directory, db.config.schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    const after = (await db.pool.query("SELECT * FROM agent_artifact_revisions WHERE id='legacy'"))
      .rows[0];
    expect(after).toEqual({ ...before, native_bundle: null });
    const built = await h.builder.build(actor, h.input);
    verifyNativeCandidate(built.candidate, built.artifact);
    await expect(
      db.pool.query("UPDATE agent_artifact_revisions SET native_bundle='{}' WHERE id='legacy'")
    ).rejects.toThrow();
  });

  it('rolls back all build records when candidate binding fails and survives a new service instance', async () => {
    const { pool } = await database();
    const h = await seed(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    await pool.query(`CREATE FUNCTION fail_native_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected binding failure'; END $$;
      CREATE TRIGGER fail_native_binding BEFORE INSERT ON agent_candidate_artifacts FOR EACH ROW EXECUTE FUNCTION fail_native_binding()`);
    await expect(h.builder.build(actor, h.input)).rejects.toThrow('injected binding failure');
    for (const table of [
      'agent_candidates',
      'agent_artifact_revisions',
      'agent_candidate_artifacts'
    ])
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    await pool.query('DROP TRIGGER fail_native_binding ON agent_candidate_artifacts');
    const built = await h.builder.build(actor, h.input);
    const restarted = new NativeAgentBuildService(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      async () => true
    );
    expect(await restarted.build(actor, h.input)).toEqual({ ...built, replayed: true });
    await pool.query(
      "UPDATE agent_artifact_revisions SET native_bundle=replace(native_bundle,'Help with','Tamper with') WHERE id=$1",
      [built.artifact.id]
    );
    await expect(
      new CandidateConfigurationService(h.store).resolveCandidateConfiguration(actor, {
        agentId: h.agent.id,
        candidateId: built.candidate.id
      })
    ).rejects.toMatchObject({ code: 'native_artifact_invalid' });
  });

  it('lets a real registered person build without directory roles and ignores spoofed scope/author fields', async () => {
    const { pool, config } = await database();
    const app = (
      await buildApp(configSchema.parse({ database: config, logging: { level: 'silent' } }))
    ).app;
    cleanup.push(() => app.close());
    const registration = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'native-person@example.test', password: 'native-person-password-123' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const raw = registration.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
    const headers = { cookie };
    const me = (await app.inject({ url: '/api/v1/me', headers })).json();
    await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [me.id]);
    await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [me.id]);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers,
      payload: { name: 'Native Agent', spec }
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const url = `/api/v1/agents/candidates/build?agentId=${id}`;
    expect(
      (await app.inject({ method: 'POST', url, payload: { expectedDraftVersion: 1 } })).statusCode
    ).toBe(401);
    const result = await app.inject({
      method: 'POST',
      url,
      headers,
      payload: { expectedDraftVersion: 1, tenantId: 'forged', actor: 'forged', requiredSuites: [] }
    });
    expect(result.statusCode, result.body).toBe(201);
    const candidate = await new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    }).getCandidate(me.tenantId, result.json().candidate.id);
    expect(candidate).toMatchObject({ tenantId: me.tenantId, createdBy: me.id });
    expect(candidate!.requiredSuites).toContain('artifact-supply-chain');
    const replay = await app.inject({
      method: 'POST',
      url,
      headers,
      payload: { expectedDraftVersion: 1 }
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().candidate.id).toBe(result.json().candidate.id);
  });
});

// Same publication/admission contract on a disposable SQLite owner.
describe('SQLite native publication authority', () => {
  contract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-agent-platform-contract-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    cleanup.push(async () => {
      try {
        await db.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    return openSqliteAgentPlatformStore(db);
  });
});
