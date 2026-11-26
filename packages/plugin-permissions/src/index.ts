import { sha256Hex } from '@keeco/contracts/sha256';
import type { ExecutionPrincipal, RunRecord } from '@keeco/agent-runtime';
import type { IdentityAuthentication } from '@keeco/identity';

/**
 * Neutral capability-authorization contracts shared by builtin modules and the
 * host's permission service. The host (`CapabilityPermissions`) implements
 * this port; builtin modules never import the host implementation, so the
 * dependency direction stays plugins → host contracts.
 */

export interface PermissionResourceScope {
  readonly kind: 'resources';
  readonly contractDigests?: readonly string[] | undefined;
  readonly definitionDigest?: string | undefined;
  readonly contextIds: readonly string[];
}

export interface PermissionCallScope {
  readonly kind: 'call';
  readonly sessionId: string;
  readonly argumentsDigest: string;
  readonly definitionDigest?: string | undefined;
  readonly contextId?: string | undefined;
}

export type PermissionScope = PermissionResourceScope | PermissionCallScope;

/** The context facts a builtin tool may rely on; the host may carry more. */
export interface PermissionContext {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly kind: string;
  readonly canRemember: boolean;
}

/** One entry in the module-owned capability catalogue. */
export interface CapabilityDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly domain: string;
  readonly delegated: boolean;
}

/** The single host authorization entry, extended in place by CapabilityPermissions. */
export interface CapabilityPermissionPort {
  /** Present only when the host has attached the corresponding application authority. */
  applicationPolicyKey?(capability: string): string | undefined;
  withApplicationPolicy?<T>(
    source: IdentityAuthentication,
    capability: string,
    task: () => Promise<T>
  ): Promise<T>;
  assertCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId?: string
  ): Promise<{ readonly scope: PermissionScope }>;
  contexts(
    source: IdentityAuthentication,
    capability: string
  ): Promise<{ readonly contexts: readonly PermissionContext[] }>;
}

/** Canonical JSON digest used for scopes, arguments and definitions. */
export function permissionDigest(input: unknown): string {
  function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
      return `{${Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
        .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
  }
  return sha256Hex(canonical(input));
}

/** The trusted account authentication that owns proactive grants and checks. */
export function permissionSource(principal: ExecutionPrincipal): IdentityAuthentication {
  if (principal.subject.kind !== 'user') throw new Error('permission_user_required');
  // A resource-use device proof cannot create or widen proactive permissions.
  if (principal.accountAuthentication?.kind === 'device-resource')
    throw new Error('permission_web_authorization_required');
  return principal.accountAuthentication ?? principal.subject.id;
}
