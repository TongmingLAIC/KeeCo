import { commitAttemptSecret, type AuthAttemptSecretCommit } from './auth-attempt-secret.js';
import { newEntityId } from '@keeco/ids';
import { credentialKey, credentialLockKey, type CredentialReader } from '@keeco/credentials';
import {
  CONNECTION_LEGACY_MIGRATION_TABLE,
  migrateLegacyConnection,
  type ConnectionMigrationStore,
  type LegacyConnectionScope,
  type LegacyConnectionMigrationPlan
} from './legacy-migration.js';
import type {
  AuthAttemptStatus,
  AuthStep,
  ConnectionLifecycleStatus,
  ProviderAppInput,
  ProviderAppType,
  ClientType,
  ReturnTo
} from '@keeco/contracts';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDriverPort,
  type SqliteDriverStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { commitAuthorization, type AuthorizationCommit } from './auth-commit.js';
import { CommitRefused, holdMethodControl } from './commit-guards.js';
import { commitRefresh, type RefreshCommit } from './refresh-commit.js';
import { CONNECTION_LABEL_MIGRATION } from './connection-label.js';

/**
 * The connection core store. Secrets stay in `credentials`
 * (`connection/<id>`, `connection-attempt/<id>`, `provider-app/<appId>`).
 */

export class ConnectionCoreError extends Error {
  constructor(
    readonly code:
      | 'connection_core_conflict'
      | 'connection_core_not_found'
      | 'connection_core_invalid'
      | 'connection_core_unavailable',
    message: string
  ) {
    super(message);
    this.name = 'ConnectionCoreError';
  }
}

/**
 * 个人提供方应用的所有者（2026-10-30 个人提供方应用所有权计划 §固定契约 1）：
 * 来自服务端 Principal 的 accountId / local ownerId。存储只认调用方显式
 * 传入的值——绝不把租户/用户 ID 猜成 owner。历史无主 personal 行的 owner
 * 保持 null：不具备可使用的个人归属，也不在这里被认领。
 */
export interface ProviderAppOwner {
  readonly kind: 'account' | 'local-owner';
  readonly id: string;
}

