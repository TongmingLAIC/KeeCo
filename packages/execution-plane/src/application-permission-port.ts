import type {
  ApplicationDependencyParent,
  ApplicationMaintenanceDependencyParent,
  ApplicationDependencyRequirement
} from '@keeco/plugins/composition/libraries/evidence/source-scopes';
import {
  shippedApplicationToolPermissions,
  shippedApplicationDomains,
  shippedSessionToolPermissions
} from '@keeco/plugins/composition/resource-permissions';
import {
  boundResourceReads,
  hostResourcePermissions,
  resourceDependencies,
  resourcePolicyFor
} from '@keeco/plugins/composition/resource-policy';
import { isEntityId } from '@keeco/ids';
import { retiredApplicationPrefix, type NativeToolPreparationReference } from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime/portable';
import type { SessionMaintenanceSourceRequest } from './session-maintenance-evidence.js';
import type { PermissionOffer } from './capability-permissions-core.js';
import type { SystemCapability } from './system-capability-catalog.js';

// Only resource owners actually wired into the host may attest these permissions.
export const applicationDomains = {
  ...shippedApplicationDomains,
  ...hostResourcePermissions
} as const;
export function applicationDomainPermissions(name: string): readonly string[] {
  return Object.hasOwn(applicationDomains, name)
    ? applicationDomains[name as keyof typeof applicationDomains]
    : [];
}
const toolPermissions: Readonly<Record<string, string>> = {
  ...shippedSessionToolPermissions,
  ...shippedApplicationToolPermissions
};

export const workspaceProjectPermission = (id: string) => resourcePolicyFor(id)?.workspace;

export interface ApplicationWorkspaceTarget {
  rootId: string;
  revision: number;
}

export function supportsFolderWriteRecovery(id: string | undefined): boolean {
  return !!id && resourcePolicyFor(id)?.recoverWrite === true;
}

export function supportsPeerProjectFileCall(id: string): boolean {
  return resourcePolicyFor(id)?.peer === true;
}

/** Native aliases retain dispatch/declaration identity while sharing the original application setting. */
export const applicationPolicyCapability = (id: string, args?: Record<string, unknown>) =>
  resourcePolicyFor(id, args)?.permission ??
  (Object.hasOwn(toolPermissions, id) ? toolPermissions[id]! : id);

export const isBoundResourceRead = (id: string) =>
  !resourcePolicyFor(id)?.denyReadRecovery &&
  boundResourceReads.has(applicationPolicyCapability(id));
export function applicationDomain(id: string): string | undefined {
  const permission = applicationPolicyCapability(id);
  return Object.keys(applicationDomains).find((key) =>
    applicationDomainPermissions(key).includes(permission)
  );
}
export const isApplicationPermission = (id: string) => !!applicationDomain(id);
/** The reserved namespace of retired installations is recognized only for rejection. */
export const isApplicationDispatch = (id: string) =>
  id.startsWith(retiredApplicationPrefix) && isEntityId(id.slice(retiredApplicationPrefix.length));
export const applicationCallDependencies = resourceDependencies;
export type {
  ApplicationDependencyRequirement,
  ApplicationDependencyResolution,
  ApplicationHistoricalDependencyResolution,
  ApplicationDependencyResolver
} from '@keeco/plugins/composition/libraries/evidence/source-scopes';
export interface ApplicationDependencyInput {
  definition: SystemCapability;
  arguments: Record<string, unknown>;
  offer: PermissionOffer;
}
export type { ApplicationMaintenanceDependencyParent } from '@keeco/plugins/composition/libraries/evidence/source-scopes';
export function snapshotApplicationMaintenanceParent(
  parent: ApplicationMaintenanceDependencyParent
): ApplicationMaintenanceDependencyParent {
  const { sourceScope, ...facts } = parent;
  return { ...structuredClone(facts), sourceScope };
}
export type { ApplicationDependencyParent } from '@keeco/plugins/composition/libraries/evidence/source-scopes';
/** Snapshot caller-owned parameters while retaining the authentic reader lifetime. */
export function snapshotApplicationDependencyParent(
  parent: ApplicationDependencyParent
): ApplicationDependencyParent {
  return parent.origin.kind === 'historical'
    ? {
        ...structuredClone({ capability: parent.capability, arguments: parent.arguments }),
        origin: {
          ...structuredClone({
            kind: parent.origin.kind,
            evidence: parent.origin.evidence,
            source: parent.origin.source
          }),
          sourceScope: parent.origin.sourceScope
        }
      }
    : structuredClone(parent);
}
export interface ApplicationPermissionPort {
  maintenanceProviderEnabled?(
    request: SessionMaintenanceSourceRequest,
    capability: string
  ): Promise<boolean>;
  withMaintenanceDependencies?<T>(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    task: () => Promise<T>
  ): Promise<T>;
  maintenanceDependencies?(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent
  ): Promise<readonly ApplicationDependencyRequirement[]>;
  matchesMaintenanceDependency?(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    parentDefinition: SystemCapability,
    parentOffer: PermissionOffer,
    dependency: ApplicationDependencyInput
  ): Promise<boolean>;
  dependencies?(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>
  ): Promise<readonly ApplicationDependencyRequirement[]>;
  withDependencies?<T>(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    task: () => Promise<T>
  ): Promise<T>;
  policyKey?(capability: string): string | undefined;
  policyFor?(
    ownerId: string,
    itemId: string
  ): { key: string; capabilities: readonly string[] } | null;
  declare(
    reference: NativeToolPreparationReference,
    run: RunRecord,
    definition: SystemCapability,
    args: Record<string, unknown>,
    offer: PermissionOffer,
    dependencies?: readonly ApplicationDependencyInput[]
  ): Promise<ApplicationDeclarationDisplay>;
  matchesDependency?(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    parentDefinition: SystemCapability,
    parentOffer: PermissionOffer,
    dependency: ApplicationDependencyInput
  ): Promise<boolean>;
  matches(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    offer: PermissionOffer,
    callId?: string,
    workspace?: ApplicationWorkspaceTarget
  ): Promise<boolean>;
  list(
    ownerId: string,
    executorKey: string | null
  ): Promise<
    readonly {
      id: string;
      runId: string;
      callId: string;
      capability: string;
      executorKey: string;
      destination: string;
      createdAt: string;
    }[]
  >;
}

export interface ApplicationDeclarationDisplay {
  id: string;
  capability: string;
  destination: string;
}
// Transport only. Durable declaration and grant authorities are always re-read for execution.
const declarations = new WeakMap<object, ApplicationDeclarationDisplay>();
export function rememberApplicationDeclaration(key: object, value: ApplicationDeclarationDisplay) {
  declarations.set(key, {
    id: value.id,
    capability: value.capability,
    destination: value.destination
  });
}
export function applicationDeclarationOf(key: object) {
  return declarations.get(key);
}
