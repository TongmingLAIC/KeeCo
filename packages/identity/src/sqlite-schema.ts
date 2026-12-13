import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  PERMISSION_DEFINITIONS,
  ROLE_DEFINITIONS,
  ROLE_PERMISSION_GRANTS
} from './role-directory.js';

/**
 * Identity domain schema for the local SQLite authority.
 *
 * The statement list is DETERMINISTIC: role/permission catalog seed ids are
 * fixed UUID-v7-shaped constants derived from the catalog index, so the
 * SHA-256 checksum `db.migrate('identity', 1, …)` records never drifts between
 * runs. Runtime ids (accounts, tenants, users, sessions, devices) always come
 * from newEntityId(); the fixed constants below are catalog fixtures only.
 */

export const IDENTITY_SQLITE_SCHEMA_VERSION = 12;

export interface IdentitySqliteStatement {
  sql: string;
  params?: (string | number | null | Uint8Array)[];
  expectRows?: number;
  script?: boolean;
}

/** Deterministic v7-shaped fixture id for catalog row `index` (1-based). */
function fixtureId(block: number, index: number): string {
  const suffix = (0x1000 * block + index).toString(16).padStart(12, '0');
  return `01971017-0000-7000-8000-${suffix}`;
}

export function identitySqliteSchema(): IdentitySqliteStatement[] {
  const statements: IdentitySqliteStatement[] = [
    {
      script: true,
      sql: `
CREATE TABLE identity_accounts (
  id TEXT PRIMARY KEY,
  authentication_mode TEXT NOT NULL DEFAULT 'account',
  owner_user_id TEXT REFERENCES identity_users(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE TABLE identity_account_credentials (
  account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE identity_local_defaults (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  account_id TEXT NOT NULL UNIQUE REFERENCES identity_accounts(id),
  created_at TEXT NOT NULL
);
CREATE TABLE identity_tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'organization',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE TABLE identity_users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  roles TEXT NOT NULL DEFAULT '[]',
  password_hash TEXT NOT NULL DEFAULT 'unusable:account',
  password_change_required INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, email)
);
CREATE TABLE identity_account_memberships (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES identity_users(id),
  account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  status TEXT NOT NULL DEFAULT 'linked',
  created_at TEXT NOT NULL,
  UNIQUE (user_id, account_id)
);
CREATE TABLE identity_login_devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  key_hash TEXT,
  user_agent TEXT,
  first_ip TEXT,
  last_ip TEXT,
  first_login_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  blocked_at TEXT,
  UNIQUE (account_id, key_hash)
);
CREATE TABLE identity_account_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  credential_version INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  remember_me INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT,
  device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  authenticated_by TEXT NOT NULL DEFAULT 'password',
  created_at TEXT NOT NULL
);
CREATE INDEX identity_account_sessions_account ON identity_account_sessions(account_id);
CREATE TABLE identity_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES identity_users(id),
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  token_hash TEXT NOT NULL UNIQUE,
  remember_me INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT,
  device_id TEXT
);
CREATE TABLE identity_roles (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  scope TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE identity_permissions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE identity_role_permissions (
  role_id TEXT NOT NULL REFERENCES identity_roles(id),
  permission_id TEXT NOT NULL REFERENCES identity_permissions(id),
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE identity_user_roles (
  user_id TEXT NOT NULL REFERENCES identity_users(id),
  role_id TEXT NOT NULL REFERENCES identity_roles(id),
  PRIMARY KEY (user_id, role_id)
);
CREATE TABLE identity_tenant_roles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  name TEXT NOT NULL,
  permission_template TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE TABLE identity_tenant_role_assignments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  user_id TEXT NOT NULL REFERENCES identity_users(id),
  role_id TEXT NOT NULL REFERENCES identity_tenant_roles(id),
  scope TEXT NOT NULL DEFAULT 'tenant',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, user_id, role_id)
);
CREATE TABLE identity_audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT,
  actor_kind TEXT,
  actor_subject_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);`
    }
  ];
  // Catalog seeds — deterministic ids keep the migration checksum stable.
  const seededAt = '2026-10-17T00:00:00.000Z';
  ROLE_DEFINITIONS.forEach((role, index) => {
    statements.push({
      sql: 'INSERT INTO identity_roles(id,code,name,scope,deleted,created_at) VALUES (?,?,?,?,0,?)',
      params: [fixtureId(0, index + 1), role.code, role.name, role.scope, seededAt]
    });
  });
  PERMISSION_DEFINITIONS.forEach((permission, index) => {
    statements.push({
      sql: 'INSERT INTO identity_permissions(id,code,name,deleted,created_at) VALUES (?,?,?,0,?)',
      params: [permission.id ?? fixtureId(1, index + 1), permission.code, permission.name, seededAt]
    });
  });
  const roleId = (code: string) =>
    fixtureId(0, ROLE_DEFINITIONS.findIndex((role) => role.code === code) + 1);
  const permissionId = (code: string): string => {
    const index = PERMISSION_DEFINITIONS.findIndex((p) => p.code === code);
    return PERMISSION_DEFINITIONS[index]?.id ?? fixtureId(1, index + 1);
  };
  for (const [role, codes] of Object.entries(ROLE_PERMISSION_GRANTS)) {
    for (const code of codes) {
      statements.push({
        sql: 'INSERT INTO identity_role_permissions(role_id,permission_id) VALUES (?,?)',
        params: [roleId(role), permissionId(code)]
      });
    }
  }
  return statements;
}

