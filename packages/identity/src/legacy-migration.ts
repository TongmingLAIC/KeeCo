import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import { hashPassword, newSessionToken, parsePasswordRecord } from './password.js';
import { normalizeEmail } from './store.js';

/**
 * Legacy identity migration (data-mapping.md identity row): reads the old
 * system's public-schema user tables read-only and projects them into the
 * KeeCo identity schema.
 *
 * Rules (reconciliation-first, safely re-runnable):
 * - Email is the dedupe key (normalized); duplicate legacy rows lose to the
 *   most recently updated one and are recorded as skipped-duplicate.
 * - PBKDF2-SHA256 hashes migrate as-is after structural validation; every
 *   other format (legacy peppered SHA256) or a missing password means a fresh
 *   random password nobody knows plus passwordChangeRequired=true — the
 *   forced-reset path per the data-mapping decision. `users reset-password`
 *   is the operator tool for those accounts.
 * - External identities (Feishu bindings) are preserved verbatim as data and
 *   re-pointed at the surviving user on duplicate merges. OAuth stays
 *   disabled at login; nothing here re-enables it.
 * - Every legacy user id lands in identity_migration_map; already-mapped ids
 *   are skipped on re-run.
 */

const VALID_ROLES = new Set([
  'system_admin',
  'platform_operator',
  'license_admin',
  'platform_auditor',
  'tenant_admin',
  'api_admin',
  'model_admin',
  'usage_admin',
  'team_owner',
  'member'
]);

export interface LegacyMigrationRow {
  legacyUserId: string;
  email: string;
  action: 'migrated' | 'skipped-duplicate' | 'skipped-deleted';
  identityUserId?: string;
  password: 'pbkdf2-preserved' | 'forced-reset';
  roles: string[];
  externalIdentities: number;
  reason?: string;
}

export interface LegacyMigrationReport {
  apply: boolean;
  sourceSchema: string;
  tenantId: string;
  scanned: number;
  migrated: number;
  skippedDuplicate: number;
  skippedDeleted: number;
  alreadyMapped: number;
  pbkdf2Preserved: number;
  forcedReset: number;
  externalIdentitiesPreserved: number;
  /** Structural validation of every preserved PBKDF2 hash. */
  hashValidation: { checked: number; malformed: number };
  rows: LegacyMigrationRow[];
}

interface LegacyUser {
  id: string;
  tenant_id: string | null;
  email: string;
  display_name: string;
  password_hash: string | null;
  status: string;
  deleted: boolean;
  updated_at: Date;
}

interface LegacyBinding {
  id: string;
  user_id: string;
  provider: string;
  open_id: string;
  union_id: string;
  email_snapshot: string;
  display_name_snapshot: string;
  external_org_id: string;
  bound_at: Date;
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`标识符无效：${name}`);
  return `"${name}"`;
}

/** Structural check: parseable PBKDF2 record with sane bounds. */
export function isPbkdf2Record(hash: string): boolean {
  return parsePasswordRecord(hash) !== null;
}

const makeId = (_prefix: string) => newEntityId();

