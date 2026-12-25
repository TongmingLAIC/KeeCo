import type { OperationManifest } from '@keeco/contracts';
import type { ConnectorDefinition } from './registry.js';
import { type PersonalDataOwner } from '@keeco/identity/portable';
import { isAccountReferenceIncludingLegacy, isEntityId, newEntityId } from '@keeco/ids';
import {
  credentialKey,
  assertGrantPayload,
  type CredentialStore,
  type CredentialReader
} from '@keeco/credentials';
import type { ConnectionCoreStore, ConnectionIndexRecord } from './connection-core-store.js';
import { readDisabledConnectionModules } from './module-access.js';

/** Connection instances belong to authoritative accounts. Credentials stay in the host store. */
export const CONNECTION_SCOPE = 'connection';

export type ConnectorVisibility = 'personal' | 'organization';
export type ConnectionStatus = 'active' | 'revoked' | 'expired';
/** Mirrors the runtime's side-effect vocabulary without importing it. */
export type ConnectorOperationEffect = 'none' | 'idempotent' | 'external-unknown';

const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const IDENTIFIER = /^[a-z][a-z0-9-]*$/;

export class ConnectionError extends Error {
  constructor(
    readonly code:
      | 'connector_operation_updated'
      | 'connector_unknown'
      | 'connector_not_found'
      | 'connector_unauthorized'
      | 'connector_revoked'
      | 'connector_expired'
      | 'connector_scope_insufficient'
      | 'connector_invalid_input'
      | 'connector_unavailable'
      | 'connector_connection_required'
      | 'connector_account_selection_required',
    message: string
  ) {
    super(message);
    this.name = 'ConnectionError';
  }
}

/** One operation an adapter's service exposes. Ids are dot-free lowercase. */
export interface ConnectorOperation {
  readonly id: string;
  readonly title: string;
  readonly effect: ConnectorOperationEffect;
  readonly businessOperation?: import('@keeco/contracts').BusinessOperationDeclaration;
  readonly description?: string;
  readonly activity?: import('@keeco/contracts').SessionActivityAction;
  /** JSON-schema shape offered to the model; dispatch enforces it. */
  readonly inputSchema?: Record<string, unknown>;
  /** Capability version for `connector.<id>.<op>`; bumps when the input schema
   *  or semantics change so sealed pins and dispatch stay comparable. */
  readonly version?: string;
  /** Trusted host deadline; callers cannot request an unbounded invocation. */
  readonly timeoutMs?: number;
  /** Trusted adapters must mark the write boundary before any effect; others
   * conservatively enter that boundary when the adapter is invoked. */
  readonly effectBoundary?: 'explicit';
}

/** Shared default when an adapter operation declares no version. */
export const CONNECTOR_OPERATION_DEFAULT_VERSION = '1.0.0';

/** Result of an adapter refresh attempt. */
export type ConnectorRefreshResult =
  | { readonly kind: 'refreshed'; readonly credential: unknown; readonly expiresAt?: string | null }
  | { readonly kind: 'expired' };

