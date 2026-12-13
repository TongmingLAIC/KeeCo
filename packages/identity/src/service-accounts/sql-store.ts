import {
  StorageEngineError,
  type EngineValue,
  type StorageTransaction,
  type StorageEngine
} from '@keeco/storage/driver';
import { directoryStorage, type DirectoryTx } from '../role-directory.js';
import type {
  ServiceAccountAuthority,
  ServiceAccountPrincipal,
  ServiceAccountReadQuery,
  ServiceAccountStore
} from './port.js';
import type {
  ServiceAccountGrant,
  ServiceAccountRecord,
  ServiceAccountWriteInput
} from './types.js';
import { ServiceAccountError, newServiceAccountId } from './types.js';

type Row = Record<string, EngineValue>;

const ACCOUNT_COLUMNS = `id, tenant_id, owner_user_id, name, description, status, scopes,
  allowed_endpoints, allowed_models, allowed_workspaces, allowed_ips, revision, created_at, updated_at`;

function list(value: EngineValue | undefined): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function toRecord(row: Row): ServiceAccountRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    ownerUserId: String(row['owner_user_id'] ?? ''),
    name: String(row['name']),
    description: String(row['description'] ?? ''),
    status: row['status'] === 'disabled' ? 'disabled' : 'active',
    scopes: list(row['scopes']),
    endpointScope: list(row['allowed_endpoints']),
    modelScope: list(row['allowed_models']),
    workspaceScope: list(row['allowed_workspaces']),
    ipAllowlist: list(row['allowed_ips']),
    revision: Number(row['revision'] ?? 1),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at'])
  };
}

function fields(input: ServiceAccountWriteInput): EngineValue[] {
  return [
    input.name,
    input.description ?? '',
    input.status === 'disabled' ? 'disabled' : 'active',
    JSON.stringify([...(input.scopes ?? [])]),
    JSON.stringify([...(input.endpointScope ?? [])]),
    JSON.stringify([...(input.modelScope ?? [])]),
    JSON.stringify([...(input.workspaceScope ?? [])]),
    JSON.stringify([...(input.ipAllowlist ?? [])])
  ];
}

/** The owner stays an active user of the account's tenant until the write commits. */
async function holdOwner(storage: StorageTransaction, input: ServiceAccountWriteInput) {
  try {
    await storage.guard([
      {
        sql: "SELECT id FROM identity_users WHERE tenant_id = ? AND id = ? AND status = 'active'",
        params: [input.tenantId, input.ownerUserId ?? ''],
        expectRows: 1
      }
    ]);
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw new ServiceAccountError(
        'invalid',
        'invalid_owner',
        'service account owner must be an active user in the same tenant'
      );
    throw error;
  }
}

const OWNER_STATUSES = new Set(['active', 'suspended', 'archived']);

/**
 * Service-account persistence. A row is written only while its owner is an
 * active user of the account's tenant, held so until the write commits, so an
 * unknown, suspended or cross-tenant owner writes nothing.
 * Every read is keyed on tenant AND id, so a colliding id in another tenant
 * reads as unknown.
 */
export class SqlServiceAccountStore implements ServiceAccountStore {
  private readonly now: () => Date;

