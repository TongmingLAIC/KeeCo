import type { HostFacts, Principal } from '@keeco/contracts';
import {
  credentialKey,
  type CredentialStore,
  type CredentialMutationReader
} from '@keeco/credentials';
import { isEntityId, newEntityId } from '@keeco/ids';
import type { ConnectionIndexRecord, ProviderAppOwner } from './connection-core-store.js';
import { parseLegacyConnectionRecord, type ConnectionsOptions } from './connectors.js';
import type {
  ConnectionMigrationStore,
  LegacyConnectionMigrationPlan,
  LegacyMigrationReader
} from './legacy-migration.js';
import type { ConnectionManagementGate } from './management-authorization.js';
import type { ConnectorRegistry } from './registry.js';

export class ConnectionMigrationError extends Error {
  constructor(
    readonly code:
      | 'migration_forbidden'
      | 'migration_unsupported'
      | 'migration_conflict'
      | 'migration_not_found',
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'ConnectionMigrationError';
  }
}

/** Explicit compatibility entry. Never called from inventory reads or host startup.
 * Provider-specific sealed identity mappings never restore executable grants. */
export class LegacyConnectionMigrationService {
  constructor(
    private readonly options: {
      store: ConnectionMigrationStore;
      credentials: CredentialStore;
      registry: ConnectorRegistry;
      management: ConnectionManagementGate;
      identity: Pick<ConnectionsOptions, 'resolveAccountId' | 'resolveOwnerId' | 'legacyOwner'>;
      hostFacts?: HostFacts | null;
    }
  ) {}