/** A transaction of the host's own database, in the host's own SQL. */
export interface ConnectorHostReader {
  query(
    sql: string,
    params: (string | number | null)[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Trusted host read scope, for example the transaction publishing an operation.
 * Carries readers only; the service still verifies every identity/grant fact. */
export interface ConnectorAuthorityReader {
  /** The held transaction, for the native-index and legacy-owner reads. */
  readonly database?: CredentialReader;
  /** The same transaction as the host's own use check reads it. */
  readonly host?: ConnectorHostReader;
  readonly resolveAccountId?: (tenantId: string, userId: string) => Promise<string | null>;
  readonly resolveOwnerId?: (tenantId: string, userId: string) => Promise<string | null>;
  readonly readRecord: CredentialStore['readRecord'];
}

/** Context handed to invoke; `signal` carries §151 cancel propagation. */
export interface ConnectorInvokeContext {
  /** Expected semantics from the sealed ledger, never operation arguments. */
  readonly operationVersion?: string;
  readonly signal?: AbortSignal;
  /** Service-owned execution fact, never accepted from tool/HTTP arguments. */
  readonly markEffectStarted?: () => void;
  /** Set by the service, never derived from operation input or the calling client. */
  readonly authority?: PersonalDataOwner & {
    readonly tenantId: string;
    readonly userId: string;
    readonly connectionId: string;
    readonly lifetime: AbortSignal;
    readonly revalidate: (reader?: ConnectorAuthorityReader) => Promise<void>;
  };
}

export type PersonalConnectorDefinition = ConnectorDefinition & {
  readonly personalGrant: PersonalGrant;
};

export function hasPersonalGrant(def: ConnectorDefinition): def is PersonalConnectorDefinition {
  return def.personalGrant !== undefined;
}

/** Preserve the resource keys and versions pinned by existing authorizations. */
export function personalOperations(
  id: string,
  operations: readonly ConnectorOperation[]
): OperationManifest[] {
  return operations.map((operation) => ({
    ...operation,
    version: operation.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION,
    requiredScopes: [],
    dataClasses: [],
    resourceType: `legacy.${id}`,
    inputSchema: operation.inputSchema ?? {},
    timeoutMs: operation.timeoutMs ?? 30_000
  }));
}

export async function requirePersonalGrant(): Promise<never> {
  throw new ConnectionError('connector_connection_required', '此操作需要在本机完成账号授权。');
}

/** Only the registered host protocol can consume this grant's sealed credential. */
export interface PersonalGrant {
  readonly title: string;
  readonly defaultAuthorizationMethod?: ConnectionRecord['authorizationMethod'];
  readonly permissionModule?: string;
  readonly sessionAuthorization?: NonNullable<ConnectionRecord['authorizationMethod']>;
  accountSubject?(credential: unknown): string;
  /** A stale access token is still usable when the same grant can refresh it. */
  authorizationExpired?(credential: unknown): boolean;
  /** Exchange account input (consent result / credential pair) for sealed
   *  adapter-owned credential material. Throws on refusal. */
  connect(input: Record<string, unknown>): Promise<unknown>;
  /** Optional provider-verified display label; never returns credential material. */
  accountLabel?(credential: unknown): string;
  /** Replace a token only after verifying the same external account. */
  updateCredential?(credential: unknown, input: Record<string, unknown>): Promise<unknown>;
  /** Refresh expiring material; 'expired' ends the authorization's usable life. */
  refresh(credential: unknown): Promise<ConnectorRefreshResult>;
  /** Erase separate device material after durable revocation. Repeated disconnects retry cleanup. */
  disconnected?(binding: ConnectionOwnership & { readonly connectionId: string }): Promise<void>;
  /** Invoke one catalog operation. A `tokenExpired` error marks a refreshable
   *  rejection; everything else is a terminal call failure. */
  invoke(
    operation: string,
    credential: unknown,
    input: Record<string, unknown>,
    context: ConnectorInvokeContext
  ): Promise<Record<string, unknown>>;
}

/** Adapter-thrown invoke failure; `tokenExpired` enables exactly one refresh retry. */
export class ConnectorInvokeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly tokenExpired = false,
    /** Adapter has authoritative proof the failed request performed no operation. */
    readonly executionNotStarted = false
  ) {
    super(message);
    this.name = 'ConnectorInvokeError';
  }
}

/** An invocation crossed its effect boundary but no final result reached the caller. */
export class ConnectorEffectUnknownError extends ConnectorInvokeError {
  constructor() {
    super(
      'connector_effect_unknown',
      '操作可能已经执行，但结果尚未确认。请先核对已有记录和实际状态，不要重复执行。'
    );
    this.name = 'ConnectorEffectUnknownError';
  }
}

export type ConnectionOwnership =
  | { readonly ownerAccountId: string; readonly ownerId?: never }
  | { readonly ownerId: string; readonly ownerAccountId?: never };
export function connectionOwnerId(value: ConnectionOwnership): string {
  return value.ownerId ?? value.ownerAccountId;
}
function ownerReference(value: ConnectionOwnership): ConnectionOwnership {
  return value.ownerId ? { ownerId: value.ownerId } : { ownerAccountId: value.ownerAccountId! };
}

/** The sealed record payload. `credential` is adapter-owned opaque JSON. */
export type ConnectionRecord = ConnectionOwnership & {
  readonly authorizationMethod?:
    'oauth' | 'access-token' | 'bearer' | 'app-password' | 'provider-authorization';
  readonly connectionId: string;
  readonly connectorId: string;
  readonly visibility: ConnectorVisibility;
  readonly accountLabel: string;
  readonly grantedOperations: readonly string[];
  readonly status: ConnectionStatus;
  readonly connectedAt: string;
  readonly revokedAt?: string | null;
  readonly expiresAt?: string | null;
  readonly credential: unknown;
  readonly credentialRevision: number;
};

/** Public view — presence facts only, never the credential. */
export type ConnectionView = ConnectionOwnership & {
  readonly authorizationMethod?:
    'oauth' | 'access-token' | 'bearer' | 'app-password' | 'provider-authorization';
  readonly kind: 'service' | 'device';
  /** Device transport facts are supplied by the device authority, never inferred from authorization. */
  readonly device?: DeviceConnectionFacts;
  readonly connectionId: string;
  readonly connectorId: string;
  readonly visibility: ConnectorVisibility;
  readonly accountLabel: string;
  readonly grantedOperations: readonly string[];
  readonly status: ConnectionStatus | 'pending' | 'degraded';
  readonly connectedAt: string;
  readonly expiresAt: string | null;
};

/** Sealed use facts for a binding — references, never credentials. */
export type ConnectionUseFacts = ConnectionOwnership & {
  readonly connectionId: string;
  readonly connectorId: string;
  readonly accountLabel: string;
  readonly visibility: ConnectorVisibility;
  readonly grantedOperations: readonly string[];
};

export interface DeviceConnectionFacts {
  readonly direction: 'inbound' | 'outbound';
  readonly peer: {
    readonly kind: 'desktop' | 'web' | 'cloud' | 'mobile' | 'device';
    readonly label: string;
  };
  readonly credentialGeneration: number;
  readonly lastSeenAt: string;
}

/** Host-only proof. Never place it in tool arguments, catalogs, task bindings or list responses. */
export interface ConnectionCaller {
  readonly tenantId: string;
  readonly userId: string;
  readonly token?: string;
}

/** A provider whose authority already owns its records and authentication protocol. */
export interface ManagedConnectorProvider<Port extends object = object> {
  readonly id: string;
  readonly title: string;
  readonly kind: 'device';
  readonly authentication: 'pairing';
  readonly port: Port;
  list(caller: ConnectionCaller & PersonalDataOwner): Promise<readonly ConnectionView[]>;
}

type ConnectorProvider = PersonalConnectorDefinition | ManagedConnectorProvider;

export interface ConnectorCatalogEntry {
  readonly kind: 'service' | 'device';
  readonly authentication: 'account' | 'pairing';
  readonly connectorId: string;
  readonly title: string;
  readonly operations: readonly ConnectorOperation[];
}

/** Effective status: expiry is derived at read time from expiresAt. */
export function effectiveConnectionStatus(record: ConnectionRecord): ConnectionStatus {
  if (record.status === 'revoked') return 'revoked';
  if (record.expiresAt != null && !(Date.parse(record.expiresAt) > Date.now())) return 'expired';
  return record.status;
}

export function parseLegacyConnectionRecord(payload: unknown, where: string): ConnectionRecord {
  assertGrantPayload(payload);
  const object = payload as Record<string, unknown>;
  const record: ConnectionRecord = {
    ...(['oauth', 'access-token', 'bearer', 'app-password', 'provider-authorization'].includes(
      String(object.authorizationMethod)
    )
      ? {
          authorizationMethod: object.authorizationMethod as
            'oauth' | 'access-token' | 'bearer' | 'app-password' | 'provider-authorization'
        }
      : {}),
    connectionId: String(object.connectionId ?? ''),
    connectorId: String(object.connectorId ?? ''),
    ...(typeof object.ownerId === 'string'
      ? { ownerId: object.ownerId }
      : { ownerAccountId: String(object.ownerAccountId ?? '') }),
    credentialRevision:
      typeof object.credentialRevision === 'number' ? object.credentialRevision : Number.NaN,
    visibility: object.visibility === 'organization' ? 'organization' : 'personal',
    accountLabel: String(object.accountLabel ?? ''),
    grantedOperations: Array.isArray(object.grantedOperations)
      ? object.grantedOperations.map(String)
      : [],
    status: object.status === 'revoked' || object.status === 'expired' ? object.status : 'active',
    connectedAt: String(object.connectedAt ?? ''),
    revokedAt: object.revokedAt === undefined ? null : (object.revokedAt as string | null),
    expiresAt: object.expiresAt === undefined ? null : (object.expiresAt as string | null),
    credential: object.credential
  };
  if (
    !CONNECTION_ID.test(record.connectionId) ||
    !['personal', 'organization'].includes(String(object.visibility)) ||
    !['active', 'revoked', 'expired'].includes(String(object.status)) ||
    !Number.isSafeInteger(record.credentialRevision) ||
    record.credentialRevision < 1 ||
    record.grantedOperations.some((operation) => !IDENTIFIER.test(operation)) ||
    !IDENTIFIER.test(record.connectorId) ||
    (record.ownerId
      ? !isEntityId(record.ownerId) || object.ownerAccountId !== undefined
      : !isAccountReferenceIncludingLegacy(record.ownerAccountId)) ||
    record.accountLabel.length < 1 ||
    record.grantedOperations.length < 1 ||
    Number.isNaN(Date.parse(record.connectedAt)) ||
    (record.expiresAt != null && Number.isNaN(Date.parse(record.expiresAt)))
  )
    throw new ConnectionError(
      'connector_invalid_input',
      `connection record is malformed (${where})`
    );
  return record;
}

export type ConnectionOperations = Pick<
  ConnectionsService,
  | 'personalConnectorOf'
  | 'authorizationOwner'
  | 'authorizeUse'
  | 'catalog'
  | 'connect'
  | 'disconnect'
  | 'grantOperations'
  | 'invoke'
  | 'list'
  | 'listServices'
  | 'managementPort'
  | 'refresh'
  | 'updateCredential'
>;

export interface ConnectionsOptions {
  readonly captureLegacyUse?: (
    connectorId: string,
    scope: { tenantId: string; userId: string }
  ) => Promise<((host?: ConnectorHostReader) => Promise<void>) | undefined>;
  /** Explicit read-side migration of encrypted legacy records. A new write persists ownerId. */
  readonly legacyOwner?: (
    accountId: string,
    reader?: CredentialReader
  ) => Promise<string | null> | string | null;
  /** `null` 表示本宿主确实没有凭据库（设备协议宿主）；缺省由工厂取 ctx.credentials。 */
  readonly store?: CredentialStore | null;
  /** Indexed credentials belong to the native connection authority, not this legacy inventory. */
  readonly coreStore?: Pick<ConnectionCoreStore, 'connectionOf'> | null;
  /** Operator-composed first-party adapters; an empty registry refuses every
   *  connector use honestly (fail closed) until a real service is attached. */
  readonly adapters?: readonly PersonalConnectorDefinition[];
  /** Trusted identity owner validates the authenticated execution principal; never read it from tool input. */
  readonly resolveAccountId?: (
    tenantId: string,
    userId: string,
    reader?: CredentialReader
  ) => Promise<string | null>;
  readonly resolveOwnerId?: (
    tenantId: string,
    userId: string,
    reader?: CredentialReader
  ) => Promise<string | null>;
}

/**
 * A task selects a concrete connection and a bounded set of operations.
 * Credential material never crosses this contract.
 */
export interface ConnectorSelection {
  readonly connectorId: string;
  readonly connectionId: string;
  /** Sealed by the trusted execution binding, independent of caller visibility. */
  readonly expectedOwner?: PersonalDataOwner;
  readonly operations: readonly string[];
}

/** One registry and one invocation path for API, worker and Cordis providers. */
export class ConnectionsService {
  private readonly registrations = new Map<
    string,
    { adapter: ConnectorProvider; controller: AbortController }
  >();
  private closed = false;

