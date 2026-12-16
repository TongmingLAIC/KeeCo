import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteLoginHostStore } from '../apps/api/src/storage/login-host-store.js';

it('keeps hosts and OAuth settings stored as records and guards later writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-login-hosts-'));
  const db = await SqliteDatabase.open(join(root, 'owner.db'));
  try {
    await db.migrate('platform-login-hosts', 1, [
      {
        sql: `CREATE TABLE platform_login_hosts(id TEXT PRIMARY KEY,hostname TEXT NOT NULL UNIQUE,record TEXT NOT NULL CHECK(json_valid(record)))`
      },
      {
        sql: `CREATE UNIQUE INDEX platform_login_host_default ON platform_login_hosts((1)) WHERE json_extract(record,'$.is_default')=1`
      },
      {
        sql: `CREATE TABLE platform_login_host_revision(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL)`
      },
      { sql: `INSERT INTO platform_login_host_revision VALUES(1,0)` },
      {
        sql: `CREATE TABLE platform_oauth_settings(host_id TEXT NOT NULL REFERENCES platform_login_hosts(id),provider TEXT NOT NULL,
        record TEXT NOT NULL CHECK(json_valid(record)),PRIMARY KEY(host_id,provider))`
      }
    ]);
    const host = {
      id: 'host-a',
      hostname: 'a.example',
      display_name: 'A',
      is_default: true,
      password_enabled: false,
      email_otp_enabled: true,
      feishu_enabled: true,
      dingtalk_enabled: false,
      wecom_enabled: false,
      smtp_host: 'smtp.example',
      smtp_port: 465,
      smtp_username: 'mailer',
      smtp_password_sealed: 'sealed-smtp',
      smtp_from_address: 'a@example',
      smtp_from_name: 'A',
      smtp_use_tls: false,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z'
    };
    const oauth = {
      host_id: 'host-a',
      provider: 'feishu',
      enabled: true,
      client_id: 'client',
      client_secret_sealed: 'sealed-secret',
      event_verification_token_sealed: null,
      event_encrypt_key_sealed: 'sealed-key',
      messaging_enabled: true,
      redirect_uri: 'https://a.example/auth/callback?provider=feishu',
      scope: '',
      auth_url: '',
      token_url: '',
      user_info_url: '',
      extra_config: { region: 'cn' },
      created_at: '2026-01-03T00:00:00.000Z',
      updated_at: '2026-01-04T00:00:00.000Z'
    };
    await db.query('INSERT INTO platform_login_hosts VALUES(?,?,?)', [
      host.id,
      host.hostname,
      JSON.stringify(host)
    ]);
    await db.query('INSERT INTO platform_login_hosts VALUES(?,?,?)', [
      'host-b',
      'b.example',
      JSON.stringify({
        id: 'host-b',
        hostname: 'b.example',
        is_default: false,
        created_at: host.created_at,
        updated_at: host.updated_at
      })
    ]);
    await db.query('INSERT INTO platform_oauth_settings VALUES(?,?,?)', [
      'host-a',
      'feishu',
      JSON.stringify(oauth)
    ]);

    let store = await openSqliteLoginHostStore(db);
    expect(await store.list()).toEqual([
      { ...host, feishu_oauth_ready: true },
      expect.objectContaining({
        id: 'host-b',
        is_default: false,
        feishu_oauth_ready: false,
        password_enabled: true,
        smtp_port: 587,
        smtp_password_sealed: null,
        smtp_use_tls: true
      })
    ]);
    expect(await store.getOAuth('host-a', 'feishu')).toEqual(oauth);
    expect(await store.resolveOAuthHostAlias('local')).toBe('host-a');

    await store.putOAuth([
      'host-a',
      'feishu',
      false,
      '',
      null,
      'sealed-token',
      null,
      false,
      '',
      'openid',
      '',
      '',
      '',
      null
    ]);
    expect(await store.getOAuth('host-a', 'feishu')).toMatchObject({
      enabled: false,
      client_id: 'client',
      client_secret_sealed: 'sealed-secret',
      event_verification_token_sealed: 'sealed-token',
      event_encrypt_key_sealed: 'sealed-key',
      messaging_enabled: false,
      redirect_uri: oauth.redirect_uri,
      scope: 'openid',
      extra_config: { region: 'cn' },
      created_at: oauth.created_at
    });

    await store.within(async (tx) => {
      await tx.clearDefaults();
      const current = (await tx.get('host-b'))!;
      await tx.update('host-b', { ...current, is_default: true, display_name: 'B' });
    });
    await expect(
      store.within(async (tx) => {
        await tx.clearDefaults();
        await tx.insert({ id: 'host-c', hostname: 'a.example', is_default: true });
      })
    ).rejects.toThrow();
    await expect(
      store.within(async (tx) => {
        const stale = (await tx.get('host-a'))!;
        await tx.clearDefaults();
        await tx.update('host-b', { ...stale, id: 'host-b', hostname: 'b.example' });
      })
    ).rejects.toMatchObject({ code: 'engine_expectation_failed' });

    store = await openSqliteLoginHostStore(db);
    store = await openSqliteLoginHostStore(db);
    expect((await store.list()).map((row) => [row.id, row.is_default, row.display_name])).toEqual([
      ['host-b', true, 'B'],
      ['host-a', false, 'A']
    ]);
    expect(await store.resolveOAuthHostAlias('local')).toBe('host-a');
    expect(
      (await db.query("SELECT host_id FROM platform_branding_profiles WHERE host_id='host-c'")).rows
    ).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
