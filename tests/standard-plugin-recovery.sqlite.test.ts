import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Context, type Fiber } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  SqliteStandardPluginStore,
  StandardPluginService,
  type StandardResourceOwner
} from '@keeco/plugin-platform';
import { PLUGIN_SCHEMA, parseAgentPluginPackage, toStandardPackageSupply } from '@keeco/imports';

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
    live = 0;
  const owner: StandardResourceOwner = {
    async acquire(request) {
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
  const options = {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'agent-skill': owner }
  };
  let store = await SqliteStandardPluginStore.open(db, async () => identity);
  let service = new StandardPluginService(store, options);
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'recovery' }))
      },
      {
        path: 'skills/hello/SKILL.md',
        content: Buffer.from('---\nname: hello\ndescription: Say hello\n---\nHello.')
      }
    ]
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const revision = await service.importPackage(
    actor,
    toStandardPackageSupply(parsed.pkg),
    'import'
  );
  const installed = await service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'install'
  });
  const active = await service.enable(actor, installed.id, installed.controlVersion);
  return {
    actor,
    identity,
    active,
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
    async reopen() {
      await db.close();
      db = await SqliteDatabase.open(filename);
      store = await SqliteStandardPluginStore.open(db, async () => identity);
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
    const otherStore = await SqliteStandardPluginStore.open(f.db, async () => f.identity);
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
    const rows = (await f.db.query('SELECT * FROM standard_plugin_state')).rows;
    const admissions = (await f.db.query('SELECT * FROM plugin_component_admissions')).rows;
    expect(admissions).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      owner_key: `local-owner:${f.identity.id}`,
      owner: JSON.stringify(f.identity)
    });
    await f.reopen();
    expect(await f.store.transactStandard(f.actor.tenantId, (state) => state)).toEqual(before);
    expect((await f.db.query('SELECT * FROM standard_plugin_state')).rows).toEqual(rows);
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
    const before = (await f.db.query('SELECT revision,state FROM standard_plugin_state')).rows;
    const queries = vi.spyOn(f.db, 'query');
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
    const snapshotResults = await Promise.all(
      queries.mock.calls.flatMap(([sql], index) =>
        sql.includes('CASE WHEN revision=') ? [queries.mock.results[index]!.value] : []
      )
    );
    expect(snapshotResults.length).toBeGreaterThan(1);
    expect(snapshotResults.slice(1).every((result) => result.rows[0].state === null)).toBe(true);
    queries.mockRestore();
    mutations.mockRestore();
    expect((await f.db.query('SELECT revision,state FROM standard_plugin_state')).rows).toEqual(
      before
    );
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

    const other = await SqliteStandardPluginStore.open(f.db, async () => f.identity);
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

it('rejects corruption of the current schema receipt without resetting plugin data', async () => {
  const f = await fixture();
  try {
    const before = (await f.db.query('SELECT * FROM standard_plugin_state')).rows;
    await f.db.query(
      "UPDATE keeco_domain_migrations SET checksum='invalid' WHERE domain='standard-plugins'"
    );
    await expect(
      SqliteStandardPluginStore.open(f.db, async () => f.identity)
    ).rejects.toMatchObject({ code: 'sqlite_migration_checksum_mismatch' });
    expect((await f.db.query('SELECT * FROM standard_plugin_state')).rows).toEqual(before);
  } finally {
    await f.close();
  }
});

it('reopens and updates plugin history larger than one SQLite result', async () => {
  const f = await fixture();
  try {
    const copies = 3 * 1024 * 1024;
    await f.db.query(
      `UPDATE standard_plugin_state SET revision=revision+1,
       state=json_set(state,'$.audits[0].detail.text',replace(hex(zeroblob(?)),'00','简报'))
       WHERE tenant_id=?`,
      [copies, f.actor.tenantId]
    );
    const intact = (state: { audits: { detail: Record<string, unknown> }[] }) =>
      state.audits[0]?.detail.text === '简报'.repeat(copies);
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
      s.audits.pop();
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
