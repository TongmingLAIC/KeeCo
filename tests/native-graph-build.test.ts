import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  historicalAgentStore,
  restoreHistoricalAgentSchema
} from './helpers/historical-agent-store.js';
import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  AGENT_API_VERSION,
  AGENT_KIND,
  NATIVE_BUILD_VERSION,
  NATIVE_GRAPH_BUILD_VERSION,
  NATIVE_GRAPH_BUNDLE_MAX_BYTES,
  artifactRevisionDigest,
  authorityDigest,
  canonicalizeSpec,
  compileNativeBuild,
  isGraphAgentSpec,
  parseAgentSpec,
  readNativeGraphPlan,
  validateArtifactRevision,
  verifyNativeCandidate,
  type AgentDraftRecord,
  type AgentPlatformStore,
  type AgentSpec,
  type NativeBuildResult,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { compileGraphPlan } from '@keeco/agent-runtime/graph';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';

// Execute the frozen frontend factory read-only. Do not simplify its defaults.
const forms = JSON.parse(
  execFileSync(
    process.execPath,
    [
      'node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'src/client/tsconfig.json',
      'tests/fixtures/agent-definition/from-client.mjs'
    ],
    { encoding: 'utf8' }
  )
) as Record<string, unknown>;
const historical = JSON.parse(
  readFileSync('tests/fixtures/native-build-v1.json', 'utf8')
) as Record<string, NativeBuildResult>;
const actor = { tenantId: 'historical-person', userId: 'historical-author' };
const now = new Date('2026-09-22T00:00:00Z');
const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const sourceOf = (built: NativeBuildResult): AgentSpec =>
  parseAgentSpec((JSON.parse(built.artifact.nativeBundle!) as { spec: unknown }).spec);
interface MutableBundleView {
  schema: string;
  spec: { instructions: { system: string } };
  plan: { order: string[]; definition: { instructions: { system: string } } };
  reports: { conformance: { details: { runtimeSupport: string } } };
}
function compile(spec: AgentSpec): NativeBuildResult {
  const draft: AgentDraftRecord = {
    id: 'draft',
    tenantId: actor.tenantId,
    agentId: 'historical-agent',
    spec,
    version: 1,
    digest: '',
    createdBy: actor.userId,
    updatedBy: actor.userId,
    createdAt: now,
    updatedAt: now
  };
  return compileNativeBuild(draft, {
    tenantId: actor.tenantId,
    agentId: draft.agentId,
    expectedDraftVersion: 1,
    actor: actor.userId,
    now
  });
}
function historic(name: string): NativeBuildResult {
  const built = structuredClone(historical[name]!);
  return {
    ...built,
    artifact: { ...built.artifact, createdAt: new Date(built.artifact.createdAt) },
    candidate: { ...built.candidate, createdAt: new Date(built.candidate.createdAt) }
  };
}
function graphSpec(name = 'agent') {
  const spec = parseAgentSpec(forms[name]);
  if (!isGraphAgentSpec(spec)) throw new Error('Expected actual graph factory');
  return spec;
}

/** Re-sign the public hashes after mutation, including the candidate pin.
 * Integrity must come from deterministic compilation, not just those hashes. */
function rebind(built: NativeBuildResult): NativeBuildResult {
  const artifact = { ...built.artifact };
  artifact.artifactDigest = hash(artifact.nativeBundle!);
  artifact.artifactReference = `keeco-native-graph@${artifact.artifactDigest}`;
  artifact.manifestDigest = hash(artifact.runtimeManifest);
  artifact.revisionDigest = artifactRevisionDigest(artifact);
  const spec = parseAgentSpec({
    ...built.candidate.canonicalSpec,
    dependencyRequirements: built.candidate.canonicalSpec.dependencyRequirements.map((dep) =>
      dep.kind === 'artifact' ? { ...dep, revisionDigest: artifact.revisionDigest } : dep
    )
  });
  const canonical = canonicalizeSpec(spec);
  return {
    ...built,
    artifact,
    candidate: {
      ...built.candidate,
      canonicalSpec: spec,
      behaviorDigest: canonical.digest,
      candidateDigest: authorityDigest(canonical.digest)
    }
  };
}