  async migrate(principal: Principal, connectionId: string): Promise<ConnectionIndexRecord> {
    if (!isEntityId(connectionId))
      throw new ConnectionMigrationError('migration_conflict', '连接标识无效', 409);
    if (principal.kind !== 'account' && principal.kind !== 'local-owner')
      throw new ConnectionMigrationError('migration_forbidden', '此主体不能迁移历史连接', 403);
    const owner: ProviderAppOwner =
      principal.kind === 'account'
        ? { kind: 'account', id: principal.accountId }
        : { kind: 'local-owner', id: principal.ownerId };
    const scope = { ...principal.scope, connectionId, owner };
    const proveIdentity = async (reader?: CredentialMutationReader) => {
      const resolve =
        owner.kind === 'account'
          ? this.options.identity.resolveAccountId
          : this.options.identity.resolveOwnerId;
      if (
        !isEntityId(owner.id) ||
        !resolve ||
        (await resolve(scope.tenantId, scope.userId, reader)) !== owner.id
      )
        throw new ConnectionMigrationError(
          'migration_forbidden',
          '当前连接所有者身份不可验证',
          403
        );
    };
    // Policy/audit may use its own transaction. Do not borrow its pool while holding
    // the credential lock. Identity and sealed-record ownership are rechecked below.
    await proveIdentity();
    await this.options.management.authorizeLegacyMigration(principal, connectionId);
    // Migration imports application configuration, so it requires the same
    // management authority as saving an application (also when reusing one).
    // Perform policy calls before borrowing the transactional reader. The sealed
    // record and owner are still re-read under the migration lock below.
    let applicationAuthorized = false;
    const preview = await this.options.credentials.readRecord(
      scope.tenantId,
      credentialKey('connection', connectionId)
    );
    let legacyPreview;
    try {
      legacyPreview = parseLegacyConnectionRecord(preview, connectionId);
    } catch {
      /* A completed migration may already hold a new credential shape. */
    }
    const previewConnector =
      legacyPreview && this.options.registry.connectorOf(legacyPreview.connectorId);
    if (
      previewConnector &&
      this.options.registry.providerOf(previewConnector.provider)?.hooks.legacyPersonalApplication
    ) {
      await this.options.management.authorizeAppSave(principal, 'personal');
      applicationAuthorized = true;
    }
    return this.options.store
      .migrateLegacyConnection(scope, async (reader) => {
        await proveIdentity(reader);
        const payload = await this.options.credentials.readRecord(
          scope.tenantId,
          credentialKey('connection', connectionId),
          reader
        );
        let record;
        try {
          record = parseLegacyConnectionRecord(payload, connectionId);
        } catch {
          throw new ConnectionMigrationError('migration_conflict', '历史连接记录无法安全迁移', 409);
        }
        const recordedOwner =
          owner.kind === 'local-owner'
            ? (record.ownerId ??
              (record.ownerAccountId
                ? this.options.identity.legacyOwner?.(record.ownerAccountId)
                : null))
            : record.ownerId
              ? null
              : record.ownerAccountId;
        if (recordedOwner !== owner.id)
          throw new ConnectionMigrationError(
            'migration_forbidden',
            '历史连接不属于当前所有者',
            403
          );
        const connector = this.options.registry.connectorOf(record.connectorId);
        const provider = connector && this.options.registry.providerOf(connector.provider);
        if (
          record.connectionId !== connectionId ||
          record.visibility !== 'personal' ||
          !provider ||
          connector?.provider !== provider.id ||
          connector.version !== '2.0.0' ||
          record.grantedOperations.some(
            (operation) =>
              !connector.operations.some(
                (current) => current.id === operation && current.version === '2.0.0'
              )
          )
        )
          throw new ConnectionMigrationError(
            'migration_unsupported',
            '此历史连接尚无可用的提供方迁移规则',
            409
          );
        let application: LegacyConnectionMigrationPlan['application'];
        let providerAppId: string | null = null;
        let externalAccountId: string | null = null;
        let authMethod = 'secret-input';
        const unsupported = () =>
          new ConnectionMigrationError(
            'migration_unsupported',
            '此历史连接尚无可用的提供方迁移规则',
            409
          );
        if (record.connectorId === 'http-request') {
          if (
            provider.applicationRequired !== false ||
            !provider.authMethods.includes('secret-input') ||
            (record.authorizationMethod !== undefined && record.authorizationMethod !== 'bearer') ||
            record.grantedOperations.some((operation) => !['get', 'post'].includes(operation))
          )
            throw unsupported();
        } else {
          if (!applicationAuthorized) throw unsupported();
          if (!provider.hooks.legacyPersonalApplicationConnectors?.includes(record.connectorId))
            throw unsupported();
          if (
            owner.kind !== 'account' ||
            !['web', 'worker'].includes(this.options.hostFacts?.profile ?? '')
          )
            throw unsupported();
          const mapping = provider.hooks.legacyPersonalApplication?.({
            connectorId: record.connectorId,
            authorizationMethod: record.authorizationMethod,
            credential: record.credential
          });
          if (
            !mapping ||
            !provider.appTypes.includes('personal') ||
            !provider.clientTypes.includes('confidential') ||
            !provider.authMethods.some((method) => method === mapping.authMethod)
          )
            throw unsupported();
          const prepared = await this.prepareApplication(
            reader,
            scope.tenantId,
            owner,
            provider.id,
            mapping
          );
          application = prepared.application;
          providerAppId = prepared.providerAppId;
          externalAccountId = prepared.externalAccountId;
          authMethod = mapping.authMethod;
        }
        return {
          ...(application ? { application } : {}),
          owner,
          accountLabel: record.accountLabel,
          sourceStatus: record.status,
          connectedAt: record.connectedAt,
          connection: {
            tenantId: scope.tenantId,
            userId: scope.userId,
            connectionId,
            providerId: provider.id,
            providerAppId,
            externalAccountId,
            authMethod,
            grantedScopes: [],
            enabledOperations: [...record.grantedOperations],
            status: record.status === 'revoked' ? 'revoked' : 'reauth_required',
            credentialRevision: record.credentialRevision,
            expiresAt: record.expiresAt ?? null
          }
        };
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.message === 'legacy_migration_source_missing')
          throw new ConnectionMigrationError('migration_not_found', '历史连接记录不存在', 404);
        if (error instanceof Error && error.message === 'legacy_migration_conflict')
          throw new ConnectionMigrationError('migration_conflict', '连接归属或迁移状态已变化', 409);
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          [
            'connection_core_conflict',
            '23505',
            'SQLITE_CONSTRAINT',
            'SQLITE_CONSTRAINT_UNIQUE'
          ].includes(String(error.code))
        )
          throw new ConnectionMigrationError(
            'migration_conflict',
            '应用或连接在迁移期间发生变化，请重新核验',
            409
          );
        throw error;
      });
  }

  private async prepareApplication(
    reader: LegacyMigrationReader,
    tenantId: string,
    owner: ProviderAppOwner,
    providerId: string,
    mapping: {
      clientId: string;
      clientSecret: string;
      subject: string;
      tenantKey: string;
      label: string;
    }
  ) {
    const conflict = () =>
      new ConnectionMigrationError('migration_conflict', '既有应用或外部账号与历史连接不一致', 409);
    const app = (
      await reader.query(
        `SELECT * FROM ${reader.table('connection_provider_apps')} WHERE provider_id=? AND app_type='personal'
        AND owner_kind=? AND owner_id=? AND client_id=?`,
        [providerId, owner.kind, owner.id, mapping.clientId]
      )
    ).rows[0];
    const providerAppId = app ? String(app.id) : newEntityId();
    const key = credentialKey('provider-app', providerAppId);
    let credential;
    if (app) {
      if (
        app.status !== 'active' ||
        app.client_type !== 'confidential' ||
        typeof app.tenant_id !== 'string' ||
        !app.tenant_id ||
        app.secret_ref !== key
      )
        throw conflict();
      let sealedPayload: unknown;
      // Capture the exact row opened by the credential owner, not a separate read
      // that could race a rotation. The commit checks this ciphertext again.
      const secret = await this.options.credentials.readRecord(app.tenant_id, key, {
        query: async (sql, params) => {
          const result = await reader.query(sql, params);
          sealedPayload = result.rows[0]?.sealed_payload;
          return result;
        }
      });
      if (
        !secret ||
        typeof secret !== 'object' ||
        !('clientSecret' in secret) ||
        secret.clientSecret !== mapping.clientSecret ||
        typeof sealedPayload !== 'string'
      )
        throw conflict();
      credential = { tenantId: app.tenant_id, key, sealedPayload };
    } else
      credential = await this.options.credentials.prepareRecord(tenantId, key, {
        clientSecret: mapping.clientSecret
      });
    const external = (
      await reader.query(
        `SELECT * FROM ${reader.table('connection_external_accounts')} WHERE provider_app_id=? AND subject=?`,
        [providerAppId, mapping.subject]
      )
    ).rows[0];
    if (
      external &&
      (external.provider_id !== providerId || external.tenant_key !== mapping.tenantKey)
    )
      throw conflict();
    const externalAccountId = external ? String(external.id) : newEntityId();
    return {
      providerAppId,
      externalAccountId,
      application: {
        clientId: mapping.clientId,
        credential,
        existing: Boolean(app),
        external: {
          subject: mapping.subject,
          tenantKey: mapping.tenantKey,
          label: mapping.label,
          existing: Boolean(external)
        }
      }
    };
  }
}
