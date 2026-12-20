import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import {
  SqliteDatabase,
  createPool,
  postgresEngine,
  sqliteEngine,
  type StorageEngine
} from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { ensureTestLocalOwner, seedLegacyLocalAccount } from './helpers/local-owner.js';
import {
  ASR_DEFAULT_MODE,
  AsrService,
  MemoryAsrStore,
  SqlAsrStore,
  asrAccountDirectory,
  openSqliteAsrStore,
  asrSettingsConfigured,
  asrUserConfigured,
  maskAsrValue,
  maskAsrConfig,
  parseDashScopeMessage,
  parseOpenAICompatibleMessage,
  parseXfyunRTASRMessage,
  validateAsrProviderConfig,
  xfyunRTASRSignature,
  type AsrAccountCipher,
  type AsrAccountDirectory,
  type AsrCredentialCipher,
  type AsrSettings,
  type AsrStore,
  type AsrStreamClient
} from '@keeco/asr';

/**
 * P15 batch 4 contract: ASR domain validation, credential masking, service
 * merge/preference semantics, both store adapters (memory + PostgreSQL), and
 * the three upstream message parsers. Runs identically against the in-memory
 * and PostgreSQL adapters; each PostgreSQL case owns a disposable TEST schema.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
const cipher: AsrCredentialCipher = { seal: (v) => box.encrypt(v), open: (c) => box.decrypt(c) };
const keyring: AsrAccountCipher = {
  seal: async (plaintext, aad) => box.encrypt(plaintext, aad),
  unseal: async (ciphertext, aad) => box.decrypt(ciphertext, aad)
};
/** Each test user is its own account unless a test says otherwise. */
const ownAccounts: AsrAccountDirectory = { accountOf: async (_tenant, user) => `acct-${user}` };

function sqlStore(engine: StorageEngine, directory: AsrAccountDirectory = ownAccounts) {
  return new SqlAsrStore({
    engine,
    directory,
    cipher: keyring,
    openLegacyField: (ciphertext) => box.decrypt(ciphertext)
  });
}

async function isolatedSqlite(): Promise<SqliteDatabase> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-asr-store-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  cleanup.push(() => db.close());
  await ensureTestLocalOwner(db);
  await openSqliteAsrStore(db, keyring);
  return db;
}

const newIds = (): { tenantId: string; userId: string } => ({
  tenantId: `t-${randomBytes(3).toString('hex')}`,
  userId: `usr-${randomBytes(6).toString('hex')}`
});

describe('asr domain validation', () => {
  it('validates required fields per provider and rejects unknown fields', () => {
    expect(() =>
      validateAsrProviderConfig('xfyun_rtasr', { appId: 'a', apiKey: 'k' })
    ).not.toThrow();
    expect(() => validateAsrProviderConfig('xfyun_rtasr', { appId: 'a' })).toThrow();
    expect(() =>
      validateAsrProviderConfig('aliyun_dashscope', { apiKey: 'k', baseUrl: 'x' })
    ).toThrow();
    expect(() =>
      validateAsrProviderConfig('openai_compatible', {
        baseUrl: 'wss://example.com',
        apiKey: 'k',
        model: 'm',
        language: 'zh'
      })
    ).not.toThrow();
  });

  it('settings Configured requires enabled + valid provider config', () => {
    const base: AsrSettings = {
      tenantId: 't',
      enabled: true,
      provider: 'aliyun_dashscope',
      config: { apiKey: 'k' },
      updatedAt: null
    };
    expect(asrSettingsConfigured(base)).toBe(true);
    expect(asrSettingsConfigured({ ...base, enabled: false })).toBe(false);
    expect(asrSettingsConfigured({ ...base, config: {} })).toBe(false);
  });

  it('preference UserConfigured is NOT gated by tenant enabled', () => {
    expect(
      asrUserConfigured({
        tenantId: 't',
        userId: 'u',
        mode: 'stream',
        provider: 'aliyun_dashscope',
        config: { apiKey: 'k' }
      })
    ).toBe(true);
    expect(
      asrUserConfigured({
        tenantId: 't',
        userId: 'u',
        mode: 'stream',
        provider: '',
        config: {}
      })
    ).toBe(false);
  });

  it('masks sensitive values with lowercase configured/last4 (frontend contract)', () => {
    expect(maskAsrValue('sk-secret-value')).toEqual({ configured: true, last4: 'alue' });
    expect(maskAsrValue('abc')).toEqual({ configured: true, last4: 'abc' });
    expect(maskAsrValue('  ')).toEqual({ configured: false });
    const masked = maskAsrConfig({ apiKey: 'sk-secret-value', baseUrl: 'wss://x' });
    expect(masked.apiKey).toEqual({ configured: true, last4: 'alue' });
    expect(masked.baseUrl).toBe('wss://x');
  });
});

