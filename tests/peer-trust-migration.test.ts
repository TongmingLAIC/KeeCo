import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqlitePeerTrustStore } from '@keeco/identity';
import { SecretsAccess } from '@keeco/secrets';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';

it('upgrades the applied peer v7 without changing its checksum and reopens current policy schema', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-peer-migration-'));
  const db = await SqliteDatabase.open(join(directory, 'local.sqlite'));
  const key = randomBytes(32);
  const sealer = new SecretsAccessOutboundSealer(
    new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: createHash('sha256').update(key).digest('hex'), key }),
      historical: async () => null
    })
  );
  try {
    // Build the earlier version through the real SQLite migration driver.
    await openSqlitePeerTrustStore(
      {
        path: db.path,
        query: db.query.bind(db),
        transaction: db.transaction.bind(db),
        transact: db.transact.bind(db),
        coordinate: db.coordinate.bind(db),
        migrate: async (domain, version, statements) => {
          if (domain === 'identity-peer-trust' && version > 7) return;
          await db.migrate(
            domain,
            version,
            statements.map(({ params, ...statement }) => ({
              ...statement,
              ...(params ? { params: [...params] } : {})
            }))
          );
        }
      },
      sealer
    );
    const original = await db.query(
      "SELECT checksum FROM keeco_domain_migrations WHERE domain='identity-peer-trust' AND version=7"
    );
    expect(original.rows[0]?.checksum).toBe(
      '3a594ca6d495c37027886de9b56dd0127fac5148e56ce4fe1a8beecad511abe5'
    );
    expect(
      (await db.query('PRAGMA table_info(identity_peer_pairings)')).rows.some(
        (row) => row.name === 'network_offer'
      )
    ).toBe(false);
    await openSqlitePeerTrustStore(db, sealer);
    await openSqlitePeerTrustStore(db, sealer);
    expect(
      (
        await db.query(
          "SELECT version FROM keeco_schema_versions WHERE domain='identity-peer-trust'"
        )
      ).rows[0]?.version
    ).toBe(11);
    const columns = (await db.query('PRAGMA table_info(identity_peer_devices)')).rows.map(
      (row) => row.name
    );
    expect(columns).toContain('owner_id');
    expect(columns).not.toContain('account_id');
    const pairColumns = (await db.query('PRAGMA table_info(identity_peer_pairings)')).rows;
    expect(pairColumns.filter((row) => row.name === 'network_offer')).toHaveLength(1);
    expect(pairColumns.find((row) => row.name === 'use_owner_sessions')?.dflt_value).toBe('0');
    expect(
      await db.query(
        "SELECT checksum FROM keeco_domain_migrations WHERE domain='identity-peer-trust' AND version=7"
      )
    ).toEqual(original);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
