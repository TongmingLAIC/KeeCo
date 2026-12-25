import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { TENCENT_CLI_VERSION, type TencentCliDriver } from '@keeco/plugins/tencent-meeting';
import { createTencentCliDriver } from '../packages/plugins/src/modules/tencent-meeting/host/tencent-cli-driver.js';
import { createVaultTencentCliDriver } from '../packages/plugins/src/modules/tencent-meeting/host/vault-driver.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-tencent-vault-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const actor = await ensureTestLocalOwner(db);
  let active = true,
    failRead = false,
    rotated = false;
  const profile = newEntityId(),
    key = credentialKey('tencent-cli-profile', profile);
  const dir = join(root, 'owners', actor.ownerId, profile);
  const bytes = Buffer.alloc(64, 7),
    next = Buffer.alloc(64, 9);
  const processDriver: TencentCliDriver = {
    available: true,
    login: vi.fn(async (_account, _profile, _signal, onUrl) => {
      await mkdir(join(dir, 'auth'), { recursive: true });
      await mkdir(join(dir, 'data'), { recursive: true });
      await writeFile(join(dir, 'auth', '.machine_id'), 'a'.repeat(48));
      await writeFile(
        join(dir, 'auth', 'config.json'),
        JSON.stringify({ active_open_id: 'provider_user' })
      );
      await writeFile(join(dir, 'data', 'provider_user.enc'), bytes);
      onUrl('https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=isolated');
    }),
    identity: vi.fn(async () => {
      expect(await readFile(join(dir, 'auth', '.machine_id'), 'utf8')).toBe('a'.repeat(48));
      expect(await readFile(join(dir, 'data', 'provider_user.enc'))).toEqual(
        rotated ? next : bytes
      );
      return { openId: 'provider_user', label: 'Isolated account' };
    }),
    read: vi.fn(async () => {
      await writeFile(join(dir, 'data', 'provider_user.enc'), next);
      rotated = true;
      if (failRead) throw new Error('read failed after refresh');
      return { events: [], cancelledIds: [] };
    }),
    remove: vi.fn(async () => {
      await rm(dir, { recursive: true, force: true });
    })
  };
  const options = { store, actor: async () => (active ? actor : null), processDriver };
  const driver = createVaultTencentCliDriver(root, options);
  const login = () => driver.login(actor.ownerId, profile, new AbortController().signal, () => {});
  return {
    root,
    db,
    store,
    actor,
    profile,
    key,
    dir,
    driver,
    processDriver,
    options,
    login,
    revoke: () => {
      active = false;
    },
    failRead: () => {
      failRead = true;
    }
  };
}
it('does not advertise or install an absent or unverified CLI on startup or read', async () => {
  const w = await world();
  const report = vi.fn();
  const device = createTencentCliDriver(w.root, report);
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'));
  try {
    await expect(device.probe()).resolves.toBe(false);
    await mkdir(join(w.root, 'tools'));
    await writeFile(join(w.root, 'tools', `tmeet-${TENCENT_CLI_VERSION}`), 'invalid', {
      mode: 0o700
    });
    await expect(device.probe()).resolves.toBe(false);
    await expect(device.identity(w.actor.ownerId, w.profile)).rejects.toThrow();
    expect(report.mock.calls.every(([fact]) => fact === null)).toBe(true);
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
});
it('seals CLI material in unified credentials, restores across driver restart and removes transient profiles', async () => {
  const w = await world();
  await w.login();
  expect(await readdir(join(w.root, 'owners', w.actor.ownerId))).toEqual([]);
  const stored = JSON.stringify(await w.store.readRecord(w.actor.tenantId, w.key));
  expect(stored).toContain('provider_user');
  const disk = await w.db.query('SELECT sealed_payload FROM credential_records', []);
  expect(JSON.stringify(disk.rows)).not.toContain('provider_user');
  expect(JSON.stringify(disk.rows)).not.toContain(Buffer.alloc(64, 7).toString('base64'));
  const restarted = createVaultTencentCliDriver(w.root, w.options);
  await Promise.all([
    restarted.identity(w.actor.ownerId, w.profile),
    restarted.identity(w.actor.ownerId, w.profile)
  ]);
  expect(w.processDriver.identity).toHaveBeenCalledTimes(2);
  expect(await readdir(join(w.root, 'owners', w.actor.ownerId))).toEqual([]);
});
it('saves refreshed ciphertext on a failed query and erases it when disconnected', async () => {
  const w = await world();
  await w.login();
  w.failRead();
  await expect(w.driver.read(w.actor.ownerId, w.profile, 'from', 'to')).rejects.toThrow(
    'read failed'
  );
  await w.driver.identity(w.actor.ownerId, w.profile);
  await w.driver.remove(w.actor.ownerId, w.profile);
  vi.mocked(w.processDriver.remove).mockClear();
  await w.driver.remove(w.actor.ownerId, w.profile);
  expect(w.processDriver.remove).not.toHaveBeenCalled();
  expect(await w.store.readRecord(w.actor.tenantId, w.key)).toEqual({
    version: 3,
    ownerId: w.actor.ownerId,
    revoked: true
  });
  await expect(w.driver.identity(w.actor.ownerId, w.profile)).rejects.toThrow('重新授权');
});
it('denies another account and permits only previously bound cleanup after an account switch', async () => {
  const w = await world();
  await w.login();
  await expect(w.driver.identity(newEntityId(), w.profile)).rejects.toThrow();
  w.revoke();
  await expect(w.driver.identity(w.actor.ownerId, w.profile)).rejects.toThrow();
  await w.driver.remove(w.actor.ownerId, w.profile);
  expect(JSON.stringify(await w.store.readRecord(w.actor.tenantId, w.key))).not.toContain(
    'ciphertext'
  );
});
it('fails closed after a vault commit failure instead of replaying a stale refresh token', async () => {
  const w = await world();
  await w.login();
  const original = w.store.modifyRecord.bind(w.store);
  vi.spyOn(w.store, 'modifyRecord').mockImplementationOnce(async (tenant, key, mutate) => {
    await mutate(await w.store.readRecord(tenant, key));
    throw new Error('disk full');
  });
  await expect(w.driver.read(w.actor.ownerId, w.profile, 'from', 'to')).rejects.toThrow('重新授权');
  w.store.modifyRecord = original;
  await expect(w.driver.identity(w.actor.ownerId, w.profile)).rejects.toThrow('重新授权');
  expect(w.processDriver.identity).not.toHaveBeenCalled();
  await w.driver.remove(w.actor.ownerId, w.profile);
  expect(await readdir(join(w.root, 'owners', w.actor.ownerId))).toEqual([]);
});
it('preserves only classified CLI errors and never exposes raw authorization output', async () => {
  const w = await world();
  const message = '腾讯会议官方组件等待授权超时，请重试。';
  vi.mocked(w.processDriver.login).mockRejectedValueOnce(
    Object.assign(new Error('private provider output'), { calendarCliPublicMessage: message })
  );
  await expect(w.login()).rejects.toMatchObject({ calendarCliPublicMessage: message });
  await w.driver.remove(w.actor.ownerId, w.profile);
  const second = await world();
  vi.mocked(second.processDriver.login).mockRejectedValueOnce(new Error('private token'));
  await expect(second.login()).rejects.toMatchObject({
    message: '腾讯会议凭据保存失败，请重新授权。'
  });
});
it('identifies a missing official profile separately from a vault write failure', async () => {
  const w = await world();
  vi.mocked(w.processDriver.login).mockResolvedValueOnce(undefined);
  await expect(w.login()).rejects.toMatchObject({
    calendarCliPublicMessage: '腾讯会议已返回授权，但未能读取官方加密凭据，请重试。'
  });
});
