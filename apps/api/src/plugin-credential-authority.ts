import {
  AppStoreCredentialReferenceService,
  AppStoreError,
  sameOwner,
  type AppStoreCatalog,
  type AppStoreCredentialReference,
  type AppStoreCredentialReferenceStore,
  type AppStoreCredentialUse
} from '@keeco/plugin-platform/resources';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { AppStoreOwner, Principal } from '@keeco/contracts';
import type {
  ConnectionCoreStore,
  ConnectionManagementGate,
  ConnectionIndexRecord,
  ConnectorRegistry
} from '@keeco/connections';
import type { RefreshRequest } from '@keeco/connections';
import { credentialApplications } from '@keeco/plugins/composition/credential-applications';
import type { SqliteDatabase } from '@keeco/storage';
import {
  credentialConsumptionGuards,
  localOwnerConsumptionGuard
} from './plugin-credential-consumption.js';

/** Local application metadata references. This service never reads or returns secret payloads. */
export class LocalPluginCredentialAuthority {
  readonly references: AppStoreCredentialReferenceService;
  constructor(
    private readonly options: {
      store: AppStoreCredentialReferenceStore;
      credentials: Pick<CredentialStore, 'describeRecord'>;
      core: Pick<
        ConnectionCoreStore,
        'connectionOf' | 'listConnections' | 'appOf' | 'externalAccountOf'
      >;
      registry?: Pick<ConnectorRegistry, 'providerOf'> &
        Partial<Pick<ConnectorRegistry, 'providerSignal'>>;
      /** Same root-owned SQLite database as the original credential consumer. */
      database?: SqliteDatabase;
      /** Original durable refresh coordinator; never a replacement token source. */
      refresh?(request: RefreshRequest): Promise<unknown | null>;
      management: Pick<ConnectionManagementGate, 'authorizeConnection'>;
      catalog: AppStoreCatalog;
      /** Root-owned current owner proof; never inferred from the selected credential row. */
      principal(owner: AppStoreOwner): Promise<Extract<Principal, { kind: 'local-owner' }> | null>;
    }
  ) {
    this.references = new AppStoreCredentialReferenceService(options.store, {
      describeRecord: (tenantId, address) =>
        options.credentials.describeRecord(
          tenantId,
          credentialKey(address.scope, address.recordId)
        ),
      authorizeIssue: (reference) => this.authorize(reference),
      authorizeReference: (_owner, reference) => this.authorize(reference),
      authorizeRevoke: async (owner) => !!(await this.options.principal(owner))
    });
  }
  private async ownerOf(principal: Principal) {
    if (principal.kind !== 'local-owner') throw new AppStoreError('app_store_forbidden');
    const owner = { kind: 'local-owner' as const, id: principal.ownerId };
    const current = await this.options.principal(owner);
    if (
      !current ||
      current.deviceId !== principal.deviceId ||
      current.scope.tenantId !== principal.scope.tenantId ||
      current.scope.userId !== principal.scope.userId
    )
      throw new AppStoreError('app_store_forbidden');
    return owner;
  }
  private async item(owner: AppStoreOwner, itemId: string) {
    for (const application of credentialApplications) {
      const definition = application.description();
      const mapped = await this.options.catalog.findSource(
        owner,
        definition.sourceIdentity,
        definition.sourceKey,
        definition.revision
      );
      if (!mapped?.source || mapped.item.id !== itemId || !sameOwner(mapped.item.owner, owner))
        continue;
      const { itemId: _item, versionId: _version, ...source } = mapped.source;
      if (JSON.stringify(source) !== JSON.stringify(definition))
        throw new AppStoreError('app_store_source_drift');
      const version = await this.options.catalog.getVersion(owner, itemId, mapped.source.versionId);
      if (!version || version.revokedAt) throw new AppStoreError('app_store_admission_denied');
      return {
        providerId: application.providerId,
        label: application.label,
        fields: application.fields,
        versionId: version.id,
        credentialKeys: (version.manifest.configuration ?? [])
          .filter((field) => field.kind === 'secret-reference')
          .map((field) => field.key)
      };
    }
    throw new AppStoreError('app_store_forbidden');
  }
  private async externalIdentity(
    principal: Extract<Principal, { kind: 'local-owner' }>,
    row: ConnectionIndexRecord
  ): Promise<NonNullable<AppStoreCredentialReference['externalIdentity']> | null> {
    const provider = this.options.registry?.providerOf(row.providerId);
    if (
      !provider ||
      !provider.authMethods.some((method) => method === row.authMethod) ||
      provider.hooks.credentialSourceAllowed?.({ authMethod: row.authMethod }) !== true ||
      !row.providerAppId ||
      !row.externalAccountId
    )
      return null;
    const identityKind = provider.hooks.credentialIdentityKind?.({ authMethod: row.authMethod });
    if (identityKind !== 'user' && identityKind !== 'app') return null;
    const app = await this.options.core.appOf(row.providerAppId);
    const account = await this.options.core.externalAccountOf(row.externalAccountId);
    // Personal local ownership first. Enterprise/product app proof is not inferred
    // from tenant equality or a stored appType; those roots remain unavailable here.
    if (
      !app ||
      app.status !== 'active' ||
      app.providerId !== provider.id ||
      app.appType !== 'personal' ||
      app.owner?.kind !== 'local-owner' ||
      app.owner.id !== principal.ownerId ||
      app.tenantId !== principal.scope.tenantId ||
      !provider.clientTypes.includes(app.clientType) ||
      !account ||
      account.providerId !== provider.id ||
      account.providerAppId !== app.appId ||
      !account.subject ||
      provider.hooks.credentialReferenceIdentityAllowed?.({
        identityKind,
        clientId: app.clientId,
        subject: account.subject,
        tenantKey: account.tenantKey ?? '',
        expiresAt: row.expiresAt,
        grantedScopes: row.grantedScopes
      }) !== true ||
      this.options.registry?.providerOf(row.providerId) !== provider
    )
      return null;
    return {
      providerId: provider.id,
      providerAppId: app.appId,
      externalAccountId: account.id,
      identityKind
    };
  }

