import { ipAllowed } from './ip-allowlist.js';
import type { ServiceAccountAuthority, ServiceAccountPrincipal } from '@keeco/identity';
import type {
  GatewayApiKeyView,
  GatewayKeyError,
  GatewayKeyService,
  GovernedGatewayKeyService
} from '@keeco/model-gateway';

/**
 * P01c C5: `MachineCredentialAuthority` — the thin adapter
 * that turns a presented gateway bearer credential into a machine principal
 * for protocol boundaries (A2A/ACP/E01 consume this shape; they never touch
 * the key store themselves), plus the revalidation and long-run hand-over
 * ports E01 dispatches against.
 *
 * Chain of authority, in order: real `GatewayKeyService.verify` (hash
 * scheme, status, expiry, overlap window; C2), the key must be BOUND to a
 * service account (personal keys are user credentials, not machine ones),
 * the account is RE-READ from the identity authority on every call (a
 * disabled or deleted account — or a suspended owner — fails the NEXT
 * authentication), and the credential's IP allowlist / endpoint scope
 * narrow the request exactly like the legacy gateway contract (empty list =
 * no restriction recorded — the legacy empty-array semantics; the
 * *account's* ceiling applies when the key inherited it).
 *
 * `revalidate` answers "may this SUBJECT, holding this credential
 * REFERENCE, perform requiredOperation in this workspace, NOW?" — from
 * current facts only, never from the request: the query carries no
 * roles/admin and nothing a caller asserts can widen the verdict. A
 * dependency failure is `unavailable` (fail closed), NEVER a cached allow:
 * no decision state exists between calls at all.
 *
 * The subject is ALWAYS `{kind:'service', id: account.id}`. The account
 * owner is attribution, never the running principal — ownerUserId travels
 * only as a fact on the account. The plaintext token lives in this call's
 * memory and nowhere else; failure records carry ids and codes only.
 */

export type MachineCredentialRejectionCode =
  | 'machine_credential_required'
  | 'machine_credential_invalid'
  | 'machine_credential_ip_rejected'
  | 'machine_credential_endpoint_rejected'
  | 'machine_credential_account_inactive'
  | 'machine_credential_unavailable';

export class MachineCredentialError extends Error {
  constructor(
    readonly kind: 'invalid' | 'unavailable',
    readonly code: MachineCredentialRejectionCode,
    message: string
  ) {
    super(message);
    this.name = 'MachineCredentialError';
  }
}

export interface MachineCredentialRequest {
  /** Raw Authorization header value, or null when absent. */
  readonly bearer: string | null;
  /** Connecting peer address; required once an IP allowlist is recorded. */
  readonly remoteAddress?: string | null;
  /** Request path the credential is being exercised against. */
  readonly endpoint?: string | null;
}

export interface MachineCredential {
  readonly subjectKind: 'service';
  readonly subjectId: string;
  readonly tenantId: string;
  readonly credentialId: string;
  readonly authenticationMethod: 'http-api-key';
  /** Effective key scopes (C2 jsonb convention) — the credential's ceiling. */
  readonly credentialScopes: Record<string, unknown>;
  readonly account: ServiceAccountPrincipal;
}

export interface MachineCredentialAuthority {
  authenticate(request: MachineCredentialRequest): Promise<MachineCredential>;
  /** §4 revalidation: current-facts verdict for a held credential reference. */
  revalidate(query: MachineRevalidateQuery): Promise<MachineRevalidateDecision>;
  /** §5 long-run hand-over: the verified successor of a held credential. */
  resolveCredentialReplacement(
    query: CredentialReplacementQuery
  ): Promise<CredentialReplacementDecision>;
}

/**
 * §4 revalidation query. Deliberately carries NO roles/admin/claims: the
 * verdict is computed from database facts (account, owner, key, scopes)
 * only, so a caller cannot widen it by asserting anything.
 */
export interface MachineRevalidateQuery {
  readonly tenantId: string;
  readonly workspaceId?: string | null;
  readonly subject: { readonly kind: string; readonly id: string };
  readonly credentialId: string;
  readonly requiredOperation: string;
  readonly resource?: {
    readonly endpoint?: string | null;
    readonly remoteAddress?: string | null;
  };
}