describe('asr outbound parsers', () => {
  it('computes the RTASR handshake signature (fixed vector)', () => {
    // md5hex("myappid1672531200") signed with HMAC-SHA1 under "mysecretkey".
    expect(xfyunRTASRSignature('mysecretkey', 'myappid' + '1672531200')).toBe(
      'WS4kfNGixP5VqsQ3Ajyod9mcyqs='
    );
  });

  it('parses RTASR messages: started ignored, error, partial/final by ls', () => {
    expect(parseXfyunRTASRMessage('{"action":"started"}')).toEqual([]);
    const error = parseXfyunRTASRMessage('{"action":"error","code":"101","desc":"bad"}');
    expect(error[0]?.kind).toBe('error');
    const partial = parseXfyunRTASRMessage(
      JSON.stringify({
        action: 'result',
        code: '0',
        data: JSON.stringify([{ ls: false, ws: [{ cw: [{ w: '你' }, { w: '好' }] }] }])
      })
    );
    expect(partial).toEqual([{ kind: 'partial', text: '你好' }]);
    const final = parseXfyunRTASRMessage(
      JSON.stringify({
        action: 'result',
        code: '0',
        data: JSON.stringify([{ ls: true, ws: [{ cw: [{ w: '完' }] }] }])
      })
    );
    expect(final).toEqual([{ kind: 'final', text: '完' }]);
    expect(parseXfyunRTASRMessage('not json')[0]?.kind).toBe('error');
  });

  it('parses DashScope messages: started ignored, finished ends, sentence_end finals', () => {
    expect(parseDashScopeMessage('{"header":{"event":"task-started"}}')).toEqual([]);
    expect(parseDashScopeMessage('{"header":{"event":"task-finished"}}')).toEqual([
      { kind: 'ended' }
    ]);
    expect(
      parseDashScopeMessage(
        '{"header":{"event":"result-generated"},"payload":{"output":{"sentence":{"heartbeat":true}}}}'
      )
    ).toEqual([]);
    expect(
      parseDashScopeMessage(
        '{"header":{"event":"result-generated"},"payload":{"output":{"sentence":{"text":"hi","sentence_end":true}}}}'
      )
    ).toEqual([{ kind: 'final', text: 'hi' }]);
    const failed = parseDashScopeMessage(
      '{"header":{"event":"task-failed","error_code":"E","error_message":"boom"}}'
    );
    expect(failed[0]?.kind).toBe('error');
  });

  it('parses OpenAI-compatible messages by suffix family', () => {
    expect(parseOpenAICompatibleMessage('{"type":"session.created"}')).toEqual([null, false]);
    expect(
      parseOpenAICompatibleMessage(
        '{"type":"conversation.item.input_audio_transcription.delta","delta":"he"}'
      )
    ).toEqual([{ kind: 'partial', text: 'he' }, true]);
    expect(
      parseOpenAICompatibleMessage(
        '{"type":"conversation.item.input_audio_transcription.completed","transcript":"hello"}'
      )
    ).toEqual([{ kind: 'final', text: 'hello' }, true]);
    const [errorEvent, meaningful] = parseOpenAICompatibleMessage(
      '{"type":"error","error":{"message":"quota"}}'
    );
    expect(meaningful).toBe(true);
    expect(errorEvent?.kind).toBe('error');
  });
});

function contractSuite(label: string, make: () => Promise<{ store: AsrStore }>): void {
  describe(`asr store (${label})`, () => {
    it('missing rows return zero values (browser default, not configured)', async () => {
      const { store } = await make();
      const ids = newIds();
      const settings = await store.getSettings(ids.tenantId);
      expect(settings.enabled).toBe(false);
      expect(settings.provider).toBe('');
      expect(settings.config).toEqual({});
      const preference = await store.getPreference(ids.tenantId, ids.userId);
      expect(preference.mode).toBe(ASR_DEFAULT_MODE);
      expect(preference.provider).toBe('');
    });

    it('seals sensitive fields at rest and opens them on read', async () => {
      const { store } = await make();
      const ids = newIds();
      await store.upsertSettings(ids.tenantId, {
        tenantId: ids.tenantId,
        enabled: true,
        provider: 'aliyun_dashscope',
        config: { apiKey: 'sk-live-secret' },
        updatedAt: null
      });
      const read = await store.getSettings(ids.tenantId);
      expect(read.enabled).toBe(true);
      expect(read.config.apiKey).toBe('sk-live-secret');
      // At-rest bytes must not be the plaintext (inspect the stored row).
      if (store instanceof MemoryAsrStore) {
        const raw = (store as unknown as { settings: Map<string, AsrSettings> }).settings.get(
          ids.tenantId
        );
        expect(raw?.config.apiKey).not.toBe('sk-live-secret');
      }
      if (store instanceof SqlAsrStore) {
        const engine = (store as unknown as { options: { engine: StorageEngine } }).options.engine;
        const { rows } = await engine.query('SELECT * FROM asr_settings WHERE tenant_id = ?', [
          ids.tenantId
        ]);
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows)).not.toContain('sk-live-secret');
      }
    });

    it('upserts idempotently and clears emptied credentials', async () => {
      const { store } = await make();
      const ids = newIds();
      const write = async (apiKey: string) =>
        store.upsertSettings(ids.tenantId, {
          tenantId: ids.tenantId,
          enabled: true,
          provider: 'aliyun_dashscope',
          config: { apiKey },
          updatedAt: null
        });
      await write('sk-one');
      await write('sk-two');
      expect((await store.getSettings(ids.tenantId)).config.apiKey).toBe('sk-two');
      await write('');
      expect((await store.getSettings(ids.tenantId)).config.apiKey).toBe('');
    });

    it('persists preferences per tenant+user with invalid modes read back as browser', async () => {
      const { store } = await make();
      const ids = newIds();
      await store.upsertPreference(ids.tenantId, ids.userId, {
        tenantId: ids.tenantId,
        userId: ids.userId,
        mode: 'stream',
        provider: 'openai_compatible',
        config: { baseUrl: 'wss://x', apiKey: 'k' }
      });
      const read = await store.getPreference(ids.tenantId, ids.userId);
      expect(read.mode).toBe('stream');
      expect(read.provider).toBe('openai_compatible');
      expect(read.config.apiKey).toBe('k');
      // Another user stays at defaults.
      const other = await store.getPreference(
        ids.tenantId,
        `usr-${randomBytes(4).toString('hex')}`
      );
      expect(other.mode).toBe('browser');
    });
  });
}