  private async authorize(reference: {
    owner: AppStoreOwner;
    tenantId: string;
    scope: string;
    recordId: string;
    audience: { itemId: string; configurationKey: string };
    externalIdentity?: AppStoreCredentialReference['externalIdentity'];
  }) {
    const principal = await this.options.principal(reference.owner);
    if (
      !principal ||
      reference.scope !== 'connection' ||
      reference.tenantId !== principal.scope.tenantId
    )
      return false;
    const item = await this.item(reference.owner, reference.audience.itemId);
    if (!item.credentialKeys.includes(reference.audience.configurationKey)) return false;
    const row = await this.options.core.connectionOf(reference.recordId);
    if (
      !row ||
      row.providerId !== item.providerId ||
      row.status !== 'active' ||
      row.tenantId !== principal.scope.tenantId ||
      row.userId !== principal.scope.userId ||
      (row.expiresAt !== null &&
        (!Number.isFinite(Date.parse(row.expiresAt)) ||
          (Date.parse(row.expiresAt) <= Date.now() && !this.refreshable(row))))
    )
      return false;
    const identity = await this.externalIdentity(principal, row);
    if (
      !identity ||
      JSON.stringify(identity) !== JSON.stringify(reference.externalIdentity) ||
      !item.fields[reference.audience.configurationKey]?.identityKinds.includes(
        identity.identityKind
      )
    )
      return false;
    await this.options.management.authorizeConnection(
      principal,
      row.connectionId,
      'connection.update'
    );
    const current = await this.options.principal(reference.owner);
    if (
      !current ||
      current.deviceId !== principal.deviceId ||
      current.scope.tenantId !== principal.scope.tenantId ||
      current.scope.userId !== principal.scope.userId ||
      JSON.stringify(await this.options.core.connectionOf(row.connectionId)) !== JSON.stringify(row)
    )
      return false;
    if (JSON.stringify(await this.externalIdentity(current, row)) !== JSON.stringify(identity))
      return false;
    await this.item(reference.owner, reference.audience.itemId);
    return true;
  }
  private refreshable(row: ConnectionIndexRecord) {
    const provider = this.options.registry?.providerOf(row.providerId);
    // Metadata can rule out a renewal without opening the credential. Only
    // the refresh coordinator may verify the sealed grant at consumption.
    const required =
      provider?.authorizationScopesByMethod?.[row.authMethod] ??
      provider?.authorizationScopes ??
      [];
    return (
      !!this.options.refresh &&
      provider?.hooks.credentialSourceAllowed?.({ authMethod: row.authMethod }) === true &&
      typeof provider.hooks.refresh === 'function' &&
      required.every((scope) => row.grantedScopes.includes(scope))
    );
  }
  async list(principal: Principal, itemId: string, configurationKey = 'credential') {
    const owner = await this.ownerOf(principal);
    const item = await this.item(owner, itemId);
    if (!item.credentialKeys.includes(configurationKey))
      throw new AppStoreError('app_store_forbidden');
    const current = (await this.options.principal(owner))!;
    const rows = await this.options.core.listConnections(
      current.scope.tenantId,
      current.scope.userId,
      { providerId: item.providerId }
    );
    const result: { externalAuthorizationId: string; label: string; available: boolean }[] = [];
    for (const row of rows) {
      const reference = {
        owner,
        tenantId: row.tenantId,
        scope: 'connection',
        recordId: row.connectionId,
        audience: { itemId, configurationKey },
        externalIdentity: (await this.externalIdentity(current, row)) ?? undefined
      };
      const allowed = await this.authorize(reference);
      const present =
        allowed &&
        (
          await this.options.credentials.describeRecord(
            row.tenantId,
            credentialKey('connection', row.connectionId)
          )
        ).configured;
      result.push({
        externalAuthorizationId: row.connectionId,
        label: row.displayLabel ?? item.label,
        available: present
      });
    }
    return result;
  }
  async optionsFor(
    principal: Principal,
    itemId: string,
    configurationKey: string,
    secretRef?: string
  ) {
    const owner = await this.ownerOf(principal);
    const item = await this.item(owner, itemId);
    const field = item.fields[configurationKey];
    if (!field) throw new AppStoreError('app_store_forbidden');
    const options = await this.list(principal, itemId, configurationKey);
    let selected: {
      secretRef: string;
      externalAuthorizationId: string;
      label: string;
      available: boolean;
    } | null = null;
    if (secretRef) {
      const reference = await this.options.store.get(owner, secretRef);
      if (
        !reference ||
        reference.audience.itemId !== itemId ||
        reference.audience.configurationKey !== configurationKey
      )
        throw new AppStoreError('app_store_not_found');
      const option = options.find((entry) => entry.externalAuthorizationId === reference.recordId);
      selected = {
        secretRef,
        externalAuthorizationId: reference.recordId,
        label: option?.label ?? (await this.item(owner, itemId)).label,
        available:
          !reference.revokedAt &&
          (option?.available ?? false) &&
          (await this.references.authorize(
            owner,
            [secretRef],
            [{ itemId, configurationKey, secretRef }]
          ))
      };
    }
    return {
      configurationKey,
      options,
      selected,
      authorizationProvider: item.providerId,
      authorizationMethod: field.authorizationMethod
    };
  }
  async issue(
    principal: Principal,
    itemId: string,
    externalAuthorizationId: string,
    configurationKey = 'credential'
  ) {
    const owner = await this.ownerOf(principal);
    const current = (await this.options.principal(owner))!;
    const item = await this.item(owner, itemId);
    if (!item.credentialKeys.includes(configurationKey))
      throw new AppStoreError('app_store_forbidden');
    const row = await this.options.core.connectionOf(externalAuthorizationId);
    const externalIdentity = row && (await this.externalIdentity(current, row));
    if (!externalIdentity) throw new AppStoreError('app_store_forbidden');
    const reference = await this.references.issue({
      externalIdentity,
      owner,
      tenantId: current.scope.tenantId,
      scope: 'connection',
      recordId: externalAuthorizationId,
      authority: { kind: 'connection', id: externalAuthorizationId },
      audience: { itemId, configurationKey }
    });
    return { secretRef: reference.id };
  }
  async revoke(principal: Principal, id: string, itemId: string) {
    const owner = await this.ownerOf(principal);
    const reference = await this.options.store.get(owner, id);
    if (!reference || reference.audience.itemId !== itemId)
      throw new AppStoreError('app_store_not_found');
    await this.references.revoke(owner, id);
  }
  authorizeReferences(
    owner: AppStoreOwner,
    references: readonly string[],
    uses: readonly AppStoreCredentialUse[]
  ) {
    return this.references.authorize(owner, references, uses);
  }
  async resolve(
    owner: AppStoreOwner,
    use: AppStoreCredentialUse
  ): Promise<AppStoreCredentialReference> {
    if (!(await this.references.authorize(owner, [use.secretRef], [use])))
      throw new AppStoreError('app_store_forbidden');
    const reference = await this.options.store.get(owner, use.secretRef);
    if (!reference || reference.revokedAt) throw new AppStoreError('app_store_forbidden');
    return reference;
  }

