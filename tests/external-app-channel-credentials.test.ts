import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ExternalAppChannelCredentials,
  externalAppChannelCredentialKey,
  type ExternalAppChannelBinding,
  type ExternalAppChannelAuthorize,
  type ExternalAppChannelProvisionGuard
} from '../apps/api/src/external-app-channel-credentials.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const config = (appId: string) => ({
  appId,
  verificationToken: 'isolated-verification',
  encryptKey: 'isolated-encryption',
  botOpenId: 'isolated-bot',
  groupMentions: false,
  timestampWindowSec: 300,
  agentId: 0
});
const identity = (binding: ExternalAppChannelBinding) =>
  JSON.stringify([
    binding.installationId,
    binding.tenantId,
    binding.owner.kind,
    binding.owner.id,
    binding.provider,
    binding.providerAppId,
    binding.externalAccountId,
    binding.appId
  ]);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-channel-installation-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'isolated.sqlite');
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const open = async () => {
    const db = await SqliteDatabase.open(path);
    cleanup.push(() => db.close());
    const credentials = await openSqliteCredentialStore(db, box);
    return { db, credentials };
  };
  let a = await open();
  let b = { db: a.db, credentials: await openSqliteCredentialStore(a.db, box) };
  await a.db.query(
    'CREATE TABLE channel_test_authority (id TEXT PRIMARY KEY, binding TEXT NOT NULL, generation INTEGER NOT NULL, active INTEGER NOT NULL, app_partition TEXT NOT NULL)'
  );
  const tenantId = newEntityId();
  const makeBinding = (appId: string): ExternalAppChannelBinding => ({
    owner: { kind: 'account', id: newEntityId() },
    tenantId,
    installationId: newEntityId(),
    provider: 'feishu',
    providerAppId: newEntityId(),
    externalAccountId: newEntityId(),
    appId
  });
  const one = makeBinding('cli_one'),
    two = makeBinding('cli_two');
  const appPartition = newEntityId();
  for (const binding of [one, two]) {
    await a.db.query('INSERT INTO channel_test_authority VALUES (?, ?, 1, 1, ?)', [
      binding.installationId,
      identity(binding),
      appPartition
    ]);
    await a.credentials.modifyRecord(
      appPartition,
      credentialKey('provider-app', binding.providerAppId),
      () => ({ clientSecret: `secret-${binding.appId}` })
    );
  }
  const authorize: ExternalAppChannelAuthorize = async (binding, _action, reader) => {
    const row = (
      await (reader ?? a.db).query('SELECT * FROM channel_test_authority WHERE id=?', [
        binding.installationId
      ])
    ).rows[0];
    if (!row || row.active !== 1 || row.binding !== identity(binding))
      throw new Error('secret-authority-detail');
    return { generation: String(row.generation), appCredentialTenantId: String(row.app_partition) };
  };
  const guard: ExternalAppChannelProvisionGuard = async (binding, reader, task) => {
    const snapshot = await authorize(binding, 'provision', reader);
    return a.db.withCommitGuard(
      [
        {
          sql: 'SELECT 1 FROM channel_test_authority WHERE id=? AND active=1 AND binding=? AND generation=?',
          params: [binding.installationId, identity(binding), Number(snapshot.generation)],
          expectRows: 1
        }
      ],
      task
    );
  };
  const reader = (binding = one, credentials: CredentialStore = a.credentials, auth = authorize) =>
    new ExternalAppChannelCredentials({
      binding,
      credentials,
      authorize: auth,
      withProvisionAuthority: guard
    });
  return {
    one,
    two,
    appPartition,
    reader,
    authorize,
    get a() {
      return a;
    },
    get b() {
      return b;
    },
    async restart() {
      await a.db.close();
      a = await open();
      b = { db: a.db, credentials: await openSqliteCredentialStore(a.db, box) };
    },
    async revoke() {
      await b.db.query('UPDATE channel_test_authority SET active=0 WHERE id=?', [
        one.installationId
      ]);
    },
    async advance() {
      await b.db.query('UPDATE channel_test_authority SET generation=generation+1 WHERE id=?', [
        one.installationId
      ]);
    }
  };
}

