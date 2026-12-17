import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, type SqliteStatement } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  openSqliteStandardPluginStore,
  StandardPluginService,
  sqlitePluginArtifactRetainer
} from '@keeco/plugin-platform';
import { PLUGIN_SCHEMA, parseAgentPluginPackage, toStandardPackageSupply } from '@keeco/imports';

const at = '2026-11-01T08:00:00.000Z';
const legacyPackage = (tenantId: string, id = 'pkg-1') => ({
  id,
  tenantId,
  sourceNamespace: 'agent-plugins',
  packageKey: `released-${id}`,
  version: `content:sha256:${'0'.repeat(64)}`,
  digest: `sha256:${'0'.repeat(64)}`,
  kind: 'agent-plugins',
  trust: 'untrusted',
  manifest: { originalVersion: '1.0.0' },
  dependencies: [],
  status: 'available',
  createdAt: at
});
const legacyInstallation = (tenantId: string, id = 'install-1', packageId = 'pkg-1') => ({
  id,
  tenantId,
  packageId,
  scopeKind: 'user',
  scopeId: 'user-1',
  desiredState: 'enabled',
  observedState: 'active',
  controlVersion: 3,
  idempotencyKey: `install-${id}`,
  activatedAt: at,
  revokedAt: null,
  revokeReason: null,
  lastError: null,
  createdAt: at,
  updatedAt: at
});