  constructor(private readonly options: ConnectionsOptions) {
    for (const adapter of options.adapters ?? []) this.registerAdapter(adapter);
  }

  /** Register a provider definition, not an external account. Accounts may share a provider. */
  registerAdapter(adapter: ConnectorProvider): () => void {
    if (this.closed)
      throw new ConnectionError('connector_unavailable', 'Connection service is closed');
    if (!IDENTIFIER.test(adapter.id) || this.registrations.has(adapter.id))
      throw new ConnectionError(
        'connector_invalid_input',
        'Connector definition must have a unique identifier'
      );
    const seen = new Set<string>();
    for (const operation of 'operations' in adapter ? adapter.operations : []) {
      if (!IDENTIFIER.test(operation.id) || seen.has(operation.id))
        throw new ConnectionError(
          'connector_invalid_input',
          'Connector operations must have unique identifiers'
        );
      seen.add(operation.id);
    }
    const registration = { adapter, controller: new AbortController() };
    this.registrations.set(adapter.id, registration);
    return () => {
      if (this.registrations.get(adapter.id) !== registration) return;
      this.registrations.delete(adapter.id);
      registration.controller.abort();
    };
  }

  close(): void {
    this.closed = true;
    for (const registration of this.registrations.values()) registration.controller.abort();
    this.registrations.clear();
  }

  personalConnectorOf(connectorId: string): PersonalConnectorDefinition | null {
    const provider = this.registrations.get(connectorId)?.adapter;
    return provider && 'operations' in provider ? provider : null;
  }

  catalog(): readonly ConnectorCatalogEntry[] {
    return [...this.registrations.values()].map(({ adapter }) => ({
      connectorId: adapter.id,
      title: 'personalGrant' in adapter ? adapter.personalGrant.title : adapter.title,
      kind: 'kind' in adapter ? adapter.kind : 'service',
      authentication: 'authentication' in adapter ? adapter.authentication : 'account',
      operations: 'operations' in adapter ? structuredClone(adapter.operations) : []
    }));
  }

  /** A typed host-side protocol port. Every call rechecks the provider's lifetime. */
  managementPort<Port extends object>(connectorId: string): Port {
    const registration = this.registrations.get(connectorId);
    if (!registration || !('port' in registration.adapter))
      throw new ConnectionError('connector_unavailable', 'Connection provider is not available');
    const port = registration.adapter.port;
    return new Proxy(port, {
      get: (target, property, receiver) => {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (this.registrations.get(connectorId) !== registration)
            throw new ConnectionError('connector_unavailable', 'Connection provider was removed');
          return Reflect.apply(value, target, args);
        };
      }
    }) as Port;
  }

