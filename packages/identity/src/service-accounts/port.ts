import type { DirectoryTx } from '../role-directory.js';
import type {
  ServiceAccountGrant,
  ServiceAccountOwnerFact,
  ServiceAccountRecord,
  ServiceAccountWriteInput
} from './types.js';

/**
 * Service-account persistence port. Same discipline as the role directory:
 * mutations run ONLY inside a caller transaction (an authority write that can
 * half-commit outside one is not an authority), reads accept one optionally
 * so governance can re-read inside the locked transaction.
 *
 * Owner validation is the STORE's job: a write lands only while the owner is
 * an active user of the account's tenant. A blank owner input MUST be
 * resolved to the acting user by the SERVICE before the store is called; the
 * store never invents an owner.
 */
export interface ServiceAccountStore {
  create(input: ServiceAccountWriteInput, tx: DirectoryTx): Promise<ServiceAccountRecord>;
  update(
    id: string,
    input: ServiceAccountWriteInput,
    tx: DirectoryTx
  ): Promise<ServiceAccountRecord>;
  list(tenantId: string): Promise<ServiceAccountRecord[]>;
  get(tenantId: string, id: string, tx?: DirectoryTx): Promise<ServiceAccountRecord | null>;
  /** Active accounts only; disabled/unknown/foreign-tenant → null. */
  authorize(tenantId: string, id: string, tx?: DirectoryTx): Promise<ServiceAccountGrant | null>;
  /**
   * Plan §4 authority read: the composite tenant+subject lookup with the
   * owner-join facts and the workspace boundary verdict baked in. This is
   * the ONLY shape machine revalidation consumes; a global subjectId query
   * does not exist on this port.
   */
  readPrincipal(query: ServiceAccountReadQuery): Promise<ServiceAccountPrincipal | null>;
}

/**
 * SDK-independent read port for machine-credential consumers:
 * the gateway resolves an authenticated key's bound account facts through
 * this shape without importing the identity package. `read` is an internal
 * authority lookup, not a user-facing route: callers arrive with an already
 * authenticated credential, so there is deliberately no api.manage gate here.
 *
 * The lookup is COMPOSITE — tenant AND subjectId (plus the optional
 * workspace context). A bare global subjectId query is structurally
 * impossible: stores key every access on `tenant_id = $1 AND id = $2`, so a
 * colliding id in another tenant reads as unknown, never as that tenant's
 * account.
 */
export interface ServiceAccountReadQuery {
  readonly tenantId: string;
  readonly subjectId: string;
  /**
   * Workspace context of the caller's question. When present, the principal
   * carries `workspaceAllowed`: the workspaceScope boundary verdict with the
   * legacy empty-array semantics (empty scope = no restriction recorded).
   */
  readonly workspaceId?: string;
}

/** Account facts a credential consumer needs; `status` is always re-read. */
export interface ServiceAccountPrincipal {
  readonly kind: 'service';
  readonly id: string;
  readonly tenantId: string;
  readonly status: 'active' | 'disabled';
  readonly revision: number;
  readonly ownerUserId: string;
  /** Owner liveness fact (plan §4: revalidation needs the owner's status). */
  readonly owner: ServiceAccountOwnerFact;
  readonly scopes: readonly string[];
  readonly endpointScope: readonly string[];
  readonly modelScope: readonly string[];
  readonly workspaceScope: readonly string[];
  readonly ipAllowlist: readonly string[];
  /**
   * Workspace boundary verdict for `query.workspaceId`: null when the query
   * carried none. True when workspaceScope is empty (no restriction
   * recorded) or explicitly lists the workspace; false otherwise.
   */
  readonly workspaceAllowed: boolean | null;
}

export interface ServiceAccountAuthority {
  read(query: ServiceAccountReadQuery): Promise<ServiceAccountPrincipal | null>;
}
