import {
  AgentAuthoringService,
  ConstructionService,
  InMemoryAgentPlatformStore,
  marshalConstructionSource,
  parseAgentSpec,
  unmarshalConstructionSource,
  type AgentPlatformStore,
  type AgentSpec,
  type ConstructionCoordinator,
  type ConstructionSource,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

/**
 * P12c batch 6 b-1 construction (build plane) contract: the supported source
 * adapters, the run state machine, idempotent start, draft-drift blocking,
 * bounded artifact-build retry and the sensitive-material gates. Runs
 * identically against the in-memory and PostgreSQL adapters. No build
 * sandbox is attached: artifact supply-chain steps must fail bounded
 * (artifact_build_unavailable + retry), never fabricate a build.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

const ARTIFACT_SPEC: AgentSpec = parseAgentSpec({
  ...SPEC,
  dependencyRequirements: [
    { id: 'runtime', kind: 'artifact', revisionDigest: `sha256:${'b'.repeat(64)}` }
  ]
});

const GIT_SOURCE: Extract<ConstructionSource, { kind: 'git' }> = {
  kind: 'git',
  version: 'git/v2',
  git: {
    repositoryUrl: 'https://git.example.com/team/agent.git',
    commitSha: 'c'.repeat(40),
    subdirectory: ''
  }
};

class ManualCoordinator implements ConstructionCoordinator {
  readonly dispatched: string[] = [];
  dispatch(key: string): void {
    this.dispatched.push(key);
  }
}

const STOP = new Error('stop-execution-loop');

interface Harness {
  authoring: AgentAuthoringService;
  construction: ConstructionService;
  coordinator: ManualCoordinator;
  store: AgentPlatformStore;
}

function makeHarness(store: AgentPlatformStore): Harness {
  const coordinator = new ManualCoordinator();
  const construction = new ConstructionService(store, {
    coordinator,
    sleep: () => Promise.reject(STOP)
  });
  return { authoring: new AgentAuthoringService(store), construction, coordinator, store };
}

async function agentWithDraft(h: Harness, spec: unknown = SPEC, tenantId = 't1') {
  const { agent } = await h.authoring.createAgent({
    tenantId,
    name: 'Support Bot',
    actor: 'author-1',
    spec
  });
  const draft = await h.authoring.getDraft(tenantId, agent.id);
  return { agent, draft };
}

const NATIVE_REQUEST = { kind: 'native', version: 'native/v1', native: {} } as const;

async function startNative(h: Harness, agentId: string, key = 'construction-1') {
  return h.construction.startConstruction(
    { tenantId: 't1', userId: 'author-1' },
    {
      agentId,
      expectedDraftVersion: 1,
      idempotencyKey: key,
      source: NATIVE_REQUEST
    }
  );
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`agent construction (${label})`, () => {
    it('runs the native chain to succeeded and mints a candidate', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const { run, replayed } = await startNative(h, agent.id);
      expect(replayed).toBe(false);
      expect(h.coordinator.dispatched).toEqual([`construction:t1:${run.id}`]);

      await h.construction.executeConstruction('t1', run.id);

      const done = await h.construction.getConstruction('t1', agent.id, run.id);
      expect(done.status).toBe('succeeded');
      expect(done.candidateId).not.toBeNull();
      const candidate = await h.store.getCandidate('t1', done.candidateId as string);
      expect(candidate?.behaviorDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(candidate?.requiredSuites).toContain('workflow-static');
      // The candidate write CAS-bumped the draft.
      expect((await h.authoring.getDraft('t1', agent.id)).version).toBe(2);
      const items = await h.construction.listResolutionItems('t1', agent.id, run.id);
      expect(items).toEqual([]);
    });

    it('replays start by idempotency key and rejects fingerprint drift', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const first = await startNative(h, agent.id);
      const replay = await startNative(h, agent.id);
      expect(replay.replayed).toBe(true);
      expect(replay.run.id).toBe(first.run.id);
      await expect(
        h.construction.startConstruction(
          { tenantId: 't1', userId: 'author-1' },
          {
            agentId: agent.id,
            expectedDraftVersion: 99,
            idempotencyKey: 'construction-1',
            source: NATIVE_REQUEST
          }
        )
      ).rejects.toMatchObject({ code: 'construction_idempotency_conflict' });
      // A different key never collides.
      const other = await startNative(h, agent.id, 'construction-2');
      expect(other.run.id).not.toBe(first.run.id);
    });

    it('rejects a stale expected draft version at start', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      await expect(
        h.construction.startConstruction(
          { tenantId: 't1', userId: 'author-1' },
          {
            agentId: agent.id,
            expectedDraftVersion: 7,
            idempotencyKey: 'stale-1',
            source: NATIVE_REQUEST
          }
        )
      ).rejects.toMatchObject({ code: 'construction_draft_version_conflict' });
    });

    it('blocks the run when the draft drifts mid-flight', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const { run } = await startNative(h, agent.id);
      await h.authoring.updateDraft({
        tenantId: 't1',
        agentId: agent.id,
        expectedVersion: 1,
        spec: { ...SPEC, instructions: { system: 'Edited while building.' } },
        actor: 'author-1'
      });
      await h.construction.executeConstruction('t1', run.id);
      const done = await h.construction.getConstruction('t1', agent.id, run.id);
      expect(done.status).toBe('blocked');
      expect(done.lastErrorCode).toBe('construction_draft_version_conflict');
      expect(await h.construction.listConstructions('t1', agent.id, undefined, 10)).toHaveLength(1);
    });

    it('ends a git source without a manifest in needs_resolution', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const { run } = await h.construction.startConstruction(
        { tenantId: 't1', userId: 'author-1' },
        {
          agentId: agent.id,
          expectedDraftVersion: 1,
          idempotencyKey: 'git-1',
          source: GIT_SOURCE
        }
      );
      await h.construction.executeConstruction('t1', run.id);
      const done = await h.construction.getConstruction('t1', agent.id, run.id);
      expect(done.status).toBe('needs_resolution');
      const items = await h.construction.listResolutionItems('t1', agent.id, run.id);
      expect(items.map((item) => item.code)).toEqual(['git_native_manifest_missing']);
    });

    it('rejects retired OCI sources before persisting or dispatching a run', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const source: ConstructionSource = {
        kind: 'oci',
        version: 'oci/v1',
        oci: {
          reference: `registry.example.com/team/agent@sha256:${'a'.repeat(64)}`,
          inputReference: '',
          acquisition: 'registry',
          registryAuthenticationRequired: false,
          manifest: ARTIFACT_SPEC,
          manifestDraftDigest: ''
        }
      };
      await expect(
        h.construction.startConstruction(
          { tenantId: 't1', userId: 'author-1' },
          {
            agentId: agent.id,
            expectedDraftVersion: 1,
            idempotencyKey: 'oci-1',
            // @ts-expect-error Retired clients may still send the archival source envelope.
            source
          }
        )
      ).rejects.toMatchObject({ code: 'construction_source_invalid' });
      expect(h.coordinator.dispatched).toEqual([]);
      expect(await h.construction.listConstructions('t1', agent.id, undefined, 20)).toEqual([]);
    });

    it('releases an artifact-pending git source for bounded retry without a sandbox', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      const source: ConstructionSource = {
        kind: 'git',
        version: 'git/v2',
        git: {
          repositoryUrl: 'https://git.example.com/team/agent.git',
          commitSha: 'd'.repeat(40),
          subdirectory: '',
          buildPlan: { kind: 'dockerfile', descriptorPath: 'Dockerfile' },
          manifest: ARTIFACT_SPEC as AgentSpec
        }
      };
      const { run } = await h.construction.startConstruction(
        { tenantId: 't1', userId: 'author-1' },
        {
          agentId: agent.id,
          expectedDraftVersion: 1,
          idempotencyKey: 'git-build-1',
          source
        }
      );
      await expect(h.construction.executeConstruction('t1', run.id)).rejects.toThrow(STOP);
      const pending = await h.construction.getConstruction('t1', agent.id, run.id);
      expect(pending.status).toBe('building_artifacts');
      expect(pending.lastErrorCode).toBe('artifact_build_unavailable');
      expect(pending.attemptCount).toBe(1);
      expect(pending.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    });

    it('rejects untrusted source input at start', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h);
      await expect(
        h.construction.startConstruction(
          { tenantId: 't1', userId: 'author-1' },
          {
            agentId: agent.id,
            expectedDraftVersion: 1,
            idempotencyKey: 'evil-1',
            source: {
              kind: 'git',
              version: 'git/v2',
              git: {
                repositoryUrl: 'http://git.example.com/team/agent.git',
                commitSha: 'c'.repeat(40),
                subdirectory: ''
              }
            }
          }
        )
      ).rejects.toMatchObject({ code: 'construction_invalid' });
    });

    it('keeps the source wire round-trip byte and digest stable', async () => {
      const h = await make();
      void h;
      const source: ConstructionSource = {
        kind: 'git',
        version: 'git/v2',
        git: {
          repositoryUrl: 'https://git.example.com/team/agent.git',
          commitSha: 'e'.repeat(40),
          subdirectory: 'services/agent',
          buildPlan: { kind: 'buildpacks', descriptorPath: 'project.toml' },
          manifest: parseAgentSpec(SPEC)
        }
      };
      const body = marshalConstructionSource(source);
      const decoded = unmarshalConstructionSource(body);
      expect(marshalConstructionSource(decoded)).toBe(body);
    });

    it('rejects sensitive material embedded in the draft spec', async () => {
      const h = await make();
      const { agent } = await agentWithDraft(h, {
        ...SPEC,
        graph: {
          nodes: [{ id: 'start', kind: 'llm', name: 'Start', config: { password: 'hunter2' } }],
          controlEdges: []
        }
      });
      await expect(startNative(h, agent.id)).rejects.toMatchObject({
        code: 'construction_invalid'
      });
    });
  });
}

contractSuite('memory', () => Promise.resolve(makeHarness(new InMemoryAgentPlatformStore())));

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('agent construction (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = 'oci_retirement_' + randomBytes(8).toString('hex');
    const database = boundedTestDatabase(fileConfig.database, schema);
    const pool = createPool(database, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    return makeHarness(
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    );
  }

  contractSuite('pg', makePg);
});

describe('retired OCI archive boundary', () => {
  it('preserves opaque historical drafts during snapshot round trips without exposing draft operations', () => {
    const store = new InMemoryAgentPlatformStore();
    const history = new Map([
      ['tenant:agent', { version: 3, digest: 'historical', canonicalJson: '{}' }]
    ]);
    store.restore({ runtimePackageDrafts: history });
    const restored = new InMemoryAgentPlatformStore();
    restored.restore(store.snapshot());
    expect(restored.snapshot().runtimePackageDrafts).toEqual(history);
    for (const method of [
      'getRuntimePackageDraft',
      'createRuntimePackageDraft',
      'saveRuntimePackageDraft',
      'getRuntimePackageDraftByDigest'
    ])
      expect(method in restored).toBe(false);
  });
});

it.each([
  'accepted',
  'parsing',
  'resolving_dependencies',
  'building_artifacts',
  'validating'
] as const)('cannot resume a historical OCI run from %s', async (status) => {
  const store = new InMemoryAgentPlatformStore();
  const h = makeHarness(store);
  const { agent } = await agentWithDraft(h);
  const { run } = await startNative(h, agent.id);
  const snapshot = structuredClone(store.snapshot());
  const inputs = snapshot.constructionInputs as Map<
    string,
    import('@keeco/agent-platform').ConstructionInput
  >;
  const runs = snapshot.constructionRuns as Map<
    string,
    import('@keeco/agent-platform').ConstructionRun
  >;
  for (const [key, input] of inputs)
    inputs.set(key, {
      ...input,
      source: {
        kind: 'oci',
        version: 'oci/v1',
        oci: {
          reference: 'registry.example.com/retired@sha256:' + 'a'.repeat(64),
          inputReference: '',
          acquisition: 'registry',
          registryAuthenticationRequired: false,
          manifestDraftDigest: ''
        }
      }
    });
  for (const [key, saved] of runs) runs.set(key, { ...saved, status });
  store.restore(snapshot);
  let buildCalls = 0;
  const construction = new ConstructionService(store, {
    buildSandbox: {
      build: async () => {
        buildCalls++;
        throw new Error('retired OCI must never reach the sandbox');
      }
    }
  });
  await construction.executeConstruction('t1', run.id);
  const result = await construction.getConstruction('t1', agent.id, run.id);
  expect(result).toMatchObject({
    status: 'failed_permanent',
    lastErrorCode: 'construction_source_invalid',
    candidateId: null
  });
  expect(buildCalls).toBe(0);
  expect(await store.getArtifactRevisionForConstruction('t1', run.id)).toBeNull();
});
