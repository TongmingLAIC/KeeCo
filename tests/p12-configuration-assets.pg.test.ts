/**
 * P12/B02: the durable configuration-asset byte store (0156). Revisions
 * always persisted only the digest — until now enable resolution and startup
 * reconcile had no byte source and the reconcile pass was skipped rather
 * than faked. These suites pin the honest behaviors:
 *
 * - every sealed revision writes its bytes beside its digest (enable and
 *   configure alike), immutably — different bytes under a sealed digest are
 *   refused, never swapped in;
 * - the desired read returns the operator's last saved configuration (the
 *   empty overlay for a never-configured installation); the effective read
 *   returns the committed one;
 * - a revision whose bytes are gone (pre-0156 rows) is an explicit
 *   configInvalid refusal — remount reports skipped, the desired state
 *   stands, and nothing reseals a different configuration under the
 *   recorded digest;
 * - reconcile converges from the durable source end to end.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these against a
 * throwaway schema and a throwaway package-store root.
 */
import { approvePluginFixture } from './helpers/plugin-trust-fixture.js';
import { nativeBundleFiles } from './helpers/native-bundle-fixture.js';
import { createHash, randomBytes } from 'node:crypto';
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

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `p12_assets_${randomBytes(8).toString('hex')}`;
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

/** The minimal generation the enable/configure paths actually touch. */
class RecordingGeneration {
  private readonly overlay = new Map<string, unknown>();
  constructor(
    readonly id: string,
    readonly publicationId: string,
    readonly entries: readonly HarnessEntrySnapshot[]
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
    this.overlay.set(entryId, config);
  }
}

class RecordingBootstrap {
  readonly mounts: {
    publicationId: string;
    installationId?: string;
    entries: readonly HarnessEntrySnapshot[];
  }[] = [];
  readonly ownerId = 'assets-owner';
  private live: RecordingGeneration | undefined;
  private readonly candidates = new Map<string, RecordingGeneration>();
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
      request.entries
    );
    return { id: this.live.id, publicationId: this.live.publicationId };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async mountCandidate(request: any): Promise<{ id: string; publicationId: string }> {
    this.mounts.push(request);
    const candidate = new RecordingGeneration(
      `gen-${++this.sequence}`,
      request.publicationId,
      request.entries
    );
    this.candidates.set(request.candidateId, candidate);
    return candidate;
  }

  switchInstallation(
    _installationId: string,
    candidateId: string
  ): { previousGenerationId: string | undefined } {
    const candidate = this.candidates.get(candidateId);
    if (!candidate) throw new Error('missing candidate');
    const previousGenerationId = this.live?.id;
    this.live = candidate;
    this.candidates.delete(candidateId);
    return { previousGenerationId };
  }

  async releaseGeneration(): Promise<{ released: boolean; errors: readonly string[] } | null> {
    return null;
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
  service: HarnessInstallationService;
  bootstrap: RecordingBootstrap;
  installationId: string;
}

async function buildChain(caseId: string): Promise<Chain> {
  const pool = await freshSchema();
  const storeRoot = await mkdtemp(join(tmpdir(), `keeco-p12-assets-${caseId}-`));
  cleanup.push(() => rm(storeRoot, { recursive: true, force: true }));
  let packageRecord: PluginPackageRecord = {
    id: `${caseId}-package`,
    tenantId: 't',
    sourceNamespace: 'keeco',
    packageKey: 'test-widget',
    version: '1.0.0',
    // plugin_packages.digest carries the sha256: prefix (0012 CHECK);
    // configuration asset digests elsewhere in this file are bare hex.
    digest: `sha256:${digestOf(`${caseId}-package`)}`,
    kind: 'tool',
    trust: 'trusted',
    manifest: { entries: [{ id: 'widget', name: '@keeco/test-widget' }] },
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
    archiveFromEntries(
      nativeBundleFiles(
        '@keeco/test-widget',
        '1.0.0',
        'export default { name: "test-widget", apply() {} };\n',
        'widget'
      )
    )
  );
  // Fixture deployment explicitly approves the installed bytes and tenant;
  // request registration/content installation never grants this authority.
  packageRecord = { ...packageRecord, contentDigest: installed.contentDigest };
  await pool.query('UPDATE plugin_packages SET content_digest=$2 WHERE id=$1', [
    packageRecord.id,
    installed.contentDigest
  ]);
  await approvePluginFixture(pool, 't', packageRecord.id);
  return { pool, service, bootstrap, installationId: installation.id };
}

