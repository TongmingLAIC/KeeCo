import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import {
  InMemoryCredentialStore,
  SqlCredentialStore,
  createCredentialsPlugin,
  credentialKey,
  credentialKeyId
} from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { openSqliteCredentialStore } from './helpers/local-stores.js';
import {
  ChannelCredentialSource,
  GrantChannelCredentialsReader,
  channelRegistryPlugin,
  createCredentialBackedChannelPlugin,
  writeChannelGrant,
  type ChannelCredentialsReader,
  type ChannelCredentialsView,
  type ChannelProvider
} from '@keeco/channels';

function grant(appId: string) {
  return {
    appId,
    appSecret: '',
    verificationToken: '',
    botOpenId: '',
    encryptKey: '',
    groupMentions: false,
    timestampWindowSec: 0,
    agentId: 0
  };
}

function legacy(appId: string): ChannelCredentialsReader {
  return {
    async resolve(provider: ChannelProvider): Promise<ChannelCredentialsView> {
      return { tenantId: 'legacy', provider, ...grant(appId) };
    }
  };
}

describe('ctx.credentials records', () => {
  it('guards deletion under the writer lock without erasing a queued replacement', async () => {
    const store = new InMemoryCredentialStore();
    const key = credentialKey('connection', 'guarded');
    await store.modifyRecord('tenant-a', key, () => ({ token: 'old' }));
    expect(await store.deleteRecordIf('tenant-a', key, () => false)).toBe(false);
    expect(await store.readRecord('tenant-a', key)).toEqual({ token: 'old' });
    let replacement!: Promise<unknown>;
    expect(
      await store.deleteRecordIf('tenant-a', key, () => {
        replacement = store.modifyRecord('tenant-a', key, () => ({ token: 'new' }));
        return true;
      })
    ).toBe(true);
    await replacement;
    expect(await store.readRecord('tenant-a', key)).toEqual({ token: 'new' });
  });
  it('replaces one installation under a single writer and describes without the payload', async () => {
    const store = new InMemoryCredentialStore();
    const key = credentialKey('feishu', 'default');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.modifyRecord('tenant-a', key, async (current) => {
      await gate;
      const n =
        current !== null && typeof current === 'object' && 'n' in current ? Number(current.n) : 0;
      return { n: n + 1 };
    });
    const second = store.modifyRecord('tenant-a', key, async (current) => {
      const n =
        current !== null && typeof current === 'object' && 'n' in current ? Number(current.n) : 0;
      return { n: n + 1 };
    });
    release();
    expect(await Promise.all([first, second])).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await store.readRecord('tenant-a', key)).toEqual({ n: 2 });
    expect(await store.describeRecord('tenant-a', key)).toEqual({
      configured: true,
      writable: true
    });
    expect(await store.modifyRecord('tenant-a', key, () => undefined)).toEqual({ n: 2 });
    await store.deleteRecord('tenant-a', key);
    await store.deleteRecord('tenant-a', key);
    expect(await store.readRecord('tenant-a', key)).toBeUndefined();
  });

  it('rejects a key or payload the seam cannot store', async () => {
    const store = new InMemoryCredentialStore();
    expect(() => credentialKey('Feishu', 'default')).toThrow('凭据键的段必须是小写标识符。');
    await expect(
      store.modifyRecord('tenant-a', credentialKey('feishu', 'default'), () => ['secret'])
    ).rejects.toMatchObject({ code: 'credential_invalid_payload' });
  });

  it('lets a channel grant win over a historical row and refuses an ambiguous match', async () => {
    const store = new InMemoryCredentialStore();
    const reader = new GrantChannelCredentialsReader(store, legacy('old'));
    expect((await reader.resolve('telegram'))?.tenantId).toBe('legacy');
    expect((await reader.resolve('telegram'))?.appId).toBe('old');

    await writeChannelGrant(store, 'tenant-a', 'telegram', grant('bot'));
    expect(await reader.resolve('telegram')).toMatchObject({
      tenantId: 'tenant-a',
      provider: 'telegram',
      appId: 'bot'
    });

    await writeChannelGrant(store, 'tenant-b', 'feishu', grant('cli_a'));
    await writeChannelGrant(store, 'tenant-c', 'feishu', grant('cli_b'));
    await expect(reader.resolve('feishu')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
  });

  it('does not read a historical row when the grant payload is the wrong shape', async () => {
    const store = new InMemoryCredentialStore();
    await store.modifyRecord('tenant-a', credentialKey('wecom', 'default'), () => ({ appId: 1 }));
    let legacyReads = 0;
    const reader = new GrantChannelCredentialsReader(store, {
      async resolve(provider) {
        legacyReads += 1;
        return { tenantId: 'legacy', provider, ...grant('corp') };
      }
    });
    await expect(reader.resolve('wecom')).rejects.toMatchObject({
      code: 'channel_event_credentials'
    });
    expect(legacyReads).toBe(0);
  });

  it('opens a historical channel row through the same service a plugin injects', async () => {
    const sealed = new InMemoryCredentialStore();
    const source = new ChannelCredentialSource(sealed, legacy('old-app'), [
      'feishu',
      'wecom',
      'wechat',
      'dingtalk',
      'telegram'
    ]);
    expect((await source.readSole(credentialKey('telegram', 'default')))?.tenantId).toBe('legacy');
    await writeChannelGrant(sealed, 'tenant-a', 'telegram', grant('bot'));
    expect(await source.readSole(credentialKey('telegram', 'default'))).toMatchObject({
      tenantId: 'tenant-a',
      payload: { appId: 'bot' }
    });

    const ctx = new Context();
    try {
      await ctx.plugin(createCredentialsPlugin(source));
      await ctx.plugin(channelRegistryPlugin);
      await ctx.plugin(
        createCredentialBackedChannelPlugin('telegram', (credentials) => ({
          provider: 'telegram',
          decoder: {
            async decode() {
              const view = await credentials.resolve('telegram');
              return { ignored: view?.appId ?? 'missing' };
            }
          }
        }))
      );
      const decoder = ctx.channelRegistry.registry.decoder('telegram');
      expect(decoder).not.toBeNull();
      await expect(
        decoder!.decode('', { timestamp: '', nonce: '', signature: '', query: {} }, Buffer.alloc(0))
      ).resolves.toEqual({ ignored: 'bot' });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('isolates stored payloads from caller mutations and failed or no-op modifyRecord callbacks', async () => {
    const store = new InMemoryCredentialStore();
    const key = credentialKey('feishu', 'isolated');
    await store.modifyRecord('tenant-a', key, () => ({ token: 'initial', nested: { count: 1 } }));

    const read = (await store.readRecord('tenant-a', key)) as {
      token: string;
      nested: { count: number };
    };
    read.token = 'tampered';
    read.nested.count = 99;
    expect(await store.readRecord('tenant-a', key)).toEqual({
      token: 'initial',
      nested: { count: 1 }
    });

    const sole = await store.readSole(key);
    (sole!.payload as { token: string }).token = 'tampered-sole';
    expect(await store.readRecord('tenant-a', key)).toEqual({
      token: 'initial',
      nested: { count: 1 }
    });

    await store.modifyRecord('tenant-a', key, (current) => {
      (current as { token: string }).token = 'aborted';
      return undefined;
    });
    expect(await store.readRecord('tenant-a', key)).toEqual({
      token: 'initial',
      nested: { count: 1 }
    });

    await expect(
      store.modifyRecord('tenant-a', key, (current) => {
        (current as { token: string }).token = 'thrown';
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await store.readRecord('tenant-a', key)).toEqual({
      token: 'initial',
      nested: { count: 1 }
    });
  });

  it('rejects objects whose toJSON returns undefined with CredentialError', async () => {
    const store = new InMemoryCredentialStore();
    const key = credentialKey('feishu', 'tojson');
    await expect(
      store.modifyRecord('tenant-a', key, () => ({ toJSON: () => undefined }))
    ).rejects.toMatchObject({ code: 'credential_invalid_payload' });
  });
});

describe('SqlCredentialStore concurrency guards', () => {
  async function withSqlStore(
    run: (ctx: { db: SqliteDatabase; box: SecretsBox; store: SqlCredentialStore }) => Promise<void>
  ): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-credentials-cas-'));
    const db = await SqliteDatabase.open(join(directory, 'credentials.sqlite3'));
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    try {
      const store = await openSqliteCredentialStore(db, box);
      await db.query('CREATE TABLE migration_receipts (id TEXT PRIMARY KEY)');
      await run({ db, box, store });
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('readdressRecords rejects with credential_conflict and rolls back receipt when a record is concurrently modified', async () => {
    await withSqlStore(async ({ db, box, store }) => {
      const keyA = credentialKey('connection', 'a');
      const keyB = credentialKey('connection', 'b');
      await store.modifyRecord('tenant-a', keyA, () => ({ token: 'v1-a' }));
      await store.modifyRecord('tenant-a', keyB, () => ({ token: 'v1-b' }));

      let injected = false;
      const racingStore = new SqlCredentialStore(sqliteEngine(db), async () => {
        if (!injected) {
          injected = true;
          // Simulate a concurrent OAuth token rotation between SELECT and commit.
          await store.modifyRecord('tenant-a', keyA, () => ({ token: 'v2-rotated' }));
        }
        return box;
      });

      await expect(
        racingStore.readdressRecords(
          ({ key, payload }) => ({
            key: credentialKey('migrated', credentialKeyId(key)),
            payload
          }),
          { sql: 'INSERT INTO migration_receipts (id) VALUES (?)', params: ['m1'] }
        )
      ).rejects.toMatchObject({ code: 'credential_conflict' });

      expect(await store.readRecord('tenant-a', keyA)).toEqual({ token: 'v2-rotated' });
      expect(await store.readRecord('tenant-a', keyB)).toEqual({ token: 'v1-b' });
      expect(await store.readRecord('tenant-a', credentialKey('migrated', 'a'))).toBeUndefined();
      expect(await store.readRecord('tenant-a', credentialKey('migrated', 'b'))).toBeUndefined();
      expect((await db.query('SELECT id FROM migration_receipts')).rows).toEqual([]);
    });
  });

  it('readdressRecords rejects with credential_conflict and rolls back receipt when a record is concurrently deleted', async () => {
    await withSqlStore(async ({ db, box, store }) => {
      const keyA = credentialKey('connection', 'a');
      await store.modifyRecord('tenant-a', keyA, () => ({ token: 'v1-a' }));

      let injected = false;
      const racingStore = new SqlCredentialStore(sqliteEngine(db), async () => {
        if (!injected) {
          injected = true;
          await store.deleteRecord('tenant-a', keyA);
        }
        return box;
      });

      await expect(
        racingStore.readdressRecords(
          ({ payload }) => ({ key: credentialKey('migrated', 'a'), payload }),
          { sql: 'INSERT INTO migration_receipts (id) VALUES (?)', params: ['m2'] }
        )
      ).rejects.toMatchObject({ code: 'credential_conflict' });

      expect(await store.readRecord('tenant-a', keyA)).toBeUndefined();
      expect(await store.readRecord('tenant-a', credentialKey('migrated', 'a'))).toBeUndefined();
      expect((await db.query('SELECT id FROM migration_receipts')).rows).toEqual([]);
    });
  });

  it('deleteRecordIf returns false when a record is concurrently created while guard runs', async () => {
    await withSqlStore(async ({ store }) => {
      const key = credentialKey('connection', 'created-during-guard');
      const deleted = await store.deleteRecordIf('tenant-a', key, async () => {
        await store.modifyRecord('tenant-a', key, () => ({ token: 'fresh' }));
        return true;
      });
      expect(deleted).toBe(false);
      expect(await store.readRecord('tenant-a', key)).toEqual({ token: 'fresh' });
    });
  });
});
