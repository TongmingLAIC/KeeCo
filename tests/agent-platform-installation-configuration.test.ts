import { postgresEngine } from '@keeco/storage';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  InstallationConfigurationService,
  assertStoredInstallationConfiguration,
  decodePackageManifest,
  installationConfigurationDigest,
  newCandidateArtifactBinding,
  normalizeInstallationConfiguration,
  virtualInstallationConfiguration,
  type AgentPlatformStore,
  type ArtifactRevision,
  type InstallationConfigurationBinding,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 6 b-4e contract: installation desired configuration (legacy
 * GetInstallationConfiguration / UpsertInstallationConfiguration). Runs
 * identically against the in-memory and PostgreSQL adapters. The target
 * chain is installation → active release → revision → ArtifactExecution node
 * → candidate artifact manifest; the manifest operatorConfig schema gates
 * every binding.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const dg = (fill: string) => `sha256:${fill.repeat(64)}`;
const NOW = new Date('2026-09-18T00:00:00.000Z');
const ACTOR = { tenantId: 't1', userId: 'operator-1' };

const SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'support-bot', name: 'Support Bot' },
  instructions: { system: 'You help users.' },
  graph: {
    nodes: [
      { id: 'start', kind: 'llm', name: 'Start' },
      {
        id: 'runtime',
        kind: 'ArtifactExecution',
        name: 'Runtime',
        config: { artifactExecution: { entrypoint: 'server' } }
      }
    ],
    controlEdges: []
  },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

const SPEC_NO_ARTIFACT = {
  ...SPEC,
  graph: { nodes: [{ id: 'start', kind: 'llm', name: 'Start' }], controlEdges: [] }
};

const DECISION = {
  evidenceSetDigest: dg('e'),
  waiverSetDigest: dg('0'),
  policyRevision: 'policy/2026-09',
  attestationKeyId: 'key-2026-09',
  attestation: 'ATTESTED-BY-OPERATOR',
  actor: 'approver-1'
};

/** Baseline manifest plus one sensitive declaration for the secret paths. */
function manifestWithSensitive(): string {
  const base = baselinePackageManifestYaml('artifacttrace');
  if (base === null) throw new Error('baseline artifacttrace manifest missing');
  const sensitive = [
    '    - name: TLAIC_OPERATOR_API_KEY',
    '      type: string',
    '      required: false',
    "      default: ''",
    '      sensitive: true',
    '      changeImpact: restart'
  ].join('\n');
  return (
    base
      .replace('  configProjection:', `${sensitive}\n  configProjection:`)
      // The baseline ships an all-zeros placeholder image digest; admission-mode
      // decoding (what the service uses) requires a real non-zero sha256.
      .replace(`sha256:${'0'.repeat(64)}`, `sha256:${'a'.repeat(64)}`)
  );
}

const MANIFEST = manifestWithSensitive();
const MANIFEST_DIGEST = decodePackageManifest(MANIFEST).digest;

let artifactSeq = 0;

function makeArtifact(
  agentId: string,
  overrides: Partial<ArtifactRevision> = {}
): ArtifactRevision {
  // Unique digests per artifact: agent_artifact_revisions dedupes by digest,
  // so two seeded chains in one test must not collide.
  artifactSeq += 1;
  const d = `sha256:${artifactSeq.toString(16).padStart(8, '0').repeat(8)}`;
  return {
    id: 'arev-1',
    tenantId: 't1',
    agentId,
    sourceKind: 'oci',
    sourceRevision: d,
    sourceDigest: d,
    buildRequestDigest: d,
    buildPlanDigest: d,
    artifactReference: `registry.example.com/team/agent@${d}`,
    artifactDigest: d,
    runtimeManifest: MANIFEST,
    manifestDigest: MANIFEST_DIGEST,
    evidence: {
      sbom: d,
      provenance: d,
      signature: d,
      vulnerability: d,
      license: d,
      conformance: d
    },
    inspectionChecks: [],
    policyRevision: 'policy/2026-09',
    environmentFingerprint: dg('5'),
    builderIdentity: 'builder-1',
    revisionDigest: d,
    createdBy: 'api-direct',
    createdAt: NOW,
    ...overrides
  };
}

interface Harness {
  authoring: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  store: AgentPlatformStore;
  service: InstallationConfigurationService;
}