  /** Metadata needed to renew this exact identity. It deliberately does not
   * authorize use of an expired/revoked grant or return credential material. */
  async authorization(principal: Principal, use: AppStoreCredentialUse) {
    const owner = await this.ownerOf(principal);
    const item = await this.item(owner, use.itemId);
    if (!item.credentialKeys.includes(use.configurationKey))
      throw new AppStoreError('app_store_forbidden');
    const reference = await this.options.store.get(owner, use.secretRef);
    if (
      !reference ||
      reference.revokedAt ||
      reference.audience.itemId !== use.itemId ||
      reference.audience.configurationKey !== use.configurationKey
    )
      throw new AppStoreError('app_store_forbidden');
    const current = (await this.options.principal(owner))!;
    const row = await this.options.core.connectionOf(reference.recordId);
    if (!row || row.tenantId !== current.scope.tenantId || row.userId !== current.scope.userId)
      throw new AppStoreError('app_store_forbidden');
    const identity = await this.externalIdentity(current, row);
    if (!identity || JSON.stringify(identity) !== JSON.stringify(reference.externalIdentity))
      throw new AppStoreError('app_store_forbidden');
    await this.options.management.authorizeConnection(
      current,
      row.connectionId,
      'connection.update'
    );
    await this.ownerOf(principal);
    return {
      connectionId: row.connectionId,
      providerAppId: identity.providerAppId,
      identityKind: identity.identityKind,
      authMethod: row.authMethod,
      grantedScopes: [...row.grantedScopes],
      status: row.status,
      expiresAt: row.expiresAt
    };
  }

