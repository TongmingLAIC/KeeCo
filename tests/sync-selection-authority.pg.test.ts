import { dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * R36 (N5 cloud selection authority — PostgreSQL semantics).
 *
 * Real schema (migrated from `migrations/`, including 0279) in a throwaway
 * schema, real CAS and row locks. What this suite pins beyond R35:
 *
 *   - a write is no-op unless the normalized tuple changes, and only an
 *     effective change bumps `revision`;
 *   - `ifRevision` is a real CAS, and a MISSING row is a 409 — never
 *     revision 0;
 *   - revoke is a tombstone (revision visible, default_all on read), a
 *     repeated revoke is a no-op, a revive bumps; a revoke with no row does
 *     not create one;
 *   - principals are isolated by the primary key;
 *   - `updated_at` is stamped at the write;
 *   - the two jsonb array CHECKs and the revoked_at CHECK are enforced by
 *     the schema itself;
 *   - a stored row that passes the CHECKs but cannot decode fails as
 *     `sync_selection_corrupt` and never falls back to default_all;
 *   - concurrent first writes settle on one row (the loser retries and
 *     becomes a no-op), and concurrent effective writes serialize into
 *     consecutive revisions.
 *
 * Skip≠pass: without `.local/test-database.yaml` this describe is skipped
 * and the matrix item must not be recorded as passed.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlSyncSelectionAuthority, SyncError } from '@keeco/session';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

const errorOf = async (run: () => Promise<unknown>): Promise<SyncError> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof SyncError) return error;
    throw error;
  }
  throw new Error('expected the call to reject');
};

