import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Context, type Fiber } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  openSqliteStandardPluginStore,
  StandardPluginService,
  type StandardAuthority,
  type StandardResourceOwner
} from '@keeco/plugin-platform';
import { PLUGIN_SCHEMA, parseAgentPluginPackage, toStandardPackageSupply } from '@keeco/imports';
import { readHostBundle } from '@keeco/plugins/composition';

function recoverySupply(instruction: string) {
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'recovery' }))
      },
      {
        path: 'skills/hello/SKILL.md',
        content: Buffer.from(`---\nname: hello\ndescription: Say hello\n---\n${instruction}`)
      }
    ]
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return toStandardPackageSupply(parsed.pkg);
}

// A real Cordis owner verifies lifecycle/storage behavior; no model is involved.
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-plugin-recovery-'));
  const filename = join(directory, 'test.sqlite');
  let db = await SqliteDatabase.open(filename);
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const identity = { kind: 'local-owner' as const, id: newEntityId() };
  const context = new Context();
  const resources = new Map<string, { id: string; fiber: Fiber }>();
  let failing = false,
    refusing = false,
    live = 0;
  const owner: StandardResourceOwner = {
    async acquire(request) {
      if (refusing) throw new Error('component unavailable');
      let resource = resources.get(request.acquisitionKey);
      if (!resource) {
        const fiber = context.plugin((ctx) => {
          live++;
          ctx.effect(() => () => {
            if (failing) throw new Error('resource still held');
            live--;
          });
        });
        resource = { id: newEntityId(), fiber };
        resources.set(request.acquisitionKey, resource);
        await fiber;
      }
      return { resourceId: resource.id, acquisitionKey: request.acquisitionKey };
    },
    async release(request) {
      const resource = resources.get(request.acquisitionKey);
      await resource?.fiber.dispose();
      resources.delete(request.acquisitionKey);
    }
  };
  const authority: StandardAuthority = { authorize: async () => true };
  const options = {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority,
    owners: { 'agent-skill': owner }
  };
  let store = await openSqliteStandardPluginStore(db, async () => identity);
  let service = new StandardPluginService(store, options);
  const revision = await service.importPackage(actor, recoverySupply('Hello.'), 'import');
  const installed = await service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'install'
  });
  const active = await service.enable(actor, installed.id, installed.controlVersion);
  return {
    actor,
    identity,
    active,
    authority,
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    get live() {
      return live;
    },
    fail(value: boolean) {
      failing = value;
    },
    refuse(value: boolean) {
      refusing = value;
    },
    async reopen({ releaseResources = false } = {}) {
      if (releaseResources) {
        for (const resource of resources.values()) await resource.fiber.dispose();
        resources.clear();
      }
      await db.close();
      db = await SqliteDatabase.open(filename);
      store = await openSqliteStandardPluginStore(db, async () => identity);
      service = new StandardPluginService(store, options);
    },
    async close() {
      failing = false;
      await context.fiber.dispose();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  };
}

it('imports bundled files in manifest order when the owner has only one upload slot', async () => {
  const f = await fixture();
  try {
    const artifacts = new ArtifactService(
      new InMemoryArtifactMetaStore(),
      new InMemoryBlobStore(),
      undefined,
      {
        maxObjectBytes: 1024 ** 2,
        maxStoredBytes: 100 * 1024 ** 2,
        maxOwnerStoredBytes: 100 * 1024 ** 2,
        maxUploads: 8,
        maxOwnerUploads: 1
      }
    );
    const writes = vi.spyOn(artifacts, 'put');
    const service = new StandardPluginService(f.store, { artifacts, authority: f.authority });
    const { supply } = await readHostBundle('permission-control');
    const revision = await service.importPackage(
      f.actor,
      supply,
      'builtin-quota',
      null,
      undefined,
      { channel: 'builtin' }
    );
    expect(writes.mock.calls.length).toBeGreaterThan(supply.files.length);
    expect(revision.assets.map((asset) => asset.path)).toEqual(
      supply.files.map((file) => file.path)
    );
    const receipt = await f.store.readStandard(f.actor.tenantId, (state) =>
      state.imports.find((row) => row.idempotencyKey === 'builtin-quota')
    );
    expect(receipt).toMatchObject({ status: 'completed', assets: revision.assets });
  } finally {
    await f.close();
  }
});

