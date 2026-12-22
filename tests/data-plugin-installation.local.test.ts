import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { LocalDataPluginAuthority } from '../apps/api/src/local-data-plugin-authority.js';
import {
  dataPluginEntry,
  validateDataPluginBinding,
  validateDataPluginModule
} from '@keeco/plugins/data/host/plugin-binding';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('runs Data from an owned Bundle with current permissions, restart recovery and commit fences', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-store-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_data_store'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_data_store=${boot.token}`
    };
    const actor = {
      subjectKind: 'user' as const,
      subjectId: boot.owner.userId,
      tenantId: boot.owner.tenantId
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    let plugins = host.pluginPlatform!;
    const authority = () =>
      new LocalDataPluginAuthority({
        service: () => plugins.service,
        store: () => plugins.store,
        host: () => plugins.hostBundles!,
        database: host!.runtime.context.sqliteDatabase,
        currentOwner: () => host!.owners.current(),
        lifetime: () => host!.runtime.context.dataPluginHost
      });
    const catalog = await get('/api/v1/standard-plugins/packages');
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(catalog.json().builtins).toContainEqual(expect.objectContaining({ key: 'data' }));
    expect(await authority().context(actor)).toBeNull();
    const first = await get('/api/v1/data/sources');
    expect(first.statusCode, first.body).toBe(200);
    const original = (await authority().resolve(actor))!;
    expect(original.packageKey).toBe('@keeco/plugins/data');
    const path = `/api/v1/plugins/installations/${original.installationId}/permissions`;
    const initial = await get(path);
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json().capabilities).toHaveLength(42);
    const forged = await host.app.inject({
      method: 'POST',
      url: `/api/v1/standard-plugins/installations/${original.installationId}/disable`,
      headers,
      payload: { expectedControlVersion: original.controlVersion, accountId: newEntityId() }
    });
    expect(forged.statusCode, forged.body).toBe(400);
    expect((await get('/api/v1/data/sources')).statusCode).toBe(200);
    const duplicate = await plugins.service.install(actor, {
      packageId: original.packageId,
      idempotencyKey: 'same-host-bundle',
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    expect(duplicate.id).toBe(original.installationId);
    for (const field of ['installationId', 'packageId', 'resourceId'] as const) {
      await expect(
        authority().assert(actor, { ...original, [field]: newEntityId() })
      ).rejects.toThrow();
      await expect(
        authority().resolveHistorical(actor, { ...original, [field]: newEntityId() })
      ).rejects.toThrow();
    }
    await expect(
      authority().assert({ ...actor, subjectId: newEntityId() }, original)
    ).rejects.toThrow();
    const entry = dataPluginEntry(original, ['data.sources']);
    await validateDataPluginBinding(authority(), actor, entry);
    const previousLifetime = plugins.hostBundles!.lifetime('@keeco/plugins/data');
    await host.close();
    host = await startPersonalLocal(config, options);
    plugins = host.pluginPlatform!;
    expect(previousLifetime.active).toBe(false);
    expect(plugins.hostBundles!.lifetime('@keeco/plugins/data')).not.toBe(previousLifetime);
    const recovered = (await authority().resolve(actor))!;
    expect(recovered.installationId).toBe(original.installationId);
    expect(recovered.packageId).toBe(original.packageId);
    expect(recovered.resourceId).toBe(original.resourceId);
    expect(await authority().resolveHistorical(actor, original)).toEqual(recovered);
    await validateDataPluginModule(authority(), actor, entry);
    await validateDataPluginBinding(authority(), actor, entry);
    expect((await get('/api/v1/data/sources')).statusCode).toBe(200);
    const db = host.runtime.context.sqliteDatabase;
    await db.query('CREATE TABLE data_authority_probe (value TEXT)');
    const scoped = authority();
    const changed = { ...recovered, resourceId: newEntityId() };
    const consume = vi.fn(async () => {});
    const pending = scoped.withCommit(actor, changed, consume);
    changed.resourceId = recovered.resourceId;
    await expect(pending).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    let releaseDetached!: () => void;
    const detachedGate = new Promise<void>((resolve) => {
      releaseDetached = resolve;
    });
    let detached!: Promise<unknown>;
    const lookup = vi.spyOn(plugins.store, 'resolveUserComponent');
    await scoped.withCommit(actor, recovered, async () => {
      await scoped.withCommit(actor, recovered, async () => {
        detached = detachedGate.then(() =>
          db.query("INSERT INTO data_authority_probe VALUES ('expired scope')")
        );
      });
      const rejected = expect(detached).rejects.toThrow();
      releaseDetached();
      await rejected;
    });
    const calls = lookup.mock.calls.filter((args) => args[4] === recovered.installationId);
    lookup.mockRestore();
    expect(calls).toHaveLength(1);
    let entered!: () => void, resume!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const write = authority().withCommit(actor, recovered, async () => {
      entered();
      await paused;
      await db.query("INSERT INTO data_authority_probe VALUES ('must not commit')");
    });
    const rejected = expect(write).rejects.toThrow();
    await inside;
    const stopped = await plugins.service.disable(
      actor,
      recovered.installationId,
      recovered.controlVersion
    );
    resume();
    await rejected;
    expect((await db.query('SELECT * FROM data_authority_probe')).rows).toEqual([]);
    await expect(scoped.guards(actor, recovered)).rejects.toThrow();
    expect(await authority().resolve(actor)).toBeNull();
    expect((await get('/api/v1/data/sources')).statusCode).toBe(409);
    const enabled = await plugins.service.enable(actor, stopped.id, stopped.controlVersion);
    expect(enabled.observedState).toBe('active');
    expect((await get('/api/v1/data/sources')).statusCode).toBe(200);
    await expect(authority().assert(actor, recovered)).rejects.toThrow();
    await plugins.service.setCodeApproval(actor, original.packageId, original.packageDigest, false);
    expect(await authority().resolve(actor)).toBeNull();
    await host.close();
    host = await startPersonalLocal(config, options);
    const response = await get('/api/v1/standard-plugins/installations');
    expect(response.statusCode, response.body).toBe(200);
    const persisted = response
      .json()
      .find(
        (row: { installation: { id: string } }) => row.installation.id === original.installationId
      );
    expect(persisted.installation.desiredState).toBe('disabled');
    expect(persisted.codeApproved).toBe(false);
    expect((await get('/api/v1/data/sources')).statusCode).toBe(409);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