/**
 * Identity domain v2 (B batch, EC-03b device trust) — additive tables only;
 * v1 statements never change once applied (same immutability rule as PG).
 *
 * - `identity_device_connections`: short cross-process connection leases for
 *   the thin transport plugin (PG migration 0242 parity, ISO-string clocks).
 * - `identity_device_credential_generations`: the credential authority for
 *   device trust. Exactly one ACTIVE generation (retired_at IS NULL) per keyed
 *   device; rotation retires the previous hash but keeps it, so a retired
 *   credential can never authenticate again and can never be re-registered
 *   (UNIQUE(key_hash) across all generations, all accounts). `expires_at`
 *   carries short-term eligibility / the offline hard deadline; NULL = no
 *   deadline. `identity_login_devices.key_hash` stays in sync as the ACTIVE
 *   generation hash for the existing session/bind queries.
 * - `identity_pairing_invitations`: single-use, attempt-limited, purpose-
 *   scoped device pairing invitations. Only the hash of the random invitation
 *   value is stored — a relay/rendezvous that sees traffic never holds a
 *   usable credential, and consuming one only ever binds a device row to the
 *   INVITING account; it transfers no other right.
 * - `identity_trust_clock`: monotonic floor of committed trust writes and
 *   observed peer expiry checkpoints. Trust decisions compare against
 *   the latest of wall time, the persisted floor, and this handle's observed
 *   floor, so a rolled-back wall clock cannot revive a previously
 *   observed expiry or committed timestamp (H14 — deadlines do not extend;
 *   wholly unobserved offline intervals require re-verification or trusted time).
 */
export function identitySqliteSchemaV2(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_device_connections (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  expires_at TEXT NOT NULL
);
CREATE INDEX identity_device_connections_live ON identity_device_connections(device_id,expires_at);
CREATE TABLE identity_device_credential_generations (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  generation INTEGER NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  issued_at TEXT NOT NULL,
  expires_at TEXT,
  issued_via TEXT NOT NULL,
  retired_at TEXT,
  UNIQUE (device_id, generation)
);
CREATE INDEX identity_device_credential_generations_active
  ON identity_device_credential_generations(device_id) WHERE retired_at IS NULL;
CREATE TABLE identity_pairing_invitations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  issuing_device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  max_attempts INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_device_id TEXT REFERENCES identity_login_devices(id),
  revoked_at TEXT
);
CREATE TABLE identity_trust_clock (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  floor TEXT NOT NULL
);`
    }
  ];
}

/**
 * Identity domain v3 (B batch, EC-03b account merge) — additive tables only.
 *
 * The merge protocol: a plan records TWO account proofs, changes
 * nothing until confirmed, then executes in receipted steps a caller can
 * resume (forward recovery). Executing a merge NEVER combines permissions: the
 * surviving account keeps exactly its own bindings; the replaced account's
 * sessions are revoked and its credential made unusable (清理被替代入口), and
 * its device credential generations are retired so no old eligibility
 * survives into the survivor. Old account ids keep resolving through
 * `identity_account_id_history` — historical references never dangle.
 */
export function identitySqliteSchemaV3(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_account_merge_plans (
  id TEXT PRIMARY KEY,
  source_account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  target_account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  status TEXT NOT NULL,
  note TEXT,
  proposed_at TEXT NOT NULL,
  confirmed_at TEXT,
  cancelled_at TEXT,
  completed_at TEXT,
  CHECK (source_account_id <> target_account_id)
);
CREATE TABLE identity_account_merge_receipts (
  plan_id TEXT NOT NULL REFERENCES identity_account_merge_plans(id),
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (plan_id, step)
);
CREATE TABLE identity_account_id_history (
  old_account_id TEXT NOT NULL PRIMARY KEY,
  new_account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  plan_id TEXT NOT NULL,
  merged_at TEXT NOT NULL
);`
    }
  ];
}

