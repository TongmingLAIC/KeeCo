import { documentApplicationPermission } from '@keeco/office/task-policy';
import { isEntityId } from '@keeco/ids';
import { projectFilePathSchema, type NativeToolPreparationReference } from '@keeco/contracts';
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

export const applicationDomains = {
  'knowledge-subscription': [
    'knowledge.brief',
    'knowledge.video',
    'knowledge.plans.list',
    'knowledge.plans.save',
    'knowledge.sources.preview',
    'knowledge.sources.add',
    'knowledge.speech.get',
    'knowledge.speech.save'
  ],
  klein: ['klein.inspect', 'klein.validate', 'klein.compile', 'klein.observe', 'klein.install'],
  appweave: [
    'appweave.setup',
    'appweave.skills.install',
    'appweave.evidence.read',
    'appweave.database.probe',
    'appweave.capture',
    'appweave.context.prepare',
    'appweave.database.import',
    'appweave.semantic.prepare',
    'appweave.skills.prepare',
    'appweave.tasks.list',
    'appweave.task.inspect',
    'appweave.task.read',
    'appweave.task.write',
    'appweave.task.collect',
    'appweave.task.cancel',
    'appweave.skills.export'
  ],
  computer: [
    'computer.query',
    'computer.open',
    'computer.observe',
    'computer.act',
    'computer.close'
  ],
  data: [
    'data.addText',
    'data.import.records',
    'data.methods.search',
    'data.methods.read',
    'data.directory.sync',
    'data.index.status',
    'data.index.remove',
    'data.index',
    'data.search.semantic',
    'data.graph.replace',
    'data.graph.forget',
    'data.sql',
    'data.sources',
    'data.read',
    'data.search',
    'data.table.describe',
    'data.table.rows',
    'data.graph.schema',
    'data.graph.entities',
    'data.graph.traverse',
    'data.workspace.prepare',
    'data.build.status',
    'data.build.verify',
    'data.build.freeze',
    'data.build.abort',
    'data.workspace.export',
    'data.workspace.export.release',
    'data.workspace.restore',
    'data.workspace.publish',
    'data.workspace.history',
    'data.workspace.rollback',
    'data.workspace.protect',
    'data.workspace.retention',
    'data.workspace.collect',
    'data.read.begin',
    'data.read.close',
    'data.collection.create',
    'data.collection.list',
    'data.status',
    'data.remove',
    'data.ingest',
    'data.query'
  ],
  projects: [
    'projects.read',
    'projects.create',
    'projects.manage',
    'projects.files.read',
    'projects.files.write',
    'projects.execute',
    'projects.git'
  ],
  directory: ['directory.read', 'directory.create', 'directory.update', 'directory.delete'],
  whiteboard: [
    'whiteboard.read',
    'whiteboard.create',
    'whiteboard.edit',
    'whiteboard.notes',
    'whiteboard.share',
    'whiteboard.export'
  ],
  meeting: ['meeting.read', 'meeting.capture', 'meeting.organize', 'meeting.research'],
  agenda: [
    'agenda.events.read',
    'agenda.events.create',
    'agenda.events.update',
    'agenda.events.delete'
  ],
  todos: ['todos.read', 'todos.create', 'todos.update', 'todos.delete'],
  notifications: ['notifications.read', 'notifications.markRead'],
  files: ['files.list', 'files.read', 'files.manage', 'files.import'],
  sessions: ['sessions.read', 'sessions.create', 'sessions.send', 'sessions.manage'],
  documents: [
    'documents.read',
    'documents.create',
    'documents.edit',
    'documents.review',
    'documents.export',
    'documents.templates',
    'documents.defaults'
  ]
} as const;
const projectApplicationAliases: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    read: ['search', 'read', 'materials.list', 'material.read', 'sessions.search'],
    create: ['create'],
    manage: ['update', 'archive', 'restore', 'materials.add', 'materials.remove'],
    'files.read': [
      'files.list',
      'files.read',
      'files.search',
      'files.observe',
      'process.review',
      'shell.wait',
      'environment.review',
      'git.status',
      'git.diff',
      'git.log',
      'git.review'
    ],
    'files.write': [
      'files.write',
      'files.edit',
      'files.remove',
      'files.mkdir',
      'files.move',
      'files.copy',
      'files.remove_node'
    ],
    execute: ['process.run', 'environment.prepare', 'shell.run', 'shell.stop'],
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
/** Native aliases retain dispatch/declaration identity while sharing the original application setting. */
export const applicationPolicyCapability = (id: string, args?: Record<string, unknown>) => {
  if (Object.hasOwn(projectApplicationAliases, id)) return projectApplicationAliases[id]!;
  if (id === 'organization.people.search' || id === 'organization.teams.search')
    return 'directory.read';
  if (id === 'whiteboard.scopes' || id === 'whiteboard.inspect') return 'whiteboard.read';
  if (id === 'whiteboard.apply') return 'whiteboard.edit';
  if (id === 'whiteboard.note') return 'whiteboard.notes';
  if (id === 'session.meeting.read' || id === 'session.meeting.next') return 'meeting.read';
  if (id === 'session.meeting.update') return 'meeting.organize';
  if (id === 'session.attachment.read') return 'files.read';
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
  const operation = id.startsWith('office.')
    ? id.slice(7)
    : id === 'session.office' && typeof args?.operation === 'string'
      ? args.operation
      : '';
  return documentApplicationPermission(operation) ?? id;
};
const dispatchBoundResourceReads = new Set([
  'files.list',
  'files.read',
  'memory.read',
  'projects.read',
  'projects.files.read'
]);

export const isBoundResourceRead = (id: string) =>
  dispatchBoundResourceReads.has(applicationPolicyCapability(id));
export function applicationDomain(id: string): keyof typeof applicationDomains | undefined {
  if (id === 'session.office') return 'documents';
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
  return [{ capability: 'project.files.read', arguments: { path } }];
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
    callId?: string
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