describe('versioned native graph artifacts', () => {
  it.each(['agent', 'sandboxAgent', 'runnableAgent'])(
    'builds the full %s factory into a verified static plan without claiming runtime support',
    (name) => {
      const source = graphSpec(name);
      const built = compile(source);
      validateArtifactRevision(built.artifact);
      verifyNativeCandidate(built.candidate, built.artifact);
      const plan = readNativeGraphPlan(built.candidate, built.artifact);
      expect(plan).toEqual(compileGraphPlan(source));
      expect(plan.definition.dependencyRequirements.some((dep) => dep.kind === 'artifact')).toBe(
        false
      );
      expect(built.candidate.canonicalSpec.dependencyRequirements.at(-1)).toMatchObject({
        kind: 'artifact',
        revisionDigest: built.artifact.revisionDigest
      });
      expect(built.artifact.builderIdentity).toBe(NATIVE_GRAPH_BUILD_VERSION);
      const manifest = JSON.parse(built.artifact.runtimeManifest);
      expect(manifest).toMatchObject({
        planDigest: plan.digest,
        definitionDigest: plan.definitionDigest
      });
      expect(JSON.parse(built.artifact.nativeBundle!).reports.conformance).toMatchObject({
        result: 'recorded',
        details: { staticPlan: 'passed', runtimeSupport: 'not-asserted' }
      });
      expect(() => verifyNativeCandidate(built.candidate, built.artifact, true)).toThrowError(
        expect.objectContaining({
          code: 'native_execution_unsupported',
          message: expect.stringContaining('native graph plan artifacts are not executable')
        })
      );
    }
  );

  it('names the failed conformance checks when a declaration requests unimplemented semantics', () => {
    const source = parseAgentSpec({
      apiVersion: AGENT_API_VERSION,
      kind: AGENT_KIND,
      metadata: { key: 'legacy', name: 'Legacy declaration' },
      stateContract: { slots: [{ id: 'memo' }] },
      experience: { surfaces: [{ id: 'api', kind: 'api', title: 'API' }] }
    });
    const built = compile(source);
    const failure = (() => {
      try {
        verifyNativeCandidate(built.candidate, built.artifact, true);
        return undefined as unknown as { code: string; message: string };
      } catch (error) {
        return error as { code: string; message: string };
      }
    })();
    expect(failure).toMatchObject({ code: 'native_execution_unsupported' });
    for (const named of [
      'native_execution_target_unsupported',
      'native_state_contract_unsupported',
      'native_experience_unsupported',
      'non-platform deployment target or sandbox provider',
      'state contract slots',
      'experience surfaces'
    ])
      expect(failure.message).toContain(named);
  });

  it('retains exact historical v1 bytes and rejection, while new graph builds have distinct identities', () => {
    const legacy = historic('declaration');
    verifyNativeCandidate(legacy.candidate, legacy.artifact, true);
    const rebuilt = compile(sourceOf(legacy));
    expect(rebuilt.artifact.nativeBundle).toBe(legacy.artifact.nativeBundle);
    expect(rebuilt.artifact.revisionDigest).toBe(legacy.artifact.revisionDigest);
    expect(rebuilt.candidate.candidateDigest).toBe(legacy.candidate.candidateDigest);
    const graph = historic('graph');
    verifyNativeCandidate(graph.candidate, graph.artifact);
    expect(() => verifyNativeCandidate(graph.candidate, graph.artifact, true)).toThrow();
    expect(() => readNativeGraphPlan(graph.candidate, graph.artifact)).toThrow();
    const next = compile(sourceOf(graph));
    expect(next.artifact.builderIdentity).toBe(NATIVE_GRAPH_BUILD_VERSION);
    expect(next.candidate.candidateDigest).not.toBe(graph.candidate.candidateDigest);
    // Recompiling a new artifact never updates the existing object or its meaning.
    verifyNativeCandidate(graph.candidate, graph.artifact);
    expect(graph.artifact.nativeBundle).toBe(historical['graph']!.artifact.nativeBundle);
  });

  it('rejects rehashed plan, source, report, manifest and version substitutions', () => {
    const built = compile(graphSpec());
    for (const mutate of [
      (bundle: MutableBundleView) => {
        bundle.plan.order.reverse();
      },
      (bundle: MutableBundleView) => {
        bundle.plan.definition.instructions.system = 'changed';
      },
      (bundle: MutableBundleView) => {
        bundle.spec.instructions.system = 'changed';
      },
      (bundle: MutableBundleView) => {
        bundle.reports.conformance.details.runtimeSupport = 'passed';
      },
      (bundle: MutableBundleView) => {
        bundle.schema = NATIVE_BUILD_VERSION;
      },
      (bundle: MutableBundleView) => {
        bundle.schema = 'keeco-native-graph/v99';
      }
    ]) {
      const tampered = structuredClone(built);
      const bundle = JSON.parse(tampered.artifact.nativeBundle!);
      mutate(bundle);
      tampered.artifact = { ...tampered.artifact, nativeBundle: JSON.stringify(bundle) };
      const rebound = rebind(tampered);
      expect(() => readNativeGraphPlan(rebound.candidate, rebound.artifact)).toThrow();
    }
    const tampered = rebind({ ...built, artifact: { ...built.artifact, runtimeManifest: '{}' } });
    expect(() => verifyNativeCandidate(tampered.candidate, tampered.artifact)).toThrow();
    expect(() =>
      readNativeGraphPlan({ ...built.candidate, tenantId: 'another' }, built.artifact)
    ).toThrow();
  });
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function database(directory = resolve('migrations')) {
  const loaded = await loadConfig(
    process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
  );
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `graph_build_${randomBytes(8).toString('hex')}`;
  const config = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(config, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, directory, schema);
  return { pool, config };
}
async function seed(store: AgentPlatformStore, spec: AgentSpec = graphSpec()) {
  const author = new AgentAuthoringService(store);
  const { agent } = await author.createAgent({
    tenantId: actor.tenantId,
    actor: actor.userId,
    name: 'Graph artifact',
    spec
  });
  const builder = new NativeAgentBuildService(
    store,
    async (who, target) => who.userId === target.createdBy
  );
  return {
    store,
    author,
    agent,
    builder,
    input: {
      agentId: agent.id,
      expectedDraftVersion: 1,
      idempotencyKey: 'page-request'
    }
  };
}
function contract(make: () => Promise<AgentPlatformStore>) {
  it('requires live graph-runtime conformance during both validation and admission commit', async () => {
    const h = await seed(await make());
    const built = await h.builder.construct(actor, h.input);
    const target = { agentId: h.agent.id, candidateId: built.run.candidateId! };
    let checks = 0;
    const admission = new AgentAdmissionService(
      h.store,
      new CandidateConfigurationService(h.store),
      async () => true,
      undefined,
      (plan) => {
        expect(plan.definition).toEqual(graphSpec());
        checks++;
        if (checks > 1)
          throw Object.assign(new Error('runtime unavailable'), {
            code: 'native_execution_unsupported'
          });
      }
    );
    await expect(admission.requestAdmission(actor, target)).rejects.toMatchObject({
      code: 'native_execution_unsupported'
    });
    expect(checks).toBe(2);
    expect(
      await h.store.listDecisionsForCandidate(actor.tenantId, target.candidateId)
    ).toHaveLength(0);
  });

  it('does not waive authored extra suites when the graph runtime is available', async () => {
    const spec = graphSpec();
    spec.evaluationPolicy.requiredSuites = ['safety'];
    const h = await seed(await make(), spec);
    const built = await h.builder.construct(actor, h.input);
    const admission = new AgentAdmissionService(
      h.store,
      new CandidateConfigurationService(h.store),
      async () => true,
      undefined,
      () => {}
    );
    const result = await admission.requestAdmission(actor, {
      agentId: h.agent.id,
      candidateId: built.run.candidateId!
    });
    expect(result.decision.outcome).toBe('denied');
    expect(result.revision).toBeNull();
    const evidence = await h.store.listEvidence(actor.tenantId, h.agent.id, built.run.candidateId!);
    expect(evidence.find((row) => row.suite === 'sandbox-conformance')?.result).toBe('passed');
    expect(evidence.find((row) => row.suite === 'safety')?.result).toBe('inconclusive');
  });

  it('persists one graph construction under retries and reloads the exact plan, with real admission still refusing unsupported runtime semantics', async () => {
    const h = await seed(await make());
    const results = await Promise.all(
      Array.from({ length: 5 }, () => h.builder.construct(actor, h.input))
    );
    expect(new Set(results.map((r) => r.run.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    const run = results[0]!.run;
    const candidate = (await h.store.getCandidate(actor.tenantId, run.candidateId!))!;
    const artifact = (await h.store.getArtifactRevisionForConstruction(actor.tenantId, run.id))!;
    expect(readNativeGraphPlan(candidate, artifact).definition).toEqual(graphSpec());
    const configuration = new CandidateConfigurationService(h.store);
    const closure = await configuration.resolveCandidateConfiguration(actor, {
      agentId: h.agent.id,
      candidateId: candidate.id
    });
    expect(closure.artifactRevisionDigest).toBe(artifact.revisionDigest);
    const admission = new AgentAdmissionService(h.store, configuration, async () => true);
    const decision = await admission.requestAdmission(actor, {
      agentId: h.agent.id,
      candidateId: candidate.id
    });
    expect(decision.decision.outcome).not.toBe('approved');
    const evidence = await h.store.listEvidence(actor.tenantId, h.agent.id, candidate.id);
    expect(evidence.find((row) => row.suite === 'artifact-supply-chain')?.result).toBe('passed');
    expect(evidence.find((row) => row.suite === 'sandbox-conformance')?.result).toBe('failed');
    expect(decision.revision).toBeNull();
  });

  it('preserves old request replay after changing from declaration to graph; a new request compiles the current version', async () => {
    const h = await seed(await make(), sourceOf(historic('declaration')));
    const old = await h.builder.construct(actor, h.input);
    const before = await h.store.getArtifactRevisionForConstruction(actor.tenantId, old.run.id);
    expect(before?.builderIdentity).toBe(NATIVE_BUILD_VERSION);
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      actor: actor.userId,
      expectedVersion: 1,
      spec: graphSpec()
    });
    const service = new NativeAgentBuildService(h.store, async () => true);
    expect(await service.construct(actor, h.input)).toEqual({ ...old, replayed: true });
    const next = await service.construct(actor, {
      ...h.input,
      expectedDraftVersion: 2,
      idempotencyKey: 'new'
    });
    expect(next.run.candidateId).not.toBe(old.run.candidateId);
    expect(
      (await h.store.getArtifactRevisionForConstruction(actor.tenantId, next.run.id))
        ?.builderIdentity
    ).toBe(NATIVE_GRAPH_BUILD_VERSION);
    expect(await h.store.getArtifactRevisionForConstruction(actor.tenantId, old.run.id)).toEqual(
      before
    );
    await expect(
      service.construct(actor, { ...h.input, expectedDraftVersion: 2 })
    ).rejects.toMatchObject({ code: 'construction_idempotency_conflict' });
  });

  it('rejects invalid graph dataflow before writing construction facts', async () => {
    const source = graphSpec();
    const end = source.graph.nodes.find((node) => node.kind === 'End')!;
    end.inputs[0]!.expression = { kind: 'ref', ref: { reference: 'end.result' } };
    const h = await seed(await make(), source);
    await expect(h.builder.construct(actor, h.input)).rejects.toMatchObject({
      code: 'native_graph_invalid'
    });
    expect(await h.store.listCandidates(actor.tenantId, h.agent.id)).toEqual([]);
    expect(
      await h.store.findConstructionRunByIdempotencyKey(actor.tenantId, h.input.idempotencyKey)
    ).toBeNull();
  });
}
describe('native graph construction (memory)', () =>
  contract(async () => new InMemoryAgentPlatformStore()));
const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
describePg('native graph construction (isolated PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );

  it('upgrades byte limits without rewriting old artifacts and preserves the v1 database bound', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'native-graph-upgrade-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    for (const name of await readdir('migrations'))
      if (/^\d{4}_.*\.sql$/.test(name) && name < '0105')
        await cp(join('migrations', name), join(directory, name));
    const { pool, config } = await database(directory);
    const store = await historicalAgentStore(pool);
    const h = await seed(store, sourceOf(historic('declaration')));
    const old = await h.builder.build(actor, h.input);
    const before = (await pool.query('SELECT * FROM agent_artifact_revisions')).rows;
    // This test owns a disposable schema and intentionally rehearses a data-rewriting upgrade.
    await restoreHistoricalAgentSchema(pool);
    await migrate(pool, resolve('migrations'), config.schema, {
      allowUuidV7DataRewrite: true,
      allowRuntimeIdentityRename: true
    });
    expect((await pool.query('SELECT * FROM agent_artifact_revisions')).rows).toEqual(before);
    const source = graphSpec();
    source.instructions.system = 'x'.repeat(1_100_000);
    await h.author.updateDraft({
      tenantId: actor.tenantId,
      agentId: h.agent.id,
      expectedVersion: 1,
      actor: actor.userId,
      spec: source
    });
    const built = await h.builder.build(actor, { ...h.input, expectedDraftVersion: 2 });
    expect(Buffer.byteLength(built.artifact.nativeBundle!)).toBeGreaterThan(2 * 1024 * 1024);
    validateArtifactRevision(built.artifact);
    const restart = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const loaded = (await restart.getCandidateArtifactRevision(
      actor.tenantId,
      built.candidate.id
    ))!;
    expect(readNativeGraphPlan(built.candidate, loaded).definition).toEqual(source);
    await expect(
      pool.query('UPDATE agent_artifact_revisions SET builder_identity=$1 WHERE id=$2', [
        NATIVE_BUILD_VERSION,
        loaded.id
      ])
    ).rejects.toThrow('agent_artifact_native_bytes');
    expect(() =>
      validateArtifactRevision({ ...loaded, builderIdentity: NATIVE_BUILD_VERSION })
    ).toThrow();
    await expect(
      pool.query("UPDATE agent_artifact_revisions SET native_bundle=repeat('x',$1) WHERE id=$2", [
        NATIVE_GRAPH_BUNDLE_MAX_BYTES + 1,
        loaded.id
      ])
    ).rejects.toThrow('agent_artifact_native_bytes');
    expect(await store.getCandidateArtifactRevision(actor.tenantId, old.candidate.id)).toEqual(
      old.artifact
    );
  }, 30000);

  it('rolls back graph artifacts and construction records together on a late failure', async () => {
    const { pool } = await database();
    const h = await seed(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
    await pool.query(`CREATE FUNCTION fail_graph_build() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'graph build fault'; END $$;
      CREATE TRIGGER fail_graph_build BEFORE INSERT ON agent_construction_step_evidence FOR EACH ROW EXECUTE FUNCTION fail_graph_build()`);
    await expect(h.builder.construct(actor, h.input)).rejects.toThrow('graph build fault');
    for (const table of [
      'agent_candidates',
      'agent_artifact_revisions',
      'agent_candidate_artifacts',
      'agent_construction_runs'
    ])
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    await pool.query('DROP TRIGGER fail_graph_build ON agent_construction_step_evidence');
    const result = await h.builder.construct(actor, h.input);
    const restarted = new NativeAgentBuildService(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      async () => true
    );
    expect(await restarted.construct(actor, h.input)).toEqual({ ...result, replayed: true });
  });

  it('builds the original default page graph as a personal author and reports invalid graph data as 422', async () => {
    const { pool, config } = await database();
    const app = (
      await buildApp(configSchema.parse({ database: config, logging: { level: 'silent' } }))
    ).app;
    cleanup.push(() => app.close());
    const registration = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'graph-person@example.test', password: 'graph-person-password-123' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const raw = registration.headers['set-cookie'];
    const headers = { cookie: (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]! };
    const me = (await app.inject({ url: '/api/v1/me', headers })).json();
    await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [me.id]);
    await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [me.id]);
    const source = graphSpec();
    const create = async (spec: typeof source) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers,
        payload: { name: spec.metadata.name, spec }
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().id as string;
    };
    const id = await create(source);
    const payload = {
      expectedDraftVersion: 1,
      idempotencyKey: 'page-build',
      source: { kind: 'native', version: 'native/v1', native: {} }
    };
    const result = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/construction-runs?agentId=${id}`,
      headers,
      payload
    });
    expect(result.statusCode, result.body).toBe(202);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const candidate = (await store.getCandidate(me.tenantId, result.json().candidateId))!;
    const artifact = (await store.getCandidateArtifactRevision(me.tenantId, candidate.id))!;
    expect(readNativeGraphPlan(candidate, artifact).definition).toEqual(source);
    expect(await new AgentLifecycleService(store).admissionStatus(me.tenantId, candidate.id)).toBe(
      'pending'
    );
    const invalidSpec = structuredClone(source);
    invalidSpec.metadata.name = `${source.metadata.name} invalid`;
    const end = invalidSpec.graph.nodes.find((node) => node.kind === 'End')!;
    end.inputs[0]!.expression = { kind: 'ref', ref: { reference: 'end.result' } };
    const invalidId = await create(invalidSpec);
    for (const [url, body] of [
      [
        `/api/v1/agents/construction-runs?agentId=${invalidId}`,
        { ...payload, idempotencyKey: 'invalid-graph' }
      ],
      [`/api/v1/agents/candidates/build?agentId=${invalidId}`, { expectedDraftVersion: 1 }]
    ] as const) {
      const refused = await app.inject({ method: 'POST', url, headers, payload: body });
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().error.code).toBe('native_graph_invalid');
    }
  });
});