export interface ProviderAppRecord {
  readonly appId: string;
  readonly providerId: string;
  readonly appType: ProviderAppType;
  readonly clientType: ClientType;
  /** 平台应用为 null。 */
  readonly tenantId: string | null;
  /** 个人应用的归属权威；product/enterprise 恒为 null。 */
  readonly owner: ProviderAppOwner | null;
  readonly clientId: string;
  /** 机密客户端密钥的凭据引用；公开客户端为 null。 */
  readonly secretRef: string | null;
  readonly redirectUris: readonly string[];
  readonly status: 'active' | 'retired';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExternalAccountRecord {
  readonly id: string;
  readonly providerId: string;
  readonly providerAppId: string;
  readonly subject: string;
  readonly tenantKey: string | null;
  readonly label: string;
  readonly firstSeenAt: string;
}

export interface ConnectionIndexRecord {
  /** Non-secret connection identity, published with authorization or migration. */
  readonly displayLabel?: string;
  readonly connectionId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly providerId: string;
  readonly providerAppId: string | null;
  readonly externalAccountId: string | null;
  readonly authMethod: string;
  readonly grantedScopes: readonly string[];
  readonly enabledOperations: readonly string[];
  readonly status: ConnectionLifecycleStatus;
  readonly credentialRevision: number;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConnectionRevocationLease {
  readonly connection: ConnectionIndexRecord;
  /** Provider receipt survives a crash before credential cleanup. */
  readonly providerRevoked: boolean;
}

export interface AuthAttemptRecord {
  readonly attemptId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly initiatorKind: string;
  readonly providerId: string;
  readonly providerAppId: string | null;
  readonly authMethod: string;
  readonly connectionId: string | null;
  readonly secretRevision?: number;
  readonly methodControl?: import('./auth-commit.js').AuthMethodControlSnapshot | null;
  readonly connectionSnapshot?: AuthorizationCommit['expected'];
  readonly requestedScopes: readonly string[];
  /** `state` 的散列；原值不落库。 */
  readonly stateHash: string | null;
  readonly returnTo: ReturnTo | null;
  readonly status: AuthAttemptStatus;
  readonly failureCode: string | null;
  /** 当前对话框步骤；页面刷新后仍可恢复。 */
  readonly lastStep: AuthStep | null;
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PreferenceLevel = 'session' | 'project' | 'global';

export interface ConnectionPreferenceRecord {
  readonly tenantId: string;
  readonly userId: string;
  readonly level: PreferenceLevel;
  readonly refId: string;
  readonly connectorId: string;
  readonly connectionId: string;
}

export interface ConnectionCoreStore {
  migrateLegacyConnection?: ConnectionMigrationStore['migrateLegacyConnection'];
  commitAttemptSecret(input: AuthAttemptSecretCommit): Promise<void>;
  commitAuthorization(input: AuthorizationCommit): Promise<ConnectionIndexRecord>;
  commitRefresh(input: RefreshCommit): Promise<ConnectionIndexRecord>;
  claimRefresh(
    connectionId: string,
    tenantId: string,
    expectedRevision: number,
    owner: string,
    until: string
  ): Promise<ConnectionIndexRecord | null>;
  refreshInProgress(connectionId: string, tenantId: string, revision: number): Promise<boolean>;
  failRefresh(
    connectionId: string,
    owner: string,
    expectedRevision: number,
    reauth: boolean
  ): Promise<boolean>;
  /** 提供方应用。personal 新写必须显式提供合法 owner；非 personal 禁止 owner。 */
  saveApp(
    input: ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
  ): Promise<ProviderAppRecord>;
  listApps(filter?: {
    providerId?: string;
    tenantId?: string | null;
    /** 归属过滤与其他显式过滤条件取交集（AND）；不是授权的替代。 */
    owner?: ProviderAppOwner;
  }): Promise<readonly ProviderAppRecord[]>;
  appOf(appId: string): Promise<ProviderAppRecord | null>;
  /** Read the authoritative external identity without reading any credential. */
  externalAccountOf(id: string): Promise<ExternalAccountRecord | null>;
  /** 外部账号。 */
  upsertExternalAccount(input: {
    providerId: string;
    providerAppId: string;
    subject: string;
    tenantKey: string | null;
    label: string;
  }): Promise<ExternalAccountRecord>;
  /** 连接索引行。 */
  insertConnection(
    input: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>
  ): Promise<ConnectionIndexRecord>;
  updateConnection(
    connectionId: string,
    patch: Partial<
      Pick<
        ConnectionIndexRecord,
        | 'grantedScopes'
        | 'enabledOperations'
        | 'status'
        | 'credentialRevision'
        | 'expiresAt'
        | 'externalAccountId'
      >
    >
  ): Promise<ConnectionIndexRecord>;
  connectionOf(
    connectionId: string,
    reader?: CredentialReader
  ): Promise<ConnectionIndexRecord | null>;
  listConnections(
    tenantId: string,
    userId: string,
    filter?: { providerId?: string }
  ): Promise<readonly ConnectionIndexRecord[]>;
  /** Durable revocation intent; repeated DELETE does not reset an acquired lease. */
  beginRevocation(connectionId: string): Promise<ConnectionIndexRecord | null>;
  pendingRevocations(now: string): Promise<readonly ConnectionIndexRecord[]>;
  claimRevocation(
    connectionId: string,
    owner: string,
    now: string,
    until: string
  ): Promise<ConnectionRevocationLease | null>;
  acknowledgeRevocation(connectionId: string, owner: string, now: string): Promise<boolean>;
  finishRevocation(connectionId: string, owner: string, now: string): Promise<boolean>;
  releaseRevocation(connectionId: string, owner: string, retryAt: string): Promise<void>;
  /** 授权尝试。 */
  insertAttempt(
    input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>
  ): Promise<AuthAttemptRecord>;
  updateAttempt(
    attemptId: string,
    patch: Partial<
      Pick<
        AuthAttemptRecord,
        | 'status'
        | 'failureCode'
        | 'leaseOwner'
        | 'leaseUntil'
        | 'connectionId'
        | 'stateHash'
        | 'lastStep'
      >
    >,
    expectedLeaseOwner?: string | null
  ): Promise<AuthAttemptRecord>;
  attemptOf(attemptId: string): Promise<AuthAttemptRecord | null>;
  /** 持久化 pending 扫描：宿主恢复轮询与过期清理，不按用户请求驱动。 */
  listPendingAttempts(): Promise<readonly AuthAttemptRecord[]>;
  listMethodAttemptsToCancel(
    methodId: string,
    controlScope?: Pick<NonNullable<AuthAttemptRecord['methodControl']>, 'scopeKey' | 'key'>
  ): Promise<readonly AuthAttemptRecord[]>;
  /** 统一回调按 state 定位尝试；只匹配 pending。 */
  findPendingAttemptByState(stateHash: string): Promise<AuthAttemptRecord | null>;
  /** 设备码轮询租约：CAS 抢占，抢不到说明别的进程在轮询。 */
  tryAcquireAttemptLease(attemptId: string, owner: string, until: string): Promise<boolean>;
  /** 过期由清理任务标记，不删除。 */
  markExpiredAttempts(now: string): Promise<number>;
  /** 偏好。 */
  setPreference(record: Omit<ConnectionPreferenceRecord, never>): Promise<void>;
  preferenceOf(input: {
    tenantId: string;
    userId: string;
    level: PreferenceLevel;
    refId: string;
    connectorId: string;
  }): Promise<ConnectionPreferenceRecord | null>;
}

// ---- 共享的行折算 ----

function jsonList(value: unknown): readonly string[] {
  if (typeof value === 'string' && value) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function appRow(row: Record<string, unknown>): ProviderAppRecord {
  const ownerKind = row['owner_kind'];
  const ownerId = row['owner_id'];
  return {
    appId: String(row['id'] ?? row['app_id'] ?? row['appId'] ?? ''),
    providerId: String(row['provider_id'] ?? row['providerId'] ?? ''),
    appType: String(row['app_type'] ?? row['appType']) as ProviderAppType,
    clientType: String(row['client_type'] ?? row['clientType']) as ClientType,
    tenantId:
      row['tenant_id'] === null || row['tenant_id'] === undefined ? null : String(row['tenant_id']),
    owner:
      ownerKind === null || ownerKind === undefined || ownerId === null || ownerId === undefined
        ? null
        : { kind: String(ownerKind) as ProviderAppOwner['kind'], id: String(ownerId) },
    clientId: String(row['client_id'] ?? row['clientId'] ?? ''),
    secretRef:
      row['secret_ref'] === null || row['secret_ref'] === undefined
        ? null
        : String(row['secret_ref']),
    redirectUris: jsonList(row['redirect_uris'] ?? row['redirectUris']),
    status: String(row['status']) as 'active' | 'retired',
    createdAt: String(row['created_at'] ?? row['createdAt'] ?? ''),
    updatedAt: String(row['updated_at'] ?? row['updatedAt'] ?? '')
  };
}

function externalAccountRow(row: Record<string, unknown>): ExternalAccountRecord {
  return {
    id: String(row['id'] ?? ''),
    providerId: String(row['provider_id'] ?? ''),
    providerAppId: String(row['provider_app_id'] ?? ''),
    subject: String(row['subject'] ?? ''),
    tenantKey:
      row['tenant_key'] === null || row['tenant_key'] === undefined
        ? null
        : String(row['tenant_key']),
    label: String(row['label'] ?? ''),
    firstSeenAt: String(row['first_seen_at'] ?? '')
  };
}

function connectionRow(row: Record<string, unknown>): ConnectionIndexRecord {
  return {
    ...(typeof row['display_label'] === 'string' && row['display_label']
      ? { displayLabel: row['display_label'] }
      : {}),
    connectionId: String(row['id'] ?? ''),
    tenantId: String(row['tenant_id'] ?? ''),
    userId: String(row['user_id'] ?? ''),
    providerId: String(row['provider_id'] ?? ''),
    providerAppId:
      row['provider_app_id'] === null || row['provider_app_id'] === undefined
        ? null
        : String(row['provider_app_id']),
    externalAccountId:
      row['external_account_id'] === null || row['external_account_id'] === undefined
        ? null
        : String(row['external_account_id']),
    authMethod: String(row['auth_method'] ?? ''),
    grantedScopes: jsonList(row['granted_scopes']),
    enabledOperations: jsonList(row['enabled_operations']),
    status: String(row['status']) as ConnectionLifecycleStatus,
    credentialRevision: Number(row['credential_revision'] ?? 1),
    expiresAt:
      row['expires_at'] === null || row['expires_at'] === undefined
        ? null
        : String(row['expires_at']),
    createdAt: String(row['created_at'] ?? ''),
    updatedAt: String(row['updated_at'] ?? '')
  };
}

function authStepOf(value: unknown): AuthStep | null {
  if (typeof value === 'string' && value) {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? (parsed as AuthStep) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function connectionSnapshotOf(value: unknown): AuthorizationCommit['expected'] {
  try {
    const snapshot = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    if (
      !snapshot ||
      typeof snapshot !== 'object' ||
      !('revision' in snapshot) ||
      !('status' in snapshot) ||
      typeof snapshot.revision !== 'number' ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 1 ||
      !['active', 'reauth_required', 'revoked'].includes(String(snapshot.status))
    )
      return null;
    return {
      revision: snapshot.revision,
      status: snapshot.status as ConnectionIndexRecord['status']
    };
  } catch {
    return null;
  }
}

function attemptRow(row: Record<string, unknown>): AuthAttemptRecord {
  let returnTo: ReturnTo | null = null;
  const raw = row['return_to'];
  if (typeof raw === 'string' && raw) {
    try {
      returnTo = JSON.parse(raw) as ReturnTo;
    } catch {
      returnTo = null;
    }
  } else if (raw && typeof raw === 'object') {
    returnTo = raw as ReturnTo;
  }
  return {
    attemptId: String(row['id'] ?? ''),
    tenantId: String(row['tenant_id'] ?? ''),
    userId: String(row['user_id'] ?? ''),
    initiatorKind: String(row['initiator_kind'] ?? ''),
    providerId: String(row['provider_id'] ?? ''),
    providerAppId:
      row['provider_app_id'] === null || row['provider_app_id'] === undefined
        ? null
        : String(row['provider_app_id']),
    authMethod: String(row['auth_method'] ?? ''),
    connectionId:
      row['connection_id'] === null || row['connection_id'] === undefined
        ? null
        : String(row['connection_id']),
    requestedScopes: jsonList(row['requested_scopes']),
    secretRevision: Number(row['secret_revision'] ?? 0),
    methodControl: row['method_control']
      ? ((typeof row['method_control'] === 'string'
          ? JSON.parse(row['method_control'])
          : row['method_control']) as NonNullable<AuthAttemptRecord['methodControl']>)
      : null,
    connectionSnapshot: connectionSnapshotOf(row['connection_snapshot']),
    stateHash:
      row['state_hash'] === null || row['state_hash'] === undefined
        ? null
        : String(row['state_hash']),
    returnTo,
    status: String(row['status']) as AuthAttemptStatus,
    failureCode:
      row['failure_code'] === null || row['failure_code'] === undefined
        ? null
        : String(row['failure_code']),
    lastStep: authStepOf(row['last_step']),
    leaseOwner:
      row['lease_owner'] === null || row['lease_owner'] === undefined
        ? null
        : String(row['lease_owner']),
    leaseUntil:
      row['lease_until'] === null || row['lease_until'] === undefined
        ? null
        : String(row['lease_until']),
    expiresAt:
      row['expires_at'] === null || row['expires_at'] === undefined
        ? null
        : String(row['expires_at']),
    createdAt: String(row['created_at'] ?? ''),
    updatedAt: String(row['updated_at'] ?? '')
  };
}

// ---- 提供方应用归属（2026-10-30 个人提供方应用所有权计划 §固定契约 1–3）----

/** 与 0335 的实体 id CHECK 相同的 UUID v7 形状。 */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWNER_KINDS: readonly ProviderAppOwner['kind'][] = ['account', 'local-owner'];

/**
 * personal 必须显式携带合法 owner（kind ∈ account|local-owner 且 id 为
 * UUID v7）；非 personal 禁止 owner。历史无主 personal 行不被本函数触及：
 * 它们没有 owner，saveApp 在 personal 分支一律要求 owner，因此旧行只能
 * 保持原样（读得到、写不进、不被认领）。
 */
function validatedAppOwner(
  appType: ProviderAppType,
  owner: ProviderAppOwner | null | undefined
): ProviderAppOwner | null {
  if (appType === 'personal') {
    if (
      !owner ||
      typeof owner.id !== 'string' ||
      !OWNER_KINDS.includes(owner.kind) ||
      !UUID_V7_RE.test(owner.id)
    ) {
      throw new ConnectionCoreError(
        'connection_core_invalid',
        'personal app requires an explicit owner (kind account|local-owner, UUID v7 id)'
      );
    }
    return { kind: owner.kind, id: owner.id };
  }
  if (owner) {
    throw new ConnectionCoreError(
      'connection_core_invalid',
      'owner is only valid for personal apps'
    );
  }
  return null;
}

/**
 * 写入前的整体校验：除 owner 规则外，product 新写必须全局（tenantId 为
 * null，定位键也只认 tenant_id IS NULL 的合法全局行）；enterprise 新写
 * 必须锚定非空租户，避免再造一个全局权威。历史异常 product 行（旧存储
 * 允许带 tenantId）不删除、不合并、不改 ID——它们落在 product 唯一索引
 * 之外被原样保留，也不再被定位键当作当前有效产品。
 */
function validatedAppWrite(
  input: ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
): ProviderAppOwner | null {
  const owner = validatedAppOwner(input.appType, input.owner);
  if (input.appType === 'product' && input.tenantId !== null) {
    throw new ConnectionCoreError(
      'connection_core_invalid',
      'product apps are global: tenantId must be null'
    );
  }
  if (input.appType === 'enterprise' && !input.tenantId) {
    throw new ConnectionCoreError(
      'connection_core_invalid',
      'enterprise apps require a non-empty tenantId'
    );
  }
  return owner;
}

/**
 * 应用类的定位/唯一键（§固定契约 3）：personal 按 owner（跨租户稳定，
 * tenantId 只保留首次登记时的凭据分区）、enterprise 按租户、product 全局
 * （tenant_scope='' 且 tenant_id IS NULL）。三类互不覆盖——同 clientId
 * 可以分别是三个应用。
 */
function appKeyOf(
  input: ProviderAppInput & { tenantId: string | null },
  owner: ProviderAppOwner | null
): {
  columns: readonly string[];
  values: readonly (string | null)[];
  /** product 定位键额外要求 tenant_id IS NULL，排除历史异常行。 */
  requireNullTenant: boolean;
} {
  if (input.appType === 'personal') {
    const personalOwner = owner as ProviderAppOwner;
    return {
      columns: ['provider_id', 'app_type', 'owner_kind', 'owner_id', 'client_id'],
      values: [input.providerId, 'personal', personalOwner.kind, personalOwner.id, input.clientId],
      requireNullTenant: false
    };
  }
  return {
    columns: ['provider_id', 'app_type', 'tenant_scope', 'client_id'],
    values: [
      input.providerId,
      input.appType,
      input.appType === 'enterprise' ? (input.tenantId ?? '') : '',
      input.clientId
    ],
    requireNullTenant: input.appType === 'product'
  };
}

/**
 * 并发保存同一 app 的收敛信号：PG 的 unique_violation（23505）或 SQLite
 * 撞 v2 部分唯一索引后的原生 UNIQUE 详情（驱动折算为 sqlite_query_failed，
 * 原生文本随 message 透出）。命中后重读并返回既有权威行。
 */
function isUniqueAppViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record['code'] === '23505') return true;
  return typeof record['message'] === 'string'
    ? /unique constraint failed/i.test(record['message'])
    : false;
}

const CONNECTIONS_TABLES: readonly SqliteDriverStatement[] = [
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_provider_apps (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      app_type TEXT NOT NULL CHECK (app_type IN ('product','enterprise','personal')),
      client_type TEXT NOT NULL CHECK (client_type IN ('public','confidential')),
      tenant_id TEXT,
      tenant_scope TEXT NOT NULL DEFAULT '',
      client_id TEXT NOT NULL,
      secret_ref TEXT,
      redirect_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connection_provider_apps_ident
      ON connection_provider_apps (provider_id, tenant_scope, client_id)`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_external_accounts (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      tenant_key TEXT,
      label TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      UNIQUE (provider_app_id, subject)
    )`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT,
      external_account_id TEXT,
      auth_method TEXT NOT NULL,
      granted_scopes TEXT NOT NULL DEFAULT '[]',
      enabled_operations TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','reauth_required','revoke_pending','revoked')),
      credential_revision INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connections_one_active
      ON connections (tenant_id, user_id, provider_app_id, external_account_id)
      WHERE status = 'active' AND provider_app_id IS NOT NULL AND external_account_id IS NOT NULL`
  },
  {
    sql: `CREATE INDEX IF NOT EXISTS connections_owner ON connections (tenant_id, user_id)`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_auth_attempts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      initiator_kind TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT,
      auth_method TEXT NOT NULL,
      connection_id TEXT,
      requested_scopes TEXT NOT NULL DEFAULT '[]',
      state_hash TEXT,
      return_to TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','completed','failed','cancelled','expired')),
      failure_code TEXT,
      last_step TEXT,
      lease_owner TEXT,
      lease_until TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_preferences (
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('session','project','global')),
      ref_id TEXT NOT NULL,
      connector_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id, level, ref_id, connector_id)
    )`
  }
];

/**
 * v2（2026-10-30 个人提供方应用所有权）：personal 增加所有者列，v1 的
 * (provider_id, tenant_scope, client_id) 唯一键替换为三类隔离的部分唯一
 * 索引——product 全局（仅 tenant_id IS NULL 的合法行）、enterprise 按租户、
 * personal 按 owner（跨租户稳定）。历史无主 personal 行与历史异常 product
 * 行（旧存储允许 product 带 tenantId，同 provider/clientId 可跨租户多行）
 * 都落在各自唯一索引之外：原样保留、绝不认领、不重写 ID 与引用。存量
 * 不可能违反新索引（每个索引都是 v1 键在合法行子集上的投影），升级无需
 * 回填。
 */
const CONNECTIONS_TABLES_V2: readonly SqliteDriverStatement[] = [
  {
    sql: `ALTER TABLE connection_provider_apps ADD COLUMN owner_kind TEXT
      CHECK (owner_kind IN ('account','local-owner'))`
  },
  { sql: `ALTER TABLE connection_provider_apps ADD COLUMN owner_id TEXT` },
  { sql: `DROP INDEX IF EXISTS connection_provider_apps_ident` },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connection_provider_apps_product_ident
      ON connection_provider_apps (provider_id, client_id)
      WHERE app_type='product' AND tenant_id IS NULL`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connection_provider_apps_enterprise_ident
      ON connection_provider_apps (provider_id, tenant_scope, client_id)
      WHERE app_type='enterprise'`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connection_provider_apps_personal_ident
      ON connection_provider_apps (provider_id, owner_kind, owner_id, client_id)
      WHERE app_type='personal' AND owner_kind IS NOT NULL AND owner_id IS NOT NULL`
  }
];

const CONNECTIONS_TABLES_V3: readonly SqliteDriverStatement[] = [
  { sql: 'ALTER TABLE connections ADD COLUMN revoke_lease_owner TEXT' },
  { sql: 'ALTER TABLE connections ADD COLUMN revoke_lease_until TEXT' },
  { sql: 'ALTER TABLE connections ADD COLUMN revoke_retry_at TEXT' },
  { sql: 'ALTER TABLE connections ADD COLUMN revoke_completed_at TEXT' },
  {
    sql: "CREATE INDEX connections_revoke_pending ON connections (revoke_retry_at) WHERE status='revoke_pending'"
  }
];

const CONNECTIONS_TABLES_V4: readonly SqliteDriverStatement[] = [
  { sql: 'ALTER TABLE connection_auth_attempts ADD COLUMN connection_snapshot TEXT' }
];

const CONNECTIONS_TABLES_V5: readonly SqliteDriverStatement[] = [
  { sql: 'ALTER TABLE connections ADD COLUMN refresh_lease_owner TEXT' },
  { sql: 'ALTER TABLE connections ADD COLUMN refresh_lease_until TEXT' },
  { sql: 'ALTER TABLE connections ADD COLUMN refresh_retry_at TEXT' }
];

const text = { type: 'text' } as const;
const optionalText = { type: 'text', nullable: true } as const;
const timestamp = { type: 'timestamp' } as const;
const optionalTimestamp = { type: 'timestamp', nullable: true } as const;
const json = { type: 'json' } as const;
const optionalJson = { type: 'json', nullable: true } as const;

export const connectionProviderAppsTable = defineTable({
  name: 'connection_provider_apps',
  columns: {
    id: { type: 'text', primaryKey: true },
    provider_id: text,
    app_type: text,
    client_type: text,
    tenant_id: optionalText,
    tenant_scope: text,
    client_id: text,
    secret_ref: optionalText,
    redirect_uris: json,
    status: text,
    created_at: timestamp,
    updated_at: timestamp,
    owner_kind: optionalText,
    owner_id: optionalText
  }
});

export const connectionExternalAccountsTable = defineTable({
  name: 'connection_external_accounts',
  columns: {
    id: { type: 'text', primaryKey: true },
    provider_id: text,
    provider_app_id: text,
    subject: text,
    tenant_key: optionalText,
    label: text,
    first_seen_at: timestamp
  },
  unique: [['provider_app_id', 'subject']]
});

export const connectionsTable = defineTable({
  name: 'connections',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: text,
    user_id: text,
    provider_id: text,
    provider_app_id: optionalText,
    external_account_id: optionalText,
    auth_method: text,
    granted_scopes: json,
    enabled_operations: json,
    status: text,
    credential_revision: { type: 'integer' },
    expires_at: optionalTimestamp,
    created_at: timestamp,
    updated_at: timestamp,
    revoke_lease_owner: optionalText,
    revoke_lease_until: optionalTimestamp,
    revoke_retry_at: optionalTimestamp,
    revoke_completed_at: optionalTimestamp,
    refresh_lease_owner: optionalText,
    refresh_lease_until: optionalTimestamp,
    refresh_retry_at: optionalTimestamp,
    display_label: optionalText
  },
  indexes: [{ name: 'connections_owner', columns: ['tenant_id', 'user_id'] }]
});

export const connectionAuthAttemptsTable = defineTable({
  name: 'connection_auth_attempts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: text,
    user_id: text,
    initiator_kind: text,
    provider_id: text,
    provider_app_id: optionalText,
    auth_method: text,
    connection_id: optionalText,
    requested_scopes: json,
    state_hash: optionalText,
    return_to: optionalJson,
    status: text,
    failure_code: optionalText,
    last_step: optionalJson,
    lease_owner: optionalText,
    lease_until: optionalTimestamp,
    expires_at: optionalTimestamp,
    created_at: timestamp,
    updated_at: timestamp,
    connection_snapshot: optionalJson,
    method_control: optionalJson,
    secret_revision: { type: 'integer' }
  }
});

export const connectionPreferencesTable = defineTable({
  name: 'connection_preferences',
  columns: {
    tenant_id: text,
    user_id: text,
    level: text,
    ref_id: text,
    connector_id: text,
    connection_id: text
  }
});

export const connectionLegacyMigrationsTable = defineTable({
  name: 'connection_legacy_migrations',
  columns: {
    connection_id: { type: 'text', primaryKey: true },
    migration_id: text,
    tenant_id: text,
    user_id: text,
    provider_id: text,
    owner_kind: text,
    owner_id: text,
    source_format: text,
    source_sealed_payload: text,
    source_updated_at: text,
    source_created_at: text,
    source_status: text,
    source_credential_revision: { type: 'integer' },
    account_label: text,
    mapped_operations: text,
    created_at: text
  }
});

/** The device host creates the tables; applied statements stay byte-identical. */
export async function openSqliteConnectionCoreStore(
  db: SqliteDriverPort
): Promise<SqlConnectionCoreStore> {
  await db.coordinate('connections-core:initialize', () =>
    applyDomainMigrations(db, 'connections-core', [
      { version: 1, statements: CONNECTIONS_TABLES },
      { version: 2, statements: CONNECTIONS_TABLES_V2 },
      { version: 3, statements: CONNECTIONS_TABLES_V3 },
      { version: 4, statements: CONNECTIONS_TABLES_V4 },
      { version: 5, statements: CONNECTIONS_TABLES_V5 },
      {
        version: 6,
        statements: [{ sql: 'ALTER TABLE connection_auth_attempts ADD COLUMN method_control TEXT' }]
      },
      {
        version: 7,
        statements: [
          {
            sql: 'ALTER TABLE connection_auth_attempts ADD COLUMN secret_revision INTEGER NOT NULL DEFAULT 0'
          }
        ]
      },
      { version: 8, statements: [{ sql: CONNECTION_LEGACY_MIGRATION_TABLE }] },
      { version: 9, statements: CONNECTION_LABEL_MIGRATION.map((sql) => ({ sql })) },
      {
        version: 10,
        statements: [
          {
            sql: 'CREATE INDEX IF NOT EXISTS connection_auth_attempts_status_created ON connection_auth_attempts (status, created_at, id)'
          }
        ]
      }
    ])
  );
  return new SqlConnectionCoreStore(sqliteEngine(db));
}

/** Called only after the trusted local identity store has completed owner bootstrap. */
export async function migrateSqliteProviderAppOwners(
  db: Pick<SqliteDriverPort, 'migrate'>
): Promise<void> {
  await db.migrate('connection-provider-app-local-owner', 1, [
    { sql: 'SELECT owner_id FROM host_owners WHERE singleton=1', expectRows: 1 },
    {
      // The personal unique index rejects collisions and rolls back the whole migration.
      // Sealed credential references and their original tenant partition remain valid.
      sql: `UPDATE connection_provider_apps
          SET owner_kind='local-owner',owner_id=(SELECT owner_id FROM host_owners WHERE singleton=1)
          WHERE app_type='personal' AND (
            (owner_kind='account' AND owner_id IN (SELECT account_id FROM host_owner_legacy_accounts))
            OR (owner_kind='local-owner' AND owner_id IN (
              SELECT owner_user_id FROM host_owners WHERE singleton=1
              UNION SELECT a.owner_user_id FROM identity_accounts a
                JOIN host_owner_legacy_accounts m ON m.account_id=a.id
            ))
          )`
    }
  ]);
}

type ConnectionPatch = Parameters<ConnectionCoreStore['updateConnection']>[1];
type AttemptPatch = Parameters<ConnectionCoreStore['updateAttempt']>[1];

const ATTEMPT_COLUMNS = `(id, tenant_id, user_id, initiator_kind, provider_id, provider_app_id, auth_method,
  connection_id, requested_scopes, state_hash, return_to, status, failure_code, last_step, lease_owner,
  lease_until, expires_at, created_at, updated_at, connection_snapshot, method_control)`;

const conflict = () =>
  new ConnectionCoreError(
    'connection_core_conflict',
    'Connection state changed before publication.'
  );

/** The connection core store of every host; the host supplies the engine. */
export class SqlConnectionCoreStore implements ConnectionCoreStore {
  constructor(private readonly engine: StorageEngine) {}

  /** A commit refused by one of its guards changed nothing. */
  private async commit<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.engine.transact(work);
    } catch (error) {
      throw error instanceof CommitRefused ? conflict() : error;
    }
  }

  async migrateLegacyConnection(
    scope: LegacyConnectionScope,
    prepare: (reader: CredentialReader) => Promise<LegacyConnectionMigrationPlan>
  ): Promise<ConnectionIndexRecord> {
    return this.engine.coordinate(
      credentialLockKey(scope.tenantId, credentialKey('connection', scope.connectionId)),
      async () => {
        try {
          return connectionRow(await migrateLegacyConnection(this.engine, scope, prepare));
        } catch (error) {
          throw error instanceof CommitRefused ? conflict() : error;
        }
      }
    );
  }

  async commitAttemptSecret(input: AuthAttemptSecretCommit): Promise<void> {
    await this.commit((tx) => commitAttemptSecret(tx, input));
  }

  async commitAuthorization(input: AuthorizationCommit): Promise<ConnectionIndexRecord> {
    return connectionRow(await this.commit((tx) => commitAuthorization(tx, input)));
  }

  async commitRefresh(input: RefreshCommit): Promise<ConnectionIndexRecord> {
    return connectionRow(await this.commit((tx) => commitRefresh(tx, input)));
  }

  async saveApp(
    input: ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
  ): Promise<ProviderAppRecord> {
    const owner = validatedAppWrite(input);
    const key = appKeyOf(input, owner);
    const where = `${key.columns.map((column) => `${column}=?`).join(' AND ')}${
      key.requireNullTenant ? ' AND tenant_id IS NULL' : ''
    }`;
    const find = async () =>
      (await this.engine.query(`SELECT * FROM connection_provider_apps WHERE ${where}`, key.values))
        .rows[0];
    // The secret itself is never stored here: a confidential client keeps only
    // the reference to its sealed `provider-app/<appId>` credential record.
    const secretRefOf = (appId: string): string | null =>
      input.clientType === 'confidential' ? `provider-app/${appId}` : null;
    const now = new Date().toISOString();
    const current = await find();
    if (current) {
      const appId = String(current['id']);
      // A personal app keeps the tenant it was first registered under: that is
      // its credential partition, and the owner is its authority.
      const partition = input.appType === 'personal' ? [] : [input.tenantId, input.tenantId ?? ''];
      const updated = await this.engine.query(
        `UPDATE connection_provider_apps SET app_type=?, client_type=?,${
          input.appType === 'personal' ? '' : ' tenant_id=?, tenant_scope=?,'
        } secret_ref=?, redirect_uris=?, status='active', updated_at=?
          WHERE id=? RETURNING *`,
        [
          input.appType,
          input.clientType,
          ...partition,
          secretRefOf(appId),
          JSON.stringify(input.redirectUris),
          now,
          appId
        ]
      );
      if (!updated.rows[0])
        throw new ConnectionCoreError('connection_core_unavailable', 'app row missing after save');
      return appRow(updated.rows[0]);
    }
    const appId = newEntityId();
    try {
      const inserted = await this.engine.query(
        `INSERT INTO connection_provider_apps
          (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
           secret_ref, redirect_uris, status, created_at, updated_at, owner_kind, owner_id)
         VALUES (?,?,?,?,?,?,?,?,?,'active',?,?,?,?) RETURNING *`,
        [
          appId,
          input.providerId,
          input.appType,
          input.clientType,
          input.tenantId,
          input.tenantId ?? '',
          input.clientId,
          secretRefOf(appId),
          JSON.stringify(input.redirectUris),
          now,
          now,
          owner ? owner.kind : null,
          owner ? owner.id : null
        ]
      );
      return appRow(inserted.rows[0]!);
    } catch (error) {
      // Another writer registered the same app first: its row is the authority.
      if (!isUniqueAppViolation(error)) throw error;
      const raced = await find();
      if (!raced) throw error;
      return appRow(raced);
    }
  }

  async listApps(filter?: {
    providerId?: string;
    tenantId?: string | null;
    owner?: ProviderAppOwner;
  }): Promise<readonly ProviderAppRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.providerId) {
      clauses.push('provider_id=?');
      params.push(filter.providerId);
    }
    if (filter?.tenantId !== undefined) {
      clauses.push('tenant_scope=?');
      params.push(filter.tenantId ?? '');
    }
    if (filter?.owner) {
      // A historical app without an owner matches no owner.
      clauses.push('owner_kind=?', 'owner_id=?');
      params.push(filter.owner.kind, filter.owner.id);
    }
    const { rows } = await this.engine.query(
      `SELECT * FROM connection_provider_apps${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at`,
      params
    );
    return rows.map(appRow);
  }

  async appOf(appId: string): Promise<ProviderAppRecord | null> {
    const { rows } = await this.engine.query('SELECT * FROM connection_provider_apps WHERE id=?', [
      appId
    ]);
    return rows[0] ? appRow(rows[0]) : null;
  }

  async externalAccountOf(id: string): Promise<ExternalAccountRecord | null> {
    const { rows } = await this.engine.query(
      'SELECT * FROM connection_external_accounts WHERE id=?',
      [id]
    );
    return rows[0] ? externalAccountRow(rows[0]) : null;
  }

  async upsertExternalAccount(input: {
    providerId: string;
    providerAppId: string;
    subject: string;
    tenantKey: string | null;
    label: string;
  }): Promise<ExternalAccountRecord> {
    const { rows } = await this.engine.query(
      `INSERT INTO connection_external_accounts
        (id, provider_id, provider_app_id, subject, tenant_key, label, first_seen_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT (provider_app_id, subject) DO UPDATE SET label=excluded.label
       WHERE connection_external_accounts.provider_id=excluded.provider_id
         AND (connection_external_accounts.tenant_key=excluded.tenant_key
           OR (connection_external_accounts.tenant_key IS NULL AND excluded.tenant_key IS NULL))
       RETURNING *`,
      [
        newEntityId(),
        input.providerId,
        input.providerAppId,
        input.subject,
        input.tenantKey,
        input.label,
        new Date().toISOString()
      ]
    );
    if (!rows[0])
      throw new ConnectionCoreError(
        'connection_core_conflict',
        'external account provider or tenant binding changed'
      );
    return externalAccountRow(rows[0]);
  }

  async insertConnection(
    input: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>
  ): Promise<ConnectionIndexRecord> {
    const now = new Date().toISOString();
    const { rows } = await this.engine.query(
      `INSERT INTO connections
        (id, tenant_id, user_id, provider_id, provider_app_id, external_account_id, auth_method,
         granted_scopes, enabled_operations, status, credential_revision, expires_at, created_at,
         updated_at, display_label)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      [
        input.connectionId,
        input.tenantId,
        input.userId,
        input.providerId,
        input.providerAppId,
        input.externalAccountId,
        input.authMethod,
        JSON.stringify(input.grantedScopes),
        JSON.stringify(input.enabledOperations),
        input.status,
        input.credentialRevision,
        input.expiresAt,
        now,
        now,
        input.displayLabel ?? null
      ]
    );
    return connectionRow(rows[0]!);
  }

  async updateConnection(
    connectionId: string,
    patch: ConnectionPatch
  ): Promise<ConnectionIndexRecord> {
    const sets: string[] = [];
    const params: EngineValue[] = [];
    const set = (column: string, value: EngineValue | undefined): void => {
      if (value === undefined) return;
      sets.push(`${column}=?`);
      params.push(value);
    };
    set('granted_scopes', patch.grantedScopes && JSON.stringify(patch.grantedScopes));
    set('enabled_operations', patch.enabledOperations && JSON.stringify(patch.enabledOperations));
    set('status', patch.status);
    set('credential_revision', patch.credentialRevision);
    set('expires_at', patch.expiresAt);
    set('external_account_id', patch.externalAccountId);
    if (!sets.length) {
      const existing = await this.connectionOf(connectionId);
      if (!existing)
        throw new ConnectionCoreError('connection_core_not_found', 'connection not found');
      return existing;
    }
    set('updated_at', new Date().toISOString());
    const { rows } = await this.engine.query(
      `UPDATE connections SET ${sets.join(', ')} WHERE id=? RETURNING *`,
      [...params, connectionId]
    );
    if (!rows[0])
      throw new ConnectionCoreError(
        'connection_core_not_found',
        'connection not found after update'
      );
    return connectionRow(rows[0]);
  }

  async connectionOf(
    connectionId: string,
    reader?: CredentialReader
  ): Promise<ConnectionIndexRecord | null> {
    const { rows } = await (reader ?? this.engine).query('SELECT * FROM connections WHERE id=?', [
      connectionId
    ]);
    return rows[0] ? connectionRow(rows[0]) : null;
  }

  async listConnections(
    tenantId: string,
    userId: string,
    filter?: { providerId?: string }
  ): Promise<readonly ConnectionIndexRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM connections WHERE tenant_id=? AND user_id=?
        AND (CAST(? AS TEXT) IS NULL OR provider_id=?) ORDER BY created_at`,
      [tenantId, userId, filter?.providerId || null, filter?.providerId || null]
    );
    return rows.map(connectionRow);
  }

  async claimRefresh(
    connectionId: string,
    tenantId: string,
    expectedRevision: number,
    owner: string,
    until: string
  ): Promise<ConnectionIndexRecord | null> {
    if (
      !owner ||
      !Number.isFinite(Date.parse(until)) ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1
    )
      throw new ConnectionCoreError('connection_core_invalid', 'invalid refresh lease');
    const now = new Date().toISOString();
    if (!(Date.parse(until) > Date.parse(now))) return null;
    const { rows } = await this.engine.query(
      `UPDATE connections SET refresh_lease_owner=?, refresh_lease_until=?, updated_at=?
        WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
        AND (refresh_lease_until IS NULL OR refresh_lease_until<=?)
        AND (refresh_retry_at IS NULL OR refresh_retry_at<=?) RETURNING *`,
      [owner, until, now, connectionId, tenantId, expectedRevision, now, now]
    );
    return rows[0] ? connectionRow(rows[0]) : null;
  }

  async refreshInProgress(
    connectionId: string,
    tenantId: string,
    revision: number
  ): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT id FROM connections WHERE id=? AND tenant_id=?
        AND credential_revision=? AND status='active' AND refresh_lease_until>?`,
      [connectionId, tenantId, revision, new Date().toISOString()]
    );
    return rows.length === 1;
  }