it('persists two installation records across a SQLite restart without copying app secrets', async () => {
  const f = await fixture();
  expect(await f.reader(f.one).provision(config(f.one.appId), null)).toBe(1);
  expect(await f.reader(f.two).provision(config(f.two.appId), null)).toBe(1);
  await f.restart();
  for (const binding of [f.one, f.two]) {
    const view = await f.reader(binding, f.b.credentials).resolve('feishu');
    expect(view).toEqual({
      ...config(binding.appId),
      provider: 'feishu',
      tenantId: binding.tenantId,
      appSecret: `secret-${binding.appId}`
    });
    const stored = await f.a.credentials.readRecord(
      binding.tenantId,
      externalAppChannelCredentialKey(binding.installationId)
    );
    expect(JSON.stringify(stored)).not.toContain('secret-cli');
  }
  const rows = await f.a.db.query('SELECT sealed_payload FROM credential_records');
  expect(JSON.stringify(rows)).not.toMatch(/secret-cli|isolated-verification|isolated-encryption/);
});

it('keeps two independent SQLite owners isolated across restart', async () => {
  const f = await fixture(),
    g = await fixture();
  await f.reader().provision(config(f.one.appId), null);
  await g.reader().provision({ ...config(g.one.appId), botOpenId: 'second-owner-bot' }, null);
  await f.restart();
  await g.restart();
  expect((await f.reader().resolve('feishu'))?.botOpenId).toBe('isolated-bot');
  expect((await g.reader().resolve('feishu'))?.botOpenId).toBe('second-owner-bot');
  expect(await f.reader(f.one, g.a.credentials).resolve('feishu')).toBeNull();
  expect(await g.reader(g.one, f.a.credentials).resolve('feishu')).toBeNull();
});

it('never reads provider defaults, another partition, or a different provider', async () => {
  const f = await fixture();
  await f.a.credentials.modifyRecord(f.one.tenantId, credentialKey('feishu', 'default'), () => ({
    ...config(f.one.appId),
    appSecret: 'legacy-secret'
  }));
  const sole = vi.spyOn(f.a.credentials, 'readSole').mockRejectedValue(new Error('must not scan'));
  expect(await f.reader().resolve('feishu')).toBeNull();
  await expect(f.reader().resolve('telegram')).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  expect(sole).not.toHaveBeenCalled();
});