/** The live control version — recovery remounts re-read it instead of guessing. */
async function controlVersionOf(chain: Chain): Promise<number> {
  const row = await chain.pool.query<{ control_version: string }>(
    'SELECT control_version FROM plugin_installations WHERE id = $1',
    [chain.installationId]
  );
  return Number(row.rows[0]!.control_version);
}

async function enable(chain: Chain, key: string, asset?: string) {
  return chain.service.enable({
    installationId: chain.installationId,
    tenantId: 't',
    expectedControlVersion: await controlVersionOf(chain),
    idempotencyKey: key,
    ...(asset !== undefined ? { configurationAsset: asset } : {})
  });
}

async function configure(chain: Chain, key: string, asset: string) {
  return chain.service.configure({
    installationId: chain.installationId,
    tenantId: 't',
    expectedControlVersion: await controlVersionOf(chain),
    idempotencyKey: key,
    configurationAsset: asset
  });
}

const CONFIG_ASSET = ['-', '  id: widget', '  config:', '    greeting: hi'].join('\n');
const SECOND_ASSET = ['-', '  id: widget', '  config:', '    greeting: again'].join('\n');

describePg('P12/B02 — sealing the configuration asset beside its revision', () => {
  it('enable writes the exact bytes under the revision digest, and both reads return them', async () => {
    const chain = await buildChain('p12-seal');
    const outcome = await enable(chain, 'p12-seal-key', CONFIG_ASSET);
    expect(outcome.kind).toBe('applied');
    const sealed = await chain.pool.query<{ content: string; byte_length: number }>(
      'SELECT content, byte_length FROM plugin_configuration_assets WHERE installation_id = $1',
      [chain.installationId]
    );
    expect(sealed.rows).toHaveLength(1);
    expect(sealed.rows[0]!.content).toBe(CONFIG_ASSET);
    expect(sealed.rows[0]!.byte_length).toBe(Buffer.byteLength(CONFIG_ASSET, 'utf8'));
    // The digest on the row the revision pinned is the digest of those bytes.
    const revision = await chain.pool.query<{ asset_digest: string }>(
      'SELECT asset_digest FROM plugin_configuration_revisions WHERE installation_id = $1',
      [chain.installationId]
    );
    expect(revision.rows[0]!.asset_digest).toBe(digestOf(CONFIG_ASSET));
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'desired')
    ).resolves.toBe(CONFIG_ASSET);
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'effective')
    ).resolves.toBe(CONFIG_ASSET);
  });

  it('a never-configured installation reads the empty overlay, and enable seals it like any asset', async () => {
    const chain = await buildChain('p12-empty');
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'desired')
    ).resolves.toBe('');
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'effective')
    ).resolves.toBeUndefined();
    const outcome = await enable(chain, 'p12-empty-key');
    expect(outcome.kind).toBe('applied');
    // The empty overlay is durable too — a later reconcile can hash-match it.
    const sealed = await chain.pool.query<{ content: string }>(
      'SELECT content FROM plugin_configuration_assets WHERE installation_id = $1',
      [chain.installationId]
    );
    expect(sealed.rows[0]!.content).toBe('');
  });

  it('different bytes under an already-sealed digest are refused, never swapped in', async () => {
    const chain = await buildChain('p12-collision');
    const first = await enable(chain, 'p12-collision-key', CONFIG_ASSET);
    expect(first.kind).toBe('applied');
    // Corrupt the sealed bytes in place — the guard must catch content that
    // no longer matches its digest before any revision reseals over it.
    await chain.pool.query(
      'UPDATE plugin_configuration_assets SET content = $2 WHERE installation_id = $1',
      [chain.installationId, 'corrupted']
    );
    await expect(enable(chain, 'p12-collision-key-2', CONFIG_ASSET)).rejects.toThrow(
      /already sealed with different bytes/
    );
    // And a plain read refuses rather than returning bytes that fail the digest.
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'desired')
    ).rejects.toThrow(/not available/);
  });
});

