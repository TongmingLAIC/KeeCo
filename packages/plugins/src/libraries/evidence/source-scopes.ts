import type {
  ExecutionPrincipal,
  RunRecord,
  RunSessionContext,
  RunToolEvidence,
  SessionToolEvidence
} from '@keeco/agent-runtime';
import type { IdentityAuthentication } from '@keeco/identity';
export interface SessionMaintenanceSourceRequest {
  purpose: 'session-compaction' | 'session-history-refresh';
  principal: ExecutionPrincipal;
  sessionId: string;
  audience: 'members' | 'owner';
  snapshotDigest: string;
  sections: RunSessionContext['sections'];
}
export function isSessionMaintenancePurpose(value: unknown): boolean {
  return value === 'session-compaction' || value === 'session-history-refresh';
}
export interface SessionMaintenanceEvidenceScope {
  readonly kind: 'session-maintenance-evidence-scope';
  readonly active: boolean;
  onDispose(callback: () => void): () => void;
}
export type SessionMaintenanceSourceAuthorizer = (
  request: SessionMaintenanceSourceRequest,
  evidence: readonly SessionToolEvidence[],
  signal?: AbortSignal,
  sourceScope?: SessionMaintenanceEvidenceScope,
  ancestry?: readonly string[]
) => Promise<readonly (boolean | 'unsupported')[]>;
export interface SessionEvidenceSourceScope {
  readonly kind: 'session-evidence-source-scope';
  readonly active: boolean;
  onDispose(callback: () => void): () => void;
}

export interface ApplicationDependencyRequirement {
  capability: string;
  arguments: Record<string, unknown>;
}
/** Host-resolved source facts; never supplied by tool arguments or a model. */
export interface ApplicationDependencyResolution {
  dependencies: readonly ApplicationDependencyRequirement[];
  sourceDigest: string;
  /** Retain source predicates for each read and at disclosure; no network transaction. */
  withRead<T>(task: () => Promise<T>): Promise<T>;
}
export interface ApplicationHistoricalDependencyResolution extends ApplicationDependencyResolution {
  /** Only the trusted source owner can attest that the original receipt needs
   * exactly the registered static application dependencies. Absence of an old
   * source digest is not evidence for this mode. Domain source/permission checks
   * remain required, even when there are no cross-application dependencies. */
  declarationBasis?: 'static';
}
export interface ApplicationDependencyResolver {
  /** Authenticated original receipt consumed by a current Session owner, without an access Run. */
  maintenance?(
    request: SessionMaintenanceSourceRequest,
    sourceRun: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    evidence: RunToolEvidence,
    sourceScope: SessionMaintenanceEvidenceScope,
    declaration: Readonly<{ dependencySourceDigest?: string }>
  ): Promise<ApplicationHistoricalDependencyResolution | null>;
  (
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ): Promise<ApplicationDependencyResolution | null>;
  /** Only invoked after the original in-flight call, attempt, writer and declaration
   * are authenticated. The domain must verify its own retained facts for this origin;
   * this is not a completion claim or a model-supplied result. Returned dependencies
   * remain bounded by the same original declaration and current permission. */
  executing?(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    origin: Extract<ApplicationDependencyParent['origin'], { kind: 'executing' }>
  ): Promise<ApplicationDependencyResolution | null>;
  /** Only invoked after the original successful receipt and declaration are authenticated.
   * Returned paths must still belong to that same declaration and retain current access. */
  recorded?(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    evidence: RunToolEvidence
  ): Promise<ApplicationDependencyResolution | null>;
  /** An original declaration from a previous Run, authenticated through the
   * current Session reader. Keep source execution identity separate from today's
   * access Run. Check the original scope at each awaited resource boundary.
   * Missing support is a refusal, never a live-source fallback. */
  historical?(
    accessRun: RunRecord,
    sourceRun: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    evidence: RunToolEvidence,
    sourceScope: SessionEvidenceSourceScope,
    /** Authenticated original declaration shape, never inferred from caller arguments.
     * Missing digest alone does not attest complete static source coverage. */
    declaration: Readonly<{ dependencySourceDigest?: string }>
  ): Promise<ApplicationHistoricalDependencyResolution | null>;
}
export interface ApplicationMaintenanceDependencyParent {
  capability: string;
  arguments: Record<string, unknown>;
  evidence: RunToolEvidence;
  source: SessionToolEvidence;
  sourceScope: SessionMaintenanceEvidenceScope;
}
export interface ApplicationDependencyParent {
  capability: string;
  arguments: Record<string, unknown>;
  origin:
    | {
        kind: 'executing';
        callId: string;
        attemptId: string;
        generation: number;
        bindingDigest: string;
      }
    | { kind: 'recorded'; evidence: RunToolEvidence }
    | {
        kind: 'historical';
        evidence: RunToolEvidence;
        source: SessionToolEvidence;
        sourceScope: SessionEvidenceSourceScope;
      };
}

export interface CapabilityPermissions {
  offer(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ): Promise<{ capability: string } | null>;
  allows(
    source: IdentityAuthentication,
    offer: { capability: string },
    run: RunRecord,
    args: Record<string, unknown>
  ): Promise<boolean>;
  withApplicationPolicy<T>(
    source: IdentityAuthentication,
    capability: string,
    task: () => Promise<T>
  ): Promise<T>;
  withApplicationCallDependencies<T>(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    task: () => Promise<T>
  ): Promise<T>;
  assertApplicationMaintenanceSourcePermission(
    request: SessionMaintenanceSourceRequest,
    sourceScope: SessionMaintenanceEvidenceScope,
    capability: string,
    args: Record<string, unknown>
  ): Promise<unknown>;
  withApplicationMaintenanceDependencies<T>(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    task: () => Promise<T>
  ): Promise<T>;
  assertApplicationMaintenanceDependency(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    capability: string,
    args: Record<string, unknown>
  ): Promise<unknown>;
  assertApplicationDependency(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    capability: string,
    args: Record<string, unknown>
  ): Promise<unknown>;
  contextsFor(
    source: IdentityAuthentication,
    capabilities: string[],
    executorKey?: string,
    run?: RunRecord,
    includeResourceSetting?: boolean
  ): Promise<{
    capabilities: ReadonlyMap<string, { mode?: string; contexts: readonly unknown[] }>;
  }>;
  assertCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId?: string
  ): Promise<unknown>;
}