contractSuite('memory', () => Promise.resolve({ store: new MemoryAsrStore(cipher) }));
contractSuite('SQLite', async () => ({ store: sqlStore(sqliteEngine(await isolatedSqlite())) }));

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('asr store (PostgreSQL)', () => {
  async function makePg(): Promise<{ store: AsrStore; engine: StorageEngine }> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `asr_test_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const engine = postgresEngine(pool, { detached: true });
    return { store: sqlStore(engine), engine };
  }

  contractSuite('pg', makePg);

  it('lets an earlier writer replace a sealed row with a complete earlier row', async () => {
    const { store, engine } = await makePg();
    const ids = newIds();
    await store.upsertPreference(ids.tenantId, ids.userId, {
      tenantId: ids.tenantId,
      userId: ids.userId,
      mode: 'stream',
      provider: 'openai_compatible',
      config: { baseUrl: 'wss://x', apiKey: 'sealed-key' }
    });
    await store.upsertSettings(ids.tenantId, {
      tenantId: ids.tenantId,
      enabled: true,
      provider: 'aliyun_dashscope',
      config: { apiKey: 'sealed-tenant-key' },
      updatedAt: null
    });
    // The statements of the release before 0710, verbatim apart from placeholders.
    await engine.query(
      `INSERT INTO asr_user_preferences (tenant_id, user_id, mode, provider, provider_config, updated_at)
       VALUES (?, ?, ?, ?, ?, now())
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET
         mode = EXCLUDED.mode, provider = EXCLUDED.provider,
         provider_config = EXCLUDED.provider_config, updated_at = now()`,
      [
        ids.tenantId,
        ids.userId,
        'browser',
        'xfyun_rtasr',
        JSON.stringify({ appId: 'app', apiKey: box.encrypt('earlier-key') })
      ]
    );
    await engine.query(
      `INSERT INTO asr_settings (tenant_id, enabled, provider, provider_config, updated_at)
       VALUES (?, ?, ?, ?, now())
       ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled,
         provider = EXCLUDED.provider, provider_config = EXCLUDED.provider_config,
         updated_at = now()`,
      [
        ids.tenantId,
        1,
        'aliyun_dashscope',
        JSON.stringify({ apiKey: box.encrypt('earlier-tenant') })
      ]
    );
    expect(await store.getPreference(ids.tenantId, ids.userId)).toMatchObject({
      mode: 'browser',
      provider: 'xfyun_rtasr',
      config: { appId: 'app', apiKey: 'earlier-key' }
    });
    expect((await store.getSettings(ids.tenantId)).config).toEqual({ apiKey: 'earlier-tenant' });
    const [row] = (
      await engine.query(
        'SELECT account_id, sealed_config, config_format FROM asr_user_preferences WHERE tenant_id = ?',
        [ids.tenantId]
      )
    ).rows;
    expect(row).toEqual({
      account_id: `acct-${ids.userId}`,
      sealed_config: null,
      config_format: null
    });
  });
});

describe('asr SQL store', () => {
  const preference = (tenantId: string, userId: string, apiKey: string) => ({
    tenantId,
    userId,
    mode: 'stream' as const,
    provider: 'openai_compatible' as const,
    config: { baseUrl: 'wss://speech.invalid', apiKey }
  });

  it('refuses a caller whose account cannot be resolved', async () => {
    const store = sqlStore(sqliteEngine(await isolatedSqlite()), { accountOf: async () => null });
    const ids = newIds();
    await expect(store.getPreference(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_unavailable'
    });
    await expect(
      store.upsertPreference(ids.tenantId, ids.userId, preference(ids.tenantId, ids.userId, 'k'))
    ).rejects.toMatchObject({ code: 'asr_unavailable' });
  });

  it('keys a personal preference by account and binds its ciphertext to that account', async () => {
    const db = await isolatedSqlite();
    const engine = sqliteEngine(db);
    const accounts: Record<string, string> = { former: 'acct-a', current: 'acct-a', b: 'acct-b' };
    const store = sqlStore(engine, { accountOf: async (_t, user) => accounts[user] ?? null });
    const tenant = 'tenant-1';
    await store.upsertPreference(tenant, 'former', preference(tenant, 'former', 'key-a'));
    expect((await store.getPreference(tenant, 'current')).config.apiKey).toBe('key-a');
    await store.upsertPreference(tenant, 'current', preference(tenant, 'current', 'key-a2'));
    await store.upsertPreference(tenant, 'b', preference(tenant, 'b', 'key-b'));
    expect(
      (
        await engine.query(
          'SELECT user_id, account_id FROM asr_user_preferences ORDER BY account_id'
        )
      ).rows
    ).toEqual([
      { user_id: 'current', account_id: 'acct-a' },
      { user_id: 'b', account_id: 'acct-b' }
    ]);
    expect((await store.getPreference(tenant, 'former')).config.apiKey).toBe('key-a2');
    await engine.query(
      `UPDATE asr_user_preferences SET sealed_config =
         (SELECT sealed_config FROM asr_user_preferences WHERE account_id = 'acct-a')
       WHERE account_id = 'acct-b'`
    );
    await expect(store.getPreference(tenant, 'b')).rejects.toMatchObject({
      code: 'asr_preference_read'
    });
    accounts['b'] = 'acct-c';
    await expect(
      store.upsertPreference(tenant, 'b', preference(tenant, 'b', 'key-c'))
    ).rejects.toThrow();
    expect(
      (await engine.query("SELECT account_id FROM asr_user_preferences WHERE user_id = 'b'")).rows
    ).toEqual([{ account_id: 'acct-b' }]);
  });

  it('reads earlier Web rows, reseals them in place and keeps those it cannot open', async () => {
    const engine = sqliteEngine(await isolatedSqlite());
    const now = new Date().toISOString();
    const earlier = (fields: Record<string, string>) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            key,
            key === 'apiKey' ? box.encrypt(value) : value
          ])
        )
      );
    await engine.query(
      `INSERT INTO asr_settings (tenant_id, enabled, provider, provider_config, updated_at)
       VALUES ('t-old', 1, 'aliyun_dashscope', ?, ?), ('t-broken', 1, 'aliyun_dashscope', ?, ?)`,
      [earlier({ apiKey: 'tenant-old' }), now, JSON.stringify({ apiKey: 'not-a-ciphertext' }), now]
    );
    await engine.query(
      `INSERT INTO asr_user_preferences (tenant_id, user_id, account_id, mode, provider, provider_config, updated_at)
       VALUES ('t-old', 'u-old', 'acct-u-old', 'stream', 'openai_compatible', ?, ?),
              ('t-old', 'u-left', NULL, 'stream', 'openai_compatible', ?, ?)`,
      [
        earlier({ baseUrl: 'wss://speech.invalid', apiKey: 'personal-old' }),
        now,
        earlier({ apiKey: 'unbound' }),
        now
      ]
    );
    const store = sqlStore(engine);
    expect((await store.getSettings('t-old')).config).toEqual({ apiKey: 'tenant-old' });
    expect((await store.getPreference('t-old', 'u-old')).config.apiKey).toBe('personal-old');
    const withoutEarlierKey = new SqlAsrStore({ engine, directory: ownAccounts, cipher: keyring });
    await expect(withoutEarlierKey.getSettings('t-old')).rejects.toMatchObject({
      code: 'asr_settings_read'
    });

    expect(await store.resealLegacyConfigs()).toEqual({ resealed: 2, failed: 1, unbound: 1 });
    expect(await withoutEarlierKey.getSettings('t-old')).toMatchObject({
      config: { apiKey: 'tenant-old' }
    });
    expect((await withoutEarlierKey.getPreference('t-old', 'u-old')).config.apiKey).toBe(
      'personal-old'
    );
    const rows = [
      ...(await engine.query('SELECT * FROM asr_settings ORDER BY tenant_id')).rows,
      ...(await engine.query('SELECT * FROM asr_user_preferences ORDER BY user_id')).rows
    ];
    expect(JSON.stringify(rows)).not.toContain('tenant-old');
    expect(JSON.stringify(rows)).not.toContain('personal-old');
    expect(rows.map((row) => [row['config_format'], row['reseal_failed_at'] !== null])).toEqual([
      [null, true],
      ['keyring-aad', false],
      [null, false],
      ['keyring-aad', false]
    ]);
    await engine.query(
      "UPDATE asr_settings SET config_format = 'unknown' WHERE tenant_id = 't-old'"
    );
    await expect(store.getSettings('t-old')).rejects.toMatchObject({ code: 'asr_settings_read' });
  });

  it('the Web directory resolves only an active account through a linked membership', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-asr-directory-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    cleanup.push(() => db.close());
    const accountId = await seedLegacyLocalAccount(db);
    const engine = sqliteEngine(db);
    const [member] = (
      await engine.query(
        'SELECT user_id, tenant_id FROM identity_account_memberships WHERE account_id = ?',
        [accountId]
      )
    ).rows;
    const tenantId = String(member!['tenant_id']);
    const userId = String(member!['user_id']);
    const accounts = asrAccountDirectory(engine);
    expect(await accounts.accountOf(tenantId, userId)).toBe(accountId);
    expect(await accounts.accountOf('another-tenant', userId)).toBeNull();
    await engine.query(
      "UPDATE identity_account_memberships SET status = 'left' WHERE user_id = ?",
      [userId]
    );
    expect(await accounts.accountOf(tenantId, userId)).toBeNull();
  });

  it('carries the personal host owner preference into the shared table on open', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-asr-upgrade-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    cleanup.push(() => db.close());
    const accountId = await seedLegacyLocalAccount(db);
    const owner = await ensureTestLocalOwner(db);
    // The schema the release before this one left, statement for statement.
    await db.migrate('asr', 1, [
      {
        sql: `CREATE TABLE asr_account_preferences (
      account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id),
      mode TEXT NOT NULL CHECK(mode IN ('browser','stream')),
      provider TEXT NOT NULL,
      sealed_config TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
      }
    ]);
    await db.migrate('asr', 2, [
      {
        sql: 'SELECT p.account_id FROM asr_account_preferences p LEFT JOIN host_owner_legacy_accounts m ON m.account_id=p.account_id WHERE m.owner_id IS NULL',
        expectRows: 0
      },
      {
        script: true,
        sql: `
        CREATE TABLE host_speech_preferences (
          owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),
          mode TEXT NOT NULL CHECK(mode IN ('browser','stream')), provider TEXT NOT NULL,
          sealed_config TEXT NOT NULL, sealed_aad TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO host_speech_preferences
          SELECT m.owner_id,p.mode,p.provider,p.sealed_config,
            'asr-account-config'||char(0)||p.account_id||char(0)||p.provider,p.updated_at
          FROM asr_account_preferences p JOIN host_owner_legacy_accounts m ON m.account_id=p.account_id;
        DROP TABLE asr_account_preferences;
      `
      }
    ]);
    const config = { baseUrl: 'wss://speech.invalid', apiKey: 'carried-key' };
    const aad = `asr-account-config\0${accountId}\0openai_compatible`;
    await db.query('INSERT INTO host_speech_preferences VALUES (?, ?, ?, ?, ?, ?)', [
      owner.ownerId,
      'stream',
      'openai_compatible',
      await keyring.seal(JSON.stringify(config), new TextEncoder().encode(aad)),
      aad,
      new Date().toISOString()
    ]);
    const locked: AsrAccountCipher = {
      seal: () => Promise.reject(new Error('keyring locked')),
      unseal: () => Promise.reject(new Error('keyring locked'))
    };
    await openSqliteAsrStore(db, locked);
    const [kept] = (await db.query('SELECT * FROM asr_user_preferences')).rows;
    expect(kept).toMatchObject({
      tenant_id: owner.tenantId,
      user_id: owner.userId,
      account_id: owner.ownerId,
      config_format: 'host-owner-aad',
      sealed_aad: aad
    });
    expect(kept!['reseal_failed_at']).not.toBeNull();
    const store = await openSqliteAsrStore(db, keyring);
    expect(await store.getPreference(owner.tenantId, owner.userId)).toEqual({
      tenantId: owner.tenantId,
      userId: owner.userId,
      mode: 'stream',
      provider: 'openai_compatible',
      config
    });
    expect(
      (await db.query('SELECT config_format, sealed_aad FROM asr_user_preferences')).rows
    ).toEqual([{ config_format: 'keyring-aad', sealed_aad: null }]);
    expect(
      (await (await openSqliteAsrStore(db, keyring)).getPreference(owner.tenantId, owner.userId))
        .config
    ).toEqual(config);
  });
});

