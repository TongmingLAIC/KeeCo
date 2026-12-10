import { migrateTestSchema } from '../helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { SqlIdentityStore, hashPassword } from '@keeco/identity';
import { migrateTestSchema } from '../helpers/bounded-test-database.js';

/**
 * Migration 0263 behavior (AGENTS.md accountId 边界): legacy USER-space
 * owner/controller values rewrite into the authoritative account space,
 * unresolvable rows are left untouched with an auditable NULL backup entry,
 * already-account-space rows are not candidates, re-runs are idempotent and
 * the backup table reverses the rewrite. The migration itself runs during
 * setup (proving it applies cleanly on a fresh schema); this suite re-runs
 * its statements against seeded legacy rows — the statements are written to
 * be idempotent, which is exactly what a second application must rely on.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const pools: Pool[] = [];
afterAll(async () => {
  for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
});

describePg('migration 0263 rewrites user-space interaction owners into account space', () => {
  it('rewrites resolvable rows, preserves unresolvable/account-space rows, is idempotent and reversible', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `acct_rw_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...loaded.database, schema }, () => {});
    pools.push(pool);
    await migrateTestSchema(pool, schema);
    const migrationText = await readFile(
      resolve('migrations/0266_interaction_account_authority.sql'),
      'utf8'
    );

    // Identity world: owner user A (auto account) and member user B whose
    // membership joins A's account — B's user id must resolve to A's account.
    const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const userA = `rw-owner-${randomBytes(4).toString('hex')}`;
    const userB = `rw-member-${randomBytes(4).toString('hex')}`;
    await identities.createUser({
      id: userA,
      tenantId: 'rw-personal',
      email: `${userA}@example.test`,
      displayName: 'Owner',
      roles: [],
      passwordHash: await hashPassword('rw-owner-password-123')
    });
    await identities.createUser({
      id: userB,
      tenantId: 'rw-org',
      email: `${userB}@example.test`,
      displayName: 'Member',
      roles: [],
      passwordHash: await hashPassword('rw-member-password-123')
    });
    const account = (
      await pool.query<{ account_id: string }>(
        `SELECT account_id FROM identity_account_memberships WHERE user_id=$1`,
        [userA]
      )
    ).rows[0]!.account_id;
    await pool.query(`UPDATE identity_account_memberships SET account_id=$1 WHERE user_id=$2`, [
      account,
      userB
    ]);

    // Legacy-shaped rows: resolvable (userA), member-resolvable (userB),
    // unresolvable (random id), and already-account-space (must not be a
    // candidate at all).
    const digest = 'a'.repeat(64);
    const rows = {
      resolvable: newEntityId(),
      member: newEntityId(),
      unresolvable: newEntityId(),
      accountSpace: newEntityId(),
      orphan: randomBytes(16).toString('hex'),
      artifactLegacy: newEntityId(),
      artifactBlocked: newEntityId(),
      artifactWinner: newEntityId()
    };
    const insertResource = async (id: string, owner: string) =>
      pool.query(
        `INSERT INTO interaction_resources
           (id, tenant_id, workspace_id, owner_account_id, node_id, kind, launch_spec, status,
            created_at, updated_at)
         VALUES ($1, 'rw-personal', 'rw-workspace', $2, 'node-1', 'browser', '{}'::jsonb, 'ready',
            now(), now())`,
        [id, owner]
      );
    await insertResource(rows.resolvable, userA);
    await insertResource(rows.member, userB);
    await insertResource(rows.unresolvable, rows.orphan);
    await insertResource(rows.accountSpace, account);
    // A controller lease on the member-owned resource (needs an activation).
    await pool.query(
      `INSERT INTO interaction_activations (id, resource_id, generation, status, created_at)
       VALUES ($1, $2, 1, 'ready', now())`,
      [newEntityId(), rows.member]
    );
    const leaseId = newEntityId();
    await pool.query(
      `INSERT INTO interaction_leases
         (id, resource_id, activation_id, holder_kind, controller_account_id, mode, fence,
          deadline_at, status, created_at)
       SELECT $1, $2, id, 'controller', $3, 'human', 0, now() + interval '1 hour', 'active', now()
       FROM interaction_activations WHERE resource_id=$2`,
      [leaseId, rows.member, userB]
    );
    await pool.query(
      `INSERT INTO interaction_target_annotations
         (id, resource_id, owner_account_id, target_ref, observation_id, revision, created_at)
       VALUES ($1, $2, $3, 'dom:btn', $4, 1, now())`,
      [newEntityId(), rows.resolvable, userA, newEntityId()]
    );
    await pool.query(
      `INSERT INTO interaction_deliveries
         (id, call_id, resource_id, owner_account_id, attachment_id, filename, byte_size, created_at)
       VALUES ($1, 'call-1', $2, $3, 'att-1', 'a.pdf', 10, now())`,
      [newEntityId(), rows.resolvable, userA]
    );
    // Artifacts: one cleanly rewritable (its own digest), one whose target key
    // collides with a pre-existing account-space row in the owner tenant.
    const digestClean = 'b'.repeat(64);
    await pool.query(
      `INSERT INTO artifacts (id, tenant_id, name, media_type, idempotency_key, created_by, status)
       VALUES ($1, 'rw-personal', 'legacy-a', 'image/png', $2, $3, 'available')`,
      [rows.artifactLegacy, `interaction:${userA}:sha256:${digestClean}`, userA]
    );
    await pool.query(
      `INSERT INTO artifacts (id, tenant_id, name, media_type, idempotency_key, created_by, status)
       VALUES ($1, 'rw-personal', 'blocked', 'image/png', $2, $3, 'available')`,
      [rows.artifactBlocked, `interaction:${userB}:sha256:${digest}`, userB]
    );
    await pool.query(
      `INSERT INTO artifacts (id, tenant_id, name, media_type, idempotency_key, created_by, status)
       VALUES ($1, 'rw-personal', 'winner', 'image/png', $2, $3, 'available')`,
      [rows.artifactWinner, `interaction:${account}:sha256:${digest}`, userA]
    );

    // Second application performs the rewrite.
    await pool.query(migrationText);

    const ownerOf = async (id: string) =>
      (
        await pool.query<{ owner_account_id: string }>(
          `SELECT owner_account_id FROM interaction_resources WHERE id=$1`,
          [id]
        )
      ).rows[0]!.owner_account_id;
    expect(await ownerOf(rows.resolvable)).toBe(account);
    expect(await ownerOf(rows.member)).toBe(account);
    // Unresolvable stays untouched; account-space rows were never candidates.
    expect(await ownerOf(rows.unresolvable)).toBe(rows.orphan);
    expect(await ownerOf(rows.accountSpace)).toBe(account);
    expect(
      (
        await pool.query<{ controller_account_id: string }>(
          `SELECT controller_account_id FROM interaction_leases WHERE id=$1`,
          [leaseId]
        )
      ).rows[0]!.controller_account_id
    ).toBe(account);
    for (const table of ['interaction_target_annotations', 'interaction_deliveries']) {
      expect(
        (await pool.query<{ owner_account_id: string }>(`SELECT owner_account_id FROM ${table}`))
          .rows[0]!.owner_account_id
      ).toBe(account);
    }
    expect(
      (
        await pool.query<{ idempotency_key: string; created_by: string; tenant_id: string }>(
          `SELECT idempotency_key, created_by, tenant_id FROM artifacts WHERE id=$1`,
          [rows.artifactLegacy]
        )
      ).rows[0]
    ).toEqual({
      idempotency_key: `interaction:${account}:sha256:${digestClean}`,
      // Attribution is the account's OWNER context, not the acting member.
      created_by: userA,
      tenant_id: 'rw-personal'
    });
    // The colliding legacy row was left untouched (the pre-existing row wins).
    expect(
      (
        await pool.query<{ idempotency_key: string }>(
          `SELECT idempotency_key FROM artifacts WHERE id=$1`,
          [rows.artifactBlocked]
        )
      ).rows[0]!.idempotency_key
    ).toBe(`interaction:${userB}:sha256:${digest}`);

    // Backup table: the rewrite is auditable and reversible.
    const backup = (
      await pool.query<{ row_id: string; old_value: string | null; new_value: string | null }>(
        `SELECT row_id, old_value, new_value FROM interaction_account_rewrite_0263
         WHERE table_name='interaction_resources'`
      )
    ).rows;
    const byRow = new Map(backup.map((row) => [row.row_id, row]));
    expect(byRow.get(rows.resolvable)).toEqual({
      row_id: rows.resolvable,
      old_value: userA,
      new_value: account
    });
    expect(byRow.get(rows.member)).toEqual({
      row_id: rows.member,
      old_value: userB,
      new_value: account
    });
    expect(byRow.get(rows.unresolvable)).toEqual({
      row_id: rows.unresolvable,
      old_value: rows.orphan,
      new_value: null
    });
    expect(byRow.has(rows.accountSpace)).toBe(false);
    const artifactBackup = (
      await pool.query<{ new_value: string | null }>(
        `SELECT new_value FROM interaction_account_rewrite_0263 WHERE table_name='artifacts'`
      )
    ).rows;
    expect(artifactBackup.find((row) => row.new_value === null)).toBeDefined();

    // Reversal restores the original values from the backup table.
    await pool.query(
      `UPDATE interaction_resources r SET owner_account_id = b.old_value
       FROM interaction_account_rewrite_0263 b
       WHERE b.table_name='interaction_resources' AND b.column_name='owner_account_id'
         AND b.new_value IS NOT NULL AND b.row_id = r.id AND b.new_value = r.owner_account_id`
    );
    expect(await ownerOf(rows.resolvable)).toBe(userA);
    expect(await ownerOf(rows.unresolvable)).toBe(rows.orphan);

    // Third application: re-derives the same rewrite (idempotent semantics —
    // ON CONFLICT keeps the original backup rows, the UPDATE redoes the move).
    await pool.query(migrationText);
    expect(await ownerOf(rows.resolvable)).toBe(account);
    expect(await ownerOf(rows.unresolvable)).toBe(rows.orphan);
    expect(await ownerOf(rows.accountSpace)).toBe(account);
  });
});