/**
 * Identity domain v4 (cross-device authorization cache, 跨端授权缓存与离线
 * 硬期限) — additive table only.
 *
 * Cached authorization decisions replayed while the authority is unreachable.
 * `expires_at` is a HARD deadline computed from floored effective time (H14:
 * committed writes and evicted expired cache rows do not extend across clock
 * rollback; wholly unobserved offline expiries still require re-verification
 * or trusted time). Every lookup resolves the credential first, so a
 * retired/blocked/expired generation (rotation, revocation, account merge)
 * invalidates the cache implicitly — there is no cache-coherence write to
 * forget. One entry per (device, scope key).
 */
export function identitySqliteSchemaV4(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_device_authorization_cache (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  scope_key TEXT NOT NULL,
  allowed INTEGER NOT NULL,
  reason TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (device_id, scope_key)
);
CREATE INDEX identity_device_authorization_cache_expiry
  ON identity_device_authorization_cache(expires_at);`
    }
  ];
}

export function identitySqliteSchemaV5(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_service_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  -- Deliberately NOT a hard FK: owner liveness is judged by the authority
  -- join, and the port's 'missing' owner status (deleted user, quarantined
  -- legacy import) must stay representable — an orphan owner is a fact to
  -- re-read, never a constraint violation.
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  scopes TEXT NOT NULL DEFAULT '[]',
  endpoint_scope TEXT NOT NULL DEFAULT '[]',
  model_scope TEXT NOT NULL DEFAULT '[]',
  workspace_scope TEXT NOT NULL DEFAULT '[]',
  ip_allowlist TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX identity_service_accounts_tenant
  ON identity_service_accounts(tenant_id, deleted);`
    }
  ];
}

/**
 * v6 (2026-10-18, A04 initiator request): the device endpoint registry —
 * WHERE edge delegation traffic for `device:<id>` is sent. One row per
 * device, learned at pairing consume / lease renewal / operator set; the
 * read side joins device + credential-generation liveness so a blocked or
 * fully expired device routes to null no matter what the row says. `source`
 * is provenance vocabulary, never authority: any learn path writes the same
 * row shape and the same trust clock.
 */
export function identitySqliteSchemaV6(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_device_endpoints (
  device_id TEXT PRIMARY KEY REFERENCES identity_login_devices(id),
  base_url TEXT NOT NULL,
  learned_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('pairing','lease','operator'))
);`
    }
  ];
}

/**
 * v7 (2026-10-18, batch 8 / user-inspection 03b): the OUTBOUND credential
 * registry — per delegation target, the usable credential THIS host holds
 * there as the pairing consumer/initiator. One row per targetScope (the
 * spelling is A04's frozen executionScope vocabulary; this table never
 * parses it). `device_key` is raw CLIENT material by design: this host must
 * present it on every delegation call, and only the owner process ever
 * reads the row (the inbound tables hash because a relay sees those values
 * in transit — the roles reverse here). Writes mirror remote successes:
 * record after a remote consume, rotate after the target's rotate,
 * forget after revocation. Read side judges `expires_at` against floored
 * effective time and keeps the row when it answers unavailable — a
 * later rotation recovers it. PG twin deliberately absent (same ruling as
 * the v6 endpoint registry): the only consumer is the SQLite owner-side
 * initiator; a cloud executor-mode consumer gets built when it exists.
 */
export function identitySqliteSchemaV7(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_outbound_target_credentials (
  target_scope TEXT PRIMARY KEY,
  device_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at TEXT,
  base_url TEXT NOT NULL,
  target_tenant_id TEXT NOT NULL,
  learned_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`
    }
  ];
}

/**
 * v8: outbound credentials move from plaintext at
 * rest to host-keyring sealing. `device_key` keeps the same column but now
 * stores base64(nonce||ciphertext||tag) under the AES-256-GCM envelope
 * `SecretsBox` defines; `key_key_id` records which keyring slot sealed the
 * row (null = legacy plaintext awaiting the audited, idempotent
 * `sealLegacyOutboundCredentials()` migration — never silently read as a
 * key). No row is deleted and the DDL is additive, so a pre-v8 owner
 * database opens unchanged and the migration step is a pure column add.
 */