it('invalidates discovery metadata on a durable revision change without exposing another owner', async () => {
  const f = await fixture();
  try {
    // Seed declared host metadata in the isolated store; no host code or model runs here.
    await f.store.transactStandard(f.actor.tenantId, (state) => {
      const revision = state.revisions[0]!;
      state.installations[0]!.scopeKind = 'user';
      state.installations[0]!.scopeId = f.actor.subjectId;
      revision.components[0] = { ...revision.components[0]!, id: 'host', kind: 'bundle-host' };
      state.controls[0]!.acquisitions[0]!.componentId = 'host';
      state.audits.push({
        ...state.audits[0]!,
        id: newEntityId(),
        action: 'code_approved',
        detail: { packageId: revision.packageId, digest: revision.digest }
      });
    });
    const version = await f.store.contextRevision(f.actor.tenantId);
    const first = await f.store.userComponentContext(f.actor.tenantId, f.actor.subjectId);
    expect(first.size).toBe(1);
    first.clear();
    expect((await f.store.userComponentContext(f.actor.tenantId, f.actor.subjectId)).size).toBe(1);
    expect((await f.store.userComponentContext(f.actor.tenantId, newEntityId())).size).toBe(0);
    const otherStore = await openSqliteStandardPluginStore(f.db, async () => f.identity);
    await otherStore.transactStandard(f.actor.tenantId, (state) => {
      state.installations[0]!.desiredState = 'disabled';
    });
    expect(await f.store.contextRevision(f.actor.tenantId)).not.toBe(version);
    expect((await f.store.userComponentContext(f.actor.tenantId, f.actor.subjectId)).size).toBe(0);
  } finally {
    await f.close();
  }
});

it('initializes the current schema and reopens without changing owners, references, or audits', async () => {
  const f = await fixture();
  try {
    const before = await f.store.transactStandard(f.actor.tenantId, (state) => state);
    const rows = (await f.db.query('SELECT * FROM plugin_standard_tenants')).rows;
    const audits = (await f.db.query('SELECT * FROM plugin_standard_audits')).rows;
    const admissions = (await f.db.query('SELECT * FROM plugin_component_admissions')).rows;
    expect(admissions).toHaveLength(1);
    expect(rows).toEqual([
      expect.objectContaining({
        tenant_id: f.actor.tenantId,
        owner_key: `local-owner:${f.identity.id}`
      })
    ]);
    await f.reopen();
    expect(await f.store.transactStandard(f.actor.tenantId, (state) => state)).toEqual(before);
    expect((await f.db.query('SELECT * FROM plugin_standard_tenants')).rows).toEqual(rows);
    expect((await f.db.query('SELECT * FROM plugin_standard_audits')).rows).toEqual(audits);
    expect((await f.db.query('SELECT * FROM plugin_component_admissions')).rows).toEqual(
      admissions
    );
    expect(f.live).toBe(1);
  } finally {
    await f.close();
  }
});