describe('asr service', () => {
  const make = (): { service: AsrService; ids: { tenantId: string; userId: string } } => ({
    service: new AsrService(new MemoryAsrStore(cipher)),
    ids: newIds()
  });

  it('updateSettings merges and keeps stored credentials left empty', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x', apiKey: 'sk-first', model: 'm1' }
    });
    // Redacted round-trip: apiKey omitted keeps the stored value.
    const view = await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x', model: 'm2' }
    });
    expect(view.configured).toBe(true);
    expect(view.providerConfig.apiKey).toEqual({ configured: true, last4: 'irst' });
    expect(view.providerConfig.model).toBe('m2');
  });

  it('updateSettings preserves omitted fields of the same provider and clears an explicit empty optional value', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'openai_compatible',
      providerConfig: {
        baseUrl: 'wss://example.test',
        apiKey: 'first-secret',
        language: 'zh',
        model: 'old'
      }
    });
    await service.updateSettings(ids.tenantId, {
      enabled: false,
      provider: 'openai_compatible',
      providerConfig: { model: '', apiKey: 'replacement' }
    });
    const read = await service.getSettingsView(ids.tenantId);
    expect(read.providerConfig).toEqual({
      baseUrl: 'wss://example.test',
      language: 'zh',
      apiKey: { configured: true, last4: 'ment' }
    });
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: false,
        provider: 'aliyun_dashscope',
        providerConfig: {}
      })
    ).rejects.toMatchObject({ code: 'asr_invalid' });
    expect(await service.getSettingsView(ids.tenantId)).toEqual(read);
  });

  it('updateSettings rejects incompatible WebSocket addresses before storing the provider', async () => {
    const { service, ids } = make();
    for (const baseUrl of ['https://example.test', 'wss://user:secret@example.test']) {
      await expect(
        service.updateSettings(ids.tenantId, {
          enabled: true,
          provider: 'openai_compatible',
          providerConfig: { baseUrl, apiKey: 'test' }
        })
      ).rejects.toMatchObject({ code: 'asr_invalid' });
    }
    expect((await service.getSettingsView(ids.tenantId)).provider).toBe('');
  });

  it('getSettingsView surfaces a credential read error instead of an unconfigured form', async () => {
    const { ids } = make();
    const store = new MemoryAsrStore({
      seal: cipher.seal,
      open: () => {
        throw new Error('decrypt failed');
      }
    });
    await store.upsertSettings(ids.tenantId, {
      tenantId: ids.tenantId,
      enabled: true,
      provider: 'aliyun_dashscope',
      config: { apiKey: 'secret' },
      updatedAt: null
    });
    const service = new AsrService(store);
    await expect(service.getSettingsView(ids.tenantId)).rejects.toMatchObject({
      code: 'asr_settings_read',
      message: '无法读取语音识别配置。'
    });
  });

  it('updateSettings rejects unknown providers and invalid configs with legacy messages', async () => {
    const { service, ids } = make();
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: true,
        provider: 'bogus',
        providerConfig: {}
      })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '不支持的语音识别供应商。' });
    await expect(
      service.updateSettings(ids.tenantId, {
        enabled: true,
        provider: 'aliyun_dashscope',
        providerConfig: {}
      })
    ).rejects.toMatchObject({
      code: 'asr_invalid',
      message: '供应商配置缺少必填字段或包含未知字段。'
    });
  });

  it('updatePreference: mode-only preserves stored config; empty provider clears it', async () => {
    const { service, ids } = make();
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-personal' }
    });
    // Mode-only update keeps the stored personal configuration.
    await service.updatePreference(ids.tenantId, ids.userId, { mode: 'browser' });
    let view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.mode).toBe('browser');
    expect(view.provider).toBe('aliyun_dashscope');
    expect(view.configured).toBe(true);
    // Sensitive field left empty on the SAME provider keeps the stored value.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: '' }
    });
    view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.providerConfig.apiKey).toEqual({ configured: true, last4: 'onal' });
    // Explicit empty provider clears the personal configuration.
    await service.updatePreference(ids.tenantId, ids.userId, { mode: 'stream', provider: '' });
    view = await service.getPreferenceView(ids.tenantId, ids.userId);
    expect(view.provider).toBe('');
    expect(view.configured).toBe(false);
  });

  it('updatePreference rejects unknown config fields and invalid modes', async () => {
    const { service, ids } = make();
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, {
        mode: 'stream',
        provider: 'aliyun_dashscope',
        providerConfig: { nope: 'x' }
      })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '供应商配置包含未知字段。' });
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, { mode: 'bogus' })
    ).rejects.toMatchObject({ code: 'asr_invalid', message: '无效的语音识别模式。' });
  });

  it('normalizes a padded recognition mode before storing it', async () => {
    const { service, ids } = make();
    await service.updatePreference(ids.tenantId, ids.userId, { mode: ' stream ' });
    expect((await service.getPreferenceView(ids.tenantId, ids.userId)).mode).toBe('stream');
  });

  it('updatePreference rejects incompatible WebSocket addresses and non-string config values', async () => {
    const { service, ids } = make();
    for (const baseUrl of ['https://example.test', 'wss://user:secret@example.test', 'not-a-url']) {
      await expect(
        service.updatePreference(ids.tenantId, ids.userId, {
          mode: 'stream',
          provider: 'openai_compatible',
          providerConfig: { baseUrl, apiKey: 'sk-personal' }
        })
      ).rejects.toMatchObject({
        code: 'asr_invalid',
        message: '服务地址须使用 ws:// 或 wss:// 且不能包含用户名或密码。'
      });
    }
    await expect(
      service.updatePreference(ids.tenantId, ids.userId, {
        mode: 'stream',
        provider: 'openai_compatible',
        providerConfig: { baseUrl: 123 as unknown as string, apiKey: 'sk-personal' }
      })
    ).rejects.toMatchObject({ code: 'asr_invalid' });
    expect((await service.getPreferenceView(ids.tenantId, ids.userId)).provider).toBe('');
  });

  it('openStream resolves personal-over-tenant, falls back, and fails unconfigured', async () => {
    const { service, ids } = make();
    const stubClient: AsrStreamClient = {
      sendAudio: () => Promise.resolve(),
      finish: () => Promise.resolve(),
      events: () => ({ async *[Symbol.asyncIterator]() {} }),
      close: () => Promise.resolve()
    };
    let dialed: AsrSettings | null = null;
    service.setClientFactory((settings) => {
      dialed = settings;
      return Promise.resolve(stubClient);
    });
    // Nothing configured.
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured',
      message: '流式语音识别未配置'
    });
    // Tenant configured but disabled → still not configured.
    await service.updateSettings(ids.tenantId, {
      enabled: false,
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-tenant' }
    });
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured'
    });
    // Complete personal config wins and bypasses the tenant enabled flag.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-personal' }
    });
    const opened = await service.openStream(ids.tenantId, ids.userId);
    expect(opened.client).toBe(stubClient);
    expect(dialed!.config.apiKey).toBe('sk-personal');
    expect(dialed!.enabled).toBe(true);
    // Incomplete personal config falls back to the tenant settings.
    await service.updatePreference(ids.tenantId, ids.userId, {
      mode: 'stream',
      provider: 'openai_compatible',
      providerConfig: { baseUrl: 'wss://x' }
    });
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_not_configured'
    });
    // Enable the tenant → fallback dials the tenant credentials.
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'aliyun_dashscope',
      providerConfig: {}
    });
    await service.openStream(ids.tenantId, ids.userId);
    expect(dialed!.config.apiKey).toBe('sk-tenant');
  });

  it('openStream wraps dial failures as asr_upstream_unavailable', async () => {
    const { service, ids } = make();
    await service.updateSettings(ids.tenantId, {
      enabled: true,
      provider: 'aliyun_dashscope',
      providerConfig: { apiKey: 'sk-tenant' }
    });
    service.setClientFactory(() => Promise.reject(new Error('dial boom')));
    await expect(service.openStream(ids.tenantId, ids.userId)).rejects.toMatchObject({
      code: 'asr_upstream_unavailable',
      message: '语音识别上游连接失败。'
    });
  });
});

