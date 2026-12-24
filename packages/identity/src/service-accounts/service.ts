import {
  AuthorizationUnavailableError,
  type AuthorizationActor,
  type IdentityAuthorizationService
} from '../authorization-service.js';
import type { IdentityAuditWriter, IdentityTransactor } from '../role-directory.js';
import type {
  ServiceAccountAuthority,
  ServiceAccountPrincipal,
  ServiceAccountStore
} from './port.js';
import type { ServiceAccountRecord, ServiceAccountWriteInput } from './types.js';
import { ServiceAccountError, cleanScopeStrings, normalizeServiceAccountStatus } from './types.js';

/**
 * Service-account governance. Legacy parity:
 *
 * - every operation is gated `api.manage` through the identity permission
 *   authority (the legacy handler gate + the AuthorizeKeyManagement check);
 * - create/update run in ONE transaction with their audit record: an audit
 *   failure rolls the mutation back, exactly like role replacement;
 * - the account never validates its own owner in the service: the store's
 *   owner-checked write is the authority;
 * - the service principal exposed to credential consumers is the ACCOUNT
 *   (`{kind:'service', id}`), never the owner — owner is attribution only.
 *
 * The service deliberately normalizes input BEFORE the store (name/description
 * trimmed, status normalized, scope arrays cleaned via the legacy
 * cleanStrings semantics) and defaults a blank owner to the acting user, so
 * both stores receive one canonical payload.
 */

export interface ServiceAccountDeps {
  /** Account persistence; writes ride the transactor below. */
  store: ServiceAccountStore;
  /** Permission authority for the api.manage gate. */
  authorization: IdentityAuthorizationService;
  transactor: IdentityTransactor;
  audit: IdentityAuditWriter;
  now?: () => Date;
}

function isUnavailable(error: unknown): error is AuthorizationUnavailableError {
  return error instanceof AuthorizationUnavailableError;
}

export class ServiceAccountService {
  private readonly store: ServiceAccountStore;
  private readonly authorization: IdentityAuthorizationService;
  private readonly transactor: IdentityTransactor;
  private readonly audit: IdentityAuditWriter;
  private readonly now: () => Date;
  private closedFlag = false;
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(deps: ServiceAccountDeps) {
    this.store = deps.store;
    this.authorization = deps.authorization;
    this.transactor = deps.transactor;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date());
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting new work; in-flight calls still settle. */
  close(): void {
    this.closedFlag = true;
  }

  /** Resolves when every admitted call has settled. */
  drain(): Promise<void> {
    if (this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  private assertOpen(): void {
    if (this.closedFlag)
      throw new ServiceAccountError(
        'unavailable',
        'service_closed',
        'Service account service is closed'
      );
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        for (const resolve of this.idle.splice(0)) resolve();
      }
    }
  }

  /** The api.manage gate; every negative is forbidden, unavailable throws. */
  private async requireManage(actor: AuthorizationActor): Promise<void> {
    this.assertOpen();
    let decision;
    try {
      decision = await this.authorization.authorize({
        subjectId: actor.userId,
        scope: { kind: 'tenant', tenantId: actor.tenantId },
        permission: 'api.manage'
      });
    } catch (error) {
      if (isUnavailable(error)) {
        throw new ServiceAccountError('unavailable', 'identity_unavailable', error.message);
      }
      throw error;
    }
    if (!decision.allowed) {
      throw new ServiceAccountError(
        'forbidden',
        'api_manage_required',
        'API management permission is required.'
      );
    }
  }

  /** Legacy cleanStrings + status normalization + blank-name rejection. */
  private canonical(
    actor: AuthorizationActor,
    input: ServiceAccountWriteInput
  ): ServiceAccountWriteInput {
    const name = input.name.trim();
    const tenantId = input.tenantId.trim();
    if (name === '' || tenantId === '') {
      throw new ServiceAccountError(
        'invalid',
        'invalid_service_account_request',
        'Service account name and tenant are required.'
      );
    }
    if (tenantId !== actor.tenantId) {
      throw new ServiceAccountError(
        'forbidden',
        'api_manage_required',
        'Cross-tenant service account management is forbidden.'
      );
    }
    return {
      tenantId,
      name,
      description: (input.description ?? '').trim(),
      ownerUserId: (input.ownerUserId ?? '').trim() || actor.userId,
      status: normalizeServiceAccountStatus(input.status),
      scopes: cleanScopeStrings(input.scopes ?? []),
      endpointScope: cleanScopeStrings(input.endpointScope ?? []),
      modelScope: cleanScopeStrings(input.modelScope ?? []),
      workspaceScope: cleanScopeStrings(input.workspaceScope ?? []),
      ipAllowlist: cleanScopeStrings(input.ipAllowlist ?? [])
    };
  }

  async create(
    actor: AuthorizationActor,
    input: ServiceAccountWriteInput
  ): Promise<ServiceAccountRecord> {
    return this.track(async () => {
      await this.requireManage(actor);
      const canonical = this.canonical(actor, input);
      return this.transactor.within(async (tx) => {
        const created = await this.store.create(canonical, tx);
        await this.audit.record(
          {
            tenantId: created.tenantId,
            actorUserId: actor.userId,
            action: 'identity.service_accounts.create',
            resourceType: 'service_account',
            resourceId: created.id,
            payload: { name: created.name, ownerUserId: created.ownerUserId },
            at: this.now().toISOString()
          },
          tx
        );
        return created;
      });
    });
  }

  async update(
    actor: AuthorizationActor,
    id: string,
    input: ServiceAccountWriteInput
  ): Promise<ServiceAccountRecord> {
    return this.track(async () => {
      await this.requireManage(actor);
      if (id.trim() === '') {
        throw new ServiceAccountError(
          'invalid',
          'invalid_service_account_request',
          'Service account id is required.'
        );
      }
      const canonical = this.canonical(actor, input);
      return this.transactor.within(async (tx) => {
        const updated = await this.store.update(id, canonical, tx);
        await this.audit.record(
          {
            tenantId: updated.tenantId,
            actorUserId: actor.userId,
            action: 'identity.service_accounts.update',
            resourceType: 'service_account',
            resourceId: updated.id,
            payload: {
              name: updated.name,
              ownerUserId: updated.ownerUserId,
              status: updated.status,
              revision: updated.revision
            },
            at: this.now().toISOString()
          },
          tx
        );
        return updated;
      });
    });
  }

  async list(actor: AuthorizationActor): Promise<ServiceAccountRecord[]> {
    return this.track(async () => {
      await this.requireManage(actor);
      return this.store.list(actor.tenantId);
    });
  }

  /**
   * Machine-credential read port: the composite tenant+subject
   * lookup through the store's `readPrincipal`, re-read on EVERY call, so a
   * disabled account, a stale revision or a suspended owner is visible to
   * the next authentication/revalidation. Not user-facing — no api.manage
   * gate. Reads are admitted like writes so plugin disposal converges over
   * in-flight authentications too.
   */
  readonly authority: ServiceAccountAuthority = {
    read: (query): Promise<ServiceAccountPrincipal | null> =>
      this.track(() => this.store.readPrincipal(query))
  };
}