export function identitySqliteSchemaV8(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
ALTER TABLE identity_outbound_target_credentials ADD COLUMN key_key_id TEXT;`
    }
  ];
}

/**
 * Applies every identity domain migration in order. RESTART-SAFE (A05
 * static finding + A01 ruling 2026-10-18): every identity store's open()
 * funnels through here, and one owner database routinely opens several
 * stores (accounts, then device trust, then merge, …) — the old
 * unconditional migrate(1..N) died on the second call because the owner
 * driver refuses downgrades (sqlite_domain_schema_newer_than_runtime).
 * The orchestration lives in ONE shared implementation,
 * `applyDomainMigrations` from `@keeco/storage/driver` (the dependency-
 * light subpath — this package deliberately keeps the mobile-closed
 * structural view and never pulls the Node worker transport): it reads the
 * recorded version first, skips strictly older steps, re-runs the recorded
 * step so the driver re-verifies its checksum, and applies newer steps
 * normally. The six statement arrays below are the ONLY identity-owned
 * content — DDL verbatim, transaction/checksum semantics all the driver's.
 */
export async function applyIdentitySqliteMigrations(db: {
  query(
    sql: string,
    params?: readonly unknown[]
  ): Promise<{
    rows: Record<string, string | number | null | Uint8Array>[];
  }>;
  migrate(
    domain: string,
    version: number,
    statements: readonly IdentitySqliteStatement[]
  ): Promise<void>;
}): Promise<void> {
  await applyDomainMigrations(db, 'identity', [
    { version: 1, statements: identitySqliteSchema() },
    { version: 2, statements: identitySqliteSchemaV2() },
    { version: 3, statements: identitySqliteSchemaV3() },
    { version: 4, statements: identitySqliteSchemaV4() },
    { version: 5, statements: identitySqliteSchemaV5() },
    { version: 6, statements: identitySqliteSchemaV6() },
    { version: 7, statements: identitySqliteSchemaV7() },
    { version: 8, statements: identitySqliteSchemaV8() },
    { version: 9, statements: identitySqliteSchemaV9() },
    { version: 10, statements: identitySqliteSchemaV10() },
    { version: 11, statements: identitySqliteSchemaV11() },
    { version: 12, statements: identitySqliteSchemaV12() },
    { version: 13, statements: identitySqliteSchemaV13() },
    { version: 14, statements: identitySqliteSchemaV14(), rebuild: true },
    { version: 15, statements: identitySqliteSchemaV15() },
    { version: 16, statements: identitySqliteSchemaV16() }
  ]);
}

/** Additive association: legacy local ownership and every historical reference stay intact. */
export function identitySqliteSchemaV9(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_account_connections (
  id TEXT PRIMARY KEY,
  local_account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  remote_account_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  base_url TEXT NOT NULL,
  target_scope TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('connecting','connected','revocation_pending','revoked')),
  revocation_secret TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(local_account_id,base_url)
);`
    }
  ];
}

/** A request can be durably cancelled even before the remote device ID arrives. */
export function identitySqliteSchemaV10(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
ALTER TABLE identity_account_connections RENAME TO identity_account_connections_v9;
CREATE TABLE identity_account_connections (
  id TEXT PRIMARY KEY,
  local_account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  remote_account_id TEXT NOT NULL,
  device_id TEXT,
  base_url TEXT NOT NULL,
  target_scope TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('connecting','connected','revocation_pending','revoked')),
  revocation_secret TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(local_account_id,base_url)
);
INSERT INTO identity_account_connections SELECT * FROM identity_account_connections_v9;
DROP TABLE identity_account_connections_v9;`
    }
  ];
}

/** Issuer-qualified links are additive. Legacy credential scopes and ciphertext AAD are unchanged. */
export function identitySqliteSchemaV11(): IdentitySqliteStatement[] {
  return [{ sql: 'ALTER TABLE identity_account_connections ADD COLUMN instance_id TEXT' }];
}

/** Local ownership is independent of cloud accounts. Historical identity rows remain intact. */
export function identitySqliteSchemaV12(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE host_owners (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  owner_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  owner_user_id TEXT NOT NULL UNIQUE REFERENCES identity_users(id),
  device_id TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE host_owner_legacy_accounts (
  account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id),
  owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),
  migrated_at TEXT NOT NULL
);
CREATE TABLE host_access_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),
  token_hash TEXT NOT NULL UNIQUE,
  authenticated_by TEXT NOT NULL CHECK(authenticated_by='local-host'),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT
);
CREATE TABLE host_device_keys (
  device_id TEXT PRIMARY KEY REFERENCES host_owners(device_id),
  key_hash TEXT NOT NULL,
  sealed_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE host_owner_migration_receipts (
  domain TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES host_owners(owner_id),
  evidence TEXT NOT NULL,
  completed_at TEXT NOT NULL
);`
    }
  ];
}