export type MachineRevalidateDenyReason =
  | 'subject_not_service'
  | 'account_not_found'
  | 'account_disabled'
  | 'owner_inactive'
  | 'workspace_out_of_scope'
  | 'credential_not_found'
  | 'credential_not_bound'
  | 'credential_revoked'
  | 'credential_expired'
  | 'credential_rotation_due'
  | 'operation_not_granted'
  | 'endpoint_not_permitted'
  | 'address_not_permitted';

export type MachineRevalidateDecision =
  | {
      readonly decision: 'allow';
      readonly subjectId: string;
      readonly tenantId: string;
      readonly credentialId: string;
      /** The account revision the verdict was computed from. */
      readonly revision: number;
      /** Effective granted operations: account scopes ∩ key scopes. */
      readonly scopes: readonly string[];
      readonly account: ServiceAccountPrincipal;
    }
  | { readonly decision: 'deny'; readonly reason: MachineRevalidateDenyReason }
  /** A dependency failed: fail closed, never a cached allow. */
  | { readonly decision: 'unavailable'; readonly reason: string };

export interface CredentialReplacementQuery {
  readonly tenantId: string;
  readonly subject: { readonly kind: string; readonly id: string };
  /** The credential the run binding holds (a key id, never a token). */
  readonly heldCredentialId: string;
  /**
   * Optional explicit successor nomination. It must equal the stored
   * `replacement_key_id` of the held credential — anything else is
   * rejected — so omitting it and letting the stored link decide is the
   * normal path.
   */
  readonly proposedCredentialId?: string | null;
}

export type CredentialReplacementDecision =
  | {
      readonly decision: 'replace';
      readonly heldCredentialId: string;
      readonly replacement: GatewayApiKeyView;
    }
  | {
      /** Recoverable rejection: recorded, the run stays pending. */
      readonly decision: 'rejected';
      readonly reason: string;
      readonly recorded: boolean;
    };

/** Legacy scope.Allows: empty = unrestricted; exact or prefix wildcard, case-insensitive. */
function scopeAllows(values: readonly string[], want: string): boolean {
  if (values.length === 0) return true;
  const target = want.trim().toLowerCase();
  return values.some((raw) => {
    const value = raw.trim().toLowerCase();
    if (value === '') return false;
    if (value === target) return true;
    if (value.endsWith('*')) return target.startsWith(value.slice(0, -1));
    return false;
  });
}

