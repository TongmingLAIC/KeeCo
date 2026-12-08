import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { defaultProfile } from '@keeco/branding';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteBranding } from '../apps/api/src/storage/branding-store.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function legacyDatabase(path: string): Promise<SqliteDatabase> {
  const db = await SqliteDatabase.open(path);
  await db.migrate('test-login-hosts', 1, [
    {
      sql: 'CREATE TABLE platform_login_hosts(id TEXT PRIMARY KEY,hostname TEXT NOT NULL UNIQUE,is_default INTEGER NOT NULL)'
    }
  ]);
  await db.migrate('platform-branding', 1, [
    {
      sql: `CREATE TABLE platform_branding_profiles(host_id TEXT PRIMARY KEY REFERENCES platform_login_hosts(id),
        revision INTEGER NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)))`
    },
    {
      sql: `CREATE TABLE platform_branding_assets(host_id TEXT NOT NULL REFERENCES platform_login_hosts(id),slot TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,metadata TEXT NOT NULL CHECK(json_valid(metadata)),sha256 TEXT NOT NULL,PRIMARY KEY(host_id,slot))`
    },
    {
      sql: `CREATE TABLE branding_asset_chunks(snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,bytes TEXT NOT NULL,
        PRIMARY KEY(snapshot_id,ordinal))`
    },
    {
      sql: `CREATE TABLE branding_audit_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,actor_user_id TEXT NOT NULL,
        action TEXT NOT NULL,resource_type TEXT NOT NULL,resource_id TEXT NOT NULL,ip_address TEXT NOT NULL,user_agent TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL)`
    }
  ]);
  const audit = (id: string | null) => ({
    sql: `INSERT INTO branding_audit_log${id ? '(id,' : '('}tenant_id,actor_user_id,action,resource_type,resource_id,ip_address,user_agent,payload,created_at)
          VALUES(${id ? '?,' : ''}'','actor','branding.profile.update','platform_branding','platform-default','','','{}','2026-01-02T03:04:05.000Z')`,
    params: id ? [id] : []
  });
  await db.transaction([audit(null)]);
  await db.migrate('platform-branding', 2, [
    { sql: 'ALTER TABLE branding_audit_log ADD COLUMN id TEXT' },
    {
      sql: 'CREATE UNIQUE INDEX branding_audit_log_identity ON branding_audit_log(id) WHERE id IS NOT NULL'
    }
  ]);
  return db;
}

