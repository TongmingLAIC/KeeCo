import { randomBytes } from 'node:crypto';
import type { AcpTransportPrincipal } from './authz.js';

/**
 * C4 admission for stdio connections (P01c §4 ACP, P25c round 3).
 *
 * A stdio connection must not become a trusted-local principal merely by
 * being a local process. The TRUSTED HOST (the process that owns the stdio
 * pair — the bootstrap / spawning side) mints an opaque admission handle
 * out-of-band and hands it to the agent role with the connection. The handle
 * never travels the protocol stream, so no peer payload can forge, read or
 * overwrite it; resolution binds the handle to ONE connection with an
 * expiry, and every session operation re-validates that binding.
 *
 * The resolved grant carries the acting subject plus either named
 * credential references (resolved by the host at use time — values never
 * appear here) or a user-session reference. This in-process authority is
 * the single point where handles are minted and validated; when E01 lands
 * the `acp-host-grant` principal source, cross-process minting/validation
 * replaces this single point (see P25c.md wiring list).
 */

/** Subject a trusted host admits for one connection. */
export interface AcpAdmissionSubject {
  readonly kind: 'user' | 'service';
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  /**
   * Named credential references for the host's CredentialInjector (minimal
   * injection by name; secret VALUES are resolved host-side, never stored).
   */
  readonly credentialRefs?: readonly string[];
  /** Business user-session reference when the subject is a live session. */
  readonly sessionRef?: string | null;
}

/** One admitted connection grant: opaque handle + subject + expiry. */
export interface AcpAdmissionGrant {
  /** Opaque, unguessable; never appears on the protocol stream. */
  readonly handle: string;
  readonly subject: AcpAdmissionSubject;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

/** Why a handle failed to resolve or revalidate. */
export type AcpAdmissionFailure =
  'unknown-handle' | 'expired' | 'already-claimed' | 'connection-mismatch' | 'revoked';

export type AcpAdmissionResolution =
  | { readonly ok: true; readonly grant: AcpAdmissionGrant }
  | { readonly ok: false; readonly reason: AcpAdmissionFailure };

export interface AcpAdmissionAuthorityOptions {
  readonly now?: () => Date;
  /** Default admission lifetime (default 60s; connections revalidate per op). */
  readonly defaultTtlMs?: number;
  /** Bound on live grants so minting cannot grow memory without limit. */
  readonly maxLiveGrants?: number;
}

interface LiveAdmission {
  readonly grant: AcpAdmissionGrant;
  /** Consumed by the single claim; bound to the connection id by `bind`. */
  claimed: boolean;
  boundConnectionId: string | null;
  revoked: boolean;
}

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_LIVE = 1_024;

/**
 * In-process admission authority owned by the trusted host. Not a durable
 * grant store: admission binds LIVE connections with expiry — restart
 * invalidates every outstanding handle (fail closed, mint again).
 */
export class AcpAdmissionAuthority {
  private readonly grants = new Map<string, LiveAdmission>();
  private readonly now: () => Date;
  private readonly defaultTtlMs: number;
  private readonly maxLiveGrants: number;

  constructor(options: AcpAdmissionAuthorityOptions = {}) {
    this.now = options.now ?? (() => new Date());
    const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0)
      throw new Error('acp admission: defaultTtlMs must be a positive finite number');
    const maxLiveGrants = options.maxLiveGrants ?? DEFAULT_MAX_LIVE;
    if (!Number.isInteger(maxLiveGrants) || maxLiveGrants < 1)
      throw new Error('acp admission: maxLiveGrants must be a positive integer');
    this.defaultTtlMs = defaultTtlMs;
    this.maxLiveGrants = maxLiveGrants;
  }

  private isExpired(expiresAt: Date): boolean {
    const nowMs = this.now().getTime();
    const expiresAtMs = expiresAt.getTime();
    return !Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
  }