it.each(['owner', 'tenantId', 'providerAppId', 'externalAccountId', 'provider', 'appId'] as const)(
  'rejects a sealed channel payload with mismatched %s even when the storage address is valid',
  async (field) => {
    const f = await fixture();
    await f.reader().provision(config(f.one.appId), null);
    const key = externalAppChannelCredentialKey(f.one.installationId);
    await f.b.credentials.modifyRecord(f.one.tenantId, key, (raw) => {
      const record = raw as { binding: Record<string, unknown> };
      return {
        ...record,
        binding: {
          ...record.binding,
          [field]:
            field === 'owner'
              ? f.two.owner
              : field === 'provider'
                ? 'telegram'
                : field === 'appId'
                  ? 'cli_wrong'
                  : newEntityId()
        }
      };
    });
    await expect(f.reader().resolve('feishu')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
  }
);

it('requires exact provisioning app identity and revision CAS without overwriting the current record', async () => {
  const f = await fixture();
  await expect(f.reader().provision(config('cli_wrong'), null)).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  await f.reader().provision(config(f.one.appId), null);
  await expect(f.reader().provision(config(f.one.appId), null)).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  expect(await f.reader().provision({ ...config(f.one.appId), botOpenId: 'new-bot' }, 1)).toBe(2);
  await expect(f.reader().provision(config(f.one.appId), 1)).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  expect((await f.reader().resolve('feishu'))?.botOpenId).toBe('new-bot');
});

it.each(['revoke', 'advance'] as const)(
  'rejects authority %s while opening the provider-app secret',
  async (action) => {
    const f = await fixture();
    await f.reader().provision(config(f.one.appId), null);
    const original = f.a.credentials.readRecord.bind(f.a.credentials);
    vi.spyOn(f.a.credentials, 'readRecord').mockImplementation(async (...args) => {
      const value = await original(...args);
      if (args[1] === credentialKey('provider-app', f.one.providerAppId)) await f[action]();
      return value;
    });
    await expect(f.reader().resolve('feishu')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
  }
);

it('detects concurrent configuration replacement at the final readback', async () => {
  const f = await fixture();
  await f.reader().provision(config(f.one.appId), null);
  let reads = 0;
  const original = f.a.credentials.readRecord.bind(f.a.credentials);
  vi.spyOn(f.a.credentials, 'readRecord').mockImplementation(async (...args) => {
    const value = await original(...args);
    if (++reads === 2)
      await f.b.credentials.modifyRecord(
        f.one.tenantId,
        externalAppChannelCredentialKey(f.one.installationId),
        (raw) => ({ ...(raw as object), revision: 2 })
      );
    return value;
  });
  await expect(f.reader().resolve('feishu')).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
});

it('rejects revocation after the last credential read and before publishing the view', async () => {
  const f = await fixture();
  await f.reader().provision(config(f.one.appId), null);
  let reads = 0;
  const original = f.a.credentials.readRecord.bind(f.a.credentials);
  vi.spyOn(f.a.credentials, 'readRecord').mockImplementation(async (...args) => {
    const value = await original(...args);
    if (++reads === 4) await f.revoke();
    return value;
  });
  await expect(f.reader().resolve('feishu')).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
});

it('refuses caller-asserted ownership before opening any credential', async () => {
  const f = await fixture();
  const read = vi.spyOn(f.a.credentials, 'readRecord');
  await expect(f.reader({ ...f.one, owner: f.two.owner }).resolve('feishu')).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  expect(read).not.toHaveBeenCalled();
});

it('rejects malformed Unicode in credential partitions before UTF-8 address conversion', async () => {
  const f = await fixture();
  expect(() => f.reader({ ...f.one, tenantId: 'tenant\uD800' })).toThrow();
});

it('detects app secret replacement during the read without returning either secret', async () => {
  const f = await fixture();
  await f.reader().provision(config(f.one.appId), null);
  let reads = 0;
  const original = f.a.credentials.readRecord.bind(f.a.credentials);
  vi.spyOn(f.a.credentials, 'readRecord').mockImplementation(async (...args) => {
    const value = await original(...args);
    if (++reads === 2)
      await f.b.credentials.modifyRecord(
        f.appPartition,
        credentialKey('provider-app', f.one.providerAppId),
        () => ({ clientSecret: 'rotated-secret' })
      );
    return value;
  });
  await expect(f.reader().resolve('feishu')).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
});

it('keeps the SQLite authority predicate active through the actual provision commit', async () => {
  const f = await fixture();
  let revoke!: () => void;
  const signal = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  // Revocation runs outside the provision's AsyncLocal commit-guard context.
  const revoked = signal.then(() => f.revoke());
  const original = f.a.credentials.transactRecord.bind(f.a.credentials);
  vi.spyOn(f.a.credentials, 'transactRecord').mockImplementation(async (tenant, key, work) => {
    revoke();
    await revoked;
    return original(tenant, key, work);
  });
  await expect(f.reader().provision(config(f.one.appId), null)).rejects.toMatchObject({
    code: 'channel_event_credentials'
  });
  expect(
    await f.a.credentials.readRecord(
      f.one.tenantId,
      externalAppChannelCredentialKey(f.one.installationId)
    )
  ).toBeUndefined();
});

it('sanitizes credential and authority errors and refuses revoked provisioning', async () => {
  const f = await fixture();
  await f.revoke();
  await expect(f.reader().provision(config(f.one.appId), null)).rejects.not.toThrow(
    'secret-authority-detail'
  );
  await expect(f.reader().resolve('feishu')).rejects.not.toThrow('secret-authority-detail');
  expect(
    await f.a.credentials.readRecord(
      f.one.tenantId,
      externalAppChannelCredentialKey(f.one.installationId)
    )
  ).toBeUndefined();
});