it('moves legacy profiles, chunked assets and audit rows into columns and reopens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-branding-store-'));
  const path = join(directory, 'data.sqlite');
  let db: SqliteDatabase | undefined;
  try {
    db = await legacyDatabase(path);
    const identified = newEntityId();
    const logo = Uint8Array.from({ length: 200_000 }, (_, index) => index % 251);
    const logoSnapshot = newEntityId();
    const brokenSnapshot = newEntityId();
    const lines = ['她说"你好"', 'back\\slash\nnext line'];
    await db.transaction([
      {
        sql: 'INSERT INTO platform_login_hosts VALUES(?,?,?),(?,?,?)',
        params: ['host-a', 'a.example', 1, 'host-b', 'b.example', 0]
      },
      {
        sql: 'INSERT INTO platform_branding_profiles(host_id,revision,record) VALUES(?,?,?)',
        params: [
          'host-a',
          4,
          JSON.stringify({
            ...defaultProfile(new Date('2026-01-02T03:04:05.000Z')),
            companyName: 'Legacy brand',
            loginStoryLines: lines,
            revision: 4
          })
        ]
      },
      ...[0, 1, 2, 3].map((ordinal) => ({
        sql: 'INSERT INTO branding_asset_chunks(snapshot_id,ordinal,bytes) VALUES(?,?,?)',
        params: [
          logoSnapshot,
          ordinal,
          Buffer.from(logo.subarray(ordinal * 64 * 1024, (ordinal + 1) * 64 * 1024)).toString(
            'base64'
          )
        ]
      })),
      {
        sql: 'INSERT INTO branding_asset_chunks(snapshot_id,ordinal,bytes) VALUES(?,?,?)',
        params: [brokenSnapshot, 0, Buffer.from([1, 2, 3]).toString('base64')]
      },
      {
        sql: 'INSERT INTO platform_branding_assets(host_id,slot,snapshot_id,metadata,sha256) VALUES(?,?,?,?,?),(?,?,?,?,?)',
        params: [
          'host-a',
          'logo',
          logoSnapshot,
          JSON.stringify({
            slot: 'logo',
            contentType: 'image/png',
            byteSize: logo.byteLength,
            revision: 3,
            updatedAt: '2026-01-03T00:00:00.000Z'
          }),
          createHash('sha256').update(logo).digest('hex'),
          'host-a',
          'favicon',
          brokenSnapshot,
          JSON.stringify({
            slot: 'favicon',
            contentType: 'image/png',
            byteSize: 3,
            revision: 1,
            updatedAt: '2026-01-03T00:00:00.000Z'
          }),
          '0'.repeat(64)
        ]
      },
      {
        sql: `INSERT INTO branding_audit_log(id,tenant_id,actor_user_id,action,resource_type,resource_id,ip_address,user_agent,payload,created_at)
              VALUES(?,'','actor','branding.asset.update','platform_branding','logo','','','{}','2026-01-03T00:00:00.000Z')`,
        params: [identified]
      }
    ]);

    for (const _open of ['upgraded', 'reopened']) {
      const branding = await openSqliteBranding(db);
      const profile = await branding.getProfile('host-a');
      expect(profile).toMatchObject({
        companyName: 'Legacy brand',
        loginStoryLines: lines,
        revision: 4,
        updatedAt: new Date('2026-01-02T03:04:05.000Z')
      });
      expect(Object.keys(profile.assets)).toEqual(['logo']);
      expect(profile.assets.logo).toMatchObject({ revision: 3, byteSize: logo.byteLength });
      expect([...(await branding.getAsset('host-a', 'logo')).content]).toEqual([...logo]);
      const seeded = await branding.getProfile('host-b');
      expect(seeded).toEqual(defaultProfile(seeded.updatedAt));
      const ids = (await db.query('SELECT id FROM branding_audit_log ORDER BY created_at')).rows;
      expect(ids).toHaveLength(2);
      expect(ids[1]).toEqual({ id: identified });
      expect(String(ids[0]!['id'])).toMatch(UUID_V7);
      expect((await db.query('SELECT slot FROM platform_branding_asset_snapshots')).rows).toEqual([
        { slot: 'favicon' }
      ]);
      await db.close();
      db = await SqliteDatabase.open(path);
    }

    await db.query('DELETE FROM platform_branding_asset_snapshots');
    const branding = await openSqliteBranding(db);
    expect(
      (
        await db.query(
          "SELECT name FROM sqlite_master WHERE name IN ('platform_branding_asset_snapshots','branding_asset_chunks')"
        )
      ).rows
    ).toEqual([]);
    const updated = await branding.within(async (tx) => {
      const current = await branding.getProfile('host-a', tx);
      const next = await branding.updateProfile('host-a', { ...current, appTitle: 'Next' }, '', tx);
      await branding.record(
        {
          tenantId: '',
          actorUserId: 'actor',
          action: 'branding.profile.update',
          resourceType: 'platform_branding',
          resourceId: 'platform-default',
          ipAddress: '',
          userAgent: '',
          payload: { revision: next.revision },
          at: new Date()
        },
        tx
      );
      return next;
    });
    expect(updated).toMatchObject({ appTitle: 'Next', revision: 5, loginStoryLines: lines });
    await expect(
      branding.putAsset('missing-host', await branding.getAsset('host-a', 'logo'), 'actor')
    ).rejects.toMatchObject({ code: 'branding_host_unavailable' });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