  /** Mints a fresh single-claim handle for a subject (host-side only). */
  mint(input: { subject: AcpAdmissionSubject; ttlMs?: number }): AcpAdmissionGrant {
    if (
      (input.subject.kind !== 'user' && input.subject.kind !== 'service') ||
      typeof input.subject.id !== 'string' ||
      input.subject.id.length === 0 ||
      typeof input.subject.tenantId !== 'string' ||
      input.subject.tenantId.length === 0 ||
      typeof input.subject.workspaceId !== 'string' ||
      input.subject.workspaceId.length === 0
    )
      throw new Error('acp admission: subject must carry kind/id/tenantId/workspaceId');
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      throw new Error('acp admission: ttlMs must be a positive finite number');
    const issuedAt = this.now();
    const expiresAt = new Date(issuedAt.getTime() + ttlMs);
    if (!Number.isFinite(issuedAt.getTime()) || !Number.isFinite(expiresAt.getTime()))
      throw new Error('acp admission: ttlMs produces an invalid expiration timestamp');
    if (this.grants.size >= this.maxLiveGrants) this.sweep();
    if (this.grants.size >= this.maxLiveGrants)
      throw new Error(
        `acp admission: live grant bound reached (${this.maxLiveGrants}); revoke or let expire before minting`
      );
    const grant: AcpAdmissionGrant = Object.freeze({
      handle: randomBytes(32).toString('base64url'),
      subject: Object.freeze({
        ...input.subject,
        ...(input.subject.credentialRefs
          ? { credentialRefs: Object.freeze([...input.subject.credentialRefs]) }
          : {}),
        ...(input.subject.sessionRef !== undefined ? { sessionRef: input.subject.sessionRef } : {})
      }),
      issuedAt,
      expiresAt
    });
    this.grants.set(grant.handle, {
      grant,
      claimed: false,
      boundConnectionId: null,
      revoked: false
    });
    return grant;
  }

  /**
   * Claims a handle: validates unknown/expired/revoked and consumes the
   * SINGLE claim. Binding to the connection id happens in a second step
   * (`bind`) once that id exists; until then `revalidate` refuses the handle
   * for every connection, so a handle can never authorize two connections.
   */
  claim(handle: string): AcpAdmissionResolution {
    const live = this.grants.get(handle);
    if (!live || live.revoked) return { ok: false, reason: live ? 'revoked' : 'unknown-handle' };
    if (live.claimed) return { ok: false, reason: 'already-claimed' };
    if (this.isExpired(live.grant.expiresAt)) return { ok: false, reason: 'expired' };
    live.claimed = true;
    return { ok: true, grant: live.grant };
  }

  /** Binds a CLAIMED handle to exactly one connection id. */
  bind(handle: string, connectionId: string): AcpAdmissionResolution {
    const live = this.grants.get(handle);
    if (!live || live.revoked) return { ok: false, reason: live ? 'revoked' : 'unknown-handle' };
    if (!live.claimed) return { ok: false, reason: 'connection-mismatch' };
    if (live.boundConnectionId !== null) return { ok: false, reason: 'connection-mismatch' };
    if (this.isExpired(live.grant.expiresAt)) return { ok: false, reason: 'expired' };
    live.boundConnectionId = connectionId;
    return { ok: true, grant: live.grant };
  }

  /** Per-operation revalidation: the binding and the expiry, every time. */
  revalidate(handle: string, connectionId: string): AcpAdmissionResolution {
    const live = this.grants.get(handle);
    if (!live || live.revoked) return { ok: false, reason: live ? 'revoked' : 'unknown-handle' };
    if (live.boundConnectionId !== connectionId || live.boundConnectionId === null)
      return { ok: false, reason: 'connection-mismatch' };
    if (this.isExpired(live.grant.expiresAt)) return { ok: false, reason: 'expired' };
    return { ok: true, grant: live.grant };
  }

  /** Invalidates a handle (connection close, subject logout, revocation). */
  revoke(handle: string): void {
    const live = this.grants.get(handle);
    if (live) {
      live.revoked = true;
      this.grants.delete(handle);
    }
  }

  /** Drops expired entries (cheap sweep; revocation always removes eagerly). */
  sweep(): number {
    const at = this.now().getTime();
    if (!Number.isFinite(at)) return 0;
    let removed = 0;
    for (const [handle, live] of this.grants) {
      const expiresAtMs = live.grant.expiresAt.getTime();
      if (!Number.isFinite(expiresAtMs) || at >= expiresAtMs) {
        this.grants.delete(handle);
        removed += 1;
      }
    }
    return removed;
  }
}

/** Runtime shape guard for subjects crossing the host/adapter boundary. */
export function isAcpAdmissionSubject(value: unknown): value is AcpAdmissionSubject {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v['kind'] === 'user' || v['kind'] === 'service') &&
    typeof v['id'] === 'string' &&
    v['id'].length > 0 &&
    typeof v['tenantId'] === 'string' &&
    v['tenantId'].length > 0 &&
    typeof v['workspaceId'] === 'string' &&
    v['workspaceId'].length > 0
  );
}

/**
 * An admitted subject IS the connection's transport principal — the trusted
 * host said so; the protocol stream had no say. Credential references and
 * the session reference stay on the grant for host-side use (they are not
 * part of the principal identity).
 */
export function admissionPrincipalOf(grant: AcpAdmissionGrant): AcpTransportPrincipal {
  return {
    kind: grant.subject.kind,
    id: grant.subject.id,
    tenantId: grant.subject.tenantId,
    workspaceId: grant.subject.workspaceId
  };
}