/** New outbound records may attest an exact account link; historical records stay unproven. */
export function identitySqliteSchemaV13(): IdentitySqliteStatement[] {
  return ['account_link_id', 'account_id', 'device_id'].map((column) => ({
    sql: `ALTER TABLE identity_outbound_target_credentials ADD COLUMN ${column} TEXT`
  }));
}

/** A UUID v7 for an audit row without one: the millisecond of `created` and random bits. */
function auditEntityId(created: string): string {
  return `(SELECT substr(t,1,8)||'-'||substr(t,9,4)||'-7'||substr(r,1,3)||'-'||
    substr('89ab',1+abs(random()%4),1)||substr(r,4,3)||'-'||substr(r,7,12)
    FROM (SELECT printf('%012x',CAST(ROUND((julianday(${created})-2440587.5)*86400000) AS INTEGER)) AS t,
      lower(hex(randomblob(9))) AS r))`;
}

/** The governance evidence column is cleared by any write of the facts it witnessed. */
function governanceBasisTriggers(table: string, facts: string): string {
  return `
CREATE TRIGGER ${table}_governance_insert AFTER INSERT ON ${table}
WHEN NEW.governance_basis IS NOT NULL BEGIN
  UPDATE ${table} SET governance_basis = NULL WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER ${table}_governance_update AFTER UPDATE OF ${facts} ON ${table}
WHEN NEW.governance_basis IS NOT NULL BEGIN
  UPDATE ${table} SET governance_basis = NULL WHERE rowid = NEW.rowid;
END;`;
}

/**
 * The directory, audit and service-account tables take the Web host's columns.
 * Existing audit rows get UUID v7 ids from their own time and sequence, so
 * (created_at, id) keeps their order; a writer that names no id still gets
 * one. Service-account scope lists keep their values under the new names.
 */