describe('asr outbound dialers over a local ws server', () => {
  it('dialAliyunDashScopeAt performs the run-task handshake then streams binary audio', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    const seen: { runTask?: Record<string, unknown>; audio?: Buffer; finish?: boolean } = {};
    server.on('connection', (socket, request) => {
      expect(request.headers.authorization).toBe('Bearer sk-test');
      socket.on('message', (raw: Buffer, isBinary: boolean) => {
        if (isBinary) {
          seen.audio = raw;
          socket.send(
            JSON.stringify({
              header: { event: 'result-generated' },
              payload: { output: { sentence: { text: '你好', sentence_end: true } } }
            })
          );
          return;
        }
        const message = JSON.parse(raw.toString('utf8')) as {
          header: { action: string; task_id: string };
        };
        if (message.header.action === 'run-task') {
          seen.runTask = message as unknown as Record<string, unknown>;
          socket.send(
            JSON.stringify({ header: { event: 'task-started', task_id: message.header.task_id } })
          );
        }
        if (message.header.action === 'finish-task') seen.finish = true;
      });
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    const client = await dialAliyunDashScopeAt(
      { apiKey: 'sk-test' },
      `ws://127.0.0.1:${address.port}/api-ws/v1/inference`
    );
    cleanup.push(() => client.close());
    expect(seen.runTask).toMatchObject({
      header: { action: 'run-task', streaming: 'duplex' },
      payload: {
        model: 'paraformer-realtime-v2',
        parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }
      }
    });
    const events: string[] = [];
    const drain = (async () => {
      for await (const event of client.events()) events.push(`${event.kind}:${event.text ?? ''}`);
    })();
    await client.sendAudio(Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(events).toContain('final:你好'));
    await client.finish();
    await vi.waitFor(() => expect(seen.finish).toBe(true));
    await client.close();
    await drain;
  });

  it('dialOpenAICompatible appends model/language query and sends realtime frames', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    const seen: {
      url: string | undefined;
      auth: string | undefined;
      beta: string | undefined;
      frames: string[];
    } = { url: undefined, auth: undefined, beta: undefined, frames: [] };
    server.on('connection', (socket, request) => {
      seen.url = request.url;
      seen.auth = request.headers.authorization;
      seen.beta = request.headers['openai-beta'] as string;
      socket.on('message', (raw: Buffer) => {
        seen.frames.push(raw.toString('utf8'));
        socket.send(
          JSON.stringify({
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: 'done'
          })
        );
      });
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialOpenAICompatible } = await import('@keeco/asr');
    const client = await dialOpenAICompatible({
      baseUrl: `ws://127.0.0.1:${address.port}/v1/realtime`,
      apiKey: 'sk-openai',
      model: 'gpt-4o-transcribe',
      language: 'zh'
    });
    cleanup.push(() => client.close());
    expect(seen.auth).toBe('Bearer sk-openai');
    expect(seen.beta).toBe('realtime=v1');
    expect(seen.url).toContain('model=gpt-4o-transcribe');
    expect(seen.url).toContain('language=zh');
    const events: string[] = [];
    const drain = (async () => {
      for await (const event of client.events()) events.push(`${event.kind}:${event.text ?? ''}`);
    })();
    await client.sendAudio(Buffer.from([9, 9]));
    await vi.waitFor(() => expect(events).toContain('final:done'));
    expect(seen.frames[0]).toEqual(
      JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: Buffer.from([9, 9]).toString('base64')
      })
    );
    await client.finish();
    await vi.waitFor(() => expect(seen.frames).toContain('{"type":"input_audio_buffer.commit"}'));
    await client.close();
    await drain;
  });

  it('dialOpenAICompatible rejects non-ws base URLs', async () => {
    const { dialOpenAICompatible } = await import('@keeco/asr');
    await expect(
      dialOpenAICompatible({ baseUrl: 'https://api.example.com', apiKey: 'k' })
    ).rejects.toThrow('baseUrl must be a ws:// or wss:// URL');
  });

  it('parsers return error events instead of throwing on null, non-object, or malformed JSON payloads', () => {
    expect(parseDashScopeMessage('null')[0]?.kind).toBe('error');
    expect(parseDashScopeMessage('[]')[0]?.kind).toBe('error');
    expect(parseDashScopeMessage('"scalar"')[0]?.kind).toBe('error');
    expect(parseXfyunRTASRMessage('null')[0]?.kind).toBe('error');
    expect(parseXfyunRTASRMessage('123')[0]?.kind).toBe('error');
    expect(
      parseXfyunRTASRMessage(JSON.stringify({ action: 'result', code: '0', data: '{}' }))[0]?.kind
    ).toBe('error');
    expect(
      parseXfyunRTASRMessage(JSON.stringify({ action: 'result', code: '0', data: 'null' }))[0]?.kind
    ).toBe('error');
    expect(
      parseXfyunRTASRMessage(
        JSON.stringify({
          action: 'result',
          code: '0',
          data: JSON.stringify([{ ls: true, ws: [{ cw: [{ w: 'ok' }] }] }])
        })
      )
    ).toEqual([{ kind: 'final', text: 'ok' }]);
    expect(
      parseXfyunRTASRMessage(
        JSON.stringify({ action: 'result', code: '0', data: JSON.stringify([null]) })
      )[0]?.kind
    ).toBe('error');
    const [oaiNull, oaiNullMeaningful] = parseOpenAICompatibleMessage('null');
    expect(oaiNullMeaningful).toBe(true);
    expect(oaiNull?.kind).toBe('error');
    const [oaiBadType, oaiBadTypeMeaningful] = parseOpenAICompatibleMessage('{"type":123}');
    expect(oaiBadTypeMeaningful).toBe(true);
    expect(oaiBadType?.kind).toBe('error');
    expect(parseOpenAICompatibleMessage('{"type":null,"text":"ignored frame"}')).toEqual([
      null,
      false
    ]);
  });

  it('dialAliyunDashScopeAt rejects when the server closes before task-started', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    server.on('connection', (socket) => {
      socket.once('message', () => socket.close(1008, 'policy violation'));
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    await expect(
      Promise.race([
        dialAliyunDashScopeAt({ apiKey: 'sk-test' }, `ws://127.0.0.1:${address.port}`),
        new Promise((_, rejectPromise) =>
          setTimeout(() => rejectPromise(new Error('dial_hung')), 1500)
        )
      ])
    ).rejects.toThrow(/closed before task started/);
  });

  it('dialAliyunDashScopeAt rejects cleanly on null JSON acknowledgement without throwing uncaught errors', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    server.on('connection', (socket) => {
      socket.once('message', () => socket.send('null'));
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    await expect(
      Promise.race([
        dialAliyunDashScopeAt({ apiKey: 'sk-test' }, `ws://127.0.0.1:${address.port}`),
        new Promise((_, rejectPromise) =>
          setTimeout(() => rejectPromise(new Error('dial_hung')), 1500)
        )
      ])
    ).rejects.toThrow(/unexpected task start acknowledgement/);
  });

  it('dialAliyunDashScopeAt times out if the server never sends task-started', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    server.on('connection', () => {
      // Deliberately accept the WebSocket upgrade and never send task-started.
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    await expect(
      dialAliyunDashScopeAt({ apiKey: 'sk-test' }, `ws://127.0.0.1:${address.port}`, {
        ackTimeoutMs: 150
      })
    ).rejects.toThrow(/timed out/);
  });

  it('DashScopeClient surfaces an error event instead of crashing on a mid-stream null JSON frame', async () => {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanup.push(
      () =>
        new Promise((resolvePromise) => {
          server.close(() => resolvePromise(undefined));
        })
    );
    server.on('connection', (socket) => {
      socket.once('message', (raw: Buffer) => {
        const msg = JSON.parse(raw.toString('utf8')) as { header?: { task_id?: string } };
        socket.send(
          JSON.stringify({ header: { event: 'task-started', task_id: msg.header?.task_id } })
        );
        socket.send('null');
      });
    });
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const { dialAliyunDashScopeAt } = await import('@keeco/asr');
    const client = await dialAliyunDashScopeAt(
      { apiKey: 'sk-test' },
      `ws://127.0.0.1:${address.port}`
    );
    cleanup.push(() => client.close());
    const events: string[] = [];
    for await (const event of client.events()) events.push(event.kind);
    expect(events).toEqual(['error']);
  });
});