it('reads live plugin snapshots without mutation transactions and refreshes after another store commits', async () => {
  const f = await fixture();
  try {
    const before = (await f.db.query('SELECT revision FROM plugin_standard_tenants')).rows;
    const mutations = vi.spyOn(f.store, 'transactStandard');
    const first = await f.service.inspect(f.actor, f.active.id);
    const component = first.revision.components[0]!;
    const originalName = first.revision.components[0]!.name;
    first.revision.components[0]!.name = 'caller-owned copy';
    expect((await f.service.inspect(f.actor, f.active.id)).revision.components[0]!.name).toBe(
      originalName
    );
    expect(await f.service.listInstallations(f.actor, component.kind)).toHaveLength(1);
    const context = await f.service.authorizeComponent(
      f.actor,
      f.active.id,
      component.id,
      f.active.controlVersion,
      first.revision.digest
    );
    expect(context.installationId).toBe(f.active.id);
    await f.service.codeApproved(context);
    expect(await f.store.installationScope(f.actor.tenantId, f.active.id)).toEqual({
      scopeKind: f.active.scopeKind,
      scopeId: f.active.scopeId
    });
    expect(await f.store.installationScope(f.actor.tenantId, newEntityId())).toBeNull();
    expect(mutations).not.toHaveBeenCalled();
    mutations.mockRestore();
    expect((await f.db.query('SELECT revision FROM plugin_standard_tenants')).rows).toEqual(before);
    await expect(
      f.store.readStandard(f.actor.tenantId, (state) => {
        state.installations[0]!.controlVersion++;
      })
    ).rejects.toThrow(TypeError);
    await expect(
      f.store.readStandard(newEntityId(), (state) => state.installations)
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.store.installationScope(newEntityId(), f.active.id)).rejects.toMatchObject({
      code: 'conflict'
    });

    const other = await openSqliteStandardPluginStore(f.db, async () => f.identity);
    const workspaceId = newEntityId();
    await other.transactStandard(f.actor.tenantId, (state) => {
      state.installations[0]!.controlVersion++;
      state.installations[0]!.scopeKind = 'workspace';
      state.installations[0]!.scopeId = workspaceId;
    });
    expect(await f.store.installationScope(f.actor.tenantId, f.active.id)).toEqual({
      scopeKind: 'workspace',
      scopeId: workspaceId
    });
    expect((await f.service.inspect(f.actor, f.active.id)).installation.controlVersion).toBe(
      f.active.controlVersion + 1
    );
    await expect(
      f.service.authorizeComponent(
        f.actor,
        f.active.id,
        component.id,
        f.active.controlVersion,
        first.revision.digest
      )
    ).rejects.toMatchObject({ code: 'cas_conflict' });
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});

it('only publishes committed plugin state and detaches it from the writer', async () => {
  const f = await fixture();
  try {
    const tenant = f.actor.tenantId;
    const detail = { source: 'initial' };
    await f.store.transactStandard(tenant, (state) => {
      state.audits[0]!.detail = detail;
    });
    detail.source = 'changed by the caller';
    const readDetail = () => f.store.readStandard(tenant, (state) => state.audits[0]!.detail);
    expect(await readDetail()).toEqual({ source: 'initial' });

    vi.spyOn(f.db, 'transact').mockRejectedValueOnce(new Error('write rejected'));
    await expect(
      f.store.transactStandard(tenant, (state) => {
        state.audits[0]!.detail.source = 'uncommitted';
      })
    ).rejects.toThrow('write rejected');
    expect(await readDetail()).toEqual({ source: 'initial' });
    await f.reopen();
    expect(await readDetail()).toEqual({ source: 'initial' });
  } finally {
    await f.close();
  }
});

it('records code trust with a successful enable and leaves it unset after a stale switch', async () => {
  const f = await fixture();
  try {
    const stopped = await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    const { revision } = await f.service.inspect(f.actor, f.active.id);
    const proof = {
      actor: f.actor,
      packageId: revision.packageId,
      revisionDigest: revision.digest
    };
    await expect(
      f.service.enable(f.actor, f.active.id, f.active.controlVersion, revision.digest)
    ).rejects.toThrow();
    expect(await f.service.codeApproved(proof)).toBe(false);
    const enabled = await f.service.enable(
      f.actor,
      f.active.id,
      stopped.controlVersion,
      revision.digest
    );
    expect(enabled.observedState).toBe('active');
    expect(await f.service.codeApproved(proof)).toBe(true);
    await f.service.setCodeApproval(f.actor, revision.packageId, revision.digest, false);
    expect(await f.service.codeApproved(proof)).toBe(false);
    expect((await f.service.inspect(f.actor, f.active.id)).installation.observedState).toBe(
      'installed_disabled'
    );
  } finally {
    await f.close();
  }
});

for (const action of ['disable', 'revoke'] as const) {
  it(`retains failed ${action} receipts across store restart and confirms cleanup before completing`, async () => {
    const f = await fixture();
    try {
      f.fail(true);
      await expect(
        f.service[action](f.actor, f.active.id, f.active.controlVersion, 'lifecycle recovery test')
      ).rejects.toThrow();
      const failed = await f.service.inspect(f.actor, f.active.id);
      expect(failed.control.phase).toBe('release_failed');
      expect(failed.control.acquisitions[0]!.released).toBe(false);
      expect(failed.installation.observedState).toBe('failed');
      expect((await f.db.query('SELECT * FROM plugin_component_admissions')).rows).toEqual([]);
      expect(f.live).toBe(1);
      await f.reopen();
      expect((await f.service.inspect(f.actor, f.active.id)).control).toEqual(failed.control);
      await expect(
        f.service.enable(f.actor, f.active.id, failed.installation.controlVersion)
      ).rejects.toThrow();
      f.fail(false);
      const recovered = await f.service.recover(
        f.actor,
        f.active.id,
        failed.installation.controlVersion
      );
      expect(recovered.observedState).toBe(
        action === 'disable' ? 'installed_disabled' : 'tombstoned'
      );
      expect(recovered.id).toBe(f.active.id);
      expect(
        (await f.service.inspect(f.actor, f.active.id)).control.acquisitions.every(
          (row) => row.released
        )
      ).toBe(true);
      expect(f.live).toBe(0);
      await f.service.recover(f.actor, f.active.id, recovered.controlVersion);
      expect(f.live).toBe(0);
    } finally {
      await f.close();
    }
  });
}

it('cleans up an interrupted activation for its initiating actor and leaves the plugin toggleable', async () => {
  const f = await fixture();
  try {
    const stopped = await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    const authorize = f.authority.authorize;
    let checks = 0;
    // Authority is withdrawn while the activation is in flight.
    f.authority.authorize = async (actor, action, target) =>
      action === 'enable' && ++checks > 1 ? false : authorize(actor, action, target);
    await expect(
      f.service.enable(f.actor, f.active.id, stopped.controlVersion)
    ).rejects.toMatchObject({ code: 'unauthorized' });
    const failed = await f.service.inspect(f.actor, f.active.id);
    expect(failed.control.phase).toBe('activation_failed');
    expect(failed.installation.desiredState).toBe('enabled');

    expect(await f.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });

    const cleaned = await f.service.inspect(f.actor, f.active.id);
    expect(cleaned.control.phase).toBe('idle');
    expect(cleaned.installation).toMatchObject({
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      lastError: null
    });
    expect(cleaned.control.acquisitions.every((row) => row.released)).toBe(true);
    const audits = await f.store.readStandard(f.actor.tenantId, (state) =>
      state.audits.filter((row) => row.installationId === f.active.id)
    );
    expect(audits.findLast((row) => row.action === 'activation_cleanup_requested')).toMatchObject({
      actorId: f.actor.subjectId,
      actorKind: 'user',
      detail: {
        controlVersion: cleaned.installation.controlVersion,
        failedOperationId: failed.control.operationId,
        initiatedBy: 'system'
      }
    });
    expect(audits.findLast((row) => row.action === 'disable_completed')).toMatchObject({
      detail: { controlVersion: cleaned.installation.controlVersion }
    });
    // The system then tried to return it; the withdrawn authority still refuses.
    expect(audits.at(-1)).toMatchObject({
      action: 'system_restore_requested',
      detail: { controlVersion: cleaned.installation.controlVersion, initiatedBy: 'system' }
    });

    f.authority.authorize = authorize;
    const enabled = await f.service.enable(
      f.actor,
      f.active.id,
      cleaned.installation.controlVersion
    );
    expect(enabled.observedState).toBe('active');
    expect(f.live).toBe(1);
  } finally {
    await f.close();
  }
});