export function identitySqliteSchemaV14(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
CREATE TABLE identity_audit_log_next (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT,
  actor_kind TEXT NOT NULL DEFAULT 'user',
  actor_subject_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO identity_audit_log_next (id, tenant_id, actor_user_id, actor_kind, actor_subject_id,
  action, resource_type, resource_id, payload, ip_address, user_agent, created_at)
SELECT substr(t,1,8)||'-'||substr(t,9,4)||'-7'||substr(s,1,3)||'-8'||substr(s,4,3)||'-'||
    substr(s,7,9)||lower(substr(hex(randomblob(2)),1,3)),
  tenant_id, actor_user_id, COALESCE(actor_kind, 'user'), actor_subject_id,
  action, resource_type, resource_id, payload, ip_address, user_agent, created_at
FROM (SELECT *, printf('%012x',CAST(ROUND(COALESCE((julianday(created_at)-2440587.5)*86400000,0)) AS INTEGER)) AS t,
  printf('%015x', seq) AS s FROM identity_audit_log)
ORDER BY seq;
DROP TABLE identity_audit_log;
ALTER TABLE identity_audit_log_next RENAME TO identity_audit_log;
CREATE INDEX identity_audit_log_tenant_time_idx ON identity_audit_log (tenant_id, created_at);
CREATE TRIGGER identity_audit_log_entity_id AFTER INSERT ON identity_audit_log
WHEN NEW.id IS NULL BEGIN
  UPDATE identity_audit_log SET id = ${auditEntityId('NEW.created_at')} WHERE rowid = NEW.rowid;
END;

ALTER TABLE identity_user_roles ADD COLUMN governance_basis TEXT;
ALTER TABLE identity_tenant_roles ADD COLUMN governance_basis TEXT;
CREATE TABLE identity_tenant_role_assignments_next (
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  user_id TEXT NOT NULL REFERENCES identity_users(id),
  role_id TEXT NOT NULL REFERENCES identity_tenant_roles(id),
  scope TEXT NOT NULL DEFAULT 'tenant',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  governance_basis TEXT,
  PRIMARY KEY (tenant_id, user_id, role_id)
);
INSERT INTO identity_tenant_role_assignments_next (tenant_id, user_id, role_id, scope, status, created_at)
SELECT tenant_id, user_id, role_id, scope, status, created_at FROM identity_tenant_role_assignments;
DROP TABLE identity_tenant_role_assignments;
ALTER TABLE identity_tenant_role_assignments_next RENAME TO identity_tenant_role_assignments;
${governanceBasisTriggers('identity_user_roles', 'user_id, role_id')}
${governanceBasisTriggers('identity_tenant_roles', 'tenant_id, name, permission_template, status')}
${governanceBasisTriggers('identity_tenant_role_assignments', 'tenant_id, user_id, role_id, scope, status')}

CREATE TABLE identity_service_accounts_next (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  scopes TEXT NOT NULL DEFAULT '[]',
  allowed_endpoints TEXT NOT NULL DEFAULT '[]',
  allowed_models TEXT NOT NULL DEFAULT '[]',
  allowed_workspaces TEXT NOT NULL DEFAULT '[]',
  allowed_ips TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO identity_service_accounts_next (id, tenant_id, owner_user_id, name, description, status,
  scopes, allowed_endpoints, allowed_models, allowed_workspaces, allowed_ips, revision, deleted,
  created_at, updated_at)
SELECT id, tenant_id, owner_user_id, name, description, status, scopes, endpoint_scope,
  model_scope, workspace_scope, ip_allowlist, revision, deleted, created_at, updated_at
FROM identity_service_accounts;
DROP TABLE identity_service_accounts;
ALTER TABLE identity_service_accounts_next RENAME TO identity_service_accounts;
CREATE INDEX identity_service_accounts_tenant ON identity_service_accounts (tenant_id, deleted);`
    }
  ];
}

/** Seconds since the epoch with six fraction digits, the text PostgreSQL's EXTRACT(EPOCH) gives. */
const epochText = (instant: string) =>
  `strftime('%s', ${instant}) || '.' || substr(strftime('%f', ${instant}), 4, 3) || '000'`;

/**
 * Membership link times, as the Web host keeps them. Run admission seals
 * `linked_at_epoch` and later compares it exactly, so every write of
 * `linked_at` keeps it in step. The tenant's `sso_required` belongs to the
 * `tenant-administration` domain.
 */
export function identitySqliteSchemaV15(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
ALTER TABLE identity_account_memberships ADD COLUMN linked_at TEXT;
ALTER TABLE identity_account_memberships ADD COLUMN left_at TEXT;
ALTER TABLE identity_account_memberships ADD COLUMN linked_at_epoch TEXT;
UPDATE identity_account_memberships SET linked_at = created_at,
  linked_at_epoch = ${epochText('created_at')},
  left_at = CASE WHEN status = 'linked' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END;
CREATE TRIGGER identity_account_memberships_linked_insert AFTER INSERT ON identity_account_memberships
BEGIN
  UPDATE identity_account_memberships
     SET linked_at = COALESCE(NEW.linked_at, NEW.created_at),
         linked_at_epoch = ${epochText('COALESCE(NEW.linked_at, NEW.created_at)')}
   WHERE id = NEW.id;
END;
CREATE TRIGGER identity_account_memberships_linked_update
AFTER UPDATE OF linked_at, linked_at_epoch ON identity_account_memberships
WHEN NEW.linked_at_epoch IS NOT (${epochText('NEW.linked_at')})
BEGIN
  UPDATE identity_account_memberships SET linked_at_epoch = ${epochText('NEW.linked_at')}
   WHERE id = NEW.id;
END;
CREATE TRIGGER identity_account_memberships_left AFTER UPDATE OF status ON identity_account_memberships
WHEN (NEW.status = 'linked') = (NEW.left_at IS NOT NULL)
BEGIN
  UPDATE identity_account_memberships
     SET left_at = CASE WHEN NEW.status = 'linked' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
   WHERE id = NEW.id;
END;`
    }
  ];
}

/** WebSearch has no tenant policy left to manage. */
export function identitySqliteSchemaV16(): IdentitySqliteStatement[] {
  return [
    {
      script: true,
      sql: `
DELETE FROM identity_role_permissions
 WHERE permission_id IN (SELECT id FROM identity_permissions WHERE code = 'websearch.manage');
DELETE FROM identity_permissions WHERE code = 'websearch.manage';`
    }
  ];
}