  constructor(
    private readonly engine: StorageEngine,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private reader(tx: DirectoryTx | undefined) {
    return tx === undefined ? this.engine : directoryStorage(tx, 'SqlServiceAccountStore');
  }

  async create(input: ServiceAccountWriteInput, tx: DirectoryTx): Promise<ServiceAccountRecord> {
    const storage = directoryStorage(tx, 'SqlServiceAccountStore');
    await holdOwner(storage, input);
    const now = this.now().toISOString();
    const row = (
      await storage.query(
        `INSERT INTO identity_service_accounts
           (id, tenant_id, owner_user_id, name, description, status, scopes,
            allowed_endpoints, allowed_models, allowed_workspaces, allowed_ips, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING ${ACCOUNT_COLUMNS}`,
        [newServiceAccountId(), input.tenantId, input.ownerUserId ?? '', ...fields(input), now, now]
      )
    ).rows[0]!;
    return toRecord(row);
  }

  async update(
    id: string,
    input: ServiceAccountWriteInput,
    tx: DirectoryTx
  ): Promise<ServiceAccountRecord> {
    const storage = directoryStorage(tx, 'SqlServiceAccountStore');
    await holdOwner(storage, input);
    const owner = input.ownerUserId ?? '';
    const row = (
      await storage.query(
        `UPDATE identity_service_accounts
         SET owner_user_id = ?, name = ?, description = ?, status = ?, scopes = ?,
             allowed_endpoints = ?, allowed_models = ?, allowed_workspaces = ?, allowed_ips = ?,
             revision = revision + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND NOT deleted
         RETURNING ${ACCOUNT_COLUMNS}`,
        [owner, ...fields(input), this.now().toISOString(), input.tenantId, id]
      )
    ).rows[0];
    if (!row)
      throw new ServiceAccountError(
        'not_found',
        'service_account_not_found',
        'service account not found'
      );
    return toRecord(row);
  }

  async list(tenantId: string): Promise<ServiceAccountRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${ACCOUNT_COLUMNS} FROM identity_service_accounts
       WHERE tenant_id = ? AND NOT deleted ORDER BY created_at DESC, id DESC`,
      [tenantId]
    );
    return rows.map(toRecord);
  }

  async get(tenantId: string, id: string, tx?: DirectoryTx): Promise<ServiceAccountRecord | null> {
    const row = (
      await this.reader(tx).query(
        `SELECT ${ACCOUNT_COLUMNS} FROM identity_service_accounts
         WHERE tenant_id = ? AND id = ? AND NOT deleted`,
        [tenantId, id]
      )
    ).rows[0];
    return row ? toRecord(row) : null;
  }

  /** Active accounts only: a disabled account has no grant from the moment it is disabled. */
  async authorize(
    tenantId: string,
    id: string,
    tx?: DirectoryTx
  ): Promise<ServiceAccountGrant | null> {
    const row = (
      await this.reader(tx).query(
        `SELECT owner_user_id, scopes, allowed_endpoints, allowed_models, allowed_workspaces, allowed_ips
         FROM identity_service_accounts
         WHERE tenant_id = ? AND id = ? AND status = 'active' AND NOT deleted`,
        [tenantId, id]
      )
    ).rows[0];
    if (!row) return null;
    return {
      ownerUserId: String(row['owner_user_id'] ?? ''),
      scopes: list(row['scopes']),
      endpointScope: list(row['allowed_endpoints']),
      modelScope: list(row['allowed_models']),
      workspaceScope: list(row['allowed_workspaces']),
      ipAllowlist: list(row['allowed_ips'])
    };
  }

  async readPrincipal(query: ServiceAccountReadQuery): Promise<ServiceAccountPrincipal | null> {
    const row = (
      await this.engine.query(
        `SELECT sa.id, sa.tenant_id, sa.owner_user_id, sa.status, sa.scopes, sa.allowed_endpoints,
           sa.allowed_models, sa.allowed_workspaces, sa.allowed_ips, sa.revision, u.status AS owner_status
         FROM identity_service_accounts sa
         LEFT JOIN identity_users u ON u.id = sa.owner_user_id AND u.tenant_id = sa.tenant_id
         WHERE sa.tenant_id = ? AND sa.id = ? AND NOT sa.deleted`,
        [query.tenantId, query.subjectId]
      )
    ).rows[0];
    if (!row) return null;
    const workspaceScope = list(row['allowed_workspaces']);
    const ownerStatus = String(row['owner_status'] ?? '');
    const ownerUserId = String(row['owner_user_id'] ?? '');
    return {
      kind: 'service',
      id: String(row['id']),
      tenantId: String(row['tenant_id']),
      status: row['status'] === 'disabled' ? 'disabled' : 'active',
      revision: Number(row['revision'] ?? 1),
      ownerUserId,
      owner: {
        userId: ownerUserId,
        status: OWNER_STATUSES.has(ownerStatus)
          ? (ownerStatus as ServiceAccountPrincipal['owner']['status'])
          : 'missing'
      },
      scopes: list(row['scopes']),
      endpointScope: list(row['allowed_endpoints']),
      modelScope: list(row['allowed_models']),
      workspaceScope,
      ipAllowlist: list(row['allowed_ips']),
      workspaceAllowed:
        query.workspaceId === undefined
          ? null
          : workspaceScope.length === 0 || workspaceScope.includes(query.workspaceId)
    };
  }
}

/** The store is the authority credential consumers read through. */
export function serviceAccountAuthorityOf(store: ServiceAccountStore): ServiceAccountAuthority {
  return { read: (query) => store.readPrincipal(query) };
}
