/**
 * R06 native profile compilation wired into the install/update chain:
 * enable mounts the COMPILER's entry list (never a synthetic roster), the
 * sealed configuration revision persists desired/validated/effective
 * distinctly, and configure follows the P07 switch discipline — config-only
 * changes apply IN PLACE through the Loader update channel, roster changes
 * follow prepare-candidate → durable commit → switch → retire, and
 * user-submitted assets are refused when they carry executable expressions
 * or reference modules outside the installed closure.
 *
 * P07 additions: configure without a live association reports `pending`
 * with effective_at NULL (never a fabricated applied/effective), a failed
 * retire after the committed switch stays applied with a durable cleanup
 * task, and reconcileInstallations converges the committed head through
 * the crash window (durable commit landed, in-process switch died) and the
 * live-stale gap.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these against a
 * throwaway schema and a throwaway package-store root.
 */
import { approvePluginFixture } from './helpers/plugin-trust-fixture.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import { PackageStore } from '@keeco/harness';
import {
  HarnessInstallationService,
  archiveFromEntries,
  type HarnessEntrySnapshot,
  type PluginInstallationRecord,
  type PluginPackageRecord,
  type PluginPlatformStore
} from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `profile_chain_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

/** One generation record the fake bootstrap holds (P07 surface included). */
class RecordingGeneration {
  private readonly overlay = new Map<string, unknown>();
  constructor(
    readonly id: string,
    readonly publicationId: string,
    readonly entries: readonly HarnessEntrySnapshot[],
    private readonly onUpdate: (entryId: string, config: unknown) => void
  ) {}
  get spec(): { entries: readonly HarnessEntrySnapshot[] } {
    return { entries: this.entries };
  }
  mountedEntries(): readonly HarnessEntrySnapshot[] {
    return this.entries.map((entry) =>
      this.overlay.has(entry.id) ? { ...entry, config: this.overlay.get(entry.id) } : entry
    );
  }
  async updateEntryConfig(entryId: string, config: unknown): Promise<void> {
    if (!this.entries.some((entry) => entry.id === entryId))
      throw new Error(`entry ${entryId} is not part of this generation`);
    this.overlay.set(entryId, config);
    this.onUpdate(entryId, config);
  }
}

/**
 * Records mounts; holds one live generation per installation plus the P07
 * candidate/switch/retire discipline, mirroring the real bootstrap's
 * resource keys. Fixture knobs: `failReleaseGenerations` (a retire/release
 * that cannot confirm) and `failNextSwitch` (the crash window — the
 * in-process switch dies after the durable commit).
 */
class RecordingBootstrap {
  readonly mounts: {
    publicationId: string;
    installationId?: string;
    entries: readonly HarnessEntrySnapshot[];
  }[] = [];
  readonly candidateMounts: {
    publicationId: string;
    installationId: string;
    candidateId: string;
    entries: readonly HarnessEntrySnapshot[];
  }[] = [];
  readonly switches: { installationId: string; candidateId: string; publicationId: string }[] = [];
  readonly updates: { entryId: string; config: unknown }[] = [];
  readonly releasedGenerations: string[] = [];
  /** Test-only failure injection: these generation ids fail to release. */
  readonly failReleaseGenerations = new Set<string>();
  /** Test-only crash window: switchInstallation throws this message once. */
  failNextSwitch: string | null = null;
  constructor(readonly ownerId = 'chain-owner') {}
  failNextCandidate: string | null = null;
  private live: RecordingGeneration | undefined;
  private readonly candidates = new Map<string, RecordingGeneration>();
  private readonly retiring = new Map<string, RecordingGeneration>();
  private sequence = 0;

  get activeGeneration(): undefined {
    return undefined;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async mount(request: any): Promise<{ id: string; publicationId: string }> {
    this.mounts.push(request);
    this.live = new RecordingGeneration(
      `gen-${++this.sequence}`,
      request.publicationId,
      request.entries,
      (entryId, config) => this.updates.push({ entryId, config })
    );
    return { id: this.live.id, publicationId: this.live.publicationId };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async mountCandidate(request: any): Promise<{ id: string; publicationId: string }> {
    if (this.failNextCandidate) {
      const failure = this.failNextCandidate;
      this.failNextCandidate = null;
      throw new Error(failure);
    }
    if (request.installationId === undefined) throw new Error('candidate requires installationId');
    const key = `candidate:${request.installationId}:${request.candidateId}`;
    const existing = this.candidates.get(key);
    if (existing) {
      if (existing.publicationId !== request.publicationId)
        throw new Error(`candidate key ${key} already holds another publication`);
      return existing;
    }
    this.candidateMounts.push(request);
    const candidate = new RecordingGeneration(
      `gen-${++this.sequence}`,
      request.publicationId,
      request.entries,
      (entryId, config) => this.updates.push({ entryId, config })
    );
    this.candidates.set(key, candidate);
    return candidate;
  }

  switchInstallation(
    installationId: string,
    candidateId: string,
    committed: { readonly publicationId: string }
  ): { readonly previousGenerationId: string | undefined } {
    if (this.failNextSwitch !== null) {
      const message = this.failNextSwitch;
      this.failNextSwitch = null;
      throw new Error(message);
    }
    const key = `candidate:${installationId}:${candidateId}`;
    const candidate = this.candidates.get(key);
    if (!candidate) throw new Error(`no candidate ${candidateId} for ${installationId}`);
    if (candidate.publicationId !== committed.publicationId)
      throw new Error('candidate publication does not match the durable commit');
    this.candidates.delete(key);
    const previous = this.live;
    this.live = candidate;
    if (previous) this.retiring.set(previous.id, previous);
    this.switches.push({ installationId, candidateId, publicationId: committed.publicationId });
    return { previousGenerationId: previous?.id };
  }

  async releaseGeneration(
    generationId: string
  ): Promise<{ released: boolean; errors: readonly string[] } | null> {
    const held = this.retiring.get(generationId) ?? this.findHeld(generationId);
    if (!held) return null;
    if (this.failReleaseGenerations.has(generationId))
      return { released: false, errors: ['simulated retire release failure'] };
    this.retiring.delete(generationId);
    if (held === this.live) this.live = undefined;
    this.releasedGenerations.push(generationId);
    return { released: true, errors: [] };
  }

  private findHeld(generationId: string): RecordingGeneration | undefined {
    if (this.live?.id === generationId) return this.live;
    for (const candidate of this.candidates.values())
      if (candidate.id === generationId) return candidate;
    return undefined;
  }

  installationGeneration(): RecordingGeneration | undefined {
    return this.live;
  }

  async releaseInstallation(): Promise<{ released: boolean; errors: readonly string[] }> {
    this.live = undefined;
    return { released: true, errors: [] };
  }

  async acquire(): Promise<Record<string, never>> {
    return {};
  }
}

interface Chain {
  pool: Pool;
  store: PluginPlatformStore;
  service: HarnessInstallationService;
  bootstrap: RecordingBootstrap;
  installationId: string;
  contentDigest: string;
  createService: (bootstrap: RecordingBootstrap) => HarnessInstallationService;
}

/**
 * One Bundle (@keeco/test-widget with a declared entry `widget`) +
 * its installation row, real installed content, and the wired service.
 */
async function buildChain(caseId: string): Promise<Chain> {
  const pool = await freshSchema();
  const storeRoot = await mkdtemp(join(tmpdir(), `keeco-profile-chain-${caseId}-`));
  cleanup.push(() => rm(storeRoot, { recursive: true, force: true }));
  let packageRecord: PluginPackageRecord = {
    id: `${caseId}-pkg`,
    tenantId: 't',
    sourceNamespace: 'keeco',
    packageKey: 'test-widget',
    version: '1.0.0',
    digest: 'sha256:' + 'b'.repeat(64),
    kind: 'tool',
    trust: 'trusted',
    manifest: {
      name: '@keeco/test-widget',
      version: '1.0.0',
      main: 'index.js',
      keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } } }
    },
    dependencies: [],
    status: 'available',
    createdAt: new Date().toISOString()
  };
  const installation: PluginInstallationRecord = {
    id: `${caseId}-install`,
    tenantId: 't',
    packageId: packageRecord.id,
    scopeKind: 'tenant',
    scopeId: 't',
    desiredState: 'disabled',
    observedState: 'installed_disabled',
    controlVersion: 1,
    idempotencyKey: `${caseId}-install-key`,
    activatedAt: null,
    revokedAt: null,
    revokeReason: null,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  await pool.query(
    `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version, digest, kind, trust, manifest, dependencies)
     VALUES ($1, 't', 'keeco', 'test-widget', '1.0.0', $2, 'tool', 'trusted', $3::jsonb, '[]'::jsonb)`,
    [packageRecord.id, packageRecord.digest, JSON.stringify(packageRecord.manifest)]
  );
  await pool.query(
    `INSERT INTO plugin_installations
       (id, tenant_id, package_id, scope_kind, scope_id, desired_state, observed_state, control_version, idempotency_key)
     VALUES ($1, 't', $2, 'tenant', 't', 'disabled', 'installed_disabled', 1, $3)`,
    [installation.id, packageRecord.id, installation.idempotencyKey]
  );
  const store = {
    findInstallation: async (tenantId: string, id: string) =>
      tenantId === installation.tenantId && id === installation.id ? installation : undefined,
    findPackage: async (tenantId: string, id: string) =>
      tenantId === packageRecord.tenantId && id === packageRecord.id ? packageRecord : undefined,
    findPackageVersion: async () => undefined
  } as unknown as PluginPlatformStore;
  const bootstrap = new RecordingBootstrap();
  const service = new HarnessInstallationService({
    pool,
    store,
    packageStore: new PackageStore(storeRoot),
    bootstrap,
    ownerId: bootstrap.ownerId,
    fence: `${caseId}-fence`,
    actor: `${caseId}-actor`,
    role: 'api'
  });
  const installed = await service.installPackageContent(
    { name: '@keeco/test-widget', version: '1.0.0', trust: 'trusted' },
    archiveFromEntries([
      {
        path: 'package.json',
        bytes: Buffer.from(JSON.stringify(packageRecord.manifest))
      },
      {
        path: 'cordis.patch.yml',
        bytes: Buffer.from('- insert:\n    - id: widget\n      name: "@keeco/test-widget"\n')
      },
      {
        path: 'index.js',
        bytes: Buffer.from('export default { name: "test-widget", apply() {} };\n')
      }
    ])
  );
  // This is deployment-owned fixture code: seal the installed bytes and
  // provision the organization/allowlist explicitly, like the runtime gate.
  packageRecord = { ...packageRecord, contentDigest: installed.contentDigest };
  await pool.query('UPDATE plugin_packages SET content_digest=$2 WHERE id=$1', [
    packageRecord.id,
    installed.contentDigest
  ]);
  await approvePluginFixture(pool, 't', packageRecord.id);
  return {
    pool,
    service,
    bootstrap,
    installationId: installation.id,
    contentDigest: installed.contentDigest,
    store,
    createService: (nextBootstrap) =>
      new HarnessInstallationService({
        pool,
        store,
        packageStore: new PackageStore(storeRoot),
        bootstrap: nextBootstrap,
        ownerId: nextBootstrap.ownerId,
        fence: `${nextBootstrap.ownerId}-fence`,
        actor: 'recovery',
        role: 'api'
      })
  };
}

async function enable(chain: Chain, key: string, asset?: string, expectedControlVersion = 1) {
  return chain.service.enable({
    installationId: chain.installationId,
    tenantId: 't',
    expectedControlVersion,
    idempotencyKey: key,
    ...(asset !== undefined ? { configurationAsset: asset } : {})
  });
}

async function configure(chain: Chain, key: string, expectedControlVersion: number, asset: string) {
  return chain.service.configure({
    installationId: chain.installationId,
    tenantId: 't',
    expectedControlVersion,
    idempotencyKey: key,
    configurationAsset: asset
  });
}

const CONFIG_ASSET = ['-', '  id: widget', '  config:', '    greeting: hi'].join('\n');
const ROSTER_ASSET = [
  '- insert:',
  '    - id: widget-extra',
  '      name: "@keeco/test-widget"'
].join('\n');

describePg('R06.1 — enable compiles the profile and mounts the compiler output', () => {
  it('mounts the declared entries, persists an effective revision, and marks the desired state', async () => {
    const chain = await buildChain('r06-enable');
    const outcome = await enable(chain, 'r06-enable-key');
    expect(outcome.kind).toBe('applied');
    // The mounted list is the COMPILER's output: the manifest's declared
    // entry, not a synthetic install-scoped roster.
    expect(chain.bootstrap.candidateMounts).toHaveLength(1);
    expect(chain.bootstrap.candidateMounts[0]!.installationId).toBe(chain.installationId);
    expect(chain.bootstrap.candidateMounts[0]!.entries).toEqual([
      { id: 'widget', name: '@keeco/test-widget' }
    ]);
    expect(outcome.kind === 'applied' && outcome.effectivePublicationId).toMatch(/^sha256:/);
    const revision = await chain.pool.query<{
      layer_identities: unknown[];
      compiler_version: string;
      validated_at: Date | null;
      effective_at: Date | null;
    }>(
      `SELECT layer_identities, compiler_version, validated_at, effective_at
       FROM plugin_configuration_revisions WHERE installation_id = $1`,
      [chain.installationId]
    );
    expect(revision.rows).toHaveLength(1);
    expect(revision.rows[0]!.compiler_version).toBe('keeco-harness-profile-2');
    expect(revision.rows[0]!.layer_identities.length).toBeGreaterThan(0);
    expect(revision.rows[0]!.validated_at).not.toBeNull();
    expect(revision.rows[0]!.effective_at).not.toBeNull();
    const installation = await chain.pool.query<{ desired_state: string }>(
      'SELECT desired_state FROM plugin_installations WHERE id = $1',
      [chain.installationId]
    );
    expect(installation.rows[0]!.desired_state).toBe('enabled');
    const association = await chain.pool.query<{ publication_id: string; state: string }>(
      `SELECT publication_id, state FROM plugin_instance_associations WHERE installation_id = $1`,
      [chain.installationId]
    );
    expect(association.rows[0]!.state).toBe('active');
    if (outcome.kind === 'applied')
      expect(association.rows[0]!.publication_id).toBe(outcome.effectivePublicationId);
  });

  it('P07: re-enabling the serving publication converges markers without remounting', async () => {
    const chain = await buildChain('p07-enable-idem');
    const first = await enable(chain, 'p07-idem-key');
    expect(first.kind).toBe('applied');
    // The caller supplies the CURRENT control version (the first enable's
    // reservation advanced it 1 → 2), exactly like every configure/disable
    // caller in this file.
    const outcome = await enable(chain, 'p07-idem-key-2', undefined, 2);
    expect(outcome.kind).toBe('applied');
    // Exactly one mount ever; the markers converged instead.
    expect(chain.bootstrap.candidateMounts).toHaveLength(1);
    if (first.kind === 'applied' && outcome.kind === 'applied')
      expect(outcome.effectivePublicationId).toBe(first.effectivePublicationId);
  });
});

describePg(
  'R06.2 — a config-only change preserves publication snapshots through a candidate',
  () => {
    it('mounts a new immutable generation, marks its revision effective and retains the old snapshot', async () => {
      const chain = await buildChain('r06-config');
      const enabled = await enable(chain, 'r06-config-enable');
      expect(enabled.kind).toBe('applied');
      const outcome = await configure(chain, 'r06-config-configure', 2, CONFIG_ASSET);
      expect(outcome.kind).toBe('applied');
      expect(chain.bootstrap.candidateMounts).toHaveLength(2);
      const generation = chain.bootstrap.installationGeneration();
      expect(generation?.mountedEntries()).toEqual([
        { id: 'widget', name: '@keeco/test-widget', config: { greeting: 'hi' } }
      ]);
      expect(chain.bootstrap.updates).toEqual([]);
      if (outcome.kind === 'applied')
        expect(generation?.publicationId).toBe(outcome.effectivePublicationId);
      const revisions = await chain.pool.query<{
        revision: string;
        effective_at: Date | null;
      }>(
        `SELECT revision, effective_at FROM plugin_configuration_revisions
       WHERE installation_id = $1 ORDER BY desired_at`,
        [chain.installationId]
      );
      expect(revisions.rows).toHaveLength(2);
      expect(revisions.rows[0]!.effective_at).toBeNull();
      expect(revisions.rows[1]!.effective_at).not.toBeNull();
      // The association carries the NEW publication under the SAME generation.
      const association = await chain.pool.query<{ publication_id: string; generation_id: string }>(
        `SELECT publication_id, generation_id FROM plugin_instance_associations
       WHERE installation_id = $1 AND state = 'active'`,
        [chain.installationId]
      );
      if (outcome.kind === 'applied') {
        expect(association.rows[0]!.publication_id).toBe(outcome.effectivePublicationId);
        expect(association.rows[0]!.generation_id).toBe(generation?.id);
      }
      // Disable after configure: the desired state follows, the generation is
      // released, and the association is no longer active.
      const disabled = await chain.service.disable({
        installationId: chain.installationId,
        tenantId: 't',
        expectedControlVersion: 3,
        idempotencyKey: 'r06-config-disable'
      });
      expect(disabled.kind).toBe('applied');
      const state = await chain.pool.query<{ desired_state: string }>(
        'SELECT desired_state FROM plugin_installations WHERE id = $1',
        [chain.installationId]
      );
      expect(state.rows[0]!.desired_state).toBe('disabled');
      expect(chain.bootstrap.installationGeneration()).toBeUndefined();
    });
  }
);

describePg('R06.3 — a roster change follows the candidate discipline', () => {
  it('prepares a candidate while the old generation serves, commits, then switches and retires', async () => {
    const chain = await buildChain('r06-roster');
    const enabled = await enable(chain, 'r06-roster-enable');
    expect(enabled.kind).toBe('applied');
    const oldGeneration = chain.bootstrap.installationGeneration();
    const outcome = await configure(chain, 'r06-roster-configure', 2, ROSTER_ASSET);
    expect(outcome.kind).toBe('applied');
    // The candidate prepared under its own key; no remount of the live slot.
    expect(chain.bootstrap.candidateMounts).toHaveLength(2);
    expect(chain.bootstrap.candidateMounts[1]!.entries.length).toBe(2);
    // Exactly one switch, to the committed publication.
    expect(chain.bootstrap.switches).toHaveLength(2);
    if (outcome.kind === 'applied')
      expect(chain.bootstrap.switches[1]!.publicationId).toBe(outcome.effectivePublicationId);
    // The displaced generation was retired (drained + released) after the
    // switch; the live slot now serves the candidate.
    expect(chain.bootstrap.releasedGenerations).toEqual([oldGeneration?.id]);
    const generation = chain.bootstrap.installationGeneration();
    expect(generation?.id).not.toBe(oldGeneration?.id);
    expect(generation?.spec.entries.length).toBe(2);
    if (enabled.kind === 'applied' && outcome.kind === 'applied')
      expect(outcome.effectivePublicationId).not.toBe(enabled.effectivePublicationId);
  });
});

describePg('R06.4 — user-submitted assets are refused when unsafe', () => {
  it('rejects an executable config expression in the installation overlay', async () => {
    const chain = await buildChain('r06-expr');
    await enable(chain, 'r06-expr-enable');
    await expect(
      configure(
        chain,
        'r06-expr-configure',
        2,
        ['-', '  id: widget', '  config:', '    greeting: !!js " \'hi\' "'].join('\n')
      )
    ).rejects.toThrow(/executable config expression/);
  });

  it('rejects an entry whose module is outside the installed closure', async () => {
    const chain = await buildChain('r06-ghost');
    await expect(
      configure(
        chain,
        'r06-ghost-configure',
        1,
        ['- insert:', '    - id: ghost', '      name: "@keeco/not-installed"'].join('\n')
      )
    ).rejects.toThrow(/module-unresolvable/);
  });
});

describePg('P07.1 — configure without a live association reports pending, never effective', () => {
  it('saves desired/validated and returns pending with effective_at NULL; a later enable mounts it', async () => {
    const chain = await buildChain('p07-pending');
    // Never enabled: no association row, no generation. The F05 defect this
    // replaces would have marked the revision effective and answered
    // applied — with nothing running it.
    const outcome = await configure(chain, 'p07-pending-key', 1, CONFIG_ASSET);
    expect(outcome).toEqual({ kind: 'pending', operationId: expect.any(String) });
    const revisions = await chain.pool.query<{
      effective_at: Date | null;
      validated_at: Date | null;
    }>(
      `SELECT effective_at, validated_at FROM plugin_configuration_revisions WHERE installation_id = $1`,
      [chain.installationId]
    );
    expect(revisions.rows).toHaveLength(1);
    expect(revisions.rows[0]!.validated_at).not.toBeNull();
    expect(revisions.rows[0]!.effective_at).toBeNull();
    expect(chain.bootstrap.candidateMounts).toHaveLength(0);
    // Enable owns first admission: mounting the SAME asset seals the same
    // revision (deterministic identity) and marks it effective — the saved
    // desired revision becomes live through a real admission. The pending
    // configure's reservation already advanced the control version 1 → 2.
    const enabled = await enable(chain, 'p07-pending-enable', CONFIG_ASSET, 2);
    expect(enabled.kind).toBe('applied');
    expect(chain.bootstrap.candidateMounts[0]!.entries).toEqual([
      { id: 'widget', name: '@keeco/test-widget', config: { greeting: 'hi' } }
    ]);
    const effective = await chain.pool.query<{ effective_at: Date | null }>(
      `SELECT effective_at FROM plugin_configuration_revisions WHERE installation_id = $1`,
      [chain.installationId]
    );
    expect(effective.rows).toHaveLength(1);
    expect(effective.rows[0]!.effective_at).not.toBeNull();
  });
});

describePg(
  'P07.2 — a failed retire after the committed switch stays applied and records a cleanup task',
  () => {
    it('the displaced generation fails to release: cleanup task row, applied stands, switch NOT reversed', async () => {
      const chain = await buildChain('p07-retire');
      const enabled = await enable(chain, 'p07-retire-enable');
      expect(enabled.kind).toBe('applied');
      const oldGeneration = chain.bootstrap.installationGeneration();
      chain.bootstrap.failReleaseGenerations.add(oldGeneration!.id);
      const outcome = await configure(chain, 'p07-retire-configure', 2, ROSTER_ASSET);
      // The switch committed: applied — the retire failure never reverses a
      // committed switch (a later rollback would be a NEW management
      // operation, never this fence).
      expect(outcome.kind).toBe('applied');
      expect(chain.bootstrap.switches).toHaveLength(2);
      const generation = chain.bootstrap.installationGeneration();
      expect(generation?.id).not.toBe(oldGeneration?.id);
      // The failed retire is a durable cleanup task under the retired
      // generation's own resource key.
      const tasks = await chain.pool.query<{ resource_key: string; stage: string }>(
        `SELECT resource_key, stage FROM plugin_cleanup_tasks WHERE installation_id = $1`,
        [chain.installationId]
      );
      expect(tasks.rows).toEqual([
        { resource_key: `generation:${oldGeneration!.id}`, stage: 'release' }
      ]);
    });
  }
);

describePg('P07.3 — reconcile converges the committed head through the crash window', () => {
  it('a durable commit whose in-process switch died converges on reconcile; a second pass reports current', async () => {
    const chain = await buildChain('p07-reconcile');
    const enabled = await enable(chain, 'p07-reconcile-enable');
    expect(enabled.kind).toBe('applied');
    const oldGeneration = chain.bootstrap.installationGeneration();
    // Simulate the post-commit crash window: the durable commit (effective
    // revision + association + pinned closure) lands, then the process dies
    // before switchInstallation.
    chain.bootstrap.failNextSwitch = 'simulated crash between commit and switch';
    await expect(configure(chain, 'p07-reconcile-configure', 2, ROSTER_ASSET)).rejects.toThrow(
      /simulated crash between commit and switch/
    );
    // The durable head moved while the live generation still serves the OLD
    // publication — exactly what reconcile must converge, without serving
    // the old version as if it were the new one.
    const live = chain.bootstrap.installationGeneration();
    expect(live?.id).toBe(oldGeneration?.id);
    // The asset cannot be supplied → an explicit 'unavailable', never a
    // fabricated remount, and the generation is untouched.
    const unavailable = await chain.service.reconcileInstallations({
      assetOf: async () => undefined
    });
    expect(unavailable).toEqual([
      { installationId: chain.installationId, action: 'unavailable', reason: expect.any(String) }
    ]);
    expect(chain.bootstrap.installationGeneration()?.id).toBe(oldGeneration?.id);
    // With the effective revision's asset supplied, the SAME committed
    // version loads through the candidate discipline.
    const results = await chain.service.reconcileInstallations({
      assetOf: async () => ROSTER_ASSET
    });
    expect(results).toEqual([{ installationId: chain.installationId, action: 'switched' }]);
    const generation = chain.bootstrap.installationGeneration();
    expect(generation?.id).not.toBe(oldGeneration?.id);
    expect(generation?.spec.entries.length).toBe(2);
    expect(chain.bootstrap.releasedGenerations).toContain(oldGeneration!.id);
    // The association row converged to the committed publication.
    const association = await chain.pool.query<{ publication_id: string }>(
      `SELECT publication_id FROM plugin_instance_associations
       WHERE installation_id = $1 AND state = 'active'`,
      [chain.installationId]
    );
    if (enabled.kind === 'applied')
      expect(association.rows[0]!.publication_id).not.toBe(enabled.effectivePublicationId);
    // A second pass finds the committed head already serving.
    const again = await chain.service.reconcileInstallations({
      assetOf: async () => ROSTER_ASSET
    });
    expect(again).toEqual([{ installationId: chain.installationId, action: 'current' }]);
  });
});

describePg('CR04 cold restore of the committed publication', () => {
  it('failed desired B does not replace effective A after a completely new bootstrap starts', async () => {
    const chain = await buildChain('cr04');
    const enabled = await enable(chain, 'cr04-enable');
    if (enabled.kind !== 'applied') throw new Error('enable failed');
    chain.bootstrap.failNextCandidate = 'B apply failed';
    await expect(configure(chain, 'cr04-B', 2, CONFIG_ASSET)).rejects.toThrow('B apply failed');
    const cold = new RecordingBootstrap('cold-owner');
    const recovery = chain.createService(cold);
    expect(await recovery.remountDesiredEnabled()).toEqual([
      { installationId: chain.installationId, outcome: 'mounted' }
    ]);
    expect(cold.installationGeneration()?.publicationId).toBe(enabled.effectivePublicationId);
    expect(cold.installationGeneration()?.mountedEntries()).toEqual([
      { id: 'widget', name: '@keeco/test-widget' }
    ]);
    expect(
      (
        await chain.pool.query('SELECT control_version FROM plugin_installations WHERE id = $1', [
          chain.installationId
        ])
      ).rows[0]?.control_version
    ).toBe(3);
    const desired = await recovery.readConfigurationAsset(chain.installationId, 'desired');
    expect(desired).toBe(CONFIG_ASSET);
  });
});

describePg('CR02 desired revision save is fenced too', () => {
  it('an operation superseded while compiling cannot save a newer desired revision', async () => {
    const chain = await buildChain('cr02-desired');
    await enable(chain, 'enable');
    const old = chain.bootstrap.installationGeneration();
    const original = chain.store.findPackage.bind(chain.store);
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>((done) => {
      release = done;
    });
    const prepared = new Promise<void>((done) => {
      entered = done;
    });
    chain.store.findPackage = async (...args) => {
      entered();
      await barrier;
      return original(...args);
    };
    const configureA = configure(chain, 'stale-config', 2, CONFIG_ASSET);
    await prepared;
    await chain.pool.query(
      'UPDATE plugin_installations SET control_version=control_version+1 WHERE id=$1',
      [chain.installationId]
    );
    release();
    await expect(configureA).rejects.toMatchObject({ fact: { code: 'control-version-conflict' } });
    expect(
      (
        await chain.pool.query(
          'SELECT count(*)::int AS count FROM plugin_configuration_revisions WHERE installation_id=$1',
          [chain.installationId]
        )
      ).rows
    ).toEqual([{ count: 1 }]);
    expect(chain.bootstrap.installationGeneration()?.id).toBe(old?.id);
    expect(chain.bootstrap.switches).toHaveLength(1);
  });
});
