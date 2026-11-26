import {
  authAttemptSecretStatements,
  type AuthAttemptSecretCommit
} from './auth-attempt-secret.js';
import { newEntityId } from '@keeco/ids';
import type { CredentialMutationReader } from '@keeco/credentials';
import {
  CONNECTION_LEGACY_MIGRATION_TABLE,
  prepareLegacyMigration,
  type ConnectionMigrationStore,
  type LegacyMigrationReader,
  type LegacyConnectionScope,
  type LegacyConnectionMigrationPlan
} from './legacy-migration.js';
import type { Pool } from 'pg';
import type {
  AuthAttemptStatus,
  AuthStep,
  ConnectionLifecycleStatus,
  ProviderAppInput,
  ProviderAppType,
  ClientType,
  ReturnTo
} from '@keeco/contracts';
import { applyDomainMigrations } from '@keeco/storage/driver';
import type { SqliteDriverPort, SqliteDriverStatement } from '@keeco/storage/driver';
import { authorizationCommitStatements, type AuthorizationCommit } from './auth-commit.js';
import { refreshCommitStatements, type RefreshCommit } from './refresh-commit.js';
import { CONNECTION_LABEL_MIGRATION } from './connection-label.js';

/**
 * 连接核心存储（§5）。SQLite（设备）由本包建表（v1 建表 + v2 个人应用
 * 所有者）；PostgreSQL（Web、worker）经 `migrations/0335_connections_core.sql`
 * 与 `migrations/0336_personal_provider_app_owners.sql` 建在 `keeco` schema。
 * 两端表结构相同；凭据仍在 `credentials`（`connection/<id>`、
 * `connection-attempt/<id>`、`provider-app/<appId>`）。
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

/** 端口：两端（SQLite/PG）实现同一契约。 */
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
    reader?: CredentialMutationReader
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
  // PG jsonb 已折算为数组；SQLite 存的是 JSON 文本。
  if (Array.isArray(value)) return value.map(String);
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