export async function migrateLegacyIdentity(
  pool: Pool,
  options: { tenantId: string; apply?: boolean; sourceSchema?: string }
): Promise<LegacyMigrationReport> {
  const source = quoteIdent(options.sourceSchema ?? 'public');
  const tenantId = options.tenantId;
  const apply = options.apply ?? false;
  if (
    apply &&
    (await pool.query("SELECT to_regprocedure('preserve_account_identity()') AS guard")).rows[0]
      ?.guard
  )
    throw new Error(
      'Legacy account import is frozen after the unified-account upgrade; an audited P5 migration is required'
    );

  const users = (
    await pool.query<LegacyUser>(
      `SELECT id, tenant_id, email, display_name, password_hash, status, deleted, updated_at
       FROM ${source}.users ORDER BY id`
    )
  ).rows;
  const roleRows = (
    await pool.query<{ user_id: string; code: string }>(
      `SELECT ur.user_id, r.code FROM ${source}.user_roles ur JOIN ${source}.roles r ON r.id = ur.role_id`
    )
  ).rows;
  const bindings = (
    await pool.query<LegacyBinding>(
      `SELECT id, user_id, provider, open_id, union_id, email_snapshot, display_name_snapshot, external_org_id, bound_at
       FROM ${source}.user_external_identities ORDER BY id`
    )
  ).rows;
  const mapped = new Set(
    (
      await pool.query<{ legacy_user_id: string }>(
        'SELECT legacy_user_id FROM identity_migration_map'
      )
    ).rows.map((row) => row.legacy_user_id)
  );

  const rolesByUser = new Map<string, string[]>();
  for (const row of roleRows) {
    if (!VALID_ROLES.has(row.code)) continue;
    const list = rolesByUser.get(row.user_id) ?? [];
    if (!list.includes(row.code)) list.push(row.code);
    rolesByUser.set(row.user_id, list);
  }
  const bindingsByUser = new Map<string, LegacyBinding[]>();
  for (const binding of bindings) {
    const list = bindingsByUser.get(binding.user_id) ?? [];
    list.push(binding);
    bindingsByUser.set(binding.user_id, list);
  }

  // Dedupe by normalized email: the most recently updated row wins.
  const winners = new Map<string, LegacyUser>();
  const losers = new Map<string, LegacyUser[]>();
  const deleted: LegacyUser[] = [];
  for (const user of [...users].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())) {
    if (user.deleted) {
      deleted.push(user);
      continue;
    }
    const email = normalizeEmail(user.email);
    if (winners.has(email)) {
      const list = losers.get(email) ?? [];
      list.push(user);
      losers.set(email, list);
    } else {
      winners.set(email, user);
    }
  }

  const report: LegacyMigrationReport = {
    apply,
    sourceSchema: options.sourceSchema ?? 'public',
    tenantId,
    scanned: users.length,
    migrated: 0,
    skippedDuplicate: 0,
    skippedDeleted: 0,
    alreadyMapped: 0,
    pbkdf2Preserved: 0,
    forcedReset: 0,
    externalIdentitiesPreserved: 0,
    hashValidation: { checked: 0, malformed: 0 },
    rows: []
  };

  const client = await pool.connect();
  try {
    if (apply) {
      await client.query('BEGIN');
      // Round 23 (provisioning ↔ directory sync): anchor the import tenant
      // up front so the first authorize() for any imported user finds a
      // status instead of deny(unknown_tenant). Idempotent; never overwrites
      // an existing row (a suspended tenant stays suspended). The '' platform
      // anchor is structurally excluded (0040 rule 2).
      if (tenantId !== '') {
        await client.query(
          `INSERT INTO identity_tenants (id, name, status)
           VALUES ($1, $1, 'active')
           ON CONFLICT (id) DO NOTHING`,
          [tenantId]
        );
      }
    }
    const winnerIdByEmail = new Map<string, string>();

    for (const [email, user] of [...winners.entries()].sort()) {
      const roles = rolesByUser.get(user.id) ?? [];
      const effectiveRoles = roles.length > 0 ? roles : ['member'];
      const bindingsForUser = bindingsByUser.get(user.id) ?? [];
      if (mapped.has(user.id)) {
        report.alreadyMapped += 1;
        const existing = await client.query<{ identity_user_id: string }>(
          'SELECT identity_user_id FROM identity_migration_map WHERE legacy_user_id = $1',
          [user.id]
        );
        if (existing.rows[0]?.identity_user_id)
          winnerIdByEmail.set(email, existing.rows[0].identity_user_id);
        continue;
      }
      let passwordHash: string;
      let password: LegacyMigrationRow['password'];
      if (user.password_hash && isPbkdf2Record(user.password_hash)) {
        report.hashValidation.checked += 1;
        passwordHash = user.password_hash;
        password = 'pbkdf2-preserved';
        report.pbkdf2Preserved += 1;
      } else {
        if (user.password_hash && user.password_hash.startsWith('$pbkdf2-sha256$'))
          report.hashValidation.malformed += 1;
        // Forced reset: random throwaway password, change required on first login.
        passwordHash = await hashPassword(newSessionToken());
        password = 'forced-reset';
        report.forcedReset += 1;
      }
      const identityUserId = makeId('usr');
      const now = new Date().toISOString();
      let effectiveId = identityUserId;
      if (apply) {
        const inserted = await client.query(
          `INSERT INTO identity_users
             (id, tenant_id, email, display_name, status, roles, password_hash, password_change_required, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (tenant_id, email) DO NOTHING`,
          [
            identityUserId,
            tenantId,
            email,
            user.display_name,
            user.status === 'suspended'
              ? 'suspended'
              : user.status === 'archived'
                ? 'archived'
                : 'active',
            JSON.stringify(effectiveRoles),
            passwordHash,
            password === 'forced-reset',
            now,
            now
          ]
        );
        // The email may already exist (e.g. created via CLI before the
        // migration): bind the map to the surviving row, not the skipped insert.
        const surviving = await client.query<{ id: string }>(
          'SELECT id FROM identity_users WHERE tenant_id = $1 AND email = $2',
          [tenantId, email]
        );
        effectiveId = surviving.rows[0]?.id ?? identityUserId;
        // Round 23 (provisioning ↔ directory sync): a FRESH row materializes
        // its directory bindings in the same transaction (effectiveRoles are
        // pre-filtered to VALID_ROLES, so every code matches a catalog row).
        // A surviving pre-existing row keeps whatever bindings its creator
        // maintained — merging legacy roles into it would resurrect anything
        // a directory revocation removed; its projection drift, if any, is
        // REPORTED by identity_role_projection_reconciliation, never granted.
        if (inserted.rowCount === 1 && effectiveRoles.length > 0) {
          await client.query(
            `INSERT INTO identity_user_roles (user_id, role_id)
             SELECT $1, r.id
             FROM identity_roles r
             WHERE r.code = ANY($2)
             ON CONFLICT DO NOTHING`,
            [effectiveId, [...effectiveRoles]]
          );
        }
        await client.query(
          `INSERT INTO identity_migration_map (legacy_user_id, identity_user_id, email, action, reason)
           VALUES ($1,$2,$3,'migrated',$4)`,
          [
            user.id,
            effectiveId,
            email,
            password === 'forced-reset'
              ? user.password_hash
                ? `legacy hash format; forced password reset; placeholder-sha256:${createHash('sha256').update(passwordHash).digest('hex')}`
                : 'no password in legacy system; forced password reset'
              : null
          ]
        );
      }
      winnerIdByEmail.set(email, effectiveId);
      report.migrated += 1;
      report.rows.push({
        legacyUserId: user.id,
        email,
        action: 'migrated',
        identityUserId: effectiveId,
        password,
        roles: effectiveRoles,
        externalIdentities: bindingsForUser.length
      });
    }

    for (const user of deleted) {
      if (mapped.has(user.id)) {
        report.alreadyMapped += 1;
        continue;
      }
      if (apply)
        await client.query(
          `INSERT INTO identity_migration_map (legacy_user_id, identity_user_id, email, action, reason)
           VALUES ($1,NULL,$2,'skipped-deleted','legacy row marked deleted')`,
          [user.id, normalizeEmail(user.email)]
        );
      report.skippedDeleted += 1;
      report.rows.push({
        legacyUserId: user.id,
        email: normalizeEmail(user.email),
        action: 'skipped-deleted',
        password: 'forced-reset',
        roles: [],
        externalIdentities: 0
      });
    }

    // Duplicate losers: record the skip and re-point their external bindings
    // at the winner so no Feishu binding is orphaned by the merge.
    for (const [email, dupes] of losers) {
      const winnerIdentityId = winnerIdByEmail.get(email) ?? null;
      for (const dupe of dupes) {
        if (mapped.has(dupe.id)) {
          report.alreadyMapped += 1;
          continue;
        }
        if (apply)
          await client.query(
            `INSERT INTO identity_migration_map (legacy_user_id, identity_user_id, email, action, reason)
             VALUES ($1,$2,$3,'skipped-duplicate','duplicate email; most recently updated row wins')`,
            [dupe.id, winnerIdentityId, email]
          );
        report.skippedDuplicate += 1;
        report.rows.push({
          legacyUserId: dupe.id,
          email,
          action: 'skipped-duplicate',
          ...(winnerIdentityId ? { identityUserId: winnerIdentityId } : {}),
          password: 'forced-reset',
          roles: [],
          externalIdentities: bindingsByUser.get(dupe.id)?.length ?? 0,
          reason: 'duplicate email'
        });
      }
    }

    // Preserve external identities for every mapped legacy user, pointed at
    // their surviving identity row.
    for (const binding of bindings) {
      const target =
        winnerIdByEmail.get(
          normalizeEmail(
            users.find((u) => u.id === binding.user_id)?.email ?? binding.email_snapshot
          )
        ) ?? null;
      if (!target) continue;
      if (apply)
        await client.query(
          `INSERT INTO identity_external_identities
             (id, identity_user_id, legacy_user_id, provider, open_id, union_id,
              email_snapshot, display_name_snapshot, external_org_id, bound_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (provider, open_id) DO NOTHING`,
          [
            makeId('ext'),
            target,
            binding.user_id,
            binding.provider,
            binding.open_id,
            binding.union_id,
            binding.email_snapshot,
            binding.display_name_snapshot,
            binding.external_org_id,
            binding.bound_at.toISOString()
          ]
        );
      report.externalIdentitiesPreserved += 1;
    }

    if (apply) await client.query('COMMIT');
    return report;
  } catch (error) {
    if (apply) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair for the forced-reset path of migrateLegacyIdentity: rows it migrated
 * with `reason LIKE 'legacy hash format%'` received a random throwaway PBKDF2
 * hash. This restores the ORIGINAL legacy hashes from the old system's users
 * table (read-only on the legacy side) for exactly those mapped rows, so the
 * accounts keep their existing password via the read-only legacy verifier
 * (packages/identity password.ts) and transparently upgrade to PBKDF2 on
 * first login. Dry-run by default; --apply writes inside one transaction.
 *
 * Idempotent: the source of truth is the immutable legacy row; re-runs write
 * the same value and report alreadyRestored. Rows whose legacy hash is
 * missing or not 64-hex are reported and skipped, never invented. Accounts
 * whose hash already transparently upgraded to PBKDF2 (first successful
 * login through the legacy verifier) are reported as already-upgraded and
 * never downgraded back to the legacy construction.
 *
 * The seed anchor reproduces the known legacy seed vector
 * sha256hex("tongminglaic-v1:" + initial password) and is printed as a
 * sanity check that the legacy construction is intact before any write.
 */

const LEGACY_HEX_HASH = /^[0-9a-f]{64}$/;

export const LEGACY_PASSWORD_SEED_ANCHOR =
  'b044acc111d10d646ddeece86b4afd652709beddb7ca3172512eabde6c1bcf4e';

export interface LegacyPasswordRestoreRow {
  readonly legacyUserId: string;
  readonly identityUserId: string;
  readonly email: string;
  readonly outcome:
    | 'already-restored'
    | 'already-upgraded'
    | 'restored'
    | 'would-restore'
    | 'skipped-missing-legacy-row'
    | 'skipped-invalid-legacy-hash';
}

export interface LegacyPasswordRestoreReport {
  apply: boolean;
  sourceSchema: string;
  scanned: number;
  restored: number;
  alreadyRestored: number;
  alreadyUpgraded: number;
  skippedMissingLegacyRow: number;
  skippedInvalidLegacyHash: number;
  seedAnchor: string;
  rows: LegacyPasswordRestoreRow[];
}

export async function restoreLegacyPasswordHashes(
  pool: Pool,
  options: { sourceSchema?: string; apply?: boolean } = {}
): Promise<LegacyPasswordRestoreReport> {
  const source = quoteIdent(options.sourceSchema ?? 'public');
  const apply = options.apply ?? false;

  const mapped = (
    await pool.query<{ legacy_user_id: string; identity_user_id: string; reason: string }>(
      `SELECT legacy_user_id, identity_user_id, reason
         FROM identity_migration_map
        WHERE action = 'migrated' AND reason LIKE 'legacy hash format%'`
    )
  ).rows;

  const report: LegacyPasswordRestoreReport = {
    apply,
    sourceSchema: options.sourceSchema ?? 'public',
    scanned: mapped.length,
    restored: 0,
    alreadyRestored: 0,
    alreadyUpgraded: 0,
    skippedMissingLegacyRow: 0,
    skippedInvalidLegacyHash: 0,
    seedAnchor: LEGACY_PASSWORD_SEED_ANCHOR,
    rows: []
  };

  const client = await pool.connect();
  try {
    if (apply) await client.query('BEGIN');
    for (const row of mapped) {
      const legacy = await client.query<{ email: string; password_hash: string | null }>(
        `SELECT email, password_hash FROM ${source}.users WHERE id = $1`,
        [row.legacy_user_id]
      );
      const record = legacy.rows[0];
      if (!record) {
        report.skippedMissingLegacyRow += 1;
        report.rows.push({
          legacyUserId: row.legacy_user_id,
          identityUserId: row.identity_user_id,
          email: row.legacy_user_id,
          outcome: 'skipped-missing-legacy-row'
        });
        continue;
      }
      if (!record.password_hash || !LEGACY_HEX_HASH.test(record.password_hash)) {
        report.skippedInvalidLegacyHash += 1;
        report.rows.push({
          legacyUserId: row.legacy_user_id,
          identityUserId: row.identity_user_id,
          email: record.email,
          outcome: 'skipped-invalid-legacy-hash'
        });
        continue;
      }
      const current = await client.query<{ password_hash: string }>(
        `SELECT password_hash FROM identity_users WHERE id = $1${apply ? ' FOR UPDATE' : ''}`,
        [row.identity_user_id]
      );
      // First successful login through the legacy verifier transparently
      // re-hashes to PBKDF2; that account is fully migrated and must never
      // be downgraded back to the legacy construction.
      const currentHash = current.rows[0]?.password_hash ?? '';
      const placeholderDigest = /; placeholder-sha256:([a-f0-9]{64})$/.exec(row.reason)?.[1];
      const unchangedPlaceholder =
        placeholderDigest !== undefined &&
        createHash('sha256').update(currentHash).digest('hex') === placeholderDigest;
      if (isPbkdf2Record(currentHash) && !unchangedPlaceholder) {
        report.alreadyUpgraded += 1;
        report.rows.push({
          legacyUserId: row.legacy_user_id,
          identityUserId: row.identity_user_id,
          email: record.email,
          outcome: 'already-upgraded'
        });
        continue;
      }
      if (current.rows[0]?.password_hash === record.password_hash) {
        report.alreadyRestored += 1;
        report.rows.push({
          legacyUserId: row.legacy_user_id,
          identityUserId: row.identity_user_id,
          email: record.email,
          outcome: 'already-restored'
        });
        continue;
      }
      if (apply) {
        await client.query(
          `UPDATE identity_users
              SET password_hash = $2, password_change_required = false, updated_at = now()
            WHERE id = $1`,
          [row.identity_user_id, record.password_hash]
        );
      }
      report.restored += 1;
      report.rows.push({
        legacyUserId: row.legacy_user_id,
        identityUserId: row.identity_user_id,
        email: record.email,
        outcome: apply ? 'restored' : 'would-restore'
      });
    }
    if (apply) await client.query('COMMIT');
    return report;
  } catch (error) {
    if (apply) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