  async failRefresh(
    connectionId: string,
    owner: string,
    expectedRevision: number,
    reauth: boolean
  ): Promise<boolean> {
    const now = Date.now();
    const { rows } = await this.engine.query(
      `UPDATE connections SET status=?, refresh_lease_owner=NULL, refresh_lease_until=NULL,
        refresh_retry_at=?, updated_at=?
        WHERE id=? AND status='active' AND credential_revision=? AND refresh_lease_owner=?
        AND refresh_lease_until>? RETURNING id`,
      [
        reauth ? 'reauth_required' : 'active',
        new Date(now + 30_000).toISOString(),
        new Date(now).toISOString(),
        connectionId,
        expectedRevision,
        owner,
        new Date(now).toISOString()
      ]
    );
    return rows.length === 1;
  }

  async beginRevocation(connectionId: string): Promise<ConnectionIndexRecord | null> {
    const { rows } = await this.engine.query(
      `UPDATE connections SET
        revoke_completed_at=CASE WHEN status='revoke_pending' THEN revoke_completed_at ELSE NULL END,
        revoke_retry_at=CASE WHEN status='revoke_pending' THEN revoke_retry_at ELSE NULL END,
        status=CASE WHEN status='revoked' THEN status ELSE 'revoke_pending' END,
        updated_at=? WHERE id=? RETURNING *`,
      [new Date().toISOString(), connectionId]
    );
    return rows[0] ? connectionRow(rows[0]) : null;
  }

