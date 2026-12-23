import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemoryPluginPlatformStore,
  PluginPlatformService,
  StandardPluginService,
  StandardResourceDrainPending,
  type StandardResourceOwner,
  type StandardPluginStore,
  type StandardState
} from '@keeco/plugin-platform';
import {
  PLUGIN_SCHEMA,
  MCP_SCHEMA,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';
const actor = { tenantId: 'tenant-one', subjectId: 'reviewer', subjectKind: 'user' as const };
function supply(version: string | null = 'release autumn', body = 'Hello', components = true) {
  const files = [
    {
      path: 'plugin.json',
      content: Buffer.from(
        JSON.stringify({
          $schema: PLUGIN_SCHEMA,
          name: 'sample',
          ...(version === null ? {} : { version })
        })
      )
    }
  ];
  if (components)
    files.push(
      {
        path: 'skills/hello/SKILL.md',
        content: Buffer.from(`---\nname: hello\ndescription: Say hello\n---\n${body}`)
      },
      {
        path: 'mcp.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: MCP_SCHEMA,
            mcpServers: { remote: { type: 'streamable-http', url: 'https://example.invalid/mcp' } }
          })
        )
      }
    );
  const parsed = parseAgentPluginPackage({ market: 'agent-plugins', files });
  if (!parsed.ok) throw new Error(parsed.error);
  return toStandardPackageSupply(parsed.pkg);
}
function setup(
  store: StandardPluginStore = new InMemoryPluginPlatformStore(),
  owner?: StandardResourceOwner
) {
  const meta = new InMemoryArtifactMetaStore();
  const artifacts = new ArtifactService(meta, new InMemoryBlobStore());
  const permission = { allowed: true };
  const authority = { authorize: async () => permission.allowed };
  const options = {
    artifacts,
    authority,
    ...(owner ? { owners: { 'agent-skill': owner, 'mcp-server': owner } } : {})
  };
  return {
    store,
    meta,
    artifacts,
    permission,
    options,
    service: new StandardPluginService(store, options)
  };
}
function ownerFixture() {
  const live = new Map<string, string>();
  const fenced = new Set<string>();
  const owner: StandardResourceOwner = {
    acquire: vi.fn(async (ctx) => {
      if (fenced.has(ctx.acquisitionKey)) throw new Error('fenced');
      live.set(ctx.acquisitionKey, ctx.component.id);
      return { resourceId: ctx.component.id, acquisitionKey: ctx.acquisitionKey };
    }),
    release: vi.fn(async (ctx) => {
      fenced.add(ctx.acquisitionKey);
      live.delete(ctx.acquisitionKey);
    })
  };
  return { owner, live, fenced };
}
async function installed(h: ReturnType<typeof setup>, source = supply()) {
  const revision = await h.service.importPackage(actor, source, 'delivery');
  const row = await h.service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'install'
  });
  return { revision, row };
}
describe('standard plugin durable installation boundary', () => {
  it('only reports newer installable revisions for visible, upgradable installations', async () => {
    const h = setup();
    const { revision, row } = await installed(h);
    const secondInstall = await h.service.install(actor, {
      packageId: revision.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: 'personal'
    });
    expect(await h.service.updatablePackages(actor)).toEqual([]);
    const next = await h.service.importPackage(
      actor,
      supply('next', 'changed'),
      'next',
      revision.digest
    );
    const readOnly = new StandardPluginService(h.store, {
      ...h.options,
      authority: { authorize: async (_actor, action) => action === 'read' }
    });
    expect(await readOnly.updatablePackages(actor)).toEqual([]);
    const hidden = new StandardPluginService(h.store, {
      ...h.options,
      authority: { authorize: async (_actor, _action, target) => !target.installationId }
    });
    expect(await hidden.updatablePackages(actor)).toEqual([]);
    expect(await h.service.updatablePackages(actor)).toEqual(['sample']);
    await h.service.upgrade(actor, row.id, row.controlVersion, next.packageId);
    expect(await h.service.updatablePackages(actor)).toEqual(['sample']);
    await h.service.revoke(actor, secondInstall.id, secondInstall.controlVersion, 'removed');
    expect(await h.service.updatablePackages(actor)).toEqual([]);
  });
  it('keeps a healthy Skill available when only the MCP artifact is unavailable', async () => {
    const f = ownerFixture();
    const h = setup(undefined, f.owner);
    const { row, revision } = await installed(h);
    const asset = revision.assets.find((entry) => entry.path === 'mcp.json')!;
    await h.meta.updateStatus(actor.tenantId, asset.artifactId, { status: 'deleted' }, new Date());
    const active = await h.service.enable(actor, row.id, row.controlVersion);
    expect(active.observedState).toBe('partially_active');
    expect([...f.live.values()]).toEqual(['skill:hello']);
    await expect(
      h.service.authorizeComponent(
        actor,
        row.id,
        'skill:hello',
        active.controlVersion,
        revision.digest
      )
    ).resolves.toMatchObject({ component: { id: 'skill:hello' } });
  });
  it('keeps a Skill callable when an independent MCP fails, and persists its failure', async () => {
    const f = ownerFixture();
    const acquire = f.owner.acquire;
    f.owner.acquire = async (ctx) => {
      if (ctx.component.kind === 'mcp-server') {
        f.live.set(ctx.acquisitionKey, ctx.component.id);
        throw new Error('remote unavailable');
      }
      return acquire(ctx);
    };
    const h = setup(undefined, f.owner);
    const { row, revision } = await installed(h);
    const active = await h.service.enable(actor, row.id, row.controlVersion);
    expect(active.observedState).toBe('partially_active');
    expect(f.live.size).toBe(1);
    const reopened = new StandardPluginService(h.store, h.options);
    const snapshot = await reopened.inspect(actor, row.id);
    expect(snapshot.control.phase).toBe('idle');
    expect(snapshot.control.acquisitions.find((a) => a.componentId === 'mcp:remote')).toMatchObject(
      {
        failure: 'component_failed',
        released: true,
        resourceId: null
      }
    );
    await expect(
      reopened.authorizeComponent(
        actor,
        row.id,
        'skill:hello',
        active.controlVersion,
        revision.digest
      )
    ).resolves.toMatchObject({ component: { id: 'skill:hello' } });
    await expect(
      reopened.authorizeComponent(
        actor,
        row.id,
        'mcp:remote',
        active.controlVersion,
        revision.digest
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    await reopened.disable(actor, row.id, active.controlVersion);
    expect(f.live.size).toBe(0);
  });

  it('does not claim partial availability until failed acquisitions are fenced', async () => {
    const f = ownerFixture();
    const acquire = f.owner.acquire;
    const release = f.owner.release;
    f.owner.acquire = async (ctx) => {
      const receipt = await acquire(ctx);
      if (ctx.component.kind === 'mcp-server') throw new Error('partial acquire');
      return receipt;
    };
    f.owner.release = async () => {
      throw new Error('cleanup unconfirmed');
    };
    const h = setup(undefined, f.owner);
    const { row } = await installed(h);
    await expect(h.service.enable(actor, row.id, row.controlVersion)).rejects.toMatchObject({
      code: 'release_failed'
    });
    const pending = await h.service.inspect(actor, row.id);
    expect(pending.installation.observedState).toBe('failed');
    expect(pending.control.acquisitions.some((a) => !a.released)).toBe(true);
    f.owner.release = release;
    await h.service.recover(actor, row.id, pending.installation.controlVersion);
    expect(f.live.size).toBe(0);
  });

  it('preflights every component before releasing any when a sealed skill run is draining', async () => {
    const h = setup();
    const events: string[] = [];
    let draining = true;
    const resource = (kind: 'skill' | 'mcp'): StandardResourceOwner => ({
      acquire: async (context) => ({
        resourceId: context.component.id,
        acquisitionKey: context.acquisitionKey
      }),
      prepareRelease: async () => {
        events.push(`prepare:${kind}`);
        if (kind === 'skill' && draining)
          throw new StandardResourceDrainPending('sealed run still uses the skill');
      },
      release: async () => {
        events.push(`release:${kind}`);
      }
    });
    const service = new StandardPluginService(h.store, {
      artifacts: h.artifacts,
      authority: { authorize: async () => true },
      owners: { 'agent-skill': resource('skill'), 'mcp-server': resource('mcp') }
    });
    const { row } = await installed(h);
    const active = await service.enable(actor, row.id, row.controlVersion);
    const pending = await service.disable(actor, active.id, active.controlVersion);
    expect(pending.observedState).toBe('releasing');
    expect(events).not.toContain('release:skill');
    expect(events).not.toContain('release:mcp');
    draining = false;
    const prior = events.length;
    const disabled = await service.recover(actor, active.id, pending.controlVersion);
    expect(disabled.observedState).toBe('installed_disabled');
    const resumed = events.slice(prior);
    const firstRelease = resumed.findIndex((event) => event.startsWith('release:'));
    expect(resumed.slice(0, firstRelease).sort()).toEqual(['prepare:mcp', 'prepare:skill']);
    expect(resumed.slice(firstRelease).sort()).toEqual(['release:mcp', 'release:skill']);
  });
  it('lists only the actor tenant revisions and installations with read authority', async () => {
    const h = setup();
    const { revision, row } = await installed(h);
    expect((await h.service.listRevisions(actor)).map((value) => value.packageId)).toEqual([
      revision.packageId
    ]);
    expect(
      (await h.service.listInstallations(actor)).map((value) => value.installation.id)
    ).toEqual([row.id]);
    expect(await h.service.listRevisions({ ...actor, tenantId: 'other' })).toEqual([]);
    expect(await h.service.listInstallations({ ...actor, tenantId: 'other' })).toEqual([]);
    h.permission.allowed = false;
    await expect(h.service.listRevisions(actor)).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(h.service.listInstallations(actor)).rejects.toMatchObject({
      code: 'unauthorized'
    });
  });
  it('preserves absent/nonSemVer source versions and binds actual uploaded bytes without executing', async () => {
    const { owner } = ownerFixture();
    const h = setup(undefined, owner);
    const { revision, row } = await installed(h);
    expect(revision.originalVersion).toBe('release autumn');
    expect(revision.components.map((x) => x.kind)).toEqual(['agent-skill', 'mcp-server']);
    expect(row.observedState).toBe('installed_disabled');
    expect(owner.acquire).not.toHaveBeenCalled();
    for (const asset of revision.assets) {
      const record = await h.artifacts.get(actor.tenantId, asset.artifactId);
      expect(record).toMatchObject({
        tenantId: actor.tenantId,
        status: 'available',
        digest: asset.digest,
        sizeBytes: asset.sizeBytes
      });
      const read = await h.artifacts.open(actor.tenantId, asset.artifactId);
      const parts = [];
      for await (const chunk of read.stream) parts.push(Buffer.from(chunk));
      expect(Buffer.concat(parts)).toEqual(
        Buffer.from(supply().files.find((x) => x.path === asset.path)!.content)
      );
    }
    const minimal = setup();
    expect(
      (await minimal.service.importPackage(actor, supply(null, '', false), 'minimum'))
        .originalVersion
    ).toBeNull();
    const pkg = await h.store.transactStandard(actor.tenantId, (state) => state.packages[0]);
    expect(pkg?.version).toBe(`content:${revision.digest}`);
    expect(pkg?.trust).toBe('untrusted');
  });
  it('replays exact content and installation; rejects changed key payload and implicit upgrades', async () => {
    const h = setup();
    const { revision, row } = await installed(h);
    expect((await h.service.importPackage(actor, supply(), 'delivery')).packageId).toBe(
      revision.packageId
    );
    expect((await h.service.importPackage(actor, supply(), 'second-delivery')).packageId).toBe(
      revision.packageId
    );
    expect(
      (await h.service.install(actor, { packageId: revision.packageId, idempotencyKey: 'install' }))
        .id
    ).toBe(row.id);
    expect(
      (await h.service.install(actor, { packageId: revision.packageId, idempotencyKey: 'another' }))
        .id
    ).toBe(row.id);
    await expect(
      h.service.importPackage(actor, supply('release autumn', 'changed'), 'delivery')
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      h.service.importPackage(actor, supply('release autumn', 'changed'), 'changed')
    ).rejects.toMatchObject({ code: 'conflict' });
    const next = await h.service.importPackage(
      actor,
      supply('release autumn', 'changed'),
      'reviewed',
      revision.digest
    );
    await expect(
      h.service.install(actor, { packageId: next.packageId, idempotencyKey: 'next' })
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      h.service.install(actor, { packageId: next.packageId, idempotencyKey: 'install' })
    ).rejects.toMatchObject({ code: 'conflict' });
  });
  it('rejects cross-tenant, missing ready artifacts and byte drift including completed import replay', async () => {
    const h = setup();
    const { revision } = await installed(h);
    await expect(
      h.service.install(
        { ...actor, tenantId: 'other' },
        { packageId: revision.packageId, idempotencyKey: 'x' }
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    const asset = revision.assets[0]!;
    for (const patch of [
      { status: 'uploading' as const },
      { status: 'available' as const, sizeBytes: 999 },
      {
        status: 'available' as const,
        sizeBytes: asset.sizeBytes,
        digest: 'sha256:' + '0'.repeat(64)
      }
    ]) {
      await h.meta.updateStatus(actor.tenantId, asset.artifactId, patch, new Date());
      await expect(h.service.importPackage(actor, supply(), 'delivery')).rejects.toMatchObject({
        code: 'asset_unavailable'
      });
      await expect(
        h.service.install(actor, { packageId: revision.packageId, idempotencyKey: 'x' })
      ).rejects.toMatchObject({ code: 'asset_unavailable' });
    }
  });
  it('does not trust a foreign tenant artifact returned by the upload port', async () => {
    const h = setup();
    const foreign = new StandardPluginService(h.store, {
      ...h.options,
      artifacts: {
        ...h.options.artifacts,
        put: async () => ({
          record: {
            id: 'foreign',
            tenantId: 'other',
            status: 'available',
            digest: supply().files[0]!.digest,
            sizeBytes: supply().files[0]!.content.length
          },
          replayed: false
        }),
        get: async () => ({
          id: 'foreign',
          tenantId: 'other',
          status: 'available',
          digest: supply().files[0]!.digest,
          sizeBytes: supply().files[0]!.content.length
        }),
        remove: async () => {
          throw new Error('must not delete');
        }
      }
    });
    await expect(foreign.importPackage(actor, supply(), 'foreign')).rejects.toMatchObject({
      code: 'asset_unavailable'
    });
    expect(await h.store.transactStandard(actor.tenantId, (s) => s.revisions.length)).toBe(0);
  });
  it('resumes partial uploads and failed atomic metadata commit without executable half-state', async () => {
    const base = new InMemoryPluginPlatformStore();
    let rejectCommit = true;
    const store: StandardPluginStore = {
      standardDurability: 'memory',
      ownerOf: (tenantId) => base.ownerOf(tenantId),
      pendingStandardTransitions: (limit, after) => base.pendingStandardTransitions(limit, after),
      activeStandardInstallations: (limit, after) => base.activeStandardInstallations(limit, after),
      withStandardTransitionLock: (tenant, id, run) =>
        base.withStandardTransitionLock(tenant, id, run),
      transactStandard: <T>(tenant: string, mutate: (s: StandardState) => T) =>
        base.transactStandard(tenant, (s) => {
          const result = mutate(s);
          if (rejectCommit && s.revisions.length) {
            rejectCommit = false;
            throw new Error('commit failed');
          }
          return result;
        })
    };
    const h = setup(store);
    await expect(h.service.importPackage(actor, supply(), 'job')).rejects.toThrow('commit failed');
    const failed = await base.transactStandard(actor.tenantId, (s) => s);
    expect(failed.revisions).toHaveLength(0);
    expect(failed.installations).toHaveLength(0);
    expect(failed.imports[0]?.assets).toHaveLength(3);
    expect(failed.imports[0]?.status).toBe('failed');
    const count = (await h.meta.list(actor.tenantId, { limit: 100 })).length;
    const reopened = new StandardPluginService(store, h.options);
    const rev = await reopened.importPackage(actor, supply(), 'job');
    expect(rev.assets).toHaveLength(3);
    expect((await h.meta.list(actor.tenantId, { limit: 100 })).length).toBe(count);
  });
  it('requires current authority and explicit owners, and fences legacy mutation paths', async () => {
    const h = setup();
    const { revision, row } = await installed(h);
    await expect(h.service.enable(actor, row.id, 1)).rejects.toMatchObject({
      code: 'owner_unavailable'
    });
    expect((await h.service.inspect(actor, row.id)).installation.controlVersion).toBe(1);
    const old = new PluginPlatformService(h.store as InMemoryPluginPlatformStore);
    await expect(
      old.install({
        tenantId: actor.tenantId,
        packageId: revision.packageId,
        scopeKind: 'tenant',
        idempotencyKey: 'old'
      })
    ).rejects.toMatchObject({ code: 'plugin_invalid_state' });
    await expect(old.disable(actor.tenantId, row.id, 1)).rejects.toMatchObject({
      code: 'plugin_invalid_state'
    });
    h.permission.allowed = false;
    await expect(h.service.revoke(actor, row.id, 1, 'revoked')).rejects.toMatchObject({
      code: 'unauthorized'
    });
  });
  it('enables via owners, rejects stale/current revoked grants and tombstones only after release', async () => {
    const f = ownerFixture();
    const h = setup(undefined, f.owner);
    const { revision, row } = await installed(h);
    const active = await h.service.enable(actor, row.id, 1);
    expect(f.live.size).toBe(2);
    expect(
      (
        await h.service.authorizeComponent(
          actor,
          row.id,
          'skill:hello',
          active.controlVersion,
          revision.digest
        )
      ).assets.length
    ).toBeGreaterThan(0);
    await expect(
      h.service.authorizeComponent(actor, row.id, 'skill:hello', 1, revision.digest)
    ).rejects.toMatchObject({ code: 'cas_conflict' });
    h.permission.allowed = false;
    await expect(
      h.service.authorizeComponent(actor, row.id, 'skill:hello', 2, revision.digest)
    ).rejects.toMatchObject({ code: 'unauthorized' });
    h.permission.allowed = true;
    expect((await h.service.revoke(actor, row.id, 2, 'review withdrawn')).observedState).toBe(
      'tombstoned'
    );
    expect(f.live.size).toBe(0);
    await expect(
      h.service.authorizeComponent(actor, row.id, 'skill:hello', 3, revision.digest)
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await h.artifacts.get(actor.tenantId, revision.assets[0]!.artifactId)).status).toBe(
      'available'
    );
  });
  it('rejects concurrent stale upgrade and recovers interrupted release after service restart', async () => {
    const f = ownerFixture();
    let failClose = true;
    const release = f.owner.release;
    f.owner.release = async (ctx) => {
      if (failClose) throw new Error('close failed');
      await release(ctx);
    };
    const h = setup(undefined, f.owner);
    const { revision, row } = await installed(h);
    await h.service.enable(actor, row.id, 1);
    const next = await h.service.importPackage(
      actor,
      supply('second', 'new'),
      'next',
      revision.digest
    );
    await expect(h.service.upgrade(actor, row.id, 1, next.packageId)).rejects.toMatchObject({
      code: 'cas_conflict'
    });
    await expect(h.service.upgrade(actor, row.id, 2, next.packageId)).rejects.toMatchObject({
      code: 'release_failed',
      message: 'Plugin component operation failed'
    });
    const pending = await h.service.inspect(actor, row.id);
    expect(pending.installation).toMatchObject({
      packageId: revision.packageId,
      desiredState: 'disabled',
      observedState: 'failed',
      controlVersion: 3
    });
    expect(pending.control.phase).toBe('release_failed');
    failClose = false;
    const restarted = new StandardPluginService(h.store, h.options);
    expect(await restarted.recover(actor, row.id, 3)).toMatchObject({
      packageId: next.packageId,
      observedState: 'installed_disabled'
    });
    expect(f.live.size).toBe(0);
    const state = await h.store.transactStandard(actor.tenantId, (s) => s);
    expect(state.revisions).toHaveLength(2);
    expect(state.audits.some((x) => x.action === 'upgrade_completed')).toBe(true);
  });
  it('confirms an actual file resource close and retains a failed close for recovery', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'p25d-owner-'));
    const handle = await open(join(directory, 'resource'), 'w+');
    let failClose = true;
    let closed = false;
    const owner: StandardResourceOwner = {
      acquire: async (ctx) => ({ resourceId: 'file', acquisitionKey: ctx.acquisitionKey }),
      release: async () => {
        if (failClose) throw new Error('close failed');
        if (!closed) {
          await handle.close();
          closed = true;
        }
      }
    };
    try {
      const h = setup(undefined, owner);
      const { row } = await installed(h);
      await h.service.enable(actor, row.id, 1);
      await expect(h.service.revoke(actor, row.id, 2, 'done')).rejects.toMatchObject({
        code: 'release_failed',
        message: 'Plugin component operation failed'
      });
      expect(closed).toBe(false);
      await handle.write('still open');
      failClose = false;
      expect((await h.service.recover(actor, row.id, 3)).observedState).toBe('tombstoned');
      await expect(handle.stat()).rejects.toThrow();
    } finally {
      await handle.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('fences late activation after concurrent revoke, never restoring active state', async () => {
    let started!: () => void;
    const entering = new Promise<void>((r) => {
      started = r;
    });
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    const f = ownerFixture();
    const acquire = f.owner.acquire;
    f.owner.acquire = async (ctx) => {
      started();
      await gate;
      return acquire(ctx);
    };
    const h = setup(undefined, f.owner);
    const { row } = await installed(h);
    const enabling = h.service.enable(actor, row.id, 1);
    const rejected = expect(enabling).rejects.toThrow();
    await entering;
    expect((await h.service.revoke(actor, row.id, 2, 'stop')).observedState).toBe('releasing');
    resume();
    await rejected;
    expect(await h.service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
    expect(f.live.size).toBe(0);
    expect((await h.service.inspect(actor, row.id)).installation.observedState).toBe('tombstoned');
  });
  it('retries an interrupted byte upload and preserves shared artifacts on revoke', async () => {
    const h = setup();
    let calls = 0;
    let failing = true;
    const artifacts = {
      get: h.artifacts.get.bind(h.artifacts),
      remove: h.artifacts.remove.bind(h.artifacts),
      put: async (input: Parameters<typeof h.artifacts.put>[0]) => {
        calls++;
        if (failing && calls === 2) throw new Error('upload interrupted');
        return h.artifacts.put(input);
      }
    };
    const service = new StandardPluginService(h.store, { ...h.options, artifacts });
    await expect(service.importPackage(actor, supply(), 'interrupted')).rejects.toThrow(
      'upload interrupted'
    );
    const state = await h.store.transactStandard(actor.tenantId, (s) => s);
    expect(state.imports[0]?.assets).toHaveLength(1);
    expect(state.revisions).toHaveLength(0);
    const first = state.imports[0]!.assets[0]!.artifactId;
    failing = false;
    const rev = await service.importPackage(actor, supply(), 'interrupted');
    expect(rev.assets.find((a) => a.artifactId === first)).toBeDefined();
    const shared = rev.assets[0]!;
    const bytes = supply().files.find((f) => f.path === shared.path)!.content;
    const other = await h.artifacts.put({
      tenantId: 'other-tenant',
      name: 'shared',
      mediaType: 'text/plain',
      createdBy: 'other',
      content: (async function* () {
        yield bytes;
      })()
    });
    const install = await service.install(actor, { packageId: rev.packageId, idempotencyKey: 'i' });
    await service.revoke(actor, install.id, 1, 'done');
    expect((await h.artifacts.get('other-tenant', other.record.id)).status).toBe('available');
    expect((await h.artifacts.get(actor.tenantId, shared.artifactId)).status).toBe('available');
  });
  it('preserves long standard inventory paths without exceeding Artifact display-name limits', async () => {
    const h = setup();
    const long =
      'assets/' + 'a'.repeat(200) + '/' + 'b'.repeat(200) + '/' + 'c'.repeat(200) + '.txt';
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: [
        {
          path: 'plugin.json',
          content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'long-path' }))
        },
        { path: long, content: Buffer.from('asset') }
      ]
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const rev = await h.service.importPackage(actor, toStandardPackageSupply(parsed.pkg), 'long');
    const bound = rev.assets.find((a) => a.path === long)!;
    expect(bound).toBeDefined();
    expect(
      (await h.artifacts.get(actor.tenantId, bound.artifactId)).name.length
    ).toBeLessThanOrEqual(500);
  });
});
