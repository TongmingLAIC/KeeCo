import {
  shippedResourcePermissions,
  shippedSessionToolPermissions
} from '@keeco/plugins/composition/resource-permissions';
import { isDesktopFileTool, toolActions } from '@keeco/plugins/system-shared/desktop-files';
import {
  localFileDefinition,
  projectFileDeclaration,
  workspaceFileDeclaration
} from '@keeco/plugins/workspace-files';
import { gitResourcePermission } from '@keeco/plugins/git';
import {
  documentApplicationPermission,
  OFFICE_USE_CAPABILITY,
  officeToolOperation
} from '@keeco/office/task-policy';
import { isEntityId } from '@keeco/ids';
import {
  currentCapabilityId,
  projectFilePathSchema,
  type NativeToolPreparationReference
} from '@keeco/contracts';
import type {
  RunRecord,
  RunToolEvidence,
  SessionToolEvidence
} from '@keeco/agent-runtime/portable';
import type { SessionEvidenceSourceScope } from './session-evidence.js';
import type {
  SessionMaintenanceSourceRequest,
  SessionMaintenanceEvidenceScope
} from './session-maintenance-evidence.js';
import type { PermissionOffer } from './capability-permissions-core.js';
import type { SystemCapability } from './system-capability-catalog.js';

// Only resource owners actually wired into the host may attest these permissions.
export const applicationDomains = {
  'knowledge-subscription': shippedResourcePermissions['knowledge-subscription'],
  klein: shippedResourcePermissions.klein,
  appweave: shippedResourcePermissions.appweave,
  computer: shippedResourcePermissions.computer,
  data: shippedResourcePermissions.data,
  projects: shippedResourcePermissions.projects,
  directory: shippedResourcePermissions.directory,
  whiteboard: shippedResourcePermissions.whiteboard,
  meeting: shippedResourcePermissions.meeting,
  todos: shippedResourcePermissions.todos,
  notifications: shippedResourcePermissions.notifications,
  sessions: shippedResourcePermissions.sessions,
  documents: shippedResourcePermissions.documents,
  // Feishu also implements deletion in the agenda resource owner.
  agenda: [...shippedResourcePermissions.agenda, 'agenda.events.delete'],
  // Files is a host service with no shipped plugin manifest.
  files: ['files.list', 'files.read', 'files.manage', 'files.import']
} as const;
const projectApplicationAliases: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    read: ['search', 'read', 'materials.list', 'material.read', 'sessions.search'],
    create: ['create'],
    manage: ['update', 'archive', 'restore', 'materials.add', 'materials.remove'],
    'files.read': [
      'process.review',
      'environment.review',
      'git.status',
      'git.diff',
      'git.log',
      'git.review'
    ],
    execute: ['process.run', 'environment.prepare'],
    git: [
      'git.commit',
      'git.index_update',
      'git.commit_staged',
      'git.branch_change',
      'git.conflict_resolve',
      'git.operation'
    ]
  }).flatMap(([permission, operations]) =>
    operations.map((operation) => [`project.${operation}`, `projects.${permission}`])
  )
);

export const workspaceProjectPermission = (id: string) =>
  workspaceFileDeclaration(id)?.resourcePermission ?? gitResourcePermission(id);

export interface ApplicationWorkspaceTarget {
  rootId: string;
  revision: number;
}

export function supportsFolderWriteRecovery(id: string | undefined): boolean {
  const capability = currentCapabilityId(id ?? '');
  return capability === 'workspace.files.write' || capability === 'workspace.files.edit';
}

// Project reads and journaled writes can recheck the original peer grant at use.
export function supportsPeerProjectFileCall(id: string): boolean {
  if (id === localFileDefinition.id || isDesktopFileTool(id)) return false;
  return (
    id === 'workspace.files.write' ||
    id === 'project.files.write' ||
    workspaceFileDeclaration(id)?.resourcePermission === 'projects.files.read' ||
    projectFileDeclaration(id)?.resourcePermission === 'projects.files.read'
  );
}