it('persists a personal plugin under the real host owner and rejects reassignment or cross-owner records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = await openSqliteStandardPluginStore(db, async () => owner);
  try {
    const service = new StandardPluginService(store, {
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      authority: { authorize: async () => true }
    });
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: [
        {
          path: 'plugin.json',
          content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'owned' }))
        }
      ]
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const revision = await service.importPackage(
      actor,
      toStandardPackageSupply(parsed.pkg),
      'import'
    );
    const installation = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    expect(revision.owner).toEqual(owner);
    expect(installation.owner).toEqual(owner);
    const references = sqlitePluginArtifactRetainer(db);
    const asset = revision.assets[0]!;
    expect(await references.retained({ artifactId: asset.artifactId, digest: asset.digest })).toBe(
      true
    );
    expect(await references.retained({ artifactId: newEntityId(), digest: asset.digest })).toBe(
      true
    );
    expect(await references.retained({ artifactId: newEntityId(), digest: null })).toBe(false);
    const rows = (await db.query('SELECT owner_key FROM plugin_standard_tenants')).rows;
    expect(rows[0]!.owner_key).toBe(`local-owner:${owner.id}`);
    expect(rows[0]!.owner_key).not.toContain(actor.tenantId);
    await expect(
      store.transactStandard(actor.tenantId, (state) => {
        state.installations[0]!.owner = { kind: 'enterprise', id: newEntityId() };
      })
    ).rejects.toThrow('Cross-owner');
    await expect(store.transactStandard(newEntityId(), () => {})).rejects.toThrow(
      'partition changed'
    );
    const reopened = await openSqliteStandardPluginStore(db, async () => owner);
    expect(
      (await reopened.transactStandard(actor.tenantId, (state) => state.revisions[0]))?.owner
    ).toEqual(owner);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('upgrades the tenant-keyed plugin schema after the trusted host adopts existing rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-upgrade-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const tenant = newEntityId();
  const domain = 'standard-plugins';
  const receipts = async () =>
    (
      await db.query(
        'SELECT version,checksum FROM keeco_domain_migrations WHERE domain=? ORDER BY version',
        [domain]
      )
    ).rows;
  // Tenant-keyed records from the pre-owner lineage carry no owner field.
  const legacyState = {
    packages: [legacyPackage(tenant)],
    installations: [legacyInstallation(tenant)],
    revisions: [{ packageId: 'pkg-1', tenantId: tenant }],
    imports: [],
    controls: [],
    audits: []
  };
  try {
    await db.migrate(domain, 1, [
      {
        sql: 'CREATE TABLE standard_plugin_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO standard_plugin_state VALUES(?,?,?)', [
      tenant,
      7,
      JSON.stringify(legacyState)
    ]);
    const open = () => openSqliteStandardPluginStore(db, async () => owner);
    const store = await open();
    await open();
    const applied = await receipts();
    expect(applied.slice(0, 2)).toEqual([
      { version: 1, checksum: 'eef7aa62cfc8132697173854a4c3488f4c3132b941b047dd29de83ff02c71583' },
      { version: 2, checksum: '3d4b6bb2a587733d43ea3db559f01ae960e52e1dfb8c330fc7ffd225ac8fe1f3' }
    ]);
    expect(applied.map((r) => r.version)).toEqual([1, 2, 3, 4]);
    expect(
      (await db.query('SELECT tenant_id,owner_key,revision FROM plugin_standard_tenants')).rows
    ).toEqual([{ tenant_id: tenant, owner_key: `local-owner:${owner.id}`, revision: 8 }]);
    expect(
      (
        await db.query('SELECT name FROM pragma_table_info(?)', ['plugin_component_admissions'])
      ).rows.map((r) => r.name)
    ).toEqual(expect.arrayContaining(['assets', 'user_scope_id']));
    const state = await new Promise<unknown>(
      (resolve) => void store.transactStandard(tenant, (current) => resolve(current))
    );
    expect(state).toMatchObject({
      packages: [{ id: 'pkg-1', owner }],
      installations: [{ id: 'install-1', owner }],
      revisions: [{ packageId: 'pkg-1', owner }]
    });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses to adopt tenant-keyed plugin rows when the host cannot name their owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-unavailable-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const tenant = newEntityId();
  try {
    await db.migrate('standard-plugins', 1, [
      {
        sql: 'CREATE TABLE standard_plugin_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO standard_plugin_state VALUES(?,?,?)', [tenant, 1, '{}']);
    await expect(
      openSqliteStandardPluginStore(db, async () => {
        throw new Error('Plugin owner is unavailable');
      })
    ).rejects.toThrow('Plugin owner is unavailable');
    expect((await db.query('SELECT owner,owner_key FROM standard_plugin_state')).rows).toEqual([
      { owner: null, owner_key: null }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("moves each owner's plugin document into rows and reopens without changing them", async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-rows-'));
  const steps: { version: number; statements: SqliteStatement[] }[] = [];
  const fresh = await SqliteDatabase.open(join(root, 'fresh.sqlite'));
  const migrate = SqliteDatabase.prototype.migrate;
  const recording = vi
    .spyOn(SqliteDatabase.prototype, 'migrate')
    .mockImplementation(async function (this: SqliteDatabase, domain, version, statements) {
      if (domain === 'standard-plugins') steps.push({ version, statements: [...statements] });
      return migrate.call(this, domain, version, statements);
    });
  try {
    await openSqliteStandardPluginStore(fresh, async (tenantId) => ({
      kind: 'local-owner',
      id: tenantId
    }));
  } finally {
    recording.mockRestore();
    await fresh.close();
  }
  const db = await SqliteDatabase.open(join(root, 'released.sqlite'));
  const owners = [newEntityId(), newEntityId()].map((tenantId) => ({
    tenantId,
    owner: { kind: 'local-owner' as const, id: newEntityId() },
    resourceId: newEntityId()
  }));
  const documents = owners.map(({ tenantId, owner }) => {
    const packageId = newEntityId();
    const installationId = newEntityId();
    const digest = `sha256:${'1'.repeat(64)}`;
    return {
      packages: [{ ...legacyPackage(tenantId, packageId), owner }],
      installations: [{ ...legacyInstallation(tenantId, installationId, packageId), owner }],
      revisions: [
        {
          owner,
          packageId,
          tenantId,
          packageKey: `released-${packageId}`,
          digest,
          sequence: 1,
          originalVersion: '1.0.0',
          originalManifest: {},
          directories: [],
          components: [
            { id: 'host', kind: 'bundle-host', name: 'Host', assetPaths: [], descriptor: {} }
          ],
          assets: [],
          createdAt: at
        }
      ],
      imports: [
        {
          id: newEntityId(),
          tenantId,
          idempotencyKey: 'import',
          digest,
          packageKey: `released-${packageId}`,
          expectedHeadDigest: null,
          status: 'completed',
          assets: [],
          packageId,
          error: null,
          createdAt: at,
          updatedAt: at
        }
      ],
      controls: [
        {
          installationId,
          tenantId,
          phase: 'releasing',
          operationId: 'op',
          operation: 'disable',
          targetPackageId: null,
          acquisitions: [],
          reason: null
        }
      ],
      audits: ['install', 'code_revoked', 'code_approved', 'enable_requested'].map((action) => {
        const codeDecision = action === 'code_revoked' || action === 'code_approved';
        return {
          id: newEntityId(),
          tenantId,
          actorId: 'user-1',
          actorKind: 'user',
          action,
          installationId: codeDecision ? null : installationId,
          packageId: codeDecision ? null : packageId,
          at,
          detail: codeDecision ? { packageId, digest } : {}
        };
      })
    };
  });
  try {
    for (const step of steps) await db.migrate('standard-plugins', step.version, step.statements);
    for (const [index, { tenantId, owner, resourceId }] of owners.entries()) {
      const key = `local-owner:${owner.id}`;
      const state = documents[index]!;
      await db.transaction([
        {
          sql: 'INSERT INTO standard_plugin_state(owner_key,owner,tenant_id,revision,state) VALUES(?,?,?,?,?)',
          params: [key, JSON.stringify(owner), tenantId, 5, JSON.stringify(state)]
        },
        {
          sql: `INSERT INTO plugin_component_admissions(owner_key,tenant_id,installation_id,component_id,package_id,package_key,package_digest,control_version,resource_id,requires_code_approval,code_approved,user_scope_id,assets)
            VALUES(?,?,?,'host',?,?,?,3,?,1,1,'user-1','[]')`,
          params: [
            key,
            tenantId,
            state.installations[0]!.id,
            state.packages[0]!.id,
            state.packages[0]!.packageKey,
            state.revisions[0]!.digest,
            resourceId
          ]
        }
      ]);
    }
    const tables = async () =>
      Object.fromEntries(
        await Promise.all(
          [
            'plugin_standard_tenants',
            'plugin_packages',
            'plugin_installations',
            'plugin_standard_revisions',
            'plugin_standard_imports',
            'plugin_standard_controls',
            'plugin_standard_audits',
            'plugin_component_admissions'
          ].map(async (table) => [table, (await db.query(`SELECT * FROM ${table}`)).rows] as const)
        )
      );
    let migrated: Awaited<ReturnType<typeof tables>> | undefined;
    for (const _open of ['upgrade', 'reopen', 'reopen again']) {
      for (const [index, { tenantId, owner, resourceId }] of owners.entries()) {
        const store = await openSqliteStandardPluginStore(db, async () => owner);
        const document = documents[index]!;
        expect(await store.readStandard(tenantId, (state) => state)).toEqual(document);
        const targets = await db.query(
          `SELECT json_extract(record, '$.action') AS action, lifecycle_target_id AS target
           FROM plugin_standard_audits WHERE tenant_id=? ORDER BY action`,
          [tenantId]
        );
        expect(targets.rows).toEqual([
          { action: 'code_approved', target: document.packages[0]!.id },
          { action: 'code_revoked', target: document.packages[0]!.id },
          { action: 'enable_requested', target: document.installations[0]!.id },
          { action: 'install', target: null }
        ]);
        expect(await store.pendingStandardTransitions(10)).toEqual(
          owners
            .map((entry, position) => ({
              tenantId: entry.tenantId,
              installationId: documents[position]!.installations[0]!.id
            }))
            .sort((a, b) => a.tenantId.localeCompare(b.tenantId))
        );
        expect(
          await store.resolveUserComponent(
            tenantId,
            'user-1',
            document.packages[0]!.packageKey,
            'host'
          )
        ).toMatchObject({ binding: { resourceId, controlVersion: 3 }, assets: [] });
        expect(JSON.parse(await store.contextRevision(tenantId))).toEqual([
          `local-owner:${owner.id}`,
          tenantId,
          5
        ]);
      }
      const current = await tables();
      expect(current['plugin_standard_tenants']).toHaveLength(2);
      expect(current['plugin_component_admissions']).toHaveLength(2);
      if (migrated) expect(current).toEqual(migrated);
      migrated = current;
    }
    expect(
      (await db.query("SELECT name FROM sqlite_master WHERE name LIKE 'standard_plugin_state%'"))
        .rows
    ).toEqual([{ name: 'standard_plugin_state_retired' }]);
    expect((await db.query('SELECT * FROM standard_plugin_state_retired')).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