/** 步骤折算两端方言：PG jsonb 已是对象，SQLite 是 JSON 文本。 */
function authStepOf(value: unknown): AuthStep | null {
  if (value && typeof value === 'object') return value as AuthStep;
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

/** 设备端（SQLite）实现：由 @keeco/connections 自己的存储类建表。 */
export class SqliteConnectionCoreStore implements ConnectionCoreStore {
  constructor(private readonly db: SqliteDriverPort) {}

  async migrateLegacyConnection(
    scope: LegacyConnectionScope,
    prepare: (reader: LegacyMigrationReader) => Promise<LegacyConnectionMigrationPlan>
  ): Promise<ConnectionIndexRecord> {
    return this.db.coordinate(
      `credential:${scope.tenantId}:connection/${scope.connectionId}`,
      async () => {
        const prepared = await prepareLegacyMigration(
          { query: (sql, params) => this.db.query(sql, [...params]) },
          scope,
          prepare,
          (name) => name,
          'sqlite'
        );
        return 'existing' in prepared
          ? connectionRow(prepared.existing)
          : this.commitStatements(prepared.statements);
      }
    );
  }

  async commitAttemptSecret(input: AuthAttemptSecretCommit): Promise<void> {
    await this.executeStatements(authAttemptSecretStatements(input, (name) => name, 'sqlite'));
  }

  async commitAuthorization(input: AuthorizationCommit): Promise<ConnectionIndexRecord> {
    return this.commitStatements(authorizationCommitStatements(input, (name) => name, 'sqlite'));
  }

  async commitRefresh(input: RefreshCommit): Promise<ConnectionIndexRecord> {
    return this.commitStatements(refreshCommitStatements(input, (name) => name, 'sqlite'));
  }

  private async commitStatements(
    statements: readonly SqliteDriverStatement[]
  ): Promise<ConnectionIndexRecord> {
    return connectionRow(await this.executeStatements(statements));
  }

  private async executeStatements(
    statements: readonly SqliteDriverStatement[]
  ): Promise<Record<string, unknown>> {
    try {
      const results = await this.db.transaction(statements);
      return results.at(-1)!.rows[0]!;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'sqlite_compare_and_swap_failed'
      )
        throw new ConnectionCoreError(
          'connection_core_conflict',
          'Connection state changed before publication.'
        );
      throw error;
    }
  }

  async migrate(): Promise<void> {
    await this.db.coordinate('connections-core:initialize', async () => {
      // 重启安全：已记录版本之上的步骤才交给驱动（驱动自身拒绝回退、
      // 校验语句校验和）；v1 语句保持逐字节不变。
      await applyDomainMigrations(this.db, 'connections-core', [
        { version: 1, statements: CONNECTIONS_TABLES },
        { version: 2, statements: CONNECTIONS_TABLES_V2 },
        { version: 3, statements: CONNECTIONS_TABLES_V3 },
        { version: 4, statements: CONNECTIONS_TABLES_V4 },
        { version: 5, statements: CONNECTIONS_TABLES_V5 },
        {
          version: 6,
          statements: [
            { sql: 'ALTER TABLE connection_auth_attempts ADD COLUMN method_control TEXT' }
          ]
        },
        {
          version: 7,
          statements: [
            {
              sql: 'ALTER TABLE connection_auth_attempts ADD COLUMN secret_revision INTEGER NOT NULL DEFAULT 0'
            }
          ]
        },
        {
          version: 8,
          statements: [{ sql: CONNECTION_LEGACY_MIGRATION_TABLE }]
        },
        {
          version: 9,
          statements: CONNECTION_LABEL_MIGRATION.map((sql) => ({ sql }))
        },
        {
          version: 10,
          statements: [
            {
              sql: 'CREATE INDEX IF NOT EXISTS connection_auth_attempts_status_created ON connection_auth_attempts (status, created_at, id)'
            }
          ]
        }
      ]);
    });
  }

  /** Called only after the trusted local identity store has completed owner bootstrap. */
  async migrateLocalProviderAppOwners(): Promise<void> {
    await this.db.migrate('connection-provider-app-local-owner', 1, [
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

  async saveApp(
    input: ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
  ): Promise<ProviderAppRecord> {
    const owner = validatedAppWrite(input);
    // 同进程内按表串行（coordinate 是互斥而非事务）；跨进程并发由 v2 的
    // 部分唯一索引兜底——撞唯一键时重读并返回既有权威行。
    return this.db.coordinate('connections-core:apps', () => this.saveAppRow(input, owner));
  }

  private async saveAppRow(
    input: ProviderAppInput & { tenantId: string | null },
    owner: ProviderAppOwner | null
  ): Promise<ProviderAppRecord> {
    const key = appKeyOf(input, owner);
    const where = `${key.columns.map((column) => `${column}=?`).join(' AND ')}${
      key.requireNullTenant ? ' AND tenant_id IS NULL' : ''
    }`;
    // 秘密本体不经存储：机密客户端只落凭据引用，密钥由服务层写入
    // credentials 的 `provider-app/<appId>` 记录。
    const secretRefOf = (appId: string): string | null =>
      input.clientType === 'confidential' ? `provider-app/${appId}` : null;
    const existing = await this.db.query(
      `SELECT * FROM connection_provider_apps WHERE ${where}`,
      key.values
    );
    const current = existing.rows[0];
    const now = new Date().toISOString();
    if (current) {
      const appId = String(current['id']);
      // personal 保留首次登记的 tenant_id/tenant_scope（凭据分区）——owner
      // 才是归属权威，更新不得改挂分区；其余类别的租户由定位键钉死。
      if (input.appType === 'personal') {
        await this.db.query(
          `UPDATE connection_provider_apps SET
             app_type=?, client_type=?, secret_ref=?, redirect_uris=?,
             status='active', updated_at=?
           WHERE id=?`,
          [
            input.appType,
            input.clientType,
            secretRefOf(appId),
            JSON.stringify(input.redirectUris),
            now,
            appId
          ]
        );
      } else {
        await this.db.query(
          `UPDATE connection_provider_apps SET
             app_type=?, client_type=?, tenant_id=?, tenant_scope=?, secret_ref=?, redirect_uris=?,
             status='active', updated_at=?
           WHERE id=?`,
          [
            input.appType,
            input.clientType,
            input.tenantId,
            input.tenantId ?? '',
            secretRefOf(appId),
            JSON.stringify(input.redirectUris),
            now,
            appId
          ]
        );
      }
    } else {
      const appId = newEntityId();
      try {
        await this.db.query(
          `INSERT INTO connection_provider_apps
            (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
             secret_ref, redirect_uris, status, created_at, updated_at, owner_kind, owner_id)
           VALUES (?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`,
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
      } catch (error) {
        // 跨进程并发：另一写入者先落了同一权威行——收敛到它。
        if (!isUniqueAppViolation(error)) throw error;
        const raced = await this.db.query(
          `SELECT * FROM connection_provider_apps WHERE ${where}`,
          key.values
        );
        if (!raced.rows[0]) throw error;
        return appRow(raced.rows[0]);
      }
    }
    const rows = await this.db.query(
      `SELECT * FROM connection_provider_apps WHERE ${where}`,
      key.values
    );
    const row = rows.rows[0];
    if (!row)
      throw new ConnectionCoreError('connection_core_unavailable', 'app row missing after save');
    return appRow(row);
  }

  async listApps(filter?: {
    providerId?: string;
    tenantId?: string | null;
    owner?: ProviderAppOwner;
  }): Promise<readonly ProviderAppRecord[]> {
    const clauses: string[] = [];
    const params: (string | null)[] = [];
    if (filter?.providerId) {
      clauses.push('provider_id=?');
      params.push(filter.providerId);
    }
    if (filter?.tenantId !== undefined) {
      clauses.push('tenant_scope=?');
      params.push(filter.tenantId ?? '');
    }
    if (filter?.owner) {
      // 归属过滤与其他显式条件取交集；无主历史行不匹配任何 owner。
      clauses.push('owner_kind=?', 'owner_id=?');
      params.push(filter.owner.kind, filter.owner.id);
    }
    const rows = await this.db.query(
      `SELECT * FROM connection_provider_apps${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at`,
      params
    );
    return rows.rows.map(appRow);
  }

  async appOf(appId: string): Promise<ProviderAppRecord | null> {
    const rows = await this.db.query('SELECT * FROM connection_provider_apps WHERE id=?', [appId]);
    return rows.rows[0] ? appRow(rows.rows[0]) : null;
  }

  async externalAccountOf(id: string): Promise<ExternalAccountRecord | null> {
    const result = await this.db.query('SELECT * FROM connection_external_accounts WHERE id=?', [
      id
    ]);
    return result.rows[0] ? externalAccountRow(result.rows[0]) : null;
  }

  async upsertExternalAccount(input: {
    providerId: string;
    providerAppId: string;
    subject: string;
    tenantKey: string | null;
    label: string;
  }): Promise<ExternalAccountRecord> {
    const rows = await this.db.query(
      `INSERT INTO connection_external_accounts (id, provider_id, provider_app_id, subject, tenant_key, label, first_seen_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT (provider_app_id, subject) DO UPDATE SET label=excluded.label
       WHERE connection_external_accounts.provider_id=excluded.provider_id
         AND connection_external_accounts.tenant_key IS excluded.tenant_key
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
    const row = rows.rows[0];
    if (!row)
      throw new ConnectionCoreError(
        'connection_core_conflict',
        'external account provider or tenant binding changed'
      );
    return externalAccountRow(row);
  }

  async insertConnection(
    input: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>
  ): Promise<ConnectionIndexRecord> {
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO connections
        (id, tenant_id, user_id, provider_id, provider_app_id, external_account_id, auth_method,
         granted_scopes, enabled_operations, status, credential_revision, expires_at, created_at, updated_at, display_label)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
    return { ...input, createdAt: now, updatedAt: now };
  }

  async updateConnection(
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
  ): Promise<ConnectionIndexRecord> {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.grantedScopes !== undefined) {
      sets.push('granted_scopes=?');
      params.push(JSON.stringify(patch.grantedScopes));
    }
    if (patch.enabledOperations !== undefined) {
      sets.push('enabled_operations=?');
      params.push(JSON.stringify(patch.enabledOperations));
    }
    if (patch.status !== undefined) {
      sets.push('status=?');
      params.push(patch.status);
    }
    if (patch.credentialRevision !== undefined) {
      sets.push('credential_revision=?');
      params.push(patch.credentialRevision);
    }
    if (patch.expiresAt !== undefined) {
      sets.push('expires_at=?');
      params.push(patch.expiresAt);
    }
    if (patch.externalAccountId !== undefined) {
      sets.push('external_account_id=?');
      params.push(patch.externalAccountId);
    }
    if (!sets.length) {
      const existing = await this.connectionOf(connectionId);
      if (!existing)
        throw new ConnectionCoreError('connection_core_not_found', 'connection not found');
      return existing;
    }
    sets.push('updated_at=?');
    params.push(new Date().toISOString());
    params.push(connectionId);
    await this.db.query(`UPDATE connections SET ${sets.join(', ')} WHERE id=?`, params);
    const updated = await this.connectionOf(connectionId);
    if (!updated)
      throw new ConnectionCoreError(
        'connection_core_not_found',
        'connection not found after update'
      );
    return updated;
  }

  async connectionOf(
    connectionId: string,
    reader?: CredentialMutationReader
  ): Promise<ConnectionIndexRecord | null> {
    const rows = await (reader ?? this.db).query('SELECT * FROM connections WHERE id=?', [
      connectionId
    ]);
    return rows.rows[0] ? connectionRow(rows.rows[0]) : null;
  }

  async listConnections(
    tenantId: string,
    userId: string,
    filter?: { providerId?: string }
  ): Promise<readonly ConnectionIndexRecord[]> {
    const clauses = ['tenant_id=?', 'user_id=?'];
    const params: string[] = [tenantId, userId];
    if (filter?.providerId) {
      clauses.push('provider_id=?');
      params.push(filter.providerId);
    }
    const rows = await this.db.query(
      `SELECT * FROM connections WHERE ${clauses.join(' AND ')} ORDER BY created_at`,
      params
    );
    return rows.rows.map(connectionRow);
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
    const result = await this.db.query(
      `UPDATE connections SET refresh_lease_owner=?,refresh_lease_until=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=? AND tenant_id=? AND status='active' AND credential_revision=?
      AND (refresh_lease_until IS NULL OR refresh_lease_until<=strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND (refresh_retry_at IS NULL OR refresh_retry_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')) AND CAST(? AS TEXT)>strftime('%Y-%m-%dT%H:%M:%fZ','now') RETURNING *`,
      [owner, until, connectionId, tenantId, expectedRevision, until]
    );
    return result.rows[0] ? connectionRow(result.rows[0]) : null;
  }

  async refreshInProgress(
    connectionId: string,
    tenantId: string,
    revision: number
  ): Promise<boolean> {
    const result = await this.db.query(
      `SELECT id FROM connections WHERE id=? AND tenant_id=?
      AND credential_revision=? AND status='active' AND refresh_lease_until>strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      [connectionId, tenantId, revision]
    );
    return result.rows.length === 1;
  }

  async failRefresh(
    connectionId: string,
    owner: string,
    expectedRevision: number,
    reauth: boolean
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE connections SET status=?,refresh_lease_owner=NULL,refresh_lease_until=NULL,
      refresh_retry_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 seconds'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=? AND status='active' AND credential_revision=? AND refresh_lease_owner=? AND refresh_lease_until>strftime('%Y-%m-%dT%H:%M:%fZ','now') RETURNING id`,
      [reauth ? 'reauth_required' : 'active', connectionId, expectedRevision, owner]
    );
    return result.rows.length === 1;
  }

  async beginRevocation(connectionId: string): Promise<ConnectionIndexRecord | null> {
    const result = await this.db.query(
      `UPDATE connections SET
      revoke_completed_at=CASE WHEN status='revoke_pending' THEN revoke_completed_at ELSE NULL END,
      revoke_retry_at=CASE WHEN status='revoke_pending' THEN revoke_retry_at ELSE NULL END,
      status=CASE WHEN status='revoked' THEN status ELSE 'revoke_pending' END,
      updated_at=? WHERE id=? RETURNING *`,
      [new Date().toISOString(), connectionId]
    );
    return result.rows[0] ? connectionRow(result.rows[0]) : null;
  }

  async pendingRevocations(now: string): Promise<readonly ConnectionIndexRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM connections WHERE status='revoke_pending'
      AND (revoke_retry_at IS NULL OR revoke_retry_at<=?)
      AND (revoke_lease_until IS NULL OR revoke_lease_until<=?) ORDER BY updated_at, id LIMIT 100`,
      [now, now]
    );
    return result.rows.map(connectionRow);
  }

  async claimRevocation(
    connectionId: string,
    owner: string,
    now: string,
    until: string
  ): Promise<ConnectionRevocationLease | null> {
    if (!owner || Date.parse(until) <= Date.parse(now))
      throw new ConnectionCoreError('connection_core_invalid', 'invalid revocation lease');
    const result = await this.db.query(
      `UPDATE connections SET revoke_lease_owner=?, revoke_lease_until=?, updated_at=?
      WHERE id=? AND status='revoke_pending'
      AND (revoke_retry_at IS NULL OR revoke_retry_at<=?)
      AND (revoke_lease_until IS NULL OR revoke_lease_until<=?) RETURNING *`,
      [owner, until, now, connectionId, now, now]
    );
    const row = result.rows[0];
    return row
      ? { connection: connectionRow(row), providerRevoked: row['revoke_completed_at'] !== null }
      : null;
  }

  async acknowledgeRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE connections SET revoke_completed_at=?
      WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=? AND revoke_lease_until>? RETURNING id`,
      [now, connectionId, owner, now]
    );
    return result.rows.length === 1;
  }

  async finishRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE connections SET status='revoked', revoke_lease_owner=NULL, revoke_lease_until=NULL, revoke_retry_at=NULL, updated_at=?
      WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=? AND revoke_lease_until>? AND revoke_completed_at IS NOT NULL RETURNING id`,
      [now, connectionId, owner, now]
    );
    return result.rows.length === 1;
  }

  async releaseRevocation(connectionId: string, owner: string, retryAt: string): Promise<void> {
    await this.db.query(
      `UPDATE connections SET revoke_lease_owner=NULL, revoke_lease_until=NULL, revoke_retry_at=?
      WHERE id=? AND status='revoke_pending' AND revoke_lease_owner=?`,
      [retryAt, connectionId, owner]
    );
  }

  async insertAttempt(
    input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>
  ): Promise<AuthAttemptRecord> {
    const now = new Date().toISOString();
    const inserted = await this.db.query(
      `INSERT INTO connection_auth_attempts
        (id, tenant_id, user_id, initiator_kind, provider_id, provider_app_id, auth_method, connection_id,
         requested_scopes, state_hash, return_to, status, failure_code, last_step, lease_owner, lease_until, expires_at,
         created_at, updated_at, connection_snapshot, method_control)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${input.methodControl ? " FROM runtime_plugin_controls WHERE scope_key=? AND plugin_key=? AND revision=? AND enabled=1 AND phase='idle'" : ''} RETURNING id`,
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
        input.methodControl ? JSON.stringify(input.methodControl) : null,
        ...(input.methodControl
          ? [input.methodControl.scopeKey, input.methodControl.key, input.methodControl.revision]
          : [])
      ]
    );
    if (!inserted.rows.length)
      throw new ConnectionCoreError(
        'connection_core_conflict',
        'Authentication method control changed'
      );
    return { ...input, createdAt: now, updatedAt: now };
  }

  async updateAttempt(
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
  ): Promise<AuthAttemptRecord> {
    const sets: string[] = [];
    const params: (string | null)[] = [];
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
    if (!sets.length) {
      const existing = await this.attemptOf(attemptId);
      if (!existing)
        throw new ConnectionCoreError('connection_core_not_found', 'attempt not found');
      return existing;
    }
    sets.push('updated_at=?');
    params.push(new Date().toISOString());
    params.push(attemptId);
    const leaseGuard =
      expectedLeaseOwner === undefined
        ? ''
        : ' AND lease_owner IS ?' +
          (expectedLeaseOwner === null
            ? ''
            : " AND lease_until>strftime('%Y-%m-%dT%H:%M:%fZ','now')");
    if (expectedLeaseOwner !== undefined) params.push(expectedLeaseOwner);
    await this.db.query(
      `UPDATE connection_auth_attempts SET ${sets.join(', ')} WHERE id=? AND status='pending'${leaseGuard}`,
      params
    );
    const updated = await this.attemptOf(attemptId);
    if (!updated)
      throw new ConnectionCoreError('connection_core_not_found', 'attempt not found after update');
    return updated;
  }

  async attemptOf(attemptId: string): Promise<AuthAttemptRecord | null> {
    const rows = await this.db.query('SELECT * FROM connection_auth_attempts WHERE id=?', [
      attemptId
    ]);
    return rows.rows[0] ? attemptRow(rows.rows[0]) : null;
  }

  async listPendingAttempts(): Promise<readonly AuthAttemptRecord[]> {
    const result = await this.db.query(
      "SELECT * FROM connection_auth_attempts WHERE status='pending' ORDER BY created_at, id",
      []
    );
    return result.rows.map(attemptRow);
  }

  async listMethodAttemptsToCancel(
    methodId: string,
    controlScope?: Pick<NonNullable<AuthAttemptRecord['methodControl']>, 'scopeKey' | 'key'>
  ): Promise<readonly AuthAttemptRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM connection_auth_attempts WHERE auth_method=? AND status IN ('pending','cancelled') AND ${controlScope ? "method_control ->> 'scopeKey'=? AND method_control ->> 'key'=?" : 'method_control IS NULL'} ORDER BY created_at,id`,
      [methodId, ...(controlScope ? [controlScope.scopeKey, controlScope.key] : [])]
    );
    return result.rows.map(attemptRow);
  }

  async tryAcquireAttemptLease(attemptId: string, owner: string, until: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE connection_auth_attempts SET lease_owner=?, lease_until=?, updated_at=?
       WHERE id=? AND status='pending'
         AND (expires_at IS NULL OR expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         AND ?>strftime('%Y-%m-%dT%H:%M:%fZ','now')
         AND (lease_until IS NULL OR lease_until < strftime('%Y-%m-%dT%H:%M:%fZ','now') OR lease_owner = ?)`,
      [owner, until, new Date().toISOString(), attemptId, until, owner]
    );
    return result.changes > 0;
  }

  async findPendingAttemptByState(stateHash: string): Promise<AuthAttemptRecord | null> {
    const rows = await this.db.query(
      `SELECT * FROM connection_auth_attempts WHERE state_hash=? AND status='pending' ORDER BY created_at DESC`,
      [stateHash]
    );
    return rows.rows[0] ? attemptRow(rows.rows[0]) : null;
  }

  async markExpiredAttempts(now: string): Promise<number> {
    const rows = await this.db.query(
      `UPDATE connection_auth_attempts SET status='expired', updated_at=?
       WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < ?`,
      [now, now]
    );
    return rows.changes;
  }

  async setPreference(record: ConnectionPreferenceRecord): Promise<void> {
    await this.db.query(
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
    const rows = await this.db.query(
      `SELECT * FROM connection_preferences
       WHERE tenant_id=? AND user_id=? AND level=? AND ref_id=? AND connector_id=?`,
      [input.tenantId, input.userId, input.level, input.refId, input.connectorId]
    );
    const row = rows.rows[0];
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

/** Web/worker（PostgreSQL）实现；表由编号迁移建在 keeco schema。 */
export class PgConnectionCoreStore implements ConnectionCoreStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema = 'keeco'
  ) {}

  async migrateLegacyConnection(
    scope: LegacyConnectionScope,
    prepare: (reader: LegacyMigrationReader) => Promise<LegacyConnectionMigrationPlan>
  ): Promise<ConnectionIndexRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const databaseScope = await client.query<{ schema: string }>(
        'SELECT current_schema() AS schema'
      );
      if (databaseScope.rows[0]?.schema !== this.schema)
        throw new Error('legacy_migration_database_scope_mismatch');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':credential:' || $1, 0))",
        [`${scope.tenantId}:connection/${scope.connectionId}`]
      );
      const reader: CredentialMutationReader = {
        query: (sql, params) => {
          let parameter = 0;
          return client.query(
            sql.replace(/\?/g, () => `$${++parameter}`),
            [...params]
          );
        }
      };
      const prepared = await prepareLegacyMigration(
        reader,
        scope,
        prepare,
        (name) => this.table(name),
        'postgres'
      );
      let row: Record<string, unknown>;
      if ('existing' in prepared) row = prepared.existing;
      else {
        let last: Record<string, unknown> | undefined;
        for (const statement of prepared.statements) {
          let parameter = 0;
          const result = await client.query(
            statement.sql.replace(/\?/g, () => `$${++parameter}`),
            [...(statement.params ?? [])]
          );
          if (statement.expectRows !== undefined && result.rows.length !== statement.expectRows)
            throw new ConnectionCoreError(
              'connection_core_conflict',
              'Legacy connection changed before migration.'
            );
          last = result.rows[0];
        }
        row = last!;
      }
      await client.query('COMMIT');
      return connectionRow(row);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async commitAttemptSecret(input: AuthAttemptSecretCommit): Promise<void> {
    await this.executeStatements(
      authAttemptSecretStatements(input, (name) => this.table(name), 'postgres')
    );
  }

  async commitAuthorization(input: AuthorizationCommit): Promise<ConnectionIndexRecord> {
    return this.commitStatements(
      authorizationCommitStatements(input, (name) => this.table(name), 'postgres')
    );
  }

  async commitRefresh(input: RefreshCommit): Promise<ConnectionIndexRecord> {
    return this.commitStatements(
      refreshCommitStatements(input, (name) => this.table(name), 'postgres')
    );
  }

  private async commitStatements(
    statements: readonly SqliteDriverStatement[]
  ): Promise<ConnectionIndexRecord> {
    return connectionRow(await this.executeStatements(statements));
  }

  private async executeStatements(
    statements: readonly SqliteDriverStatement[]
  ): Promise<Record<string, unknown>> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let row: Record<string, unknown> | undefined;
      for (const statement of statements) {
        let parameter = 0;
        const sql =
          statement.sql.replace(/\?/g, () => `$${++parameter}`) +
          (statement.sql.startsWith('SELECT') ? ' FOR SHARE' : '');
        const result = await client.query(sql, [...(statement.params ?? [])]);
        if (statement.expectRows !== undefined && result.rows.length !== statement.expectRows)
          throw new ConnectionCoreError(
            'connection_core_conflict',
            'Connection state changed before publication.'
          );
        row = result.rows[0];
      }
      await client.query('COMMIT');
      return row!;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private table(name: string): string {
    return `${this.schema}.${name}`;
  }

  async saveApp(
    input: ProviderAppInput & { tenantId: string | null; owner?: ProviderAppOwner | null }
  ): Promise<ProviderAppRecord> {
    const owner = validatedAppWrite(input);
    const key = appKeyOf(input, owner);
    // pg 的 query 重载要求数组形参，定位键的值先拷贝成可变数组。
    const keyParams = [...key.values];
    const where = `${key.columns
      .map((column, index) => `${column}=$${index + 1}`)
      .join(' AND ')}${key.requireNullTenant ? ' AND tenant_id IS NULL' : ''}`;
    const now = new Date().toISOString();
    // 与 SQLite 实现同语义：秘密本体不经存储，只落 `provider-app/<appId>` 引用。
    const secretRefOf = (appId: string): string | null =>
      input.clientType === 'confidential' ? `provider-app/${appId}` : null;
    const existing = (
      await this.pool.query(
        `SELECT * FROM ${this.table('connection_provider_apps')} WHERE ${where}`,
        keyParams
      )
    ).rows;
    if (existing[0]) {
      const appId = String(existing[0]['id']);
      // personal 保留首次登记的 tenant_id/tenant_scope（凭据分区）——owner
      // 才是归属权威；其余类别的租户由定位键钉死。
      const rows = (
        await this.pool.query(
          input.appType === 'personal'
            ? `UPDATE ${this.table('connection_provider_apps')} SET
                 app_type=$1, client_type=$2, secret_ref=$3, redirect_uris=$4::jsonb,
                 status='active', updated_at=$5
               WHERE id=$6
               RETURNING *`
            : `UPDATE ${this.table('connection_provider_apps')} SET
                 app_type=$1, client_type=$2, tenant_id=$3, tenant_scope=$4, secret_ref=$5,
                 redirect_uris=$6::jsonb, status='active', updated_at=$7
               WHERE id=$8
               RETURNING *`,
          input.appType === 'personal'
            ? [
                input.appType,
                input.clientType,
                secretRefOf(appId),
                JSON.stringify(input.redirectUris),
                now,
                appId
              ]
            : [
                input.appType,
                input.clientType,
                input.tenantId,
                input.tenantId ?? '',
                secretRefOf(appId),
                JSON.stringify(input.redirectUris),
                now,
                appId
              ]
        )
      ).rows;
      return appRow(rows[0]!);
    }
    const appId = newEntityId();
    try {
      const rows = (
        await this.pool.query(
          `INSERT INTO ${this.table('connection_provider_apps')}
            (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
             secret_ref, redirect_uris, status, created_at, updated_at, owner_kind, owner_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'active',$10,$10,$11,$12)
           RETURNING *`,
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
            owner ? owner.kind : null,
            owner ? owner.id : null
          ]
        )
      ).rows;
      return appRow(rows[0]!);
    } catch (error) {
      // 并发保存同一 app：部分唯一索引拒绝后来者——收敛到既有权威行。
      if (!isUniqueAppViolation(error)) throw error;
      const raced = (
        await this.pool.query(
          `SELECT * FROM ${this.table('connection_provider_apps')} WHERE ${where}`,
          keyParams
        )
      ).rows;
      if (!raced[0]) throw error;
      return appRow(raced[0]);
    }
  }

  async listApps(filter?: {
    providerId?: string;
    tenantId?: string | null;
    owner?: ProviderAppOwner;
  }): Promise<readonly ProviderAppRecord[]> {
    const clauses: string[] = [];
    const params: (string | null)[] = [];
    if (filter?.providerId) {
      params.push(filter.providerId);
      clauses.push(`provider_id=$${params.length}`);
    }
    if (filter?.tenantId !== undefined) {
      params.push(filter.tenantId ?? '');
      clauses.push(`tenant_scope=$${params.length}`);
    }
    if (filter?.owner) {
      // 归属过滤与其他显式条件取交集；无主历史行不匹配任何 owner。
      params.push(filter.owner.kind, filter.owner.id);
      clauses.push(`owner_kind=$${params.length - 1}`, `owner_id=$${params.length}`);
    }
    const rows = (
      await this.pool.query(
        `SELECT * FROM ${this.table('connection_provider_apps')}${
          clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
        } ORDER BY created_at`,
        params
      )
    ).rows;
    return rows.map(appRow);
  }

  async appOf(appId: string): Promise<ProviderAppRecord | null> {
    const rows = (
      await this.pool.query(`SELECT * FROM ${this.table('connection_provider_apps')} WHERE id=$1`, [
        appId
      ])
    ).rows;
    return rows[0] ? appRow(rows[0]) : null;
  }

  async externalAccountOf(id: string): Promise<ExternalAccountRecord | null> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.table('connection_external_accounts')} WHERE id=$1`,
      [id]
    );
    return result.rows[0] ? externalAccountRow(result.rows[0]) : null;
  }

  async upsertExternalAccount(input: {
    providerId: string;
    providerAppId: string;
    subject: string;
    tenantKey: string | null;
    label: string;
  }): Promise<ExternalAccountRecord> {
    const rows = (
      await this.pool.query(
        `INSERT INTO ${this.table('connection_external_accounts')}
          (id, provider_id, provider_app_id, subject, tenant_key, label, first_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (provider_app_id, subject) DO UPDATE SET label=EXCLUDED.label
         WHERE connection_external_accounts.provider_id=EXCLUDED.provider_id
           AND connection_external_accounts.tenant_key IS NOT DISTINCT FROM EXCLUDED.tenant_key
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
      )
    ).rows;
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
    const rows = (
      await this.pool.query(
        `INSERT INTO ${this.table('connections')}
          (id, tenant_id, user_id, provider_id, provider_app_id, external_account_id, auth_method,
           granted_scopes, enabled_operations, status, credential_revision, expires_at, created_at, updated_at, display_label)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$13,$14)
         RETURNING *`,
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
          input.displayLabel ?? null
        ]
      )
    ).rows;
    return connectionRow(rows[0]!);
  }

  async updateConnection(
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
  ): Promise<ConnectionIndexRecord> {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    const push = (value: string | number | null, column: string, raw = false): void => {
      params.push(value);
      sets.push(`${column}=$${params.length}${raw ? '::jsonb' : ''}`);
    };
    if (patch.grantedScopes !== undefined)
      push(JSON.stringify(patch.grantedScopes), 'granted_scopes', true);
    if (patch.enabledOperations !== undefined)
      push(JSON.stringify(patch.enabledOperations), 'enabled_operations', true);
    if (patch.status !== undefined) push(patch.status, 'status');
    if (patch.credentialRevision !== undefined)
      push(patch.credentialRevision, 'credential_revision');
    if (patch.expiresAt !== undefined) push(patch.expiresAt, 'expires_at');
    if (patch.externalAccountId !== undefined) push(patch.externalAccountId, 'external_account_id');
    if (!sets.length) {
      const existing = await this.connectionOf(connectionId);
      if (!existing)
        throw new ConnectionCoreError('connection_core_not_found', 'connection not found');
      return existing;
    }
    push(new Date().toISOString(), 'updated_at');
    params.push(connectionId);
    const rows = (
      await this.pool.query(
        `UPDATE ${this.table('connections')} SET ${sets.join(', ')} WHERE id=$${params.length} RETURNING *`,
        params
      )
    ).rows;
    if (!rows[0])
      throw new ConnectionCoreError(
        'connection_core_not_found',
        'connection not found after update'
      );
    return connectionRow(rows[0]);
  }

  async connectionOf(
    connectionId: string,
    reader?: CredentialMutationReader
  ): Promise<ConnectionIndexRecord | null> {
    const rows = (
      await (reader ?? this.pool).query(`SELECT * FROM ${this.table('connections')} WHERE id=$1`, [
        connectionId
      ])
    ).rows;
    return rows[0] ? connectionRow(rows[0]) : null;
  }

  async listConnections(
    tenantId: string,
    userId: string,
    filter?: { providerId?: string }
  ): Promise<readonly ConnectionIndexRecord[]> {
    const params: string[] = [tenantId, userId];
    let clause = 'tenant_id=$1 AND user_id=$2';
    if (filter?.providerId) {
      params.push(filter.providerId);
      clause += ` AND provider_id=$${params.length}`;
    }
    const rows = (
      await this.pool.query(
        `SELECT * FROM ${this.table('connections')} WHERE ${clause} ORDER BY created_at`,
        params
      )
    ).rows;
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
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET refresh_lease_owner=$1,refresh_lease_until=$2,updated_at=clock_timestamp()
      WHERE id=$3 AND tenant_id=$4 AND status='active' AND credential_revision=$5
      AND (refresh_lease_until IS NULL OR refresh_lease_until<=clock_timestamp())
      AND (refresh_retry_at IS NULL OR refresh_retry_at<=clock_timestamp()) AND CAST($6 AS timestamptz)>clock_timestamp() RETURNING *`,
      [owner, until, connectionId, tenantId, expectedRevision, until]
    );
    return result.rows[0] ? connectionRow(result.rows[0]) : null;
  }

  async refreshInProgress(
    connectionId: string,
    tenantId: string,
    revision: number
  ): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT id FROM ${this.table('connections')} WHERE id=$1 AND tenant_id=$2
      AND credential_revision=$3 AND status='active' AND refresh_lease_until>clock_timestamp()`,
      [connectionId, tenantId, revision]
    );
    return result.rows.length === 1;
  }

  async failRefresh(
    connectionId: string,
    owner: string,
    expectedRevision: number,
    reauth: boolean
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET status=$1,refresh_lease_owner=NULL,refresh_lease_until=NULL,
      refresh_retry_at=clock_timestamp()+interval '30 seconds',updated_at=clock_timestamp()
      WHERE id=$2 AND status='active' AND credential_revision=$3 AND refresh_lease_owner=$4 AND refresh_lease_until>clock_timestamp() RETURNING id`,
      [reauth ? 'reauth_required' : 'active', connectionId, expectedRevision, owner]
    );
    return result.rows.length === 1;
  }

  async beginRevocation(connectionId: string): Promise<ConnectionIndexRecord | null> {
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET
      revoke_completed_at=CASE WHEN status='revoke_pending' THEN revoke_completed_at ELSE NULL END,
      revoke_retry_at=CASE WHEN status='revoke_pending' THEN revoke_retry_at ELSE NULL END,
      status=CASE WHEN status='revoked' THEN status ELSE 'revoke_pending' END,
      updated_at=$1 WHERE id=$2 RETURNING *`,
      [new Date().toISOString(), connectionId]
    );
    return result.rows[0] ? connectionRow(result.rows[0]) : null;
  }

  async pendingRevocations(now: string): Promise<readonly ConnectionIndexRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.table('connections')} WHERE status='revoke_pending'
      AND (revoke_retry_at IS NULL OR revoke_retry_at<=$1)
      AND (revoke_lease_until IS NULL OR revoke_lease_until<=$2) ORDER BY updated_at, id LIMIT 100`,
      [now, now]
    );
    return result.rows.map(connectionRow);
  }

  async claimRevocation(
    connectionId: string,
    owner: string,
    now: string,
    until: string
  ): Promise<ConnectionRevocationLease | null> {
    if (!owner || Date.parse(until) <= Date.parse(now))
      throw new ConnectionCoreError('connection_core_invalid', 'invalid revocation lease');
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET revoke_lease_owner=$1, revoke_lease_until=$2, updated_at=$3
      WHERE id=$4 AND status='revoke_pending'
      AND (revoke_retry_at IS NULL OR revoke_retry_at<=$5)
      AND (revoke_lease_until IS NULL OR revoke_lease_until<=$6) RETURNING *`,
      [owner, until, now, connectionId, now, now]
    );
    const row = result.rows[0];
    return row
      ? { connection: connectionRow(row), providerRevoked: row['revoke_completed_at'] !== null }
      : null;
  }

  async acknowledgeRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET revoke_completed_at=$1
      WHERE id=$2 AND status='revoke_pending' AND revoke_lease_owner=$3 AND revoke_lease_until>$4 RETURNING id`,
      [now, connectionId, owner, now]
    );
    return result.rows.length === 1;
  }

  async finishRevocation(connectionId: string, owner: string, now: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE ${this.table('connections')} SET status='revoked', revoke_lease_owner=NULL, revoke_lease_until=NULL, revoke_retry_at=NULL, updated_at=$1
      WHERE id=$2 AND status='revoke_pending' AND revoke_lease_owner=$3 AND revoke_lease_until>$4 AND revoke_completed_at IS NOT NULL RETURNING id`,
      [now, connectionId, owner, now]
    );
    return result.rows.length === 1;
  }

  async releaseRevocation(connectionId: string, owner: string, retryAt: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table('connections')} SET revoke_lease_owner=NULL, revoke_lease_until=NULL, revoke_retry_at=$1
      WHERE id=$2 AND status='revoke_pending' AND revoke_lease_owner=$3`,
      [retryAt, connectionId, owner]
    );
  }

  async insertAttempt(
    input: Omit<AuthAttemptRecord, 'createdAt' | 'updatedAt'>
  ): Promise<AuthAttemptRecord> {
    const now = new Date().toISOString();
    const rows = (
      await this.pool.query(
        `INSERT INTO ${this.table('connection_auth_attempts')}
          (id, tenant_id, user_id, initiator_kind, provider_id, provider_app_id, auth_method, connection_id,
           requested_scopes, state_hash, return_to, status, failure_code, last_step, lease_owner, lease_until, expires_at,
           created_at, updated_at, connection_snapshot, method_control)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$18,$19::jsonb,$20::jsonb${input.methodControl ? ` FROM (SELECT 1 FROM ${this.table('runtime_plugin_controls')} WHERE scope_key=$21 AND plugin_key=$22 AND revision=$23 AND enabled=1 AND phase='idle' FOR SHARE) control_guard` : ''}
         RETURNING *`,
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
          input.connectionSnapshot ? JSON.stringify(input.connectionSnapshot) : null,
          input.methodControl ? JSON.stringify(input.methodControl) : null,
          ...(input.methodControl
            ? [input.methodControl.scopeKey, input.methodControl.key, input.methodControl.revision]
            : [])
        ]
      )
    ).rows;
    if (!rows.length)
      throw new ConnectionCoreError(
        'connection_core_conflict',
        'Authentication method control changed'
      );
    return attemptRow(rows[0]!);
  }

  async updateAttempt(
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
  ): Promise<AuthAttemptRecord> {
    const sets: string[] = [];
    const params: (string | null)[] = [];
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
        params.push(value);
        sets.push(`${column}=$${params.length}`);
      }
    }
    if (!sets.length) {
      const existing = await this.attemptOf(attemptId);
      if (!existing)
        throw new ConnectionCoreError('connection_core_not_found', 'attempt not found');
      return existing;
    }
    params.push(new Date().toISOString());
    sets.push(`updated_at=$${params.length}`);
    params.push(attemptId);
    const idParameter = params.length;
    const leaseGuard =
      expectedLeaseOwner === undefined
        ? ''
        : ` AND lease_owner IS NOT DISTINCT FROM $${params.length + 1}` +
          (expectedLeaseOwner === null ? '' : ' AND lease_until>clock_timestamp()');
    if (expectedLeaseOwner !== undefined) params.push(expectedLeaseOwner);
    const rows = (
      await this.pool.query(
        `UPDATE ${this.table('connection_auth_attempts')} SET ${sets.join(', ')} WHERE id=$${idParameter} AND status='pending'${leaseGuard} RETURNING *`,
        params
      )
    ).rows;
    if (!rows[0]) {
      const current = await this.attemptOf(attemptId);
      if (current) return current;
      throw new ConnectionCoreError('connection_core_not_found', 'attempt not found after update');
    }
    return attemptRow(rows[0]);
  }

  async attemptOf(attemptId: string): Promise<AuthAttemptRecord | null> {
    const rows = (
      await this.pool.query(`SELECT * FROM ${this.table('connection_auth_attempts')} WHERE id=$1`, [
        attemptId
      ])
    ).rows;
    return rows[0] ? attemptRow(rows[0]) : null;
  }

  async listPendingAttempts(): Promise<readonly AuthAttemptRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.table('connection_auth_attempts')} WHERE status='pending' ORDER BY created_at, id`
    );
    return result.rows.map(attemptRow);
  }

  async listMethodAttemptsToCancel(
    methodId: string,
    controlScope?: Pick<NonNullable<AuthAttemptRecord['methodControl']>, 'scopeKey' | 'key'>
  ): Promise<readonly AuthAttemptRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ${this.table('connection_auth_attempts')} WHERE auth_method=$1 AND status IN ('pending','cancelled') AND ${controlScope ? "method_control ->> 'scopeKey'=$2 AND method_control ->> 'key'=$3" : 'method_control IS NULL'} ORDER BY created_at,id`,
      [methodId, ...(controlScope ? [controlScope.scopeKey, controlScope.key] : [])]
    );
    return result.rows.map(attemptRow);
  }

  async tryAcquireAttemptLease(attemptId: string, owner: string, until: string): Promise<boolean> {
    const now = new Date().toISOString();
    const rows = await this.pool.query(
      `UPDATE ${this.table('connection_auth_attempts')} SET lease_owner=$1, lease_until=$2, updated_at=$3
       WHERE id=$4 AND status='pending'
         AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND $2>clock_timestamp()
         AND (lease_until IS NULL OR lease_until < clock_timestamp() OR lease_owner = $1)
       RETURNING id`,
      [owner, until, now, attemptId]
    );
    return (rows.rowCount ?? 0) > 0;
  }

  async findPendingAttemptByState(stateHash: string): Promise<AuthAttemptRecord | null> {
    const rows = (
      await this.pool.query(
        `SELECT * FROM ${this.table('connection_auth_attempts')}
         WHERE state_hash=$1 AND status='pending' ORDER BY created_at DESC`,
        [stateHash]
      )
    ).rows;
    return rows[0] ? attemptRow(rows[0]) : null;
  }

  async markExpiredAttempts(now: string): Promise<number> {
    const rows = await this.pool.query(
      `UPDATE ${this.table('connection_auth_attempts')} SET status='expired', updated_at=$1
       WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < $2`,
      [now, now]
    );
    return rows.rowCount ?? 0;
  }

  async setPreference(record: ConnectionPreferenceRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.table('connection_preferences')}
        (tenant_id, user_id, level, ref_id, connector_id, connection_id)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id, user_id, level, ref_id, connector_id) DO UPDATE SET
         connection_id=EXCLUDED.connection_id`,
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
    const rows = (
      await this.pool.query(
        `SELECT * FROM ${this.table('connection_preferences')}
         WHERE tenant_id=$1 AND user_id=$2 AND level=$3 AND ref_id=$4 AND connector_id=$5`,
        [input.tenantId, input.userId, input.level, input.refId, input.connectorId]
      )
    ).rows;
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