  /** Trusted local consumption, not an execution or domain permission grant.
   * Installation preparation/use and domain authorization must wrap this scope. */
  async consume<T>(
    inputOwner: AppStoreOwner,
    inputUse: AppStoreCredentialUse,
    task: (reference: AppStoreCredentialReference) => Promise<T>
  ): Promise<T> {
    const owner = structuredClone(inputOwner),
      use = structuredClone(inputUse);
    const db = this.options.database;
    if (!db) throw new AppStoreError('app_store_host_unavailable');
    const principal = await this.options.principal(owner);
    if (!principal) throw new AppStoreError('app_store_forbidden');
    const item = await this.item(owner, use.itemId);
    const signal = this.options.registry?.providerSignal?.(item.providerId);
    if (!signal || signal.aborted) throw new AppStoreError('app_store_host_unavailable');
    // Refresh before capturing the exact credential revision and expiry fences.
    // Rotation after those fences are captured still vetoes the entire consumer;
    // callers retry with a new snapshot instead of weakening an active grant.
    const before = await this.resolve(owner, use);
    const row = await this.options.core.connectionOf(before.recordId);
    if (!row) throw new AppStoreError('app_store_forbidden');
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      if (
        !this.refreshable(row) ||
        (await this.options.refresh!({
          tenantId: row.tenantId,
          connectionId: row.connectionId,
          expectedRevision: row.credentialRevision,
          signal
        })) == null
      )
        throw new AppStoreError('app_store_forbidden');
      await this.resolve(owner, use);
    }
    return db.withLifecycleCommitGuard(
      {
        get active() {
          return !signal.aborted;
        },
        onDispose(callback) {
          signal.addEventListener('abort', callback, { once: true });
          return () => signal.removeEventListener('abort', callback);
        }
      },
      () =>
        db.withReadConsumerGuard(async () => {
          const reference = await this.resolve(owner, use);
          const guards = await credentialConsumptionGuards(
            db,
            principal,
            reference,
            item.versionId
          );
          return db.withCommitGuard(guards, async () => {
            await this.ownerOf(principal);
            if (JSON.stringify(await this.resolve(owner, use)) !== JSON.stringify(reference))
              throw new AppStoreError('app_store_forbidden');
            // Force predicates even if the consumer performs no database operation.
            await db.query('SELECT 1');
            const result = await task(structuredClone(reference));
            await this.ownerOf(principal);
            await this.resolve(owner, use);
            await db.query('SELECT 1');
            return result;
          });
        })
    );
  }

  /** Current local-owner proof for trusted cleanup, including after platform
   * revocation. The caller must also hold the original installation operation. */
  async consumeOwner<T>(
    owner: AppStoreOwner,
    deviceId: string,
    task: () => Promise<T>
  ): Promise<T> {
    const db = this.options.database;
    const principal = await this.options.principal(structuredClone(owner));
    if (
      !db ||
      !principal ||
      principal.ownerId !== owner.id ||
      owner.kind !== 'local-owner' ||
      principal.deviceId !== deviceId
    )
      throw new AppStoreError('app_store_forbidden');
    return db.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, () =>
      db.withReadConsumerGuard(async () => {
        const guard = await localOwnerConsumptionGuard(db, principal);
        return db.withCommitGuard([guard], async () => {
          await this.ownerOf(principal);
          await db.query('SELECT 1');
          const result = await task();
          await this.ownerOf(principal);
          await db.query('SELECT 1');
          return result;
        });
      })
    );
  }
}