  private get store(): CredentialStore {
    if (!this.options.store)
      throw new ConnectionError(
        'connector_unavailable',
        'Encrypted credential storage is not available'
      );
    return this.options.store;
  }

  private keyOf(connectionId: string): ReturnType<typeof credentialKey> {
    if (!CONNECTION_ID.test(connectionId))
      throw new ConnectionError('connector_invalid_input', 'connectionId must be a UUID v7');
    return credentialKey(CONNECTION_SCOPE, connectionId);
  }

  private requirePersonalConnector(connectorId: string): PersonalConnectorDefinition {
    const adapter = this.personalConnectorOf(connectorId);
    if (!adapter) throw new ConnectionError('connector_unknown', 'This connector is not available');
    return adapter;
  }

  private async subjectId(
    tenantId: string,
    userId: string,
    reader?: ConnectorAuthorityReader
  ): Promise<string> {
    const id = reader
      ? this.options.resolveOwnerId
        ? await reader.resolveOwnerId?.(tenantId, userId)
        : await reader.resolveAccountId?.(tenantId, userId)
      : this.options.resolveOwnerId
        ? await this.options.resolveOwnerId(tenantId, userId)
        : await this.options.resolveAccountId?.(tenantId, userId);
    if (
      !id ||
      !(this.options.resolveOwnerId ? isEntityId(id) : isAccountReferenceIncludingLegacy(id))
    )
      throw new ConnectionError('connector_unauthorized', 'Identity is no longer available');
    return id;
  }
  private ownership(subjectId: string): ConnectionOwnership {
    return this.options.resolveOwnerId ? { ownerId: subjectId } : { ownerAccountId: subjectId };
  }
  private principal(subjectId: string): PersonalDataOwner {
    return this.options.resolveOwnerId ? { ownerId: subjectId } : { accountId: subjectId };
  }
  private statusOf(record: ConnectionRecord): ConnectionStatus {
    const status = effectiveConnectionStatus(record);
    if (status !== 'active') return status;
    const grant = this.personalConnectorOf(record.connectorId)?.personalGrant;
    return grant?.authorizationExpired?.(record.credential) ? 'expired' : 'active';
  }

  private viewOf(record: ConnectionRecord): ConnectionView {
    return {
      ...(record.authorizationMethod ? { authorizationMethod: record.authorizationMethod } : {}),
      kind: 'service',
      connectionId: record.connectionId,
      connectorId: record.connectorId,
      ...ownerReference(record),
      visibility: record.visibility,
      accountLabel: record.accountLabel,
      grantedOperations: [...record.grantedOperations],
      status: this.statusOf(record),
      connectedAt: record.connectedAt,
      expiresAt: record.expiresAt ?? null
    };
  }

  private async parseRecord(
    payload: unknown,
    where: string,
    reader?: CredentialReader
  ): Promise<ConnectionRecord> {
    const record = parseLegacyConnectionRecord(payload, where);
    if (!this.options.resolveOwnerId) {
      if (record.ownerId)
        throw new ConnectionError('connector_unauthorized', 'Local owner is not a cloud account');
      return record;
    }
    if (record.ownerId) return record;
    const ownerId = await this.options.legacyOwner?.(record.ownerAccountId!, reader);
    if (!ownerId)
      throw new ConnectionError(
        'connector_unauthorized',
        'Legacy connection ownership is unresolved'
      );
    const { ownerAccountId: _old, ...rest } = record;
    return { ...rest, ownerId };
  }

  private async isOwner(
    tenantId: string,
    userId: string,
    record: ConnectionRecord,
    reader?: ConnectorAuthorityReader
  ): Promise<boolean> {
    return (await this.subjectId(tenantId, userId, reader)) === connectionOwnerId(record);
  }

  private async requireLegacyAuthority(
    tenantId: string,
    connectionId: string,
    reader?: CredentialReader
  ): Promise<void> {
    const indexed = await this.options.coreStore?.connectionOf(connectionId, reader);
    if (indexed?.tenantId === tenantId)
      throw new ConnectionError('connector_operation_updated', '连接已更新，请重新选择连接。');
  }

  private async modifyLegacyRecord(
    tenantId: string,
    key: ReturnType<typeof credentialKey>,
    mutate: Parameters<CredentialStore['modifyRecord']>[2]
  ): Promise<unknown | undefined> {
    const connectionId = key.slice(CONNECTION_SCOPE.length + 1);
    return this.store.modifyRecord(tenantId, key, async (current) => {
      await this.requireLegacyAuthority(tenantId, connectionId);
      const next = await mutate(current);
      await this.requireLegacyAuthority(tenantId, connectionId);
      return next;
    });
  }

  private async read(
    tenantId: string,
    connectionId: string,
    reader?: ConnectorAuthorityReader
  ): Promise<ConnectionRecord> {
    await this.requireLegacyAuthority(tenantId, connectionId, reader?.database);
    const payload = await (reader ?? this.store).readRecord(tenantId, this.keyOf(connectionId));
    await this.requireLegacyAuthority(tenantId, connectionId, reader?.database);
    if (payload === undefined)
      throw new ConnectionError('connector_not_found', 'Connection was not found');
    return this.parseRecord(payload, connectionId, reader?.database);
  }

  authorizationAccount(tenantId: string, userId: string): Promise<string> {
    return this.subjectId(tenantId, userId);
  }

  async authorizationOwner(tenantId: string, userId: string): Promise<PersonalDataOwner> {
    return this.principal(await this.subjectId(tenantId, userId));
  }

