import { sessionPolicyFor, sessionToolRole } from '@keeco/plugins/composition/session-policy';
import { sha256Hex } from '@keeco/contracts/sha256';
import { ownsExecution, type EngineStatement, type StorageEngine } from '@keeco/storage/driver';
import type { CommitGuard, LifecycleCommitFence } from './application-commit-fence.js';
import {
  unavailableDeclarationContext,
  type DeclarationContext,
  type DeclarationContextFactory
} from './application-declaration-context.js';
import { applicationLaneGuards } from './application-lane-guards.js';
import {
  sameLocalOwnerExecutionAuthority,
  type NativeToolPreparationReference
} from '@keeco/contracts';
import {
  isBindingIntact,
  nativeToolEvidence,
  runDeadlineAt,
  toolUserArguments,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { permissionDigest } from '@keeco/plugin-permissions';
import { permissionExecutor, type PermissionOffer } from './capability-permissions-core.js';
import { sealedPlanRead } from './session-plan-read.js';
import type { SystemCapability } from './system-capability-catalog.js';
import { documentDeclarationScope } from './document-declaration-scope.js';
import { assertSessionEvidenceSourceScope } from './session-evidence.js';
import {
  assertSessionMaintenanceEvidenceScope,
  isSessionMaintenancePurpose,
  type SessionMaintenanceSourceRequest
} from './session-maintenance-evidence.js';

import {
  applicationDomainPermissions,
  isBoundResourceRead,
  applicationCallDependencies,
  snapshotApplicationDependencyParent,
  snapshotApplicationMaintenanceParent,
  type ApplicationMaintenanceDependencyParent,
  type ApplicationHistoricalDependencyResolution,
  type ApplicationDependencyInput,
  type ApplicationDependencyParent,
  type ApplicationDependencyResolver,
  type ApplicationDependencyResolution,
  applicationDomain,
  type ApplicationWorkspaceTarget,
  isApplicationPermission,
  supportsFolderWriteRecovery,
  supportsPeerProjectFileCall
} from './application-permission-port.js';
export const applicationPermission = isApplicationPermission;
type ApplicationRunStore = Pick<RunStore, 'getRun' | 'listCalls' | 'revalidateSessionRun'> & {
  nativeSessionSubjectGuards?(
    run: RunRecord,
    residentCall?: boolean
  ): Promise<CommitGuard[] | null>;
};
type ApplicationPolicy = {
  ownerId: string;
  itemId: string | undefined;
  domain: string;
};
export interface ApplicationPermissionScope {
  ownerId: string;
  installationId: string;
  revisionId: string;
  versionId: string;
  controlRevision: number;
  destination: string;
  workspace?: ApplicationWorkspaceTarget & {
    project?: ApplicationPermissionScope;
  };
}
export type ApplicationInstallationPredicates = (
  capability: string,
  scope: ApplicationPermissionScope
) => Promise<EngineStatement[]>;
type OriginalFolderWrite = (
  runId: string,
  generation: number,
  capability: string,
  args: Record<string, unknown>,
  callId?: string
) => Promise<
  | {
      generation: number;
      writerFence: string;
      currentFence: string;
      runtimeSessionId: string;
      callId: string;
    }
  | undefined
>;
type RecoveredRead = (
  run: RunRecord,
  capability: string,
  scope: ApplicationPermissionScope
) => Promise<ApplicationPermissionScope | null>;
interface ApplicationDependencyDeclaration {
  capability: string;
  argumentsDigest: string;
  definitionDigest: string;
  scopeDigest: string;
  scope: ApplicationPermissionScope;
  permissionScope: PermissionOffer['scope'];
}
export interface ApplicationCallDeclaration {
  id: string;
  ownerId: string;
  runId: string;
  callId: string;
  capability: string;
  executorKey: string;
  generation: number;
  bindingDigest: string;
  writerDigest: string;
  argumentsDigest: string;
  definitionDigest: string;
  scopeDigest: string;
  scope: ApplicationPermissionScope;
  permissionScope: PermissionOffer['scope'];
  destination: string;
  createdAt: string;
  dependencies?: readonly ApplicationDependencyDeclaration[];
  dependencySourceDigest?: string;
}

/** The host's fences; a declaration step that needs one the host lacks refuses. */
export interface ApplicationDeclarationFences {
  readonly lifecycle?: LifecycleCommitFence | undefined;
}

/** The preparation a declaration seals: the running Run, its live writer, and no correlated call yet. */
function preparationGuard(
  engine: StorageEngine,
  reference: NativeToolPreparationReference,
  now: string
): EngineStatement {
  const owned = ownsExecution(engine, 'r.execution_scope');
  return {
    sql: `SELECT r.id FROM agent_runs r
      JOIN agent_session_mappings m ON m.run_id=r.id AND m.tenant_id=r.tenant_id
      WHERE r.id=? AND m.runtime_session_id=? AND m.writer_fence=?
      AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=?)
      AND r.lease_generation=? AND r.closure_digest=?
      AND r.status='running' AND r.execution_kind='harness' AND r.barrier_active=false
      AND ${owned.sql} AND m.released_at IS NULL AND m.lease_expires_at>?`,
    params: [
      reference.runId,
      reference.runtimeSessionId,
      reference.writerFence,
      reference.callId,
      reference.generation,
      reference.bindingDigest,
      ...owned.params,
      now
    ],
    expectRows: 1
  };
}

/** Declaration evidence owned by CapabilityPermissions. It never grants access or executes a call. */
export class ApplicationPermissionDeclarations {
  private canSearchLocalPaths?: (run: RunRecord) => Promise<boolean>;
  bindLocalPathSearch(check: (run: RunRecord) => Promise<boolean>) {
    if (this.canSearchLocalPaths) throw new Error('local_path_search_already_bound');
    this.canSearchLocalPaths = check;
  }
  private inspectSelection?: (run: RunRecord, args: Record<string, unknown>) => Promise<boolean>;
  bindResidentDocumentRead(
    check: (run: RunRecord, args: Record<string, unknown>) => Promise<boolean>
  ) {
    if (this.inspectSelection) throw new Error('resident_document_read_already_bound');
    this.inspectSelection = check;
  }
  private installationPredicates: ApplicationInstallationPredicates | undefined;
  /** The installation owner supplies atomic use protection; declaration storage must
   * not assume another domain's table schema or accept a scope as authorization. */
  bindInstallationPredicates(predicates: ApplicationInstallationPredicates) {
    if (this.installationPredicates)
      throw new Error('application_installation_guard_already_bound');
    this.installationPredicates = predicates;
  }
  private readonly maintenanceReads: DeclarationContext<{
    active: boolean;
    requestDigest: string;
    parentDigest: string;
    declarationDigest: string;
    resolution: ApplicationHistoricalDependencyResolution;
    checked: Map<string, ApplicationDependencyInput>;
  }>;
  private readonly reads: DeclarationContext<{
    active: boolean;
    runId: string;
    callId: string;
    digest: string;
    capability: string;
    argumentsDigest: string;
    bindingDigest: string;
    generation: number;
    resolution: ApplicationDependencyResolution;
    retainedDeclaration?: { id: string; digest: string };
  }>;
  private originalFolderWrite?: OriginalFolderWrite;
  bindFolderWriteRecovery(resolve: OriginalFolderWrite) {
    if (this.originalFolderWrite) throw new Error('application_write_recovery_already_bound');
    this.originalFolderWrite = resolve;
  }
  private recoveredRead?: RecoveredRead;
  bindReadRecovery(verify: RecoveredRead) {
    if (this.recoveredRead) throw new Error('application_read_recovery_already_bound');
    this.recoveredRead = verify;
  }
  constructor(
    private readonly engine: StorageEngine,
    private readonly fences: ApplicationDeclarationFences,
    private readonly runs: ApplicationRunStore,
    private readonly currentScope: (
      run: RunRecord,
      capability: string,
      retained?: ApplicationPermissionScope
    ) => Promise<ApplicationPermissionScope | null>,
    private readonly policy?: ApplicationPolicy | readonly ApplicationPolicy[],
    private readonly resolveDependencies?: ApplicationDependencyResolver,
    private readonly maintenanceScope?: (
      request: SessionMaintenanceSourceRequest,
      capability: string,
      retained?: ApplicationPermissionScope
    ) => Promise<ApplicationPermissionScope | null>,
    context: DeclarationContextFactory = unavailableDeclarationContext
  ) {
    this.reads = context();
    this.maintenanceReads = context();
  }
  private withLifecycleCommitGuard<T>(
    scope: Parameters<LifecycleCommitFence>[0],
    task: () => Promise<T>
  ): Promise<T> {
    const fence = this.fences.lifecycle;
    if (!fence) throw new Error('application_source_guard_unavailable');
    return fence(scope, task);
  }
  policyKey(capability: string) {
    const policy = this.policies().find((p) => p.domain === applicationDomain(capability));
    return policy?.itemId ? `application:${policy.itemId}` : undefined;
  }
  private policies(): readonly ApplicationPolicy[] {
    return this.policy
      ? Array.isArray(this.policy)
        ? this.policy
        : [this.policy as ApplicationPolicy]
      : [];
  }
  policyFor(ownerId: string, itemId: string) {
    const policy = this.policies().find((p) => p.ownerId === ownerId && p.itemId === itemId);
    const capabilities = policy && applicationDomainPermissions(policy.domain);
    return capabilities?.length
      ? {
          key: `application:${itemId}`,
          capabilities
        }
      : null;
  }
  /** A completed receipt keeps its original scope. Only the original host may
   * validate a retained revision; current grants and resource scopes still match. */
  private async scopeMatches(
    record: Pick<ApplicationCallDeclaration, 'scope' | 'scopeDigest' | 'permissionScope'>,
    current: ApplicationPermissionScope,
    permission: PermissionOffer['scope'],
    retain?: (scope: ApplicationPermissionScope) => Promise<ApplicationPermissionScope | null>
  ): Promise<boolean> {
    if (
      record.scopeDigest !==
        permissionDigest({ application: record.scope, permission: record.permissionScope }) ||
      permissionDigest(record.permissionScope) !== permissionDigest(permission)
    )
      return false;
    if (permissionDigest(record.scope) === permissionDigest(current)) return true;
    if (
      !retain ||
      record.scope.ownerId !== current.ownerId ||
      record.scope.installationId !== current.installationId ||
      record.scope.destination !== current.destination ||
      record.scope.controlRevision > current.controlRevision
    )
      return false;
    const original = await retain(structuredClone(record.scope));
    return !!original && permissionDigest(original) === permissionDigest(record.scope);
  }
  private maintenanceParentDigest(parent: ApplicationMaintenanceDependencyParent) {
    const { sourceScope: _scope, ...facts } = parent;
    return permissionDigest(facts);
  }
  async maintenanceProviderEnabled(request: SessionMaintenanceSourceRequest, capability: string) {
    const scope = await this.maintenanceScope?.(structuredClone(request), capability);
    return !!scope && scope.ownerId === request.principal.localOwnerAuthentication?.ownerId;
  }
  private async maintenanceDeclaration(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer
  ): Promise<{ record: ApplicationCallDeclaration; sourceRun: RunRecord } | null> {
    assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    if (
      !this.maintenanceScope ||
      !isSessionMaintenancePurpose(request.purpose) ||
      request.principal.subject.kind !== 'user' ||
      request.principal.peerAccess ||
      definition.id !== parent.capability ||
      !definition.registered ||
      offer.capability !== parent.capability ||
      offer.executorKey !== 'builtin:assistant'
    )
      return null;
    const scope = await this.maintenanceScope(structuredClone(request), parent.capability);
    const sourceRun = await this.runs.getRun(parent.source.runId);
    const principal = sourceRun?.input.principal;
    const pin = sourceRun?.binding?.tools.find((tool) => tool.capability === parent.capability);
    if (
      !scope ||
      !request.principal.localOwnerAuthentication ||
      scope.ownerId !== request.principal.localOwnerAuthentication.ownerId ||
      !sourceRun ||
      !['succeeded', 'failed', 'canceled'].includes(sourceRun.status) ||
      sourceRun.executionKind !== 'harness' ||
      sourceRun.parentRunId ||
      !sourceRun.binding ||
      !isBindingIntact(sourceRun.binding) ||
      sourceRun.binding.agent ||
      sourceRun.binding.agentDebug ||
      sourceRun.sessionId !== request.sessionId ||
      sourceRun.input.sessionContext?.sessionId !== request.sessionId ||
      sourceRun.tenantId !== request.principal.tenantId ||
      sourceRun.workspaceId !== request.principal.workspaceId ||
      principal?.subject.kind !== 'user' ||
      principal.subject.id !== request.principal.subject.id ||
      principal.tenantId !== sourceRun.tenantId ||
      principal.workspaceId !== sourceRun.workspaceId ||
      principal.peerAccess ||
      permissionDigest(principal) !== permissionDigest(sourceRun.binding.principal) ||
      !sameLocalOwnerExecutionAuthority(
        principal.localOwnerAuthentication,
        request.principal.localOwnerAuthentication
      ) ||
      !pin ||
      pin.connector ||
      pin.workflow ||
      pin.capabilityVersion !== '1.0.0' ||
      parent.source.tool !== parent.capability ||
      parent.source.callId !== parent.evidence.callId ||
      permissionDigest(JSON.parse(parent.source.arguments)) !== permissionDigest(parent.arguments)
    )
      return null;
    const callId = parent.evidence.callId;
    if (!callId.startsWith('tool:')) return null;
    const row = (
      await this.engine.query(
        'SELECT * FROM agent_call_correlations WHERE run_id=? AND call_id=?',
        [sourceRun.id, callId]
      )
    ).rows[0];
    if (
      !row ||
      row.kind !== 'tool' ||
      row.provider_or_tool !== parent.capability ||
      typeof row.writer_fence !== 'string' ||
      !row.intent_recorded_at ||
      row.dispatch_state !== 'completed' ||
      !row.receipt_recorded_at
    )
      return null;
    const intent = JSON.parse(String(row.intent ?? 'null')) as {
      arguments?: Record<string, unknown>;
      executionPin?: { capability?: string };
      sideEffect?: string;
      schemaDigest?: string;
      notDispatched?: boolean;
    } | null;
    const receipt = JSON.parse(String(row.receipt ?? 'null')) as {
      outcome?: string;
      result?: { value?: unknown };
      reason?: string;
    } | null;
    if (
      !intent ||
      intent.notDispatched ||
      intent.executionPin?.capability !== parent.capability ||
      permissionDigest(intent.arguments) !== permissionDigest(parent.arguments) ||
      intent.sideEffect !== definition.sideEffect ||
      intent.schemaDigest !== 'sha256:' + sha256Hex(JSON.stringify(definition.schema)) ||
      receipt?.outcome !== 'succeeded' ||
      permissionDigest(parent.evidence) !==
        permissionDigest(
          nativeToolEvidence({
            callId,
            tool: parent.capability,
            arguments: intent.arguments,
            value: receipt.result?.value
          })
        ) ||
      permissionDigest(JSON.parse(parent.source.content)) !==
        permissionDigest({
          outcome: receipt.outcome,
          result: receipt.result,
          ...(receipt.reason ? { reason: receipt.reason } : {})
        })
    )
      return null;
    const rows = await this.engine.query(
      'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=? AND capability=? AND binding_digest=? AND writer_digest=?',
      [
        sourceRun.id,
        callId,
        parent.capability,
        sourceRun.binding.closureDigest,
        permissionDigest(row.writer_fence)
      ]
    );
    const records: ApplicationCallDeclaration[] = [];
    for (const raw of rows.rows) {
      const record = JSON.parse(String(raw.record_json)) as ApplicationCallDeclaration;
      if (
        record.ownerId === scope.ownerId &&
        record.argumentsDigest === permissionDigest(parent.arguments) &&
        record.definitionDigest === permissionDigest(definition) &&
        (await this.scopeMatches(record, scope, offer.scope, (original) =>
          this.maintenanceScope!(structuredClone(request), parent.capability, original)
        ))
      )
        records.push(record);
    }
    const fresh = await this.runs.getRun(sourceRun.id);
    assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    if (records.length !== 1 || !fresh || permissionDigest(fresh) !== permissionDigest(sourceRun))
      return null;
    return { record: records[0]!, sourceRun };
  }
  private maintenanceRead(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent
  ) {
    assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    const scope = this.maintenanceReads.getStore();
    if (
      !scope?.active ||
      scope.requestDigest !== permissionDigest(request) ||
      scope.parentDigest !== this.maintenanceParentDigest(parent)
    )
      throw new Error('application_maintenance_declaration_required');
    return scope;
  }
  async maintenanceDependencies(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent
  ) {
    return structuredClone(this.maintenanceRead(request, parent).resolution.dependencies);
  }
  async withMaintenanceDependencies<T>(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    task: () => Promise<T>
  ): Promise<T> {
    request = structuredClone(request);
    parent = snapshotApplicationMaintenanceParent(parent);
    definition = structuredClone(definition);
    offer = structuredClone(offer);
    assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    return this.withLifecycleCommitGuard(parent.sourceScope, async () => {
      const original = await this.maintenanceDeclaration(request, parent, definition, offer);
      if (!original) throw new Error('application_maintenance_declaration_required');
      const resolution = await this.resolveDependencies?.maintenance?.(
        structuredClone(request),
        structuredClone(original.sourceRun),
        parent.capability,
        structuredClone(parent.arguments),
        structuredClone(parent.evidence),
        parent.sourceScope,
        Object.freeze({
          ...(original.record.dependencySourceDigest !== undefined
            ? { dependencySourceDigest: original.record.dependencySourceDigest }
            : {})
        })
      );
      if (!resolution) throw new Error('application_maintenance_source_unavailable');
      const selected = structuredClone(resolution.dependencies);
      const key = (value: { capability: string; arguments: Record<string, unknown> }) => ({
        capability: value.capability,
        argumentsDigest: permissionDigest(value.arguments)
      });
      const declared = (original.record.dependencies ?? []).map((d) => ({
        capability: d.capability,
        argumentsDigest: d.argumentsDigest
      }));
      const expected = applicationCallDependencies(parent.capability, parent.arguments).map(key);
      const valid =
        resolution.declarationBasis === 'static'
          ? original.record.dependencySourceDigest === undefined &&
            permissionDigest(declared) === permissionDigest(expected) &&
            permissionDigest(selected.map(key)) === permissionDigest(expected)
          : original.record.dependencySourceDigest !== undefined &&
            selected.every((d) =>
              declared.some((old) => permissionDigest(old) === permissionDigest(key(d)))
            );
      if (!valid) throw new Error('application_maintenance_declaration_required');
      const scope = {
        active: true,
        requestDigest: permissionDigest(request),
        parentDigest: this.maintenanceParentDigest(parent),
        declarationDigest: permissionDigest(original.record),
        resolution: { ...resolution, dependencies: selected },
        checked: new Map<string, ApplicationDependencyInput>()
      };
      const validate = async () => {
        const current = await this.maintenanceDeclaration(request, parent, definition, offer);
        if (!current || permissionDigest(current.record) !== scope.declarationDigest)
          throw new Error('application_maintenance_declaration_required');
        for (const dependency of scope.checked.values()) {
          if (
            !(await this.maintenanceDependencyMatches(request, parent, current.record, dependency))
          )
            throw new Error('application_maintenance_declaration_required');
        }
        assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
      };
      try {
        const value = await resolution.withRead(async () => {
          await validate();
          const value = await this.maintenanceReads.run(scope, () =>
            this.withLifecycleCommitGuard(
              {
                get active() {
                  return scope.active;
                },
                onDispose: () => () => {}
              },
              async () => {
                try {
                  return await task();
                } finally {
                  scope.active = false;
                }
              }
            )
          );
          await validate();
          return value;
        });
        await validate();
        return value;
      } finally {
        scope.active = false;
      }
    });
  }
  private async maintenanceDependencyMatches(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    record: ApplicationCallDeclaration,
    dependency: ApplicationDependencyInput
  ) {
    if (
      !dependency.definition.registered ||
      dependency.offer.capability !== dependency.definition.id ||
      dependency.offer.executorKey !== 'builtin:assistant'
    )
      return false;
    const current = await this.maintenanceScope?.(
      structuredClone(request),
      dependency.definition.id
    );
    assertSessionMaintenanceEvidenceScope(parent.sourceScope, request, parent.source);
    if (!current || current.ownerId !== request.principal.localOwnerAuthentication?.ownerId)
      return false;
    for (const d of record.dependencies ?? []) {
      if (
        d.capability === dependency.definition.id &&
        d.argumentsDigest === permissionDigest(dependency.arguments) &&
        d.definitionDigest === permissionDigest(dependency.definition) &&
        (await this.scopeMatches(d, current, dependency.offer.scope, (original) =>
          this.maintenanceScope!(structuredClone(request), dependency.definition.id, original)
        ))
      )
        return true;
    }
    return false;
  }
  async matchesMaintenanceDependency(
    request: SessionMaintenanceSourceRequest,
    parent: ApplicationMaintenanceDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    dependency: ApplicationDependencyInput
  ) {
    const scope = this.maintenanceRead(request, parent);
    if (
      !scope.resolution.dependencies.some(
        (d) =>
          d.capability === dependency.definition.id &&
          permissionDigest(d.arguments) === permissionDigest(dependency.arguments)
      )
    )
      return false;
    const original = await this.maintenanceDeclaration(request, parent, definition, offer);
    if (
      !original ||
      permissionDigest(original.record) !== scope.declarationDigest ||
      !(await this.maintenanceDependencyMatches(request, parent, original.record, dependency))
    )
      return false;
    this.maintenanceRead(request, parent);
    scope.checked.set(
      permissionDigest({ capability: dependency.definition.id, arguments: dependency.arguments }),
      structuredClone(dependency)
    );
    return true;
  }
  async dependencies(run: RunRecord, capability: string, args: Record<string, unknown>) {
    const resolution = await this.readResolution(run, capability, args);
    return resolution
      ? structuredClone(resolution.dependencies)
      : applicationCallDependencies(capability, args);
  }
  private readResolution(run: RunRecord, capability: string, args: Record<string, unknown>) {
    const scope = this.reads.getStore();
    // Only reuse source facts while their original per-SQL and final read fences
    // are active. Current permission, parent attempt and writer checks are never cached.
    if (
      scope?.active &&
      scope.runId === run.id &&
      scope.capability === capability &&
      scope.argumentsDigest === permissionDigest(args) &&
      scope.bindingDigest === run.binding?.closureDigest &&
      scope.generation === run.leaseGeneration
    )
      return Promise.resolve(scope.resolution);
    return this.resolveDependencies?.(run, capability, args);
  }
  private async current(run: RunRecord, capability: string, args?: Record<string, unknown>) {
    const live = await this.runs.getRun(run.id);
    const residentCall = Boolean(
      live?.binding?.agent &&
      ((sessionToolRole(capability) === 'localPathSearch' &&
        (await this.canSearchLocalPaths?.(live))) ||
        (args &&
          sessionPolicyFor(capability)?.classify?.(capability, args) === 'selection-read' &&
          (await this.inspectSelection?.(live, args))))
    );
    const laneGuards = live ? await applicationLaneGuards(this.engine, live, capability) : null;
    const subjectGuards = live
      ? ((await this.runs.nativeSessionSubjectGuards?.(live, residentCall)) ?? laneGuards)
      : null;
    if (
      !applicationPermission(capability) ||
      !live?.binding ||
      !isBindingIntact(live.binding) ||
      live.executionKind !== 'harness' ||
      live.status !== 'running' ||
      live.barrier.active ||
      (live.binding.agent && !(residentCall && subjectGuards?.length)) ||
      live.binding.agentDebug ||
      live.parentRunId ||
      !live.input.principal ||
      (live.input.principal.source !== 'trusted-local' && !subjectGuards?.length) ||
      live.input.principal.subject.kind !== 'user' ||
      (live.input.principal.peerAccess &&
        (!supportsPeerProjectFileCall(capability) || !subjectGuards?.length)) ||
      (live.input.sessionContext?.executionOptions?.taskMode && !subjectGuards?.length) ||
      !live.input.principal.localOwnerAuthentication ||
      permissionDigest(live.input.principal) !== permissionDigest(live.binding.principal) ||
      live.binding.closureDigest !== run.binding?.closureDigest ||
      live.leaseGeneration !== run.leaseGeneration ||
      !((runDeadlineAt(live) ?? Infinity) > Date.now()) ||
      (live.input.sessionContext && !(await this.runs.revalidateSessionRun?.(live.id))?.ok)
    )
      return null;
    const pin = live.binding.tools.find((tool) => tool.capability === capability);
    if (
      !pin ||
      pin.connector ||
      pin.workflow ||
      pin.application ||
      pin.applicationAgent ||
      pin.capabilityVersion !== '1.0.0'
    )
      return null;
    const scope = await this.currentScope(live, capability);
    if (!scope || scope.ownerId !== live.input.principal.localOwnerAuthentication.ownerId)
      return null;
    return {
      run: live,
      scope,
      subjectGuards: subjectGuards ?? [],
      executorKey: residentCall ? permissionExecutor(live, capability) : 'builtin:assistant'
    };
  }
  async declare(
    reference: NativeToolPreparationReference,
    run: RunRecord,
    definition: SystemCapability,
    args: Record<string, unknown>,
    offer: PermissionOffer,
    dependencies: readonly ApplicationDependencyInput[] = []
  ): Promise<ApplicationCallDeclaration> {
    const current = await this.current(run, definition.id, args);
    if (
      !current ||
      !definition.registered ||
      offer.executorKey !== current.executorKey ||
      offer.capability !== definition.id ||
      reference.kind !== 'native-tool-preparation' ||
      reference.runId !== run.id ||
      !reference.callId.startsWith('tool:') ||
      reference.generation !== current.run.leaseGeneration ||
      reference.bindingDigest !== current.run.binding!.closureDigest
    )
      throw new Error('application_call_declaration_required');
    // A reviewed folder-write takeover retains its immutable original declaration.
    // The normal policy and target still evaluate permissions for this invocation.
    const recovered = supportsFolderWriteRecovery(definition.id)
      ? await this.originalFolderWrite?.(
          run.id,
          run.leaseGeneration,
          definition.id,
          args,
          reference.callId
        )
      : undefined;
    if (recovered) {
      if (
        recovered.currentFence !== reference.writerFence ||
        recovered.runtimeSessionId !== reference.runtimeSessionId ||
        dependencies.length ||
        !(await this.matches(run, definition.id, args, offer, reference.callId))
      )
        throw new Error('application_call_declaration_required');
      const row = (
        await this.engine.query(
          'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=? AND generation=? AND binding_digest=? AND writer_digest=?',
          [
            run.id,
            reference.callId,
            recovered.generation,
            reference.bindingDigest,
            permissionDigest(recovered.writerFence)
          ]
        )
      ).rows[0];
      const original = row && (JSON.parse(String(row.record_json)) as ApplicationCallDeclaration);
      if (
        !original ||
        original.definitionDigest !== permissionDigest(definition) ||
        original.dependencies?.length ||
        original.capability !== definition.id ||
        original.argumentsDigest !== permissionDigest(args)
      )
        throw new Error('application_call_declaration_required');
      return original;
    }
    const resolution = await this.resolveDependencies?.(run, definition.id, args);
    const expected = resolution?.dependencies ?? applicationCallDependencies(definition.id, args);
    if (expected.length !== dependencies.length)
      throw new Error('application_dependency_declaration_required');
    const sealedDependencies: ApplicationDependencyDeclaration[] = [];
    for (const [index, dependency] of dependencies.entries()) {
      const target = expected[index]!;
      const dependent = await this.current(run, dependency.definition.id);
      if (
        !dependent ||
        !dependency.definition.registered ||
        dependency.definition.id !== target.capability ||
        permissionDigest(dependency.arguments) !== permissionDigest(target.arguments) ||
        dependency.offer.capability !== target.capability ||
        dependency.offer.executorKey !== 'builtin:assistant'
      )
        throw new Error('application_dependency_declaration_required');
      sealedDependencies.push({
        capability: target.capability,
        argumentsDigest: permissionDigest(dependency.arguments),
        definitionDigest: permissionDigest(dependency.definition),
        scopeDigest: permissionDigest({
          application: dependent.scope,
          permission: dependency.offer.scope
        }),
        scope: dependent.scope,
        permissionScope: dependency.offer.scope
      });
    }
    const record: ApplicationCallDeclaration = {
      id: newEntityId(),
      ownerId: current.scope.ownerId,
      runId: run.id,
      callId: reference.callId,
      capability: definition.id,
      executorKey: current.executorKey,
      generation: reference.generation,
      bindingDigest: reference.bindingDigest,
      writerDigest: permissionDigest(reference.writerFence),
      argumentsDigest: permissionDigest(args),
      definitionDigest: permissionDigest(definition),
      scopeDigest: permissionDigest({ application: current.scope, permission: offer.scope }),
      scope: current.scope,
      permissionScope: offer.scope,
      destination: current.scope.destination,
      ...(sealedDependencies.length ? { dependencies: sealedDependencies } : {}),
      ...(resolution ? { dependencySourceDigest: resolution.sourceDigest } : {}),
      createdAt: new Date().toISOString()
    };
    return this.engine.coordinate(
      `application-declaration:${run.id}:${reference.callId}`,
      async () => {
        const prior = (
          await this.engine.query(
            'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=? AND generation=? AND binding_digest=? AND writer_digest=?',
            [
              run.id,
              reference.callId,
              reference.generation,
              reference.bindingDigest,
              record.writerDigest
            ]
          )
        ).rows[0];
        const saved = prior
          ? (JSON.parse(String(prior['record_json'])) as ApplicationCallDeclaration)
          : null;
        if (
          saved &&
          (permissionDigest(saved.dependencies ?? []) !==
            permissionDigest(record.dependencies ?? []) ||
            [
              'capability',
              'executorKey',
              'argumentsDigest',
              'definitionDigest',
              'scopeDigest',
              'dependencySourceDigest'
            ].some(
              (key) =>
                saved[key as keyof ApplicationCallDeclaration] !==
                record[key as keyof ApplicationCallDeclaration]
            ))
        )
          throw new Error('application_call_declaration_conflict');
        // Every path retains its own declaration and permission checks above.
        // Repeating the identical installation predicate adds no protection and
        // can exceed the SQLite statement budget for valid recursive directories.
        const installationScopes = [
          ...new Map(
            [{ capability: definition.id, scope: current.scope }, ...sealedDependencies].map(
              ({ capability, scope }) => [
                JSON.stringify([
                  capability,
                  scope.installationId,
                  scope.controlRevision,
                  scope.revisionId
                ]),
                { capability, scope }
              ]
            )
          ).values()
        ];
        const predicates = this.installationPredicates;
        if (!predicates) throw new Error('application_installation_guard_unavailable');
        const write = async () => {
          const guards: EngineStatement[] = [];
          for (const entry of installationScopes) {
            const currentGuards = await predicates(entry.capability, structuredClone(entry.scope));
            if (!currentGuards.length)
              throw new Error('application_installation_guard_unavailable');
            guards.push(...currentGuards);
          }
          return this.engine.transact(async (tx) =>
            tx.transaction([
              ...guards,
              ...current.subjectGuards,
              preparationGuard(this.engine, reference, await tx.now()),
              ...(saved
                ? []
                : [
                    {
                      sql: `INSERT INTO capability_call_declarations(id,owner_id,run_id,call_id,generation,binding_digest,writer_digest,capability,executor_key,record_json,declaration_seq)
                    SELECT ?,?,?,?,?,?,?,?,?,?,COALESCE(MAX(declaration_seq),0)+1 FROM capability_call_declarations`,
                      params: [
                        record.id,
                        record.ownerId,
                        record.runId,
                        record.callId,
                        record.generation,
                        record.bindingDigest,
                        record.writerDigest,
                        record.capability,
                        record.executorKey,
                        JSON.stringify(record)
                      ]
                    }
                  ]),
              ...current.subjectGuards,
              ...guards
            ])
          );
        };
        await (resolution ? resolution.withRead(write) : write());
        return saved ?? record;
      }
    );
  }
  async matches(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    offer: PermissionOffer,
    callId?: string,
    workspace?: ApplicationWorkspaceTarget
  ) {
    if (!run.binding) return false;
    if (sealedPlanRead(run, capability))
      return this.matchesPlanRead(run, capability, args, offer, callId);
    // Nested resource operations may only be declared on their parent. Without a
    // direct declaration there is no task delegation to validate for this call.
    const recovery = supportsFolderWriteRecovery(capability)
      ? await this.originalFolderWrite?.(run.id, run.leaseGeneration, capability, args, callId)
      : undefined;
    if (recovery) callId = recovery.callId;
    const candidates = await this.engine.query(
      `SELECT 1 FROM capability_call_declarations
       WHERE run_id=? AND capability=? AND generation=? AND binding_digest=?
       AND arguments_digest=?${callId ? ' AND call_id=?' : ''} LIMIT 1`,
      [
        run.id,
        capability,
        recovery?.generation ?? run.leaseGeneration,
        run.binding.closureDigest,
        permissionDigest(args),
        ...(callId ? [callId] : [])
      ]
    );
    if (!candidates.rows.length) return false;
    // A candidate grants nothing. The current host, session and exact writer
    // still have to authorize consumption, even after a lease rollover.
    const current = await this.current(run, capability, args);
    if (!current || offer.executorKey !== current.executorKey) return false;
    const mapping = (
      await this.engine.query(
        'SELECT writer_fence FROM agent_session_mappings WHERE run_id=? AND released_at IS NULL AND lease_expires_at>?',
        [run.id, await this.engine.now()]
      )
    ).rows[0];
    if (!mapping) return false;
    const rows = await this.engine.query(
      `SELECT record_json FROM capability_call_declarations WHERE run_id=? AND capability=? AND generation=? AND binding_digest=? AND writer_digest=?${callId ? ' AND call_id=?' : ''}`,
      [
        run.id,
        capability,
        recovery?.generation ?? run.leaseGeneration,
        run.binding!.closureDigest,
        permissionDigest(recovery?.writerFence ?? mapping['writer_fence']),
        ...(callId ? [callId] : [])
      ]
    );
    for (const row of rows.rows) {
      const record = JSON.parse(String(row['record_json'])) as ApplicationCallDeclaration;
      if (
        record.executorKey !== offer.executorKey ||
        record.argumentsDigest !== permissionDigest(args)
      )
        continue;
      if (
        workspace &&
        (record.scope.workspace?.rootId !== workspace.rootId ||
          record.scope.workspace.revision !== workspace.revision)
      )
        continue;
      const permission = documentDeclarationScope(
        capability,
        args,
        record.permissionScope,
        offer.scope
      );
      if (record.scopeDigest === permissionDigest({ application: current.scope, permission }))
        return true;
      if (
        (isBoundResourceRead(capability) || recovery) &&
        this.recoveredRead &&
        record.scope.versionId === current.scope.versionId &&
        (await this.scopeMatches(record, current.scope, permission, (scope) =>
          this.recoveredRead!(current.run, capability, scope)
        ))
      )
        return true;
    }
    return false;
  }
  /** The dispatched ledger call of a plan read declares it: the call holds the exact arguments. */
  private async matchesPlanRead(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    offer: PermissionOffer,
    callId?: string
  ) {
    const live = await this.runs.getRun(run.id);
    const principal = live?.input.principal;
    const pin = live?.binding?.tools.find((tool) => tool.capability === capability);
    if (
      !live?.binding ||
      !isBindingIntact(live.binding) ||
      live.binding.closureDigest !== run.binding!.closureDigest ||
      live.leaseGeneration !== run.leaseGeneration ||
      live.status !== 'running' ||
      live.barrier.active ||
      live.binding.agentDebug ||
      !principal?.localOwnerAuthentication ||
      principal.subject.kind !== 'user' ||
      principal.peerAccess ||
      permissionDigest(principal) !== permissionDigest(live.binding.principal) ||
      offer.executorKey !== 'builtin:assistant' ||
      !pin ||
      pin.connector ||
      pin.capabilityVersion !== '1.0.0' ||
      !((runDeadlineAt(live) ?? Infinity) > Date.now()) ||
      !(await this.runs.revalidateSessionRun?.(live.id))?.ok
    )
      return false;
    const calls = await this.runs.listCalls(live.id, ['dispatched']);
    const scope = await this.currentScope(live, capability);
    return (
      scope?.ownerId === principal.localOwnerAuthentication.ownerId &&
      calls.some(
        (call) =>
          'tool:' + call.id === callId &&
          call.capabilityId === capability &&
          call.generation === live.leaseGeneration &&
          call.sideEffect === 'none' &&
          permissionDigest(toolUserArguments(call.input)) === permissionDigest(args)
      )
    );
  }
  private async parentDeclarations(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    parentDefinition: SystemCapability,
    parentOffer: PermissionOffer
  ): Promise<{ records: ApplicationCallDeclaration[]; sourceRun: RunRecord } | null> {
    if (
      parentDefinition.id !== parent.capability ||
      !parentDefinition.registered ||
      parentOffer.capability !== parent.capability ||
      parentOffer.executorKey !== 'builtin:assistant'
    )
      return null;
    const origin = parent.origin;
    if (origin.kind === 'historical')
      assertSessionEvidenceSourceScope(origin.sourceScope, run, origin.source);
    const current = await this.current(run, parent.capability);
    if (!current) return null;
    let sourceRun = current.run;
    if (origin.kind === 'historical') {
      assertSessionEvidenceSourceScope(origin.sourceScope, current.run, origin.source);
      const previous = await this.runs.getRun(origin.source.runId);
      const principal = previous?.input.principal;
      const currentPrincipal = current.run.input.principal!;
      const pin = previous?.binding?.tools.find((tool) => tool.capability === parent.capability);
      if (
        !previous ||
        previous.id === current.run.id ||
        !['succeeded', 'failed', 'canceled'].includes(previous.status) ||
        previous.executionKind !== 'harness' ||
        previous.parentRunId ||
        !previous.binding ||
        !isBindingIntact(previous.binding) ||
        previous.binding.agent ||
        previous.binding.agentDebug ||
        !previous.sessionId ||
        previous.sessionId !== current.run.sessionId ||
        previous.input.sessionContext?.sessionId !== previous.sessionId ||
        current.run.input.sessionContext?.sessionId !== previous.sessionId ||
        previous.tenantId !== current.run.tenantId ||
        previous.workspaceId !== current.run.workspaceId ||
        principal?.subject.kind !== 'user' ||
        principal.subject.id !== currentPrincipal.subject.id ||
        principal.tenantId !== previous.tenantId ||
        principal.workspaceId !== previous.workspaceId ||
        principal.peerAccess ||
        permissionDigest(principal) !== permissionDigest(previous.binding.principal) ||
        !sameLocalOwnerExecutionAuthority(
          principal.localOwnerAuthentication,
          currentPrincipal.localOwnerAuthentication
        ) ||
        !pin ||
        pin.connector ||
        pin.workflow ||
        pin.capabilityVersion !== '1.0.0' ||
        origin.source.tool !== parent.capability ||
        origin.source.callId !== origin.evidence.callId ||
        permissionDigest(JSON.parse(origin.source.arguments)) !== permissionDigest(parent.arguments)
      )
        return null;
      sourceRun = previous;
    }
    const callId = origin.kind === 'executing' ? origin.callId : origin.evidence.callId;
    if (!callId.startsWith('tool:')) return null;
    const row = (
      await this.engine.query(
        'SELECT * FROM agent_call_correlations WHERE run_id=? AND call_id=?',
        [sourceRun.id, callId]
      )
    ).rows[0];
    if (
      !row ||
      row['kind'] !== 'tool' ||
      row['provider_or_tool'] !== parent.capability ||
      typeof row['writer_fence'] !== 'string' ||
      !row['intent_recorded_at']
    )
      return null;
    const intent = JSON.parse(String(row['intent'] ?? 'null')) as {
      arguments?: Record<string, unknown>;
      executionPin?: { capability?: string };
      sideEffect?: string;
      schemaDigest?: string;
      notDispatched?: boolean;
    } | null;
    if (
      !intent ||
      intent.notDispatched ||
      intent.executionPin?.capability !== parent.capability ||
      permissionDigest(intent.arguments) !== permissionDigest(parent.arguments) ||
      intent.sideEffect !== parentDefinition.sideEffect ||
      intent.schemaDigest !== 'sha256:' + sha256Hex(JSON.stringify(parentDefinition.schema))
    )
      return null;
    if (origin.kind === 'executing') {
      if (
        origin.generation !== current.run.leaseGeneration ||
        origin.bindingDigest !== current.run.binding!.closureDigest ||
        origin.attemptId !== row['attempt_id'] ||
        row['dispatch_state'] !== 'in-flight' ||
        row['receipt'] !== null ||
        row['receipt_recorded_at'] !== null
      )
        return null;
      const mapping = (
        await this.engine.query(
          'SELECT writer_fence FROM agent_session_mappings WHERE run_id=? AND released_at IS NULL AND lease_expires_at>?',
          [run.id, await this.engine.now()]
        )
      ).rows[0];
      if (!mapping || mapping['writer_fence'] !== row['writer_fence']) return null;
    } else {
      const receipt = JSON.parse(String(row['receipt'] ?? 'null')) as {
        outcome?: string;
        result?: { value?: unknown };
        reason?: string;
      } | null;
      if (
        row['dispatch_state'] !== 'completed' ||
        !row['receipt_recorded_at'] ||
        receipt?.outcome !== 'succeeded' ||
        permissionDigest(origin.evidence) !==
          permissionDigest(
            nativeToolEvidence({
              callId,
              tool: parent.capability,
              arguments: intent.arguments,
              value: receipt.result?.value
            })
          )
      )
        return null;
      if (
        origin.kind === 'historical' &&
        permissionDigest(JSON.parse(origin.source.content)) !==
          permissionDigest({
            outcome: receipt.outcome,
            result: receipt.result,
            ...(receipt.reason ? { reason: receipt.reason } : {})
          })
      )
        return null;
    }
    // Historical consumption retains the dispatched writer; it must not be re-attributed to a resumed writer.
    const rows = await this.engine.query(
      'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=? AND capability=? AND binding_digest=? AND writer_digest=?',
      [
        sourceRun.id,
        callId,
        parent.capability,
        sourceRun.binding!.closureDigest,
        permissionDigest(row['writer_fence'])
      ]
    );
    const records: ApplicationCallDeclaration[] = [];
    for (const raw of rows.rows) {
      const record = JSON.parse(String(raw.record_json)) as ApplicationCallDeclaration;
      if (
        (origin.kind !== 'executing' || record.generation === origin.generation) &&
        record.ownerId === current.scope.ownerId &&
        record.argumentsDigest === permissionDigest(parent.arguments) &&
        record.definitionDigest === permissionDigest(parentDefinition) &&
        (await this.scopeMatches(
          record,
          current.scope,
          parentOffer.scope,
          origin.kind === 'executing'
            ? undefined
            : (original) => this.currentScope(current.run, parent.capability, original)
        ))
      )
        records.push(record);
    }
    if (origin.kind === 'historical') {
      assertSessionEvidenceSourceScope(origin.sourceScope, current.run, origin.source);
      const fresh = await this.runs.getRun(sourceRun.id);
      if (!fresh || permissionDigest(fresh) !== permissionDigest(sourceRun)) return null;
    }
    return { records, sourceRun };
  }
  async withDependencies<T>(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    task: () => Promise<T>
  ): Promise<T> {
    // Snapshot before asynchronous authentication. Domain selectors receive only
    // the original authenticated writer or receipt and immutable declaration scope.
    if (parent.origin.kind === 'historical') run = structuredClone(run);
    parent = snapshotApplicationDependencyParent(parent);
    const consume = () => this.consumeDependencies(run, parent, definition, offer, task);
    if (parent.origin.kind !== 'historical') return consume();
    assertSessionEvidenceSourceScope(parent.origin.sourceScope, run, parent.origin.source);
    // Fence selection itself, not only its eventual consumer. A detached selector
    // must not keep using the database after its original Session reader exits.
    return this.withLifecycleCommitGuard(parent.origin.sourceScope, consume);
  }
  private async consumeDependencies<T>(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    definition: SystemCapability,
    offer: PermissionOffer,
    task: () => Promise<T>
  ): Promise<T> {
    const authenticated = await this.parentDeclarations(run, parent, definition, offer);
    if (!authenticated?.records.length)
      throw new Error('application_dependency_declaration_required');
    const { records, sourceRun } = authenticated;
    if (parent.origin.kind === 'historical' && records.length !== 1)
      throw new Error('application_dependency_declaration_required');
    const retained =
      parent.origin.kind === 'historical'
        ? await this.resolveDependencies?.historical?.(
            structuredClone(run),
            structuredClone(sourceRun),
            parent.capability,
            structuredClone(parent.arguments),
            structuredClone(parent.origin.evidence),
            parent.origin.sourceScope,
            Object.freeze({
              ...(records[0]!.dependencySourceDigest !== undefined
                ? { dependencySourceDigest: records[0]!.dependencySourceDigest }
                : {})
            })
          )
        : parent.origin.kind === 'recorded'
          ? await this.resolveDependencies?.recorded?.(
              run,
              parent.capability,
              structuredClone(parent.arguments),
              structuredClone(parent.origin.evidence)
            )
          : await this.resolveDependencies?.executing?.(
              run,
              parent.capability,
              structuredClone(parent.arguments),
              structuredClone(parent.origin)
            );
    if (parent.origin.kind === 'historical' && !retained)
      throw new Error('application_historical_source_unavailable');
    const resolution =
      retained ?? (await this.resolveDependencies?.(run, parent.capability, parent.arguments));
    const staticHistory =
      parent.origin.kind === 'historical' &&
      retained &&
      'declarationBasis' in retained &&
      retained.declarationBasis === 'static';
    const expectedStatic = staticHistory
      ? applicationCallDependencies(parent.capability, parent.arguments).map((dependency) => ({
          capability: dependency.capability,
          argumentsDigest: permissionDigest(dependency.arguments)
        }))
      : null;
    const declaration = records.find((record) => {
      if (staticHistory) {
        const declared = (record.dependencies ?? []).map((dependency) => ({
          capability: dependency.capability,
          argumentsDigest: dependency.argumentsDigest
        }));
        const selected = retained.dependencies.map((dependency) => ({
          capability: dependency.capability,
          argumentsDigest: permissionDigest(dependency.arguments)
        }));
        return (
          record.dependencySourceDigest === undefined &&
          permissionDigest(declared) === permissionDigest(expectedStatic) &&
          permissionDigest(selected) === permissionDigest(expectedStatic)
        );
      }
      return retained
        ? record.dependencySourceDigest !== undefined &&
            retained.dependencies.every((dependency) =>
              record.dependencies?.some(
                (original) =>
                  original.capability === dependency.capability &&
                  original.argumentsDigest === permissionDigest(dependency.arguments)
              )
            )
        : record.dependencySourceDigest === resolution?.sourceDigest;
    });
    if (!declaration) throw new Error('application_dependency_declaration_required');
    if (!resolution) return task();
    const callId =
      parent.origin.kind === 'executing' ? parent.origin.callId : parent.origin.evidence.callId;
    const scope = {
      active: true,
      runId: run.id,
      callId,
      digest: resolution.sourceDigest,
      capability: parent.capability,
      argumentsDigest: permissionDigest(parent.arguments),
      bindingDigest: run.binding!.closureDigest,
      generation: run.leaseGeneration,
      ...(retained
        ? { retainedDeclaration: { id: declaration.id, digest: permissionDigest(declaration) } }
        : {}),
      resolution: { ...resolution, dependencies: structuredClone(resolution.dependencies) }
    };
    try {
      const read = () =>
        resolution.withRead(() =>
          this.reads.run(scope, async () => {
            const validateRetainedParent = async () => {
              if (
                scope.retainedDeclaration &&
                !(await this.parentDeclarations(run, parent, definition, offer))?.records.some(
                  (record) =>
                    record.id === scope.retainedDeclaration!.id &&
                    permissionDigest(record) === scope.retainedDeclaration!.digest
                )
              )
                throw new Error('application_dependency_declaration_required');
            };
            try {
              await validateRetainedParent();
              const value = await this.withLifecycleCommitGuard(
                {
                  get active() {
                    return scope.active;
                  },
                  onDispose: () => () => {}
                },
                async () => {
                  try {
                    return await task();
                  } finally {
                    scope.active = false;
                  }
                }
              );
              await validateRetainedParent();
              return value;
            } finally {
              scope.active = false;
            }
          })
        );
      return await read();
    } finally {
      scope.active = false;
    }
  }
  async matchesDependency(
    run: RunRecord,
    parent: ApplicationDependencyParent,
    parentDefinition: SystemCapability,
    parentOffer: PermissionOffer,
    dependency: ApplicationDependencyInput
  ): Promise<boolean> {
    const resolution = await this.readResolution(run, parent.capability, parent.arguments);
    const expected =
      resolution?.dependencies ?? applicationCallDependencies(parent.capability, parent.arguments);
    if (
      !expected.some(
        (d) =>
          d.capability === dependency.definition.id &&
          permissionDigest(d.arguments) === permissionDigest(dependency.arguments)
      ) ||
      !dependency.definition.registered ||
      dependency.offer.capability !== dependency.definition.id ||
      dependency.offer.executorKey !== 'builtin:assistant'
    )
      return false;
    if (resolution) {
      const scope = this.reads.getStore();
      const callId =
        parent.origin.kind === 'executing' ? parent.origin.callId : parent.origin.evidence.callId;
      if (
        !scope?.active ||
        scope.runId !== run.id ||
        scope.callId !== callId ||
        scope.digest !== resolution.sourceDigest
      )
        return false;
    }
    const dependent = await this.current(run, dependency.definition.id);
    if (!dependent) return false;
    const records =
      (await this.parentDeclarations(run, parent, parentDefinition, parentOffer))?.records ?? [];
    const recorded = this.reads.getStore()?.retainedDeclaration;
    for (const record of records) {
      if (
        !(recorded
          ? record.id === recorded.id && permissionDigest(record) === recorded.digest
          : record.dependencySourceDigest === resolution?.sourceDigest)
      )
        continue;
      for (const d of record.dependencies ?? []) {
        if (
          d.capability === dependency.definition.id &&
          d.argumentsDigest === permissionDigest(dependency.arguments) &&
          d.definitionDigest === permissionDigest(dependency.definition) &&
          (await this.scopeMatches(
            d,
            dependent.scope,
            dependency.offer.scope,
            parent.origin.kind === 'executing'
              ? undefined
              : (original) => this.currentScope(dependent.run, dependency.definition.id, original)
          ))
        )
          return true;
      }
    }
    return false;
  }
  /** Recover the exact historical application revision of a pre-source-pin Run. */
  async recordedRunScope(
    run: RunRecord,
    capability: string
  ): Promise<ApplicationPermissionScope | null> {
    const binding = run.binding,
      ownerId = binding?.principal.localOwnerAuthentication?.ownerId;
    if (!binding || !ownerId || !isBindingIntact(binding)) return null;
    const { rows } = await this.engine.query(
      `SELECT DISTINCT scope_json AS scope FROM capability_call_declarations
       WHERE owner_id=? AND run_id=? AND binding_digest=? AND capability=? LIMIT 2`,
      [ownerId, run.id, binding.closureDigest, capability]
    );
    if (rows.length > 1) throw new Error('application_declaration_scope_ambiguous');
    return rows.length
      ? (JSON.parse(String(rows[0]!['scope'])) as ApplicationPermissionScope)
      : null;
  }
  async list(ownerId: string, executorKey: string | null): Promise<ApplicationCallDeclaration[]> {
    const rows = await this.engine.query(
      'SELECT record_json FROM capability_call_declarations WHERE owner_id=? AND (CAST(? AS TEXT) IS NULL OR executor_key=?) ORDER BY declaration_seq DESC LIMIT 100',
      [ownerId, executorKey, executorKey]
    );
    return rows.rows.map(
      (row) => JSON.parse(String(row['record_json'])) as ApplicationCallDeclaration
    );
  }
}