describePg('SqlSyncSelectionAuthority', () => {
  const schema = `sync_selection_authority_${randomBytes(8).toString('hex')}`;
  let pool: Pool;
  let authority: SqlSyncSelectionAuthority;

  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrate(pool, resolve('migrations'), schema);
    authority = new SqlSyncSelectionAuthority(postgresEngine(pool, { detached: true }));
  });

  afterAll(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });

  const key = (suffix: string, resourceKind: 'session' | 'artifact' = 'session') => ({
    tenantId: 'tenant-a',
    principalType: 'user' as const,
    principalId: suffix,
    resourceKind
  });

  it('reads a missing authority as default_all with no revision', async () => {
    await expect(authority.read(key('absent'))).resolves.toEqual({
      selection: undefined,
      source: 'default_all',
      revision: null
    });
  });

  it('creates revision 1 and reads back the canonical selection', async () => {
    const created = await authority.write({
      ...key('create'),
      selection: {
        resourceIds: ['b', 'a', 'a'],
        workspaceIds: ['w-1'],
        since: '2026-10-01T00:00:00.000Z'
      },
      updatedBy: 'user-create'
    });
    expect(created).toEqual({
      selection: {
        resourceIds: ['a', 'b'],
        workspaceIds: ['w-1'],
        since: '2026-10-01T00:00:00.000Z'
      },
      source: 'explicit',
      revision: 1
    });
    await expect(authority.read(key('create'))).resolves.toEqual({
      selection: created.selection,
      source: 'explicit',
      revision: 1
    });
  });

  it('treats a reordered/duplicated rewrite as a no-op', async () => {
    await authority.write({
      ...key('noop'),
      selection: { resourceIds: ['a', 'b'] },
      updatedBy: 'u'
    });
    const again = await authority.write({
      ...key('noop'),
      selection: { resourceIds: ['b', 'a', 'b'] },
      updatedBy: 'u'
    });
    expect(again.revision).toBe(1);
    expect((await authority.read(key('noop'))).revision).toBe(1);
  });

  it('bumps the revision only for an effective change', async () => {
    await authority.write({ ...key('change'), selection: { resourceIds: ['a'] }, updatedBy: 'u' });
    const changed = await authority.write({
      ...key('change'),
      selection: { resourceIds: ['a'], workspaceIds: ['w'] },
      updatedBy: 'u'
    });
    expect(changed.revision).toBe(2);
  });

  it('enforces ifRevision as a CAS; a missing row is a conflict, not revision 0', async () => {
    const current = await authority.write({
      ...key('cas'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    const stale = await errorOf(() =>
      authority.write({
        ...key('cas'),
        selection: { resourceIds: ['b'] },
        updatedBy: 'u',
        ifRevision: current.revision + 1
      })
    );
    expect(stale.code).toBe('sync_selection_conflict');
    expect(stale.status).toBe(409);

    const applied = await authority.write({
      ...key('cas'),
      selection: { resourceIds: ['b'] },
      updatedBy: 'u',
      ifRevision: current.revision
    });
    expect(applied.revision).toBe(current.revision + 1);

    const missing = await errorOf(() =>
      authority.write({
        ...key('missing-cas'),
        selection: { resourceIds: ['a'] },
        updatedBy: 'u',
        ifRevision: 1
      })
    );
    expect(missing.code).toBe('sync_selection_conflict');
    await expect(authority.read(key('missing-cas'))).resolves.toMatchObject({ revision: null });
  });

  it('revokes as a tombstone, no-ops a repeat revoke and revives with a bump', async () => {
    const created = await authority.write({
      ...key('revoke'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    const revoked = await authority.revoke({ ...key('revoke'), updatedBy: 'u' });
    expect(revoked).toEqual({ source: 'default_all', revision: created.revision + 1 });
    await expect(authority.read(key('revoke'))).resolves.toEqual({
      selection: undefined,
      source: 'default_all',
      revision: created.revision + 1
    });

    const repeated = await authority.revoke({ ...key('revoke'), updatedBy: 'u' });
    expect(repeated.revision).toBe(created.revision + 1);

    const revived = await authority.write({
      ...key('revoke'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    expect(revived.revision).toBe(created.revision + 2);
    await expect(authority.read(key('revoke'))).resolves.toMatchObject({ source: 'explicit' });
  });

  it('does not create a row on revoke of a missing authority', async () => {
    await expect(authority.revoke({ ...key('revoke-absent'), updatedBy: 'u' })).resolves.toEqual({
      source: 'default_all',
      revision: null
    });
    const count = await pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM sync_selection_authorities
        WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND resource_kind=$4`,
      ['tenant-a', 'user', 'revoke-absent', 'session']
    );
    expect(count.rows[0]!.total).toBe('0');
  });

  it('keeps principals isolated by the primary key', async () => {
    await authority.write({
      ...key('isolation-a'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    await expect(authority.read(key('isolation-b'))).resolves.toMatchObject({
      source: 'default_all',
      revision: null
    });
    const otherKind = await authority.read(key('isolation-a', 'artifact'));
    expect(otherKind.source).toBe('default_all');
  });

  it('stamps updated_at at the write', async () => {
    await authority.write({ ...key('clock'), selection: { resourceIds: ['a'] }, updatedBy: 'u' });
    const row = await pool.query<{ updated_at: Date }>(
      `SELECT updated_at FROM sync_selection_authorities
        WHERE tenant_id=$1 AND principal_type=$2 AND principal_id=$3 AND resource_kind=$4`,
      ['tenant-a', 'user', 'clock', 'session']
    );
    const stamped = row.rows[0]!.updated_at;
    expect(stamped).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - stamped.getTime())).toBeLessThan(60_000);
  });

  it('refuses an empty payload and an unsupported dimension', async () => {
    expect(
      (await errorOf(() => authority.write({ ...key('empty'), selection: {}, updatedBy: 'u' })))
        .code
    ).toBe('sync_selection_invalid');
    expect(
      (
        await errorOf(() =>
          authority.write({
            ...key('unsupported', 'artifact'),
            selection: { workspaceIds: ['w'] },
            updatedBy: 'u'
          })
        )
      ).code
    ).toBe('sync_selection_invalid');
  });

  it('enforces the schema CHECKs even for a direct write', async () => {
    await expect(
      pool.query(
        `INSERT INTO sync_selection_authorities
           (tenant_id,principal_type,principal_id,resource_kind,resource_ids,updated_by)
         VALUES ($1,'user','check-shape','session','{}'::jsonb,'u')`,
        ['tenant-a']
      )
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO sync_selection_authorities
           (tenant_id,principal_type,principal_id,resource_kind,revoked_at,updated_by)
         VALUES ($1,'user','check-revoked','session',0,'u')`,
        ['tenant-a']
      )
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('fails a row that passes the CHECKs but cannot decode', async () => {
    await authority.write({ ...key('corrupt'), selection: { resourceIds: ['a'] }, updatedBy: 'u' });
    await pool.query(
      `UPDATE sync_selection_authorities SET resource_ids='[""]'::jsonb
        WHERE tenant_id=$1 AND principal_type='user' AND principal_id='corrupt' AND resource_kind='session'`,
      ['tenant-a']
    );
    const error = await errorOf(() => authority.read(key('corrupt')));
    expect(error.code).toBe('sync_selection_corrupt');
    expect(error.status).toBe(500);

    await authority.write({
      ...key('corrupt-kind', 'artifact'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    await pool.query(
      `UPDATE sync_selection_authorities SET workspace_ids='["w"]'::jsonb
        WHERE tenant_id=$1 AND principal_type='user' AND principal_id='corrupt-kind' AND resource_kind='artifact'`,
      ['tenant-a']
    );
    expect((await errorOf(() => authority.read(key('corrupt-kind', 'artifact')))).code).toBe(
      'sync_selection_corrupt'
    );
  });

  it('settles concurrent first writes on one row', async () => {
    const selection = { resourceIds: ['a'] };
    const results = await Promise.all([
      authority.write({ ...key('race-create'), selection, updatedBy: 'u' }),
      authority.write({ ...key('race-create'), selection, updatedBy: 'u' })
    ]);
    expect(results.map((result) => result.revision)).toEqual([1, 1]);
    await expect(authority.read(key('race-create'))).resolves.toMatchObject({ revision: 1 });
  });

  it('serializes concurrent effective writes into consecutive revisions', async () => {
    await authority.write({
      ...key('race-bump'),
      selection: { resourceIds: ['a'] },
      updatedBy: 'u'
    });
    const results = await Promise.all([
      authority.write({ ...key('race-bump'), selection: { resourceIds: ['b'] }, updatedBy: 'u' }),
      authority.write({ ...key('race-bump'), selection: { resourceIds: ['c'] }, updatedBy: 'u' })
    ]);
    expect(results.map((result) => result.revision).sort()).toEqual([2, 3]);
    await expect(authority.read(key('race-bump'))).resolves.toMatchObject({ revision: 3 });
  });
});
