import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { isEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('enforces the directory installation switch for contact mutations and original revisions across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-directory-mutations-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_directory_mutations'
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
      cookie: `isolated_directory_mutations=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const ready = () =>
      expect.poll(async () => !!(await hostPluginBinding(host!, 'directory'))).toBe(true);
    await ready();
    const directory = await hostPluginBinding(host, 'directory');
    const set = (enabled: boolean) =>
      setHostPluginEnabled(host!, directory.installationId, enabled);
    const endpoint = '/api/v1/personal-contacts';
    const original = {
      commandKey: 'original-contact',
      name: '林一',
      email: 'lin@example.com',
      phone: '+86 10000',
      notes: '原始联系人'
    };
    const created = await post(endpoint, original);
    expect(created.statusCode, created.body).toBe(200);
    const contact = created.json().contact;
    expect(isEntityId(contact.id)).toBe(true);
    expect(contact).not.toHaveProperty('accountId');
    const path = `${endpoint}/${contact.id}`;
    const change = {
      name: '林二',
      email: 'new@example.com',
      phone: '+86 20000',
      notes: '已更新',
      expectedRevision: 1
    };
    const unchanged = async () => {
      const response = await get(endpoint);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().contacts).toEqual([contact]);
    };
    await set(false);
    expect((await post(path, change)).statusCode).toBe(409);
    expect((await post(`${path}/remove`, { expectedRevision: 1 })).statusCode).toBe(409);
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await host.owners.current())?.ownerId).toBe(boot.owner.ownerId);
    expect((await get(endpoint)).statusCode).toBe(409);
    expect((await post(path, change)).statusCode).toBe(409);
    await set(true);
    await unchanged();
    const updated = await post(path, change);
    expect(updated.statusCode, updated.body).toBe(200);
    const current = updated.json().contact;
    expect(current).toMatchObject({
      id: contact.id,
      name: change.name,
      email: change.email,
      phone: change.phone,
      notes: change.notes,
      revision: 2,
      createdAt: contact.createdAt
    });
    expect((await post(path, change)).json().contact).toEqual(current);
    expect((await post(path, { ...change, name: '过期更改' })).statusCode).toBe(409);
    await set(false);
    expect((await post(`${path}/remove`, { expectedRevision: 2 })).statusCode).toBe(409);
    expect((await post(path, { ...change, expectedRevision: 2 })).statusCode).toBe(409);
    await set(true);
    expect((await post(`${path}/remove`, { expectedRevision: 1 })).statusCode).toBe(409);
    expect((await get(endpoint)).json().contacts).toEqual([current]);
    const removed = await post(`${path}/remove`, { expectedRevision: 2 });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json()).toEqual({ id: contact.id, deleted: true, revision: 3 });
    expect((await post(`${path}/remove`, { expectedRevision: 2 })).json()).toEqual(removed.json());
    expect((await get(endpoint)).json().contacts).toEqual([]);
    expect((await post(endpoint, original)).statusCode).toBe(409);

    await host.close();
    host = await startPersonalLocal(config, options);
    await ready();
    expect((await get(endpoint)).json().contacts).toEqual([]);
    expect((await post(endpoint, original)).statusCode).toBe(409);
    expect((await post(path, { ...change, expectedRevision: 3 })).statusCode).toBe(404);
    expect((await post(`${path}/remove`, { expectedRevision: 2 })).json()).toEqual(removed.json());
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