/** Native aliases retain dispatch/declaration identity while sharing the original application setting. */
export const applicationPolicyCapability = (id: string, args?: Record<string, unknown>) => {
  const workspace = workspaceProjectPermission(id);
  if (workspace)
    return workspace === 'projects.files.read' ? 'sessions.files.read' : 'sessions.files.write';
  const declaration = projectFileDeclaration(id);
  if (declaration) return declaration.resourcePermission;
  if (Object.hasOwn(projectApplicationAliases, id)) return projectApplicationAliases[id]!;
  if (id === 'organization.people.search' || id === 'organization.teams.search')
    return 'directory.read';
  if (id === 'whiteboard.scopes' || id === 'whiteboard.inspect') return 'whiteboard.read';
  if (id === 'whiteboard.apply') return 'whiteboard.edit';
  if (id === 'whiteboard.note') return 'whiteboard.notes';
  if (id !== OFFICE_USE_CAPABILITY && Object.hasOwn(shippedSessionToolPermissions, id))
    return (shippedSessionToolPermissions as Readonly<Record<string, string>>)[id]!;
  // Session application permissions are exact-ID aliases only; cross-domain
  // session.* surfaces above stay intersections with their original authority.
  if (
    id === 'session.current' ||
    id === 'session.search' ||
    id === 'session.read' ||
    id === 'session.messages.read' ||
    id === 'session.status'
  )
    return 'sessions.read';
  if (id === 'session.create') return 'sessions.create';
  if (id === 'session.prompt' || id === 'session.surface.publish') return 'sessions.send';
  if (
    id === 'session.update' ||
    id === 'session.archive' ||
    id === 'session.restore' ||
    id === 'session.project.assign'
  )
    return 'sessions.manage';
  const operation = officeToolOperation(id, args);
  return (
    documentApplicationPermission(operation ?? '') ??
    (id === OFFICE_USE_CAPABILITY && args === undefined ? 'documents.read' : id)
  );
};
const dispatchBoundResourceReads = new Set([
  'files.list',
  'files.read',
  'memory.read',
  'projects.read',
  'projects.files.read',
  'sessions.files.read'
]);

// Handing a file to another app requires read access, but must never use read recovery.
export const isBoundResourceRead = (id: string) =>
  (!isDesktopFileTool(id) || toolActions[id] === 'inspect') &&
  dispatchBoundResourceReads.has(applicationPolicyCapability(id));
export function applicationDomain(id: string): keyof typeof applicationDomains | undefined {
  return (Object.keys(applicationDomains) as (keyof typeof applicationDomains)[]).find((key) =>
    (applicationDomains[key] as readonly string[]).includes(applicationPolicyCapability(id))
  );
}
export const isApplicationPermission = (id: string) => !!applicationDomain(id);
/** The reserved namespace of retired installations is recognized only for rejection. */
export const isApplicationDispatch = (id: string) =>
  id.startsWith('app.') && isEntityId(id.slice(4));
/** Only this native, statically determined dependency is supported. */
export function applicationCallDependencies(capability: string, args: Record<string, unknown>) {
  if (capability !== 'data.ingest' || args['projectPath'] === undefined) return [];
  const path = projectFilePathSchema.parse(args['projectPath']);
  return [{ capability: 'workspace.files.read', arguments: { path } }];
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
export interface ApplicationDependencyInput {
  definition: SystemCapability;
  arguments: Record<string, unknown>;
  offer: PermissionOffer;
}
export interface ApplicationMaintenanceDependencyParent {
  capability: string;
  arguments: Record<string, unknown>;
  evidence: RunToolEvidence;
  source: SessionToolEvidence;
  sourceScope: SessionMaintenanceEvidenceScope;
}
export function snapshotApplicationMaintenanceParent(
  parent: ApplicationMaintenanceDependencyParent
): ApplicationMaintenanceDependencyParent {
  const { sourceScope, ...facts } = parent;
  return { ...structuredClone(facts), sourceScope };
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