function keyScopeArray(scopes: Record<string, unknown>, key: string): string[] {
  const value = scopes[key];
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

/** Strict set intersection for explicit operation grants: an empty side grants nothing. */
function intersectOperationScopes(
  accountScopes: readonly string[],
  keyScopes: readonly string[]
): string[] {
  if (accountScopes.length === 0 || keyScopes.length === 0) return [];
  const allowed = new Set(accountScopes.map((value) => value.trim()).filter(Boolean));
  const seen = new Set<string>();
  const effective: string[] = [];
  for (const raw of keyScopes) {
    const value = raw.trim();
    if (!value || !allowed.has(value) || seen.has(value)) continue;
    seen.add(value);
    effective.push(value);
  }
  return effective;
}

/**
 * Bounded, sanitized authentication-failure log: ids, codes and
 * timestamps only — the presented token NEVER enters a record, and the ring
 * drops the oldest entry at capacity so a flood cannot grow it. This is
 * observability, not an authority: no decision reads it.
 */
export interface MachineCredentialFailureEntry {
  readonly at: string;
  readonly phase: 'authenticate' | 'revalidate' | 'replacement';
  readonly code: string;
  readonly tenantId?: string;
  readonly credentialId?: string;
  readonly subjectId?: string;
}

export class MachineCredentialFailureLog {
  readonly entries: readonly MachineCredentialFailureEntry[];

  constructor(readonly capacity = 256) {
    this.entries = [];
  }

  record(entry: MachineCredentialFailureEntry): void {
    const mutable = this.entries as MachineCredentialFailureEntry[];
    mutable.push(entry);
    if (this.entries.length > this.capacity) {
      mutable.splice(0, this.entries.length - this.capacity);
    }
  }
}

export function createMachineCredentialAuthority(deps: {
  /** The one key authority; already wired with the account reader. */
  keys: Pick<GatewayKeyService, 'verify' | 'inspect' | 'verifyRotationLink'>;
  /** Identity account facts, re-read per authentication. */
  accounts: ServiceAccountAuthority;
  /** Optional durable rejection recorder for the long-run hand-over. */
  governed?: Pick<GovernedGatewayKeyService, 'recordRotationLinkRejection'>;
  /** Optional bounded, sanitized failure log. */
  failureLog?: MachineCredentialFailureLog;
  now?: () => Date;
}): MachineCredentialAuthority {
  const now = deps.now ?? (() => new Date());
  const fail = (
    phase: MachineCredentialFailureEntry['phase'],
    code: string,
    facts: { tenantId?: string; credentialId?: string; subjectId?: string }
  ): void => {
    deps.failureLog?.record({ at: now().toISOString(), phase, code, ...facts });
  };
  /** Re-read the account; a dependency failure is unavailable, not invalid. */
  const readAccount = async (
    tenantId: string,
    subjectId: string,
    workspaceId?: string | null
  ): Promise<ServiceAccountPrincipal | null> => {
    try {
      return await deps.accounts.read({
        tenantId,
        subjectId,
        ...(workspaceId !== undefined && workspaceId !== null ? { workspaceId: workspaceId } : {})
      });
    } catch {
      throw new MachineCredentialError(
        'unavailable',
        'machine_credential_unavailable',
        'The account authority is unavailable.'
      );
    }
  };
  return {
    async authenticate(request): Promise<MachineCredential> {
      const header = request.bearer?.trim() ?? '';
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      const token = match?.[1];
      if (token === undefined) {
        fail('authenticate', 'machine_credential_required', {});
        throw new MachineCredentialError(
          'invalid',
          'machine_credential_required',
          'A bearer gateway API key is required.'
        );
      }
      let view: GatewayApiKeyView;
      try {
        view = await deps.keys.verify(token);
      } catch (error) {
        if (
          error instanceof Error &&
          (error as GatewayKeyError).code === 'gateway_key_unavailable'
        ) {
          fail('authenticate', 'machine_credential_unavailable', {});
          throw new MachineCredentialError(
            'unavailable',
            'machine_credential_unavailable',
            'The gateway key authority is unavailable.'
          );
        }
        // Scrubbed failure: the verifier's code says why, never the token.
        const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
        fail('authenticate', code, {});
        throw new MachineCredentialError(
          'invalid',
          'machine_credential_invalid',
          `Gateway credential rejected (${code}).`
        );
      }
      if (!view.serviceAccountId || view.recoverable) {
        fail('authenticate', 'machine_credential_invalid', { tenantId: view.tenantId });
        throw new MachineCredentialError(
          'invalid',
          'machine_credential_invalid',
          'A machine credential is required for this protocol.'
        );
      }
      const account = await readAccount(view.tenantId, view.serviceAccountId);
      if (!account || account.status !== 'active' || account.owner.status !== 'active') {
        fail('authenticate', 'machine_credential_account_inactive', {
          tenantId: view.tenantId,
          ...(account ? { subjectId: account.id } : {}),
          credentialId: view.id
        });
        throw new MachineCredentialError(
          'invalid',
          'machine_credential_account_inactive',
          'The credential is not bound to an active service account with a live owner.'
        );
      }
      const remoteAddress = request.remoteAddress ?? null;
      const ipAllowlist = keyScopeArray(view.scopes, 'ipAllowlist');
      if (
        !ipAllowed(account.ipAllowlist, remoteAddress) ||
        !ipAllowed(ipAllowlist, remoteAddress)
      ) {
        fail('authenticate', 'machine_credential_ip_rejected', {
          tenantId: view.tenantId,
          credentialId: view.id
        });
        throw new MachineCredentialError(
          'invalid',
          'machine_credential_ip_rejected',
          'The credential is not valid for this address.'
        );
      }
      const endpointScope = keyScopeArray(view.scopes, 'endpoints');
      if (request.endpoint !== undefined && request.endpoint !== null) {
        if (
          !scopeAllows(account.endpointScope, request.endpoint) ||
          !scopeAllows(endpointScope, request.endpoint)
        ) {
          fail('authenticate', 'machine_credential_endpoint_rejected', {
            tenantId: view.tenantId,
            credentialId: view.id
          });
          throw new MachineCredentialError(
            'invalid',
            'machine_credential_endpoint_rejected',
            'The credential is not valid for this endpoint.'
          );
        }
      }
      return {
        // The machine subject is the ACCOUNT — never its owner.
        subjectKind: 'service',
        subjectId: account.id,
        tenantId: view.tenantId,
        credentialId: view.id,
        authenticationMethod: 'http-api-key',
        credentialScopes: view.scopes,
        account
      };
    },

    async revalidate(query): Promise<MachineRevalidateDecision> {
      // No request-supplied claims participate: everything below is read
      // from the account authority and the key authority, right now.
      if (query.subject.kind !== 'service') {
        return { decision: 'deny', reason: 'subject_not_service' };
      }
      let account: ServiceAccountPrincipal | null;
      try {
        account = await readAccount(
          query.tenantId,
          query.subject.id,
          query.workspaceId ?? undefined
        );
      } catch (error) {
        if (error instanceof MachineCredentialError) {
          fail('revalidate', 'machine_credential_unavailable', {
            tenantId: query.tenantId,
            subjectId: query.subject.id,
            credentialId: query.credentialId
          });
          return { decision: 'unavailable', reason: 'account authority unavailable' };
        }
        throw error;
      }
      if (!account) {
        fail('revalidate', 'account_not_found', {
          tenantId: query.tenantId,
          subjectId: query.subject.id
        });
        return { decision: 'deny', reason: 'account_not_found' };
      }
      if (account.status !== 'active') {
        fail('revalidate', 'account_disabled', { tenantId: query.tenantId, subjectId: account.id });
        return { decision: 'deny', reason: 'account_disabled' };
      }
      if (account.owner.status !== 'active') {
        fail('revalidate', 'owner_inactive', { tenantId: query.tenantId, subjectId: account.id });
        return { decision: 'deny', reason: 'owner_inactive' };
      }
      if (query.workspaceId != null && account.workspaceAllowed === false) {
        fail('revalidate', 'workspace_out_of_scope', {
          tenantId: query.tenantId,
          subjectId: account.id
        });
        return { decision: 'deny', reason: 'workspace_out_of_scope' };
      }
      let view: GatewayApiKeyView;
      try {
        view = await deps.keys.inspect(query.tenantId, query.credentialId);
      } catch (error) {
        const code = (error as GatewayKeyError)?.code;
        if (code === 'gateway_key_not_found') {
          fail('revalidate', 'credential_not_found', {
            tenantId: query.tenantId,
            credentialId: query.credentialId
          });
          return { decision: 'deny', reason: 'credential_not_found' };
        }
        if (
          code === 'gateway_key_revoked' ||
          code === 'gateway_key_expired' ||
          code === 'gateway_key_rotation_due'
        ) {
          // Revoked-vs-account-disabled is indistinguishable at the key
          // service by design (P09 parity): the account was just re-read
          // active, so a 'revoked' here is the key's own state.
          fail('revalidate', code, {
            tenantId: query.tenantId,
            credentialId: query.credentialId
          });
          return {
            decision: 'deny',
            reason:
              code === 'gateway_key_revoked'
                ? 'credential_revoked'
                : code === 'gateway_key_expired'
                  ? 'credential_expired'
                  : 'credential_rotation_due'
          };
        }
        if (code === 'gateway_key_unavailable') {
          fail('revalidate', 'machine_credential_unavailable', {
            tenantId: query.tenantId,
            credentialId: query.credentialId
          });
          return { decision: 'unavailable', reason: 'key authority unavailable' };
        }
        fail('revalidate', 'machine_credential_unavailable', {
          tenantId: query.tenantId,
          credentialId: query.credentialId
        });
        return { decision: 'unavailable', reason: 'key authority failure' };
      }
      if (view.serviceAccountId !== query.subject.id) {
        fail('revalidate', 'credential_not_bound', {
          tenantId: query.tenantId,
          credentialId: query.credentialId
        });
        return { decision: 'deny', reason: 'credential_not_bound' };
      }
      // A key NARROWED to fewer workspaces than the account constrains the
      // revalidation the same way (legacy empty = no restriction recorded).
      if (query.workspaceId != null) {
        const keyWorkspaces = keyScopeArray(view.scopes, 'workspaces');
        if (keyWorkspaces.length > 0 && !keyWorkspaces.includes(query.workspaceId)) {
          fail('revalidate', 'workspace_out_of_scope', {
            tenantId: query.tenantId,
            subjectId: account.id
          });
          return { decision: 'deny', reason: 'workspace_out_of_scope' };
        }
      }
      // Effective grants are the INTERSECTION of current facts: account
      // scopes ∩ key scopes. Unlike the legacy boundary dimensions, an
      // empty operation set allows NOTHING on the protocol path — protocol
      // access is an explicit grant, never an unrecorded default.
      const effective = intersectOperationScopes(
        account.scopes,
        keyScopeArray(view.scopes, 'names')
      );
      if (!effective.includes(query.requiredOperation.trim())) {
        fail('revalidate', 'operation_not_granted', {
          tenantId: query.tenantId,
          subjectId: account.id,
          credentialId: query.credentialId
        });
        return { decision: 'deny', reason: 'operation_not_granted' };
      }
      const resource = query.resource;
      if (resource?.endpoint != null) {
        if (
          !scopeAllows(account.endpointScope, resource.endpoint) ||
          !scopeAllows(keyScopeArray(view.scopes, 'endpoints'), resource.endpoint)
        ) {
          fail('revalidate', 'endpoint_not_permitted', {
            tenantId: query.tenantId,
            credentialId: query.credentialId
          });
          return { decision: 'deny', reason: 'endpoint_not_permitted' };
        }
      }
      if (resource?.remoteAddress !== undefined) {
        const remoteAddress = resource.remoteAddress ?? null;
        if (
          !ipAllowed(account.ipAllowlist, remoteAddress) ||
          !ipAllowed(keyScopeArray(view.scopes, 'ipAllowlist'), remoteAddress)
        ) {
          fail('revalidate', 'address_not_permitted', {
            tenantId: query.tenantId,
            credentialId: query.credentialId
          });
          return { decision: 'deny', reason: 'address_not_permitted' };
        }
      }
      return {
        decision: 'allow',
        subjectId: account.id,
        tenantId: query.tenantId,
        credentialId: query.credentialId,
        revision: account.revision,
        scopes: effective,
        account
      };
    },

    async resolveCredentialReplacement(query): Promise<CredentialReplacementDecision> {
      if (query.subject.kind !== 'service') {
        return { decision: 'rejected', reason: 'subject_not_service', recorded: false };
      }
      let verdict: Awaited<ReturnType<typeof deps.keys.verifyRotationLink>>;
      try {
        // The hand-over target defaults to the STORED successor: an explicit
        // nomination must match it exactly, so nothing a run asserts can
        // steer the hand-over where the governed rotate did not record it.
        verdict = await deps.keys.verifyRotationLink({
          tenantId: query.tenantId,
          subjectId: query.subject.id,
          heldCredentialId: query.heldCredentialId,
          proposedCredentialId: query.proposedCredentialId ?? null
        });
      } catch {
        // The key authority itself failed: reject WITHOUT recording — this
        // is an availability flap, not a rotation fact; the next attempt
        // re-assesses everything from current facts.
        fail('replacement', 'machine_credential_unavailable', {
          tenantId: query.tenantId,
          subjectId: query.subject.id,
          credentialId: query.heldCredentialId
        });
        return { decision: 'rejected', reason: 'key_authority_unavailable', recorded: false };
      }
      if (verdict.ok) {
        return {
          decision: 'replace',
          heldCredentialId: query.heldCredentialId,
          replacement: verdict.replacement
        };
      }
      fail('replacement', verdict.reason, {
        tenantId: query.tenantId,
        subjectId: query.subject.id,
        credentialId: query.heldCredentialId
      });
      let recorded = false;
      if (deps.governed) {
        try {
          await deps.governed.recordRotationLinkRejection({
            tenantId: query.tenantId,
            subjectId: query.subject.id,
            heldCredentialId: query.heldCredentialId,
            proposedCredentialId: verdict.proposedCredentialId ?? null,
            reason: verdict.reason
          });
          recorded = true;
        } catch {
          // The rejection record is durability, not the verdict: the
          // hand-over stays rejected either way.
        }
      }
      return { decision: 'rejected', reason: verdict.reason, recorded };
    }
  };
}
