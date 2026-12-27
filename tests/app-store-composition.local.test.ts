import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId, isEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding } from './helpers/host-plugin.js';

it('composes plugin resources over the host database, authenticates its owner and survives shutdown/restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-app-store-root-'));
  const config = configSchema.parse({
    server: { host: '127.0.0.1', port: 4310 },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_app_store_owner'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  const options = {
    userTerminalHome: join(root, 'terminal-home'),
    hostKey: {
      id: 'isolated-app-store',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
  const path = '/api/v1/plugin-resources/management/items';
  const input = {
    kind: 'skill' as const,
    name: 'Private draft',
    summary: 'Private schedule',
    publisherName: 'Owner',
    visibility: 'owner' as const
  };
  try {
    host = await startPersonalLocal(config, options);
    expect((await host.app.inject({ url: path, headers })).statusCode).toBe(401);
    const boot = await host.app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        ...headers,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': host.issueLocalBootstrapProof()
      }
    });
    expect(boot.statusCode, boot.body).toBe(200);
    const cookie = String(boot.headers['set-cookie']).split(';')[0]!;
    const authorized = { ...headers, cookie };
    const browseNative = () =>
      host!.app.inject({
        url: '/api/v1/plugin-resources/items?kind=system-app',
        headers: authorized
      });
    const native = await browseNative();
    expect(native.statusCode, native.body).toBe(200);
    expect(native.json()).toEqual([]);
    const meetingBundle = await hostPluginBinding(host, 'meeting');
    expect(
      host.pluginPlatform!.hostBundles!.ready(
        meetingBundle.installationId,
        meetingBundle.resourceId
      )
    ).toBe(true);
    expect(
      (
        await host.app.inject({
          method: 'POST',
          url: '/api/v1/plugin-resources/initialize',
          headers: authorized,
          payload: {}
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await host.app.inject({
          url: path,
          headers: { ...authorized, origin: 'http://foreign.invalid' }
        })
      ).statusCode
    ).toBe(403);
    const owner = { kind: 'local-owner' as const, id: (await host.owners.ensure()).ownerId };
    const item = await host.runtime.context.pluginResources.catalog.createItem(owner, input);
    const detail = await host.app.inject({ url: `${path}/${item.id}`, headers: authorized });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().item.id).toBe(item.id);
    expect(isEntityId(item.id)).toBe(true);
    expect(item.owner).toEqual({ kind: 'local-owner', id: (await host.owners.ensure()).ownerId });
    const rows = await host.runtime.context.sqliteDatabase.query(
      'SELECT id,owner_id FROM plugin_resource_items WHERE id=?',
      [item.id]
    );
    expect(rows.rows).toEqual([{ id: item.id, owner_id: item.owner.id }]);
    expect(
      host.runtime.composition
        .snapshot()
        .find((entry) => entry.name === '@keeco/plugin-platform/resources')?.active
    ).toBe(true);
    for (const payload of [
      { ...input, owner: { kind: 'account', id: newEntityId() } },
      { ...input, ownerId: newEntityId() }
    ])
      expect(
        (await host.app.inject({ method: 'POST', url: path, headers: authorized, payload }))
          .statusCode
      ).toBe(404);
    expect(
      (await host.app.inject({ url: `${path}?ownerId=${newEntityId()}`, headers: authorized }))
        .statusCode
    ).toBe(400);
    expect(
      (await host.app.inject({ url: `${path}?enterpriseId=${newEntityId()}`, headers: authorized }))
        .statusCode
    ).toBe(403);
    const version = await host.app.inject({
      method: 'POST',
      url: `${path}/${item.id}/versions`,
      headers: authorized,
      payload: {
        label: '1',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        manifest: { schemaVersion: 1, hosts: ['desktop'], permissions: [], capabilities: [] }
      }
    });
    expect(version.statusCode).toBe(404);
    expect(
      (
        await host.app.inject({
          method: 'POST',
          url: `${path}/${item.id}/publish`,
          headers: authorized,
          payload: { versionId: newEntityId(), expectedRevision: 0 }
        })
      ).statusCode
    ).toBe(404);
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await hostPluginBinding(host, 'meeting')).installationId).toBe(
      meetingBundle.installationId
    );
    expect((await browseNative()).json()).toEqual([]);
    expect(
      (await host.runtime.context.pluginResources.catalog.getItem(item.owner, item.id))?.id
    ).toBe(item.id);
    await host.close();
    await host.close();
    host = undefined;
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