describePg('P12/B02 — the durable store backs enable resolution and reconcile', () => {
  it('enable without an inline asset seals the operator’s last saved configuration', async () => {
    const chain = await buildChain('p12-pending');
    // configure without a live generation: the revision (and its bytes) are
    // sealed, the outcome honestly reports pending.
    const pending = await configure(chain, 'p12-pending-configure', CONFIG_ASSET);
    expect(pending.kind).toBe('pending');
    const sealed = await chain.pool.query<{ content: string }>(
      'SELECT content FROM plugin_configuration_assets WHERE installation_id = $1',
      [chain.installationId]
    );
    expect(sealed.rows[0]!.content).toBe(CONFIG_ASSET);
    // enable owns first admission and resolves the asset from the store.
    const outcome = await enable(chain, 'p12-pending-enable');
    expect(outcome.kind).toBe('applied');
    expect(chain.bootstrap.mounts[0]!.entries).toEqual([
      { id: 'widget', name: '@keeco/test-widget', config: { greeting: 'hi' } }
    ]);
  });

  it('after a new-generation configure, desired and effective both read the newest asset', async () => {
    const chain = await buildChain('p12-inplace');
    await enable(chain, 'p12-inplace-enable', CONFIG_ASSET);
    const outcome = await configure(chain, 'p12-inplace-configure', SECOND_ASSET);
    expect(outcome.kind).toBe('applied');
    const sealed = await chain.pool.query<{ content: string }>(
      'SELECT content FROM plugin_configuration_assets WHERE installation_id = $1 ORDER BY created_at',
      [chain.installationId]
    );
    expect(sealed.rows.map((row) => row.content)).toEqual([CONFIG_ASSET, SECOND_ASSET]);
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'desired')
    ).resolves.toBe(SECOND_ASSET);
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'effective')
    ).resolves.toBe(SECOND_ASSET);
  });

  it('reconcile converges from the durable source end to end', async () => {
    const chain = await buildChain('p12-reconcile');
    await enable(chain, 'p12-reconcile-enable', CONFIG_ASSET);
    // The lifecycle surface's default reader is exactly this read.
    const results = await chain.service.reconcileInstallations({
      assetOf: (installationId) => chain.service.readConfigurationAsset(installationId, 'effective')
    });
    expect(results).toEqual([{ installationId: chain.installationId, action: 'current' }]);
  });
});

describePg('P12/B02 — pre-0156 revisions (bytes gone) fail visibly', () => {
  it('a recorded revision without bytes is a configInvalid refusal; remount reports skipped and the desired state stands', async () => {
    const chain = await buildChain('p12-legacy');
    const enabled = await enable(chain, 'p12-legacy-enable', CONFIG_ASSET);
    expect(enabled.kind).toBe('applied');
    // Simulate a revision sealed before 0156: the digest stands, the bytes do not.
    await chain.pool.query('DELETE FROM plugin_configuration_assets WHERE installation_id = $1', [
      chain.installationId
    ]);
    await expect(
      chain.service.readConfigurationAsset(chain.installationId, 'desired')
    ).rejects.toThrow(/not available/);
    const remounted = await chain.service.remountDesiredEnabled();
    expect(remounted).toEqual([{ installationId: chain.installationId, outcome: 'skipped' }]);
    const installation = await chain.pool.query<{ desired_state: string }>(
      'SELECT desired_state FROM plugin_installations WHERE id = $1',
      [chain.installationId]
    );
    expect(installation.rows[0]!.desired_state).toBe('enabled');
    // And reconcile reports the gap instead of converging nothing.
    const results = await chain.service.reconcileInstallations({
      assetOf: (installationId) => chain.service.readConfigurationAsset(installationId, 'effective')
    });
    expect(results).toEqual([
      { installationId: chain.installationId, action: 'failed', reason: expect.any(String) }
    ]);
  });
});