  async connect(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly connectorId: string;
    readonly visibility: ConnectorVisibility;
    readonly account: Record<string, unknown>;
    /** Trusted host reservation persisted before an OAuth exchange. Never accept from renderer input. */
    readonly reservedConnectionId?: string;
    /** Trusted consent binding; never accepted from renderer account input. */
    readonly expectedAccountId?: string;
    readonly expectedOwnerId?: string;
    /** Supplied only by a verified host OAuth flow, never by account input. */
    readonly authorizationMethod?: ConnectionRecord['authorizationMethod'];
  }): Promise<ConnectionView> {
    const adapter = this.requirePersonalConnector(input.connectorId);
    const registration = this.registrations.get(input.connectorId)!;
    const ownerAccountId = await this.subjectId(input.tenantId, input.userId);
    if (
      (input.expectedOwnerId &&
        (!this.options.resolveOwnerId || input.expectedOwnerId !== ownerAccountId)) ||
      (input.expectedAccountId &&
        (!!this.options.resolveOwnerId || input.expectedAccountId !== ownerAccountId))
    )
      throw new ConnectionError('connector_unauthorized', '授权账号已变化，请重新授权。');
    const granted = Array.isArray(input.account['operations'])
      ? (input.account['operations'] as unknown[])
      : adapter.operations.map((operation) => operation.id);
    if (
      !granted.length ||
      granted.some(
        (op) => typeof op !== 'string' || !adapter.operations.some((entry) => entry.id === op)
      )
    )
      throw new ConnectionError(
        'connector_scope_insufficient',
        'Select operations supported by this connector'
      );
    const connectionId = input.reservedConnectionId ?? newEntityId();
    if (!CONNECTION_ID.test(connectionId))
      throw new ConnectionError('connector_invalid_input', 'Invalid connection reservation');
    if (!(await this.store.describeRecord(input.tenantId, this.keyOf(connectionId))).writable)
      throw new ConnectionError(
        'connector_unavailable',
        'Encrypted credential storage is not available'
      );
    const saved = await this.modifyLegacyRecord(
      input.tenantId,
      this.keyOf(connectionId),
      async (existing) => {
        if (existing !== undefined) {
          const prior = await this.parseRecord(existing, connectionId);
          if (
            connectionOwnerId(prior) !== ownerAccountId ||
            prior.connectorId !== adapter.id ||
            prior.visibility !== input.visibility ||
            this.statusOf(prior) !== 'active' ||
            prior.grantedOperations.length !== new Set(granted).size ||
            prior.grantedOperations.some((operation) => !granted.includes(operation))
          )
            throw new ConnectionError(
              'connector_invalid_input',
              'Connection reservation is no longer usable'
            );
          if (ownerAccountId !== (await this.subjectId(input.tenantId, input.userId)))
            throw new ConnectionError('connector_unauthorized', 'Account changed while connecting');
          if (this.registrations.get(adapter.id) !== registration)
            throw new ConnectionError(
              'connector_unavailable',
              'Connector was removed while connecting'
            );
          return undefined;
        }
        const check = await this.options.captureLegacyUse?.(adapter.id, input);
        const credential = await adapter.personalGrant.connect(input.account);
        await check?.();
        if (this.registrations.get(adapter.id) !== registration)
          throw new ConnectionError(
            'connector_unavailable',
            'Connector was removed while connecting'
          );
        // Revalidate identity after the external authentication step, before committing.
        if (ownerAccountId !== (await this.subjectId(input.tenantId, input.userId)))
          throw new ConnectionError('connector_unauthorized', 'Account changed while connecting');
        const authorizationMethod =
          input.authorizationMethod ?? adapter.personalGrant.defaultAuthorizationMethod;
        const record: ConnectionRecord = {
          ...(authorizationMethod ? { authorizationMethod } : {}),
          connectionId,
          connectorId: adapter.id,
          ...this.ownership(ownerAccountId),
          visibility: input.visibility,
          accountLabel:
            typeof input.account['accountLabel'] === 'string' &&
            input.account['accountLabel'].trim()
              ? input.account['accountLabel'].trim().slice(0, 200)
              : (adapter.personalGrant.accountLabel?.(credential) ??
                `${adapter.personalGrant.title} account`),
          grantedOperations: [...new Set(granted as string[])],
          status: 'active',
          connectedAt: new Date().toISOString(),
          revokedAt: null,
          expiresAt: null,
          credentialRevision: 1,
          credential
        };
        return record;
      }
    );
    return this.viewOf(await this.parseRecord(saved, connectionId));
  }

  async list(
    tenantId: string,
    userId: string,
    proof?: { readonly token: string }
  ): Promise<readonly ConnectionView[]> {
    const accountId = await this.subjectId(tenantId, userId);
    const caller = { tenantId, userId, ...this.principal(accountId), ...proof };
    const devices: ConnectionView[] = [];
    for (const registration of this.registrations.values()) {
      if (!('port' in registration.adapter)) continue;
      const rows = await registration.adapter.list(caller);
      if (this.registrations.get(registration.adapter.id) !== registration)
        throw new ConnectionError('connector_unavailable', 'Connection provider was removed');
      devices.push(...rows);
    }
    return [...(await this.listAccounts(tenantId, accountId)), ...devices];
  }

  /** Service grants use account authority; device inventory has a separate presented-proof boundary. */
  async listServices(tenantId: string, userId: string): Promise<readonly ConnectionView[]> {
    return this.listAccounts(tenantId, await this.subjectId(tenantId, userId));
  }

  private async listAccounts(
    tenantId: string,
    accountId: string
  ): Promise<readonly ConnectionView[]> {
    const views: ConnectionView[] = [];
    for await (const record of this.accountRecords(tenantId)) {
      if (record.visibility === 'organization' || connectionOwnerId(record) === accountId)
        views.push(this.viewOf(record));
    }
    return views;
  }

  private async *accountRecords(tenantId: string, id?: string) {
    const entries =
      id === undefined
        ? ((await this.options.store?.listRecords(tenantId)) ?? [])
        : CONNECTION_ID.test(id)
          ? [{ key: this.keyOf(id) }]
          : [];
    for (const entry of entries) {
      if (!entry.key.startsWith(`${CONNECTION_SCOPE}/`)) continue;
      const connectionId = entry.key.slice(CONNECTION_SCOPE.length + 1);
      const indexed = CONNECTION_ID.test(connectionId)
        ? await this.options.coreStore?.connectionOf(connectionId)
        : null;
      if (indexed?.tenantId === tenantId) continue;
      const payload = await this.store.readRecord(tenantId, entry.key);
      if (payload === undefined) continue;
      const record = await this.parseRecord(payload, entry.key);
      if (record.connectionId === connectionId) yield record;
    }
  }

  /** A Run can reference a personal grant in place. Its credential stays with the owning adapter. */
  async sessionAccounts(
    scope: { tenantId: string; userId: string },
    owner: PersonalDataOwner,
    adapter: ConnectorDefinition,
    id?: string
  ): Promise<ConnectionIndexRecord[]> {
    const grant = adapter.personalGrant;
    if (!grant?.sessionAuthorization || this.personalConnectorOf(adapter.id) !== adapter) return [];
    const { tenantId, userId } = scope;
    const actual = await this.authorizationOwner(tenantId, userId);
    if (actual.accountId !== owner.accountId || actual.ownerId !== owner.ownerId) return [];
    const accounts: ConnectionIndexRecord[] = [];
    for await (const record of this.accountRecords(tenantId, id)) {
      if (
        record.connectorId !== adapter.id ||
        record.visibility !== 'personal' ||
        record.ownerId !== owner.ownerId ||
        record.ownerAccountId !== owner.accountId ||
        record.authorizationMethod !== grant.sessionAuthorization ||
        record.status === 'revoked'
      )
        continue;
      accounts.push({
        tenantId,
        userId,
        connectionId: record.connectionId,
        providerId: adapter.provider,
        ...(grant.accountSubject && { accountSubject: grant.accountSubject(record.credential) }),
        displayLabel: record.accountLabel,
        providerAppId: null,
        externalAccountId: null,
        authMethod: record.authorizationMethod,
        grantedScopes: [],
        enabledOperations: record.grantedOperations,
        status: this.statusOf(record) === 'active' ? 'active' : 'reauth_required',
        credentialRevision: record.credentialRevision,
        expiresAt: record.expiresAt ?? null,
        createdAt: record.connectedAt,
        updatedAt: record.connectedAt
      });
    }
    return this.personalConnectorOf(adapter.id) === adapter ? accounts : [];
  }

  async disconnect(
    tenantId: string,
    userId: string,
    connectionId: string
  ): Promise<ConnectionView> {
    const updated = await this.modifyLegacyRecord(
      tenantId,
      this.keyOf(connectionId),
      async (current) => {
        if (current === undefined)
          throw new ConnectionError('connector_not_found', 'Connection was not found');
        const record = await this.parseRecord(current, connectionId);
        if (record.connectionId !== connectionId)
          throw new ConnectionError('connector_not_found', 'Connection was not found');
        if (!(await this.isOwner(tenantId, userId, record)))
          throw new ConnectionError(
            'connector_unauthorized',
            'Only the owner can disconnect this account'
          );
        if (record.status === 'revoked') return undefined;
        return {
          ...record,
          status: 'revoked',
          revokedAt: new Date().toISOString(),
          credential: null,
          credentialRevision: record.credentialRevision + 1
        };
      }
    );
    const revoked = await this.parseRecord(updated, connectionId);
    await this.personalConnectorOf(revoked.connectorId)?.personalGrant.disconnected?.({
      ...ownerReference(revoked),
      connectionId: revoked.connectionId
    });
    return this.viewOf(revoked);
  }

  /** Refresh requires the owner; record read, rotation and commit use the same store lock. */
  async refresh(tenantId: string, userId: string, connectionId: string): Promise<ConnectionView> {
    const updated = await this.modifyLegacyRecord(
      tenantId,
      this.keyOf(connectionId),
      async (current) => {
        if (current === undefined)
          throw new ConnectionError('connector_not_found', 'Connection was not found');
        const record = await this.parseRecord(current, connectionId);
        if (!(await this.isOwner(tenantId, userId, record)))
          throw new ConnectionError(
            'connector_unauthorized',
            'Only the owner can refresh this account'
          );
        if (this.statusOf(record) !== 'active') return undefined;
        await this.requireLegacyAuthority(tenantId, connectionId);
        const check = await this.options.captureLegacyUse?.(record.connectorId, {
          tenantId,
          userId
        });
        const rotated = await this.rotate(record);
        await check?.();
        return rotated;
      }
    );
    return this.viewOf(await this.parseRecord(updated, connectionId));
  }

  async updateCredential(
    tenantId: string,
    userId: string,
    connectionId: string,
    input: Record<string, unknown>,
    authorizationMethod?: ConnectionRecord['authorizationMethod'],
    expectedOwner?: PersonalDataOwner
  ): Promise<ConnectionView> {
    const updated = await this.modifyLegacyRecord(
      tenantId,
      this.keyOf(connectionId),
      async (current) => {
        if (current === undefined)
          throw new ConnectionError('connector_not_found', 'Connection was not found');
        const record = await this.parseRecord(current, connectionId);
        if (
          expectedOwner &&
          (record.ownerId !== expectedOwner.ownerId ||
            record.ownerAccountId !== expectedOwner.accountId)
        )
          throw new ConnectionError('connector_unauthorized', '授权账号已变化，请重新授权。');
        if (!(await this.isOwner(tenantId, userId, record)))
          throw new ConnectionError('connector_unauthorized', '只有连接所有者可以更新凭据。');
        if (record.status === 'revoked')
          throw new ConnectionError('connector_revoked', '连接已断开，请重新连接账号。');
        const registration = this.registrations.get(record.connectorId);
        const adapter = this.requirePersonalConnector(record.connectorId);
        if (!adapter.personalGrant.updateCredential)
          throw new ConnectionError('connector_unavailable', '此服务不支持直接更新凭据。');
        await this.requireLegacyAuthority(tenantId, connectionId);
        const check = await this.options.captureLegacyUse?.(record.connectorId, {
          tenantId,
          userId
        });
        const credential = await adapter.personalGrant.updateCredential(record.credential, input);
        await check?.();
        if (this.registrations.get(record.connectorId) !== registration)
          throw new ConnectionError('connector_unavailable', '连接插件已停用。');
        if (!(await this.isOwner(tenantId, userId, record)))
          throw new ConnectionError('connector_unauthorized', '当前账号已变化。');
        return {
          ...record,
          credential,
          authorizationMethod:
            authorizationMethod ??
            adapter.personalGrant.defaultAuthorizationMethod ??
            record.authorizationMethod,
          credentialRevision: record.credentialRevision + 1,
          status: 'active',
          expiresAt: null
        };
      }
    );
    return this.viewOf(await this.parseRecord(updated, connectionId));
  }

  /** Apply an owner's changes atomically to the current legacy grant. */
  async grantOperations(
    tenantId: string,
    userId: string,
    connectionId: string,
    operations: readonly string[],
    allowed = true
  ): Promise<ConnectionView> {
    const updated = await this.modifyLegacyRecord(
      tenantId,
      this.keyOf(connectionId),
      async (current) => {
        if (current === undefined)
          throw new ConnectionError('connector_not_found', 'Connection was not found');
        const record = await this.parseRecord(current, connectionId);
        if (!(await this.isOwner(tenantId, userId, record)))
          throw new ConnectionError('connector_unauthorized', '只有连接所有者可以修改授权。');
        if (this.statusOf(record) !== 'active')
          throw new ConnectionError('connector_revoked', '连接当前不可用，请先更新凭据。');
        const adapter = this.requirePersonalConnector(record.connectorId);
        if (
          !operations.length ||
          (allowed &&
            operations.some(
              (operation) => !adapter.operations.some((entry) => entry.id === operation)
            ))
        )
          throw new ConnectionError(
            'connector_scope_insufficient',
            '请求包含当前服务不支持的操作。'
          );
        const grantedOperations = allowed
          ? [...new Set([...record.grantedOperations, ...operations])]
          : record.grantedOperations.filter((id) => !operations.includes(id));
        if (!grantedOperations.length)
          throw new ConnectionError(
            'connector_scope_insufficient',
            '如需停用所有操作，请断开此连接。'
          );
        return { ...record, grantedOperations };
      }
    );
    return this.viewOf(await this.parseRecord(updated, connectionId));
  }

  private async rotate(record: ConnectionRecord): Promise<ConnectionRecord> {
    const adapter = this.requirePersonalConnector(record.connectorId);
    const registration = this.registrations.get(record.connectorId);
    const result = await adapter.personalGrant.refresh(record.credential);
    if (this.registrations.get(record.connectorId) !== registration)
      throw new ConnectionError('connector_unavailable', 'Connector was removed while refreshing');
    if (result.kind === 'expired')
      return {
        ...record,
        status: 'expired',
        expiresAt: record.expiresAt ?? new Date().toISOString()
      };
    return {
      ...record,
      status: 'active',
      credential: result.credential,
      credentialRevision: record.credentialRevision + 1,
      expiresAt: result.expiresAt ?? null
    };
  }

  private async validate(
    tenantId: string,
    userId: string,
    selection: ConnectorSelection,
    record: ConnectionRecord,
    reader?: ConnectorAuthorityReader
  ): Promise<ConnectionUseFacts> {
    const adapter = this.requirePersonalConnector(selection.connectorId);
    await this.subjectId(tenantId, userId, reader);
    const expected = selection.expectedOwner;
    if (expected) {
      // Older device runs sealed an account pin. Only the host's verified migration
      // mapping may translate that reference into today's device owner.
      const matches =
        record.ownerId !== undefined
          ? expected.ownerId !== undefined
            ? expected.ownerId === record.ownerId
            : (await this.options.legacyOwner?.(expected.accountId, reader?.database)) ===
              record.ownerId
          : expected.accountId !== undefined && expected.accountId === record.ownerAccountId;
      if (!matches)
        throw new ConnectionError(
          'connector_unauthorized',
          '连接的授权所有者已变化，请重新选择连接。'
        );
    }
    if (record.connectorId !== selection.connectorId)
      throw new ConnectionError('connector_not_found', 'Connection belongs to a different service');
    if (record.visibility === 'personal' && !(await this.isOwner(tenantId, userId, record, reader)))
      throw new ConnectionError(
        'connector_unauthorized',
        'This external account belongs to another user'
      );
    const status = this.statusOf(record);
    if (status === 'revoked')
      throw new ConnectionError('connector_revoked', 'This connection was disconnected');
    if (status === 'expired')
      throw new ConnectionError(
        'connector_expired',
        `${adapter.personalGrant.title} 授权已失效。请在插件中心打开该插件，选择原账号并点击「重新授权」后重试。`
      );
    if (
      adapter.personalGrant.permissionModule &&
      (
        await readDisabledConnectionModules(
          reader ?? this.store,
          tenantId,
          record.connectionId,
          reader?.database
        )
      ).includes(adapter.personalGrant.permissionModule)
    )
      throw new ConnectionError('connector_scope_insufficient', '此账号已在 KeeCo 停用该模块。');
    if (
      !selection.operations.length ||
      selection.operations.some((op) => !record.grantedOperations.includes(op))
    )
      throw new ConnectionError(
        'connector_scope_insufficient',
        'Connection does not allow the requested operation'
      );
    if (selection.operations.some((op) => !adapter.operations.some((entry) => entry.id === op)))
      throw new ConnectionError('connector_unknown', 'Connector no longer provides this operation');
    await this.requireLegacyAuthority(tenantId, selection.connectionId, reader?.database);
    return {
      connectionId: record.connectionId,
      connectorId: record.connectorId,
      ...ownerReference(record),
      accountLabel: record.accountLabel,
      visibility: record.visibility,
      grantedOperations: [...record.grantedOperations]
    };
  }

  async authorizeUse(
    tenantId: string,
    userId: string,
    selection: ConnectorSelection
  ): Promise<ConnectionUseFacts> {
    return this.validate(
      tenantId,
      userId,
      selection,
      await this.read(tenantId, selection.connectionId)
    );
  }

  /** Prefer a sealed task binding. Without one only a single usable account may be selected. */
  async select(
    tenantId: string,
    userId: string,
    connectorId: string,
    operations: readonly string[],
    connectionId?: string
  ): Promise<ConnectionUseFacts> {
    if (connectionId)
      return this.authorizeUse(tenantId, userId, { connectorId, operations, connectionId });
    const candidates = (
      await this.listAccounts(tenantId, await this.subjectId(tenantId, userId))
    ).filter(
      (view) =>
        view.connectorId === connectorId &&
        view.status === 'active' &&
        operations.every((op) => view.grantedOperations.includes(op))
    );
    if (!candidates.length)
      throw new ConnectionError(
        'connector_connection_required',
        'Connect an account for this service first'
      );
    if (candidates.length > 1)
      throw new ConnectionError(
        'connector_account_selection_required',
        'Choose which connected account to use'
      );
    return this.authorizeUse(tenantId, userId, {
      connectorId,
      operations,
      connectionId: candidates[0]!.connectionId
    });
  }

  /** Secrets cross only into a registered trusted adapter. No credential getter is exposed here. */
  async invoke(
    tenantId: string,
    userId: string,
    selection: ConnectorSelection,
    operationId: string,
    input: Record<string, unknown>,
    context: ConnectorInvokeContext & { revalidateRun?: () => Promise<void> } = {},
    timeoutMs?: number
  ): Promise<Record<string, unknown>> {
    if (!selection.operations.includes(operationId))
      throw new ConnectionError(
        'connector_scope_insufficient',
        'Task binding does not allow this operation'
      );
    const registration = this.registrations.get(selection.connectorId);
    if (!registration || !('operations' in registration.adapter))
      throw new ConnectionError('connector_unknown', 'Service connector is unavailable');
    const adapter = registration.adapter;
    const operation: ConnectorOperation | undefined = adapter.operations.find(
      (entry) => entry.id === operationId
    );
    if (!operation)
      throw new ConnectionError('connector_unknown', 'Connector operation is unavailable');
    if (
      context.operationVersion !== undefined &&
      context.operationVersion !== (operation.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION)
    )
      throw new ConnectionError('connector_operation_updated', '操作已更新，请重新发起');
    let effectMayHaveStarted = false;
    let explicitlyMarked = false;
    const deadline = new AbortController();
    const signal = AbortSignal.any([
      registration.controller.signal,
      deadline.signal,
      ...(context.signal ? [context.signal] : [])
    ]);
    const requestedTimeout =
      timeoutMs ?? adapter.operations.find((op) => op.id === operationId)?.timeoutMs ?? 30_000;
    const timer = setTimeout(
      () => deadline.abort(),
      Number.isFinite(requestedTimeout) ? Math.max(1, Math.min(requestedTimeout, 600_000)) : 30_000
    );
    const selectionForCall = { ...selection, operations: [operationId] };
    const ensureLive = () => {
      if (
        adapter.operations.find((entry) => entry.id === operationId) !== operation ||
        (context.operationVersion !== undefined &&
          context.operationVersion !== (operation.version ?? CONNECTOR_OPERATION_DEFAULT_VERSION))
      )
        throw new ConnectionError('connector_operation_updated', '操作已更新，请重新发起');
      if (signal.aborted)
        throw new ConnectorInvokeError(
          deadline.signal.aborted ? 'connector_timeout' : 'connector_canceled',
          'Connection operation stopped'
        );
    };
    const work = async () => {
      const check = await this.options.captureLegacyUse?.(selection.connectorId, {
        tenantId,
        userId
      });
      ensureLive();
      let record = await this.read(tenantId, selection.connectionId);
      await this.validate(tenantId, userId, selectionForCall, record);
      ensureLive();
      const accountId = await this.subjectId(tenantId, userId);
      const authority = {
        tenantId,
        userId,
        ...this.principal(accountId),
        connectionId: selection.connectionId,
        lifetime: registration.controller.signal,
        revalidate: async (reader?: ConnectorAuthorityReader) => {
          // The Run authority can use the same database. Never re-enter a held host transaction.
          if (!reader) await context.revalidateRun?.();
          await check?.(reader?.host);
          if (
            registration.controller.signal.aborted ||
            this.registrations.get(selection.connectorId) !== registration
          )
            throw new ConnectionError('connector_unavailable', '连接插件已停用。');
          if ((await this.subjectId(tenantId, userId, reader)) !== accountId)
            throw new ConnectionError('connector_unauthorized', '当前账号已变化。');
          const latest = await this.read(tenantId, selection.connectionId, reader);
          await this.validate(tenantId, userId, selectionForCall, latest, reader);
          if (latest.credentialRevision !== record.credentialRevision)
            throw new ConnectionError('connector_expired', '凭据已更新，请重新开始操作。');
        }
      };
      const call = async () => {
        // Nothing has used the credential yet, so one refreshed by another call is taken as is.
        record = await this.read(tenantId, selection.connectionId);
        await authority.revalidate();
        ensureLive();
        if (operation?.effect === 'external-unknown' && operation.effectBoundary !== 'explicit')
          effectMayHaveStarted = true;
        try {
          const output = await adapter.personalGrant.invoke(operationId, record.credential, input, {
            signal,
            authority,
            markEffectStarted: () => {
              // A late continuation must not begin a new write after cancellation.
              ensureLive();
              context.markEffectStarted?.();
              if (operation?.effect === 'external-unknown') {
                explicitlyMarked = true;
                effectMayHaveStarted = true;
              }
            }
          });
          if (operation.effect === 'none') await check?.();
          return output;
        } catch (error) {
          if (
            !explicitlyMarked &&
            error instanceof ConnectorInvokeError &&
            error.executionNotStarted
          )
            effectMayHaveStarted = false;
          throw error;
        }
      };
      try {
        return await call();
      } catch (error) {
        ensureLive();
        const effect = adapter.operations.find((op) => op.id === operationId)?.effect;
        // Unknown writes never replay just because an adapter mentions token expiry.
        if (
          !(error instanceof ConnectorInvokeError) ||
          !error.tokenExpired ||
          effectMayHaveStarted ||
          (effect !== 'none' && !error.executionNotStarted)
        )
          throw error;
        const observedRevision = record.credentialRevision;
        await context.revalidateRun?.();
        const updated = await this.modifyLegacyRecord(
          tenantId,
          this.keyOf(selection.connectionId),
          async (current) => {
            if (current === undefined)
              throw new ConnectionError('connector_not_found', 'Connection was removed');
            const latest = await this.parseRecord(current, selection.connectionId);
            await this.validate(tenantId, userId, selectionForCall, latest);
            ensureLive();
            // A concurrent process already refreshed this generation: use its result.
            if (latest.credentialRevision !== observedRevision) return undefined;
            await check?.();
            const rotated = await this.rotate(latest);
            await this.validate(tenantId, userId, selectionForCall, latest);
            ensureLive();
            return rotated;
          }
        );
        record = await this.parseRecord(updated, selection.connectionId);
        // Check the authoritative record again after the lock and before retrying.
        record = await this.read(tenantId, selection.connectionId);
        await this.validate(tenantId, userId, selectionForCall, record);
        ensureLive();
        return call();
      }
    };
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          onAbort = () => {
            try {
              ensureLive();
            } catch (error) {
              reject(error);
            }
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
    } catch (error) {
      if (effectMayHaveStarted) throw new ConnectorEffectUnknownError();
      if (error instanceof ConnectionError || error instanceof ConnectorInvokeError) throw error;
      // Provider exceptions can contain request headers/tokens. Never surface their message.
      throw new ConnectorInvokeError(
        'connector_invocation_failed',
        'External service request failed'
      );
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
}