// Tenant-wide display-name uniqueness: repeated seeds in one harness need
// distinct names; the first seed keeps the historical name.
const seedNames = new WeakMap<Harness, number>();
function nextSeedName(h: Harness): string {
  const n = (seedNames.get(h) ?? 0) + 1;
  seedNames.set(h, n);
  return n === 1 ? 'Support Bot' : `Support Bot ${n}`;
}

async function seeded(h: Harness, options: { artifact?: boolean; manifestDigest?: string } = {}) {
  const withArtifact = options.artifact ?? true;
  const name = nextSeedName(h);
  const base = withArtifact ? SPEC : SPEC_NO_ARTIFACT;
  const { agent } = await h.authoring.createAgent({
    tenantId: 't1',
    name,
    actor: 'author-1',
    // The draft metadata name is the view name — it must match the row name.
    spec: { ...base, metadata: { ...base.metadata, name } }
  });
  const { candidate } = await h.lifecycle.createCandidate({
    tenantId: 't1',
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  const { revision } = await recordApprovalFixture(h.store, h.lifecycle, {
    tenantId: 't1',
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  const artifact = makeArtifact(agent.id, {
    id: `arev-${agent.id}`,
    ...(options.manifestDigest !== undefined ? { manifestDigest: options.manifestDigest } : {})
  });
  await h.store.createOrGetArtifactRevision(artifact);
  await h.store.insertCandidateArtifactBinding(
    newCandidateArtifactBinding(candidate, artifact, NOW)
  );
  const { release } = await h.lifecycle.publishRelease({
    tenantId: 't1',
    agentId: agent.id,
    revisionId: revision.id,
    channel: 'stable',
    actor: 'publisher-1'
  });
  const installation = await h.lifecycle.install({
    tenantId: 't1',
    agentId: agent.id,
    releaseId: release.id,
    actor: 'operator-1'
  });
  return { agent, candidate, revision, release, installation };
}

const LOG_LEVEL: InstallationConfigurationBinding = {
  name: 'TLAIC_OPERATOR_LOG_LEVEL',
  value: 'debug',
  secretRef: ''
};
const MAX_CONCURRENT: InstallationConfigurationBinding = {
  name: 'TLAIC_OPERATOR_MAX_CONCURRENT',
  value: '8',
  secretRef: ''
};

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`installation configuration (${label})`, () => {
    it('answers the virtual generation-0 configuration with the manifest schema', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      const view = await h.service.getInstallationConfiguration(ACTOR, {
        installationId: installation.id,
        environmentId: 'production'
      });
      expect(view.desired.generation).toBe(0);
      expect(view.desired.configuration).toEqual([]);
      expect(view.desired.specDigest).toBe(installationConfigurationDigest(view.desired));
      expect(view.schema.map((entry) => entry.name)).toEqual([
        'TLAIC_OPERATOR_LOG_LEVEL',
        'TLAIC_OPERATOR_MAX_CONCURRENT',
        'TLAIC_OPERATOR_WORKSPACE_LABEL',
        'TLAIC_OPERATOR_API_KEY'
      ]);
      const apiKey = view.schema.find((entry) => entry.name === 'TLAIC_OPERATOR_API_KEY');
      expect(apiKey?.sensitive).toBe(true);
    });

    it('upserts under generation CAS, keeps createdBy and replays the stored row', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      const first = await h.service.updateInstallationConfiguration(ACTOR, {
        installationId: installation.id,
        environmentId: 'production',
        expectedGeneration: 0,
        configuration: [MAX_CONCURRENT, LOG_LEVEL]
      });
      expect(first.desired.generation).toBe(1);
      // Bindings are stored sorted by name.
      expect(first.desired.configuration.map((binding) => binding.name)).toEqual([
        'TLAIC_OPERATOR_LOG_LEVEL',
        'TLAIC_OPERATOR_MAX_CONCURRENT'
      ]);
      expect(first.desired.specDigest).toBe(installationConfigurationDigest(first.desired));
      expect(first.desired.createdBy).toBe('operator-1');
      expect(first.desired.updatedBy).toBe('operator-1');

      const second = await h.service.updateInstallationConfiguration(
        { tenantId: 't1', userId: 'operator-2' },
        {
          installationId: installation.id,
          environmentId: 'production',
          expectedGeneration: 1,
          configuration: [LOG_LEVEL]
        }
      );
      expect(second.desired.generation).toBe(2);
      expect(second.desired.configuration).toEqual([LOG_LEVEL]);
      expect(second.desired.createdBy).toBe('operator-1');
      expect(second.desired.updatedBy).toBe('operator-2');

      const read = await h.service.getInstallationConfiguration(ACTOR, {
        installationId: installation.id,
        environmentId: 'production'
      });
      expect(read.desired).toEqual(second.desired);
      // Environments are isolated rows.
      const staging = await h.service.getInstallationConfiguration(ACTOR, {
        installationId: installation.id,
        environmentId: 'staging'
      });
      expect(staging.desired.generation).toBe(0);
    });

    it('rejects a stale expectedGeneration with the 409 conflict code', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      await h.service.updateInstallationConfiguration(ACTOR, {
        installationId: installation.id,
        environmentId: 'production',
        expectedGeneration: 0,
        configuration: [LOG_LEVEL]
      });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          installationId: installation.id,
          environmentId: 'production',
          expectedGeneration: 0,
          configuration: [MAX_CONCURRENT]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_generation_conflict' });
    });

    it('validates bindings against the manifest schema', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      const target = {
        installationId: installation.id,
        environmentId: 'production',
        expectedGeneration: 0
      };
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'UNKNOWN_KEY', value: 'x', secretRef: '' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_unknown' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [LOG_LEVEL, { ...LOG_LEVEL }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_duplicate' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [
            { name: 'TLAIC_OPERATOR_LOG_LEVEL', value: 'x', secretRef: 'secret://ops/a' }
          ]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_value_invalid' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'TLAIC_OPERATOR_LOG_LEVEL', value: '', secretRef: '' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_value_invalid' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'TLAIC_OPERATOR_MAX_CONCURRENT', value: 'abc', secretRef: '' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_value_invalid' });
    });

    it('enforces governed secret references for sensitive declarations', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      const target = {
        installationId: installation.id,
        environmentId: 'production',
        expectedGeneration: 0
      };
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'TLAIC_OPERATOR_API_KEY', value: 'plain', secretRef: '' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_secret_invalid' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'TLAIC_OPERATOR_API_KEY', value: '', secretRef: 'not-a-ref' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_secret_invalid' });
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          ...target,
          configuration: [{ name: 'TLAIC_OPERATOR_LOG_LEVEL', value: '', secretRef: 'BAD REF' }]
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_secret_invalid' });
      const ok = await h.service.updateInstallationConfiguration(ACTOR, {
        ...target,
        configuration: [
          { name: 'TLAIC_OPERATOR_API_KEY', value: '', secretRef: 'secret://ops/api-key' }
        ]
      });
      expect(ok.desired.configuration[0]?.secretRef).toBe('secret://ops/api-key');
    });

    it('fails bounded across the target resolution chain', async () => {
      const h = await make();
      const { installation, release } = await seeded(h);
      const plain = await seeded(h, { artifact: false });
      await expect(
        h.service.getInstallationConfiguration(ACTOR, {
          installationId: 'ins_missing',
          environmentId: 'production'
        })
      ).rejects.toMatchObject({ code: 'agent_installation_not_found' });
      await expect(
        h.service.getInstallationConfiguration(ACTOR, {
          installationId: plain.installation.id,
          environmentId: 'production'
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_not_supported' });
      await h.lifecycle.revokeRelease({
        tenantId: 't1',
        releaseId: release.id,
        reasonCode: 'retired',
        actor: 'approver-1'
      });
      await expect(
        h.service.getInstallationConfiguration(ACTOR, {
          installationId: installation.id,
          environmentId: 'production'
        })
      ).rejects.toMatchObject({ code: 'agent_release_not_found' });
    });

    it('rejects a manifest digest mismatch with the 409 code', async () => {
      const h = await make();
      const { installation } = await seeded(h, { manifestDigest: dg('9') });
      await expect(
        h.service.getInstallationConfiguration(ACTOR, {
          installationId: installation.id,
          environmentId: 'production'
        })
      ).rejects.toMatchObject({ code: 'installation_manifest_digest_mismatch' });
    });

    it('rejects a stored row whose digest no longer matches its content', async () => {
      const h = await make();
      const { installation } = await seeded(h);
      const tampered = {
        ...virtualInstallationConfiguration('t1', installation.id, 'production'),
        generation: 1,
        configuration: [LOG_LEVEL],
        // Valid format, wrong content: the digest commits to different data.
        specDigest: installationConfigurationDigest({
          installationId: installation.id,
          environmentId: 'production',
          configuration: [MAX_CONCURRENT]
        })
      };
      await h.store.putInstallationConfiguration(tampered, 0);
      await expect(
        h.service.getInstallationConfiguration(ACTOR, {
          installationId: installation.id,
          environmentId: 'production'
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_corrupt' });
    });

    it('rejects an empty target before hitting the store', async () => {
      const h = await make();
      await expect(
        h.service.updateInstallationConfiguration(ACTOR, {
          installationId: ' ',
          environmentId: 'production',
          expectedGeneration: 0,
          configuration: []
        })
      ).rejects.toMatchObject({ code: 'installation_configuration_target_invalid' });
      await expect(
        h.service.getInstallationConfiguration(ACTOR, { installationId: '', environmentId: ' ' })
      ).rejects.toMatchObject({ code: 'installation_configuration_target_invalid' });
    });
  });
}

contractSuite('memory', () => {
  const store = new InMemoryAgentPlatformStore();
  return Promise.resolve({
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    service: new InstallationConfigurationService(store)
  });
});

contractSuite('sqlite', async () => {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return {
    authoring: new AgentAuthoringService(store),
    lifecycle: new AgentLifecycleService(store),
    store,
    service: new InstallationConfigurationService(store)
  };
});

describe('installation configuration domain', () => {
  it('normalizes bindings: trims, validates and sorts by name', () => {
    const schema = decodePackageManifest(MANIFEST).operatorConfig;
    const normalized = normalizeInstallationConfiguration(
      [{ ...MAX_CONCURRENT, value: ' 12 ' }, { ...LOG_LEVEL }],
      schema
    );
    expect(normalized.map((binding) => binding.name)).toEqual([
      'TLAIC_OPERATOR_LOG_LEVEL',
      'TLAIC_OPERATOR_MAX_CONCURRENT'
    ]);
    expect(normalized[1]?.value).toBe('12');
  });

  it('digest omits empty value/secretRef keys and is order-insensitive', () => {
    const sorted = installationConfigurationDigest({
      installationId: 'ins_1',
      environmentId: 'production',
      configuration: [LOG_LEVEL, MAX_CONCURRENT]
    });
    const reversed = installationConfigurationDigest({
      installationId: 'ins_1',
      environmentId: 'production',
      configuration: [MAX_CONCURRENT, LOG_LEVEL]
    });
    expect(sorted).toBe(reversed);
    const otherEnvironment = installationConfigurationDigest({
      installationId: 'ins_1',
      environmentId: 'staging',
      configuration: [LOG_LEVEL, MAX_CONCURRENT]
    });
    expect(otherEnvironment).not.toBe(sorted);
  });

  it('virtual row carries generation 0 and the epoch timestamps', () => {
    const virtual = virtualInstallationConfiguration('t1', 'ins_1', 'production');
    expect(virtual.generation).toBe(0);
    expect(virtual.configuration).toEqual([]);
    expect(virtual.createdBy).toBe('');
    expect(virtual.createdAt.toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(virtual.specDigest).toBe(installationConfigurationDigest(virtual));
    expect(() =>
      assertStoredInstallationConfiguration(virtual, 't1', 'ins_1', 'production')
    ).not.toThrow();
    expect(() =>
      assertStoredInstallationConfiguration(virtual, 't1', 'ins_2', 'production')
    ).toThrowError(expect.objectContaining({ code: 'installation_configuration_corrupt' }));
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('installation configuration (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new AgentAuthoringService(store),
      lifecycle: new AgentLifecycleService(store),
      store,
      service: new InstallationConfigurationService(store)
    };
  }

  contractSuite('pg', makePg);

  it('enforces the generation CAS at the database level', async () => {
    const h = await makePg();
    const { installation } = await seeded(h);
    await h.service.updateInstallationConfiguration(ACTOR, {
      installationId: installation.id,
      environmentId: 'production',
      expectedGeneration: 0,
      configuration: [LOG_LEVEL]
    });
    const stored = await h.store.getInstallationConfiguration('t1', installation.id, 'production');
    expect(stored?.generation).toBe(1);
    await expect(
      h.store.putInstallationConfiguration(
        { ...stored!, generation: 2, configuration: [MAX_CONCURRENT] },
        0
      )
    ).rejects.toMatchObject({ code: 'installation_configuration_generation_conflict' });
  });
});

import { baselinePackageManifestYaml } from './fixtures/legacy-package-manifests.js';