  async pendingRevocations(now: string): Promise<readonly ConnectionIndexRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM connections WHERE status='revoke_pending'
        AND (revoke_retry_at IS NULL OR revoke_retry_at<=?)
        AND (revoke_lease_until IS NULL OR revoke_lease_until<=?) ORDER BY updated_at, id LIMIT 100`,
      [now, now]
    );
    return rows.map(connectionRow);
  }

  async claimRevocation(
    connectionId: string,
    owner: string,
    now: string,
    until: string
  ): Promise<ConnectionRevocationLease | null> {
    if (!owner || !(Date.parse(until) > Date.parse(now)))
      throw new ConnectionCoreError('connection_core_invalid', 'invalid revocation lease');
    const { rows } = await this.engine.query(
      `UPDATE connections SET revoke_lease_owner=?, revoke_lease_until=?, updated_at=?
        WHERE id=? AND status='revoke_pending'
        AND (revoke_retry_at IS NULL OR revoke_retry_at<=?)
        AND (revoke_lease_until IS NULL OR revoke_lease_until<=?) RETURNING *`,
      [owner, until, now, connectionId, now, now]
    );
    const row = rows[0];
    return row
      ? { connection: connectionRow(row), providerRevoked: row['revoke_completed_at'] !== null }
      : null;
  }

  async acknowledgeRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `UPDATE connections SET revoke_completed_at=?
        WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=? AND revoke_lease_until>?
        RETURNING id`,
      [now, connectionId, owner, now]
    );
    return rows.length === 1;
  }

  async finishRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const { rows } = await this.engine.query(
      `UPDATE connections SET status='revoked', revoke_lease_owner=NULL, revoke_lease_until=NULL,
        revoke_retry_at=NULL, updated_at=?
        WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=? AND revoke_lease_until>?
        AND revoke_completed_at IS NOT NULL RETURNING id`,
      [now, connectionId, owner, now]
    );
    return rows.length === 1;
  }

  async releaseRevocation(connectionId: string, owner: string, retryAt: string): Promise<void> {
    await this.engine.query(
      `UPDATE connections SET revoke_lease_owner=NULL, revoke_lease_until=NULL, revoke_retry_at=?
        WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=?`,
      [retryAt, connectionId, owner]
    );
  }

  async insertAttempt(
    input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>
  ): Promise<AuthAttemptRecord> {
    const now = new Date().toISOString();
    const control = input.methodControl;
    const insert = async (target: CredentialReader) =>
      (
        await target.query(
          `INSERT INTO connection_auth_attempts ${ATTEMPT_COLUMNS}
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
          [
            input.attemptId,
            input.tenantId,
            input.userId,
            input.initiatorKind,
            input.providerId,
            input.providerAppId,
            input.authMethod,
            input.connectionId,
            JSON.stringify(input.requestedScopes),
            input.stateHash,
            input.returnTo === null ? null : JSON.stringify(input.returnTo),
            input.status,
            input.failureCode,
            input.lastStep === null ? null : JSON.stringify(input.lastStep),
            input.leaseOwner,
            input.leaseUntil,
            input.expiresAt,
            now,
            now,
            input.connectionSnapshot ? JSON.stringify(input.connectionSnapshot) : null,
            control ? JSON.stringify(control) : null
          ]
        )
      ).rows[0]!;
    if (!control) return attemptRow(await insert(this.engine));
    try {
      return attemptRow(
        await this.engine.transact(async (tx) => {
          await holdMethodControl(tx, control);
          return insert(tx);
        })
      );
    } catch (error) {
      if (error instanceof CommitRefused)
        throw new ConnectionCoreError(
          'connection_core_conflict',
          'Authentication method control changed'
        );
      throw error;
    }
  }

  async updateAttempt(
    attemptId: string,
    patch: AttemptPatch,
    expectedLeaseOwner?: string | null
  ): Promise<AuthAttemptRecord> {
    const sets: string[] = [];
    const params: EngineValue[] = [];
    for (const [column, value] of [
      ['status', patch.status],
      ['failure_code', patch.failureCode],
      ['lease_owner', patch.leaseOwner],
      ['lease_until', patch.leaseUntil],
      ['connection_id', patch.connectionId],
      ['state_hash', patch.stateHash],
      [
        'last_step',
        patch.lastStep === undefined
          ? undefined
          : patch.lastStep === null
            ? null
            : JSON.stringify(patch.lastStep)
      ]
    ] as const) {
      if (value !== undefined) {
        sets.push(`${column}=?`);
        params.push(value);
      }
    }
    if (sets.length) {
      const now = new Date().toISOString();
      sets.push('updated_at=?');
      params.push(now, attemptId);
      let lease = '';
      if (expectedLeaseOwner === null) lease = ' AND lease_owner IS NULL';
      else if (expectedLeaseOwner !== undefined) {
        lease = ' AND lease_owner=? AND lease_until>?';
        params.push(expectedLeaseOwner, now);
      }
      const { rows } = await this.engine.query(
        `UPDATE connection_auth_attempts SET ${sets.join(', ')}
          WHERE id=? AND status='pending'${lease} RETURNING *`,
        params
      );
      if (rows[0]) return attemptRow(rows[0]);
    }
    const current = await this.attemptOf(attemptId);
    if (!current) throw new ConnectionCoreError('connection_core_not_found', 'attempt not found');
    return current;
  }

  async attemptOf(attemptId: string): Promise<AuthAttemptRecord | null> {
    const { rows } = await this.engine.query('SELECT * FROM connection_auth_attempts WHERE id=?', [
      attemptId
    ]);
    return rows[0] ? attemptRow(rows[0]) : null;
  }

  async listPendingAttempts(): Promise<readonly AuthAttemptRecord[]> {
    const { rows } = await this.engine.query(
      "SELECT * FROM connection_auth_attempts WHERE status='pending' ORDER BY created_at, id"
    );
    return rows.map(attemptRow);
  }

  async listMethodAttemptsToCancel(
    methodId: string,
    controlScope?: Pick<NonNullable<AuthAttemptRecord['methodControl']>, 'scopeKey' | 'key'>
  ): Promise<readonly AuthAttemptRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM connection_auth_attempts
        WHERE auth_method=? AND status IN ('pending','cancelled') ORDER BY created_at, id`,
      [methodId]
    );
    // An attempt belongs to exactly the control scope sealed into it, or to none.
    return rows
      .map(attemptRow)
      .filter((attempt) =>
        controlScope
          ? attempt.methodControl?.scopeKey === controlScope.scopeKey &&
            attempt.methodControl.key === controlScope.key
          : !attempt.methodControl
      );
  }

  async tryAcquireAttemptLease(attemptId: string, owner: string, until: string): Promise<boolean> {
    const now = new Date().toISOString();
    if (!(Date.parse(until) > Date.parse(now))) return false;
    const { rows } = await this.engine.query(
      `UPDATE connection_auth_attempts SET lease_owner=?, lease_until=?, updated_at=?
        WHERE id=? AND status='pending' AND (expires_at IS NULL OR expires_at>?)
        AND (lease_until IS NULL OR lease_until<? OR lease_owner=?) RETURNING id`,
      [owner, until, now, attemptId, now, now, owner]
    );
    return rows.length === 1;
  }

  async findPendingAttemptByState(stateHash: string): Promise<AuthAttemptRecord | null> {
    const { rows } = await this.engine.query(
      `SELECT * FROM connection_auth_attempts WHERE state_hash=? AND status='pending'
        ORDER BY created_at DESC`,
      [stateHash]
    );
    return rows[0] ? attemptRow(rows[0]) : null;
  }

  async markExpiredAttempts(now: string): Promise<number> {
    const { rows } = await this.engine.query(
      `UPDATE connection_auth_attempts SET status='expired', updated_at=?
        WHERE status='pending' AND expires_at IS NOT NULL AND expires_at<? RETURNING id`,
      [now, now]
    );
    return rows.length;
  }

  async setPreference(record: ConnectionPreferenceRecord): Promise<void> {
    await this.engine.query(
      `INSERT INTO connection_preferences (tenant_id, user_id, level, ref_id, connector_id, connection_id)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT (tenant_id, user_id, level, ref_id, connector_id) DO UPDATE SET
         connection_id=excluded.connection_id`,
      [
        record.tenantId,
        record.userId,
        record.level,
        record.refId,
        record.connectorId,
        record.connectionId
      ]
    );
  }

  async preferenceOf(input: {
    tenantId: string;
    userId: string;
    level: PreferenceLevel;
    refId: string;
    connectorId: string;
  }): Promise<ConnectionPreferenceRecord | null> {
    const { rows } = await this.engine.query(
      `SELECT * FROM connection_preferences
        WHERE tenant_id=? AND user_id=? AND level=? AND ref_id=? AND connector_id=?`,
      [input.tenantId, input.userId, input.level, input.refId, input.connectorId]
    );
    const row = rows[0];
    if (!row) return null;
    return {
      tenantId: String(row['tenant_id']),
      userId: String(row['user_id']),
      level: String(row['level']) as PreferenceLevel,
      refId: String(row['ref_id']),
      connectorId: String(row['connector_id']),
      connectionId: String(row['connection_id'])
    };
  }
}

/** 从旧 `connection/<id>` 密封记录一次性迁移出索引行（§5 迁移）。 */
export interface LegacyConnectionMirror {
  listLegacyConnections(tenantId: string): Promise<
    readonly {
      readonly connectionId: string;
      readonly connectorId: string;
      readonly ownerAccountId: string;
      readonly accountLabel: string;
      readonly grantedOperations: readonly string[];
    }[]
  >;
}