it('rejects corruption of the current schema receipt without resetting plugin data', async () => {
  const f = await fixture();
  try {
    const state = async () => [
      (await f.db.query('SELECT * FROM plugin_standard_tenants')).rows,
      (await f.db.query('SELECT * FROM plugin_standard_audits')).rows
    ];
    const before = await state();
    await f.db.query(
      "UPDATE keeco_domain_migrations SET checksum='invalid' WHERE domain='standard-plugin-tables'"
    );
    await expect(openSqliteStandardPluginStore(f.db, async () => f.identity)).rejects.toMatchObject(
      { code: 'sqlite_migration_checksum_mismatch' }
    );
    expect(await state()).toEqual(before);
  } finally {
    await f.close();
  }
});

it('filters restoration before pagination and rechecks current and historical package names under lock', async () => {
  const f = await fixture();
  try {
    const { tenantId } = f.actor;
    const keys = ['@keeco/plugins/calendar', '@keeco/calendar', '@keeco/bundle-calendar'];
    const ids = await f.store.transactStandard(tenantId, (state) =>
      keys.map((packageKey) => {
        const packageId = newEntityId();
        const id = newEntityId();
        state.packages.push({ ...state.packages[0]!, id: packageId, packageKey });
        state.revisions.push({ ...state.revisions[0]!, packageId, packageKey });
        state.installations.push({ ...state.installations[0]!, id, packageId, idempotencyKey: id });
        state.controls.push({ ...state.controls[0]!, installationId: id, acquisitions: [] });
        return id;
      })
    );
    const first = await f.store.activeStandardInstallations(1, undefined, keys);
    const next = await f.store.activeStandardInstallations(2, first[0], keys);
    expect([...first, ...next].map((row) => row.installationId)).toEqual(ids.sort());
    const lock = vi.spyOn(f.store, 'withStandardTransitionLock');
    const check = vi.fn(() => false);
    expect(await f.service.restoreProcessResources(['agent-skill'], check, keys[0])).toEqual({
      restored: 0,
      failed: 0
    });
    expect(lock.mock.calls.map(([, id]) => id)).toEqual(ids);
    expect(check).toHaveBeenCalledTimes(3);
    check.mockClear();
    vi.spyOn(f.store, 'activeStandardInstallations')
      .mockResolvedValueOnce([{ tenantId, installationId: f.active.id }])
      .mockResolvedValueOnce([]);
    await f.service.restoreProcessResources(['agent-skill'], check, keys[0]);
    expect(check).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('records the receipt of a restored component once across process starts', async () => {
  const f = await fixture();
  try {
    const history = () => f.store.readStandard(f.actor.tenantId, (state) => state.audits);
    const before = await history();
    await f.reopen({ releaseResources: true });
    expect(await f.service.restoreProcessResources(['agent-skill'])).toEqual({
      restored: 1,
      failed: 0
    });
    const recorded = await history();
    expect(recorded).toEqual([
      ...before,
      expect.objectContaining({ action: 'component_restored', installationId: f.active.id })
    ]);
    const revision = await f.store.contextRevision(f.actor.tenantId);
    await f.reopen();
    const mutations = vi.spyOn(f.store, 'transactStandard');
    expect(await f.service.restoreProcessResources(['agent-skill'])).toEqual({
      restored: 1,
      failed: 0
    });
    expect(mutations).not.toHaveBeenCalled();
    expect(await history()).toEqual(recorded);
    expect(await f.store.contextRevision(f.actor.tenantId)).toBe(revision);
  } finally {
    await f.close();
  }
});

it('reads the history another store committed after its own read', async () => {
  const f = await fixture();
  try {
    const whole = (state: object) => state;
    const before = await f.store.readStandard(f.actor.tenantId, (state) => state.audits.length);
    const other = await openSqliteStandardPluginStore(f.db, async () => f.identity);
    await other.transactStandard(f.actor.tenantId, (state) => {
      state.audits.push({ ...state.audits[0]!, id: newEntityId() });
      state.controls[0]!.acquisitions = [];
    });
    const seen = await f.store.readStandard(f.actor.tenantId, whole);
    expect(seen).toMatchObject({
      audits: { length: before + 1 },
      controls: [{ acquisitions: [] }]
    });
    await f.store.transactStandard(f.actor.tenantId, (state) => {
      state.audits.push({ ...state.audits[0]!, id: newEntityId() });
    });
    const fresh = await openSqliteStandardPluginStore(f.db, async () => f.identity);
    expect(await f.store.readStandard(f.actor.tenantId, whole)).toEqual(
      await fresh.readStandard(f.actor.tenantId, whole)
    );
  } finally {
    await f.close();
  }
});

it('reopens and updates plugin history larger than one SQLite result', async () => {
  const f = await fixture();
  try {
    // More rows, and more bytes, than one SQLite worker result carries.
    const copies = 1024 * 1024;
    await f.db.query(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<12000)
       INSERT INTO plugin_standard_audits(id,tenant_id,record)
       SELECT a.id || printf('-%05d',n.i), a.tenant_id,
         json_set(a.record,'$.id',a.id || printf('-%05d',n.i),'$.action','history',
           '$.detail',json_object('text',CASE WHEN n.i<=3 THEN replace(hex(zeroblob(?)),'00','简报') END))
       FROM n, (SELECT * FROM plugin_standard_audits WHERE tenant_id=? ORDER BY id LIMIT 1) a`,
      [copies, f.actor.tenantId]
    );
    await f.reopen();
    const intact = (state: { audits: { action: string; detail: Record<string, unknown> }[] }) =>
      state.audits.filter((audit) => audit.action === 'history').length === 12000 &&
      state.audits.filter((audit) => audit.detail.text === '简报'.repeat(copies)).length === 3;
    expect(await f.store.readStandard(f.actor.tenantId, intact)).toBe(true);
    const disabled = await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    expect(disabled.observedState).toBe('installed_disabled');
    await f.reopen();
    expect(await f.store.transactStandard(f.actor.tenantId, intact)).toBe(true);
  } finally {
    await f.close();
  }
});

it('updates plugins atomically after accumulated catalog history exceeds the worker request limit', async () => {
  const f = await fixture();
  try {
    const change = <T>(fn: Parameters<typeof f.store.transactStandard<T>>[1]) =>
      f.store.transactStandard(f.actor.tenantId, fn);
    const arrayBefore = await change((s) => s.audits);
    for (let n = 0; n < 3; n++)
      await change((s) => {
        s.audits.push({
          ...arrayBefore[0]!,
          id: newEntityId(),
          action: 'large-history',
          detail: { text: '简'.repeat(280000) }
        });
      });
    const stopped = await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    expect(stopped.observedState).toBe('installed_disabled');
    await change((s) => {
      s.audits[0]!.detail = { changed: true };
    });
    await f.reopen();
    const later = await change((s) => s.audits);
    expect(later[0]?.detail).toEqual({ changed: true });
    expect(later.filter((r) => r.action === 'large-history')).toHaveLength(3);
    expect((await f.db.query('SELECT * FROM plugin_component_admissions')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

// The durable state a process leaves behind when it exits during an activation.
async function interruptActivation(f: Awaited<ReturnType<typeof fixture>>) {
  const component = (await f.service.inspect(f.actor, f.active.id)).revision.components[0]!;
  const operationId = newEntityId();
  await f.store.transactStandard(f.actor.tenantId, (state) => {
    const row = state.installations.find((item) => item.id === f.active.id)!;
    const control = state.controls.find((item) => item.installationId === row.id)!;
    row.controlVersion++;
    row.desiredState = 'enabled';
    row.observedState = 'activating';
    control.phase = 'activating';
    control.operation = 'enable';
    control.operationId = operationId;
    control.acquisitions = [
      {
        key: `${row.id}:${row.controlVersion}:${component.id}`,
        componentId: component.id,
        packageId: row.packageId,
        controlVersion: row.controlVersion,
        resourceId: null,
        released: false
      }
    ];
    state.audits.push({
      id: newEntityId(),
      tenantId: f.actor.tenantId,
      actorId: f.actor.subjectId,
      actorKind: f.actor.subjectKind,
      installationId: row.id,
      packageId: row.packageId,
      at: new Date().toISOString(),
      action: 'enable_requested',
      detail: { controlVersion: row.controlVersion, operationId }
    });
  });
}

it('returns an activation the system cleaned up, once per process', async () => {
  const f = await fixture();
  try {
    await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    await interruptActivation(f);
    expect(await f.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
    const returned = await f.service.inspect(f.actor, f.active.id);
    expect(returned.installation).toMatchObject({
      desiredState: 'enabled',
      observedState: 'active'
    });
    expect(returned.control.acquisitions.filter((row) => !row.released)).toHaveLength(1);
    expect(f.live).toBe(1);
    const actions = await f.store.readStandard(f.actor.tenantId, (state) =>
      state.audits.filter((row) => row.installationId === f.active.id).map((row) => row.action)
    );
    expect(actions.slice(-7)).toEqual([
      'enable_requested',
      'activation_cleanup_requested',
      'disable_completed',
      'system_restore_requested',
      'enable_requested',
      'component_acquired',
      'enabled'
    ]);
    expect(await f.service.restoreSystemStop(f.actor, f.active.id)).toBeNull();
  } finally {
    await f.close();
  }
});

it('does not spend the automatic restore before the installation authority is ready', async () => {
  const f = await fixture();
  try {
    await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    await interruptActivation(f);
    const authorize = f.authority.authorize;
    f.authority.authorize = async () => {
      throw new Error('installation store unavailable');
    };
    await f.service.reconcileTransitions();
    f.authority.authorize = authorize;
    await f.service.recoverSystemStopped(f.actor);
    expect((await f.service.inspect(f.actor, f.active.id)).installation.observedState).toBe(
      'active'
    );
    expect(f.live).toBe(1);
  } finally {
    await f.close();
  }
});

it('retries an uncommitted restore request without duplicating the activation', async () => {
  const f = await fixture();
  try {
    await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    await interruptActivation(f);
    const authorize = f.authority.authorize;
    f.authority.authorize = async () => false;
    await f.service.reconcileTransitions();
    f.authority.authorize = authorize;
    const unavailable = new Error('audit write unavailable');
    vi.spyOn(f.store, 'transactStandard').mockRejectedValueOnce(unavailable);
    await expect(f.service.restoreSystemStop(f.actor, f.active.id)).rejects.toBe(unavailable);
    const attempts = await Promise.all([
      f.service.restoreSystemStop(f.actor, f.active.id),
      f.service.restoreSystemStop(f.actor, f.active.id)
    ]);
    expect(attempts.filter(Boolean)).toMatchObject([{ observedState: 'active' }]);
    expect(f.live).toBe(1);
  } finally {
    await f.close();
  }
});

it('skips manually disabled installations in the initial recovery snapshot', async () => {
  const f = await fixture();
  try {
    await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    const read = vi.spyOn(f.store, 'readStandard');
    await f.service.recoverSystemStopped(f.actor);
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.live).toBe(0);
  } finally {
    await f.close();
  }
});

async function denyRestore(f: Awaited<ReturnType<typeof fixture>>) {
  const { actor, active, service } = f;
  await service.disable(actor, active.id, active.controlVersion);
  await interruptActivation(f);
  const authorize = f.authority.authorize;
  f.authority.authorize = async (_, action) => action !== 'enable';
  await service.reconcileTransitions();
  f.authority.authorize = authorize;
  expect(await service.stoppedByActivationCleanup(actor, active.id)).toBe(true);
  return service.inspect(actor, active.id);
}

it('keeps a manually upgraded revision disabled after cleanup of the old one', async () => {
  const f = await fixture();
  try {
    const { actor, active, service } = f;
    const cleaned = await denyRestore(f);
    const target = await service.importPackage(
      actor,
      recoverySupply('Hello again.'),
      'upgrade',
      cleaned.revision.digest
    );
    await service.upgrade(actor, active.id, cleaned.installation.controlVersion, target.packageId);
    await f.reopen();
    await f.service.recoverSystemStopped(actor);
    expect((await f.service.inspect(actor, active.id)).installation).toMatchObject({
      packageId: target.packageId,
      desiredState: 'disabled',
      observedState: 'installed_disabled'
    });
    expect(f.live).toBe(0);
  } finally {
    await f.close();
  }
});

it('does not retry a manual enable after a denied restore', async () => {
  const f = await fixture();
  try {
    const { actor, active, service } = f;
    const cleaned = await denyRestore(f);
    f.refuse(true);
    await service.enable(actor, active.id, cleaned.installation.controlVersion);
    await f.reopen();
    f.refuse(false);
    await f.service.recoverSystemStopped(actor);
    expect((await f.service.inspect(actor, active.id)).installation.observedState).toBe('failed');
    expect(f.live).toBe(0);
  } finally {
    await f.close();
  }
});

it('retries its own failed restore at a later start, and leaves an actor failed enable alone', async () => {
  const f = await fixture();
  try {
    await f.service.disable(f.actor, f.active.id, f.active.controlVersion);
    await interruptActivation(f);
    f.refuse(true);
    expect(await f.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
    expect((await f.service.inspect(f.actor, f.active.id)).installation).toMatchObject({
      desiredState: 'enabled',
      observedState: 'failed',
      lastError: 'component_failed'
    });
    expect(f.live).toBe(0);
    // Not again in this process.
    await f.service.recoverSystemStopped(f.actor);
    expect((await f.service.inspect(f.actor, f.active.id)).installation.observedState).toBe(
      'failed'
    );
    // The next start returns it.
    await f.reopen();
    f.refuse(false);
    await f.service.recoverSystemStopped(f.actor);
    const returned = await f.service.inspect(f.actor, f.active.id);
    expect(returned.installation).toMatchObject({
      desiredState: 'enabled',
      observedState: 'active'
    });
    expect(f.live).toBe(1);
    // An actor's own failed enable is theirs to retry.
    const stopped = await f.service.disable(
      f.actor,
      f.active.id,
      returned.installation.controlVersion
    );
    f.refuse(true);
    await f.service.enable(f.actor, f.active.id, stopped.controlVersion);
    await f.reopen();
    f.refuse(false);
    await f.service.recoverSystemStopped(f.actor);
    expect((await f.service.inspect(f.actor, f.active.id)).installation).toMatchObject({
      desiredState: 'enabled',
      observedState: 'failed'
    });
    expect(f.live).toBe(0);
  } finally {
    await f.close();
  }
});
