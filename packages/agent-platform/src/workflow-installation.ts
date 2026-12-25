import {
  personalDataOwnerId,
  personalDataOwnerRef,
  type PersonalDataOwner
} from '@keeco/identity/portable';
import { isAccountReferenceIncludingLegacy, isEntityId, newEntityId } from '@keeco/ids';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';

/** Account-owned selection of an immutable production release; never a resource grant. */
export type WorkflowInstallationRecord = PersonalDataOwner & {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly releaseId: string;
  readonly runtimeRevisionId: string;
  readonly runtimeRevisionDigest: string;
  readonly status: 'installed' | 'removed';
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};
export type WorkflowInstallationActor = PersonalDataOwner & {
  /** Resolved by the identity authority, never supplied in an HTTP body. */
  /** Current resource subject; membership is checked by the host authority below. */
  readonly tenantId: string;
  readonly subjectId: string;
};
export interface WorkflowInstallationAuthority {
  authorize(
    actor: WorkflowInstallationActor,
    target: {
      workflowId: string;
      operation: 'install' | 'update' | 'run';
    }
  ): Promise<boolean>;
}
export interface WorkflowInstallationListOptions {
  readonly limit?: number;
  readonly beforeId?: string;
  readonly includeRemoved?: boolean;
}

export function assertWorkflowInstallationWrite(
  row: WorkflowInstallationRecord,
  expectedVersion: number | null
): void {
  if (
    !isEntityId(row.id) ||
    !isAccountReferenceIncludingLegacy(personalDataOwnerId(row)) ||
    !row.tenantId ||
    !row.workflowId ||
    !row.releaseId ||
    !row.runtimeRevisionId ||
    !/^sha256:[a-f0-9]{64}$/.test(row.runtimeRevisionDigest) ||
    !['installed', 'removed'].includes(row.status) ||
    !Number.isSafeInteger(row.version) ||
    row.version !== (expectedVersion ?? 0) + 1 ||
    (expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) ||
    !(row.createdAt instanceof Date) ||
    !Number.isFinite(row.createdAt.getTime()) ||
    !(row.updatedAt instanceof Date) ||
    !Number.isFinite(row.updatedAt.getTime())
  )
    throw new AgentPlatformError('agent_invalid', 'Invalid workflow installation');
}

/** Both stores use the same CAS and immutable owner/source rules. */
export function assertWorkflowInstallationChange(
  previous: WorkflowInstallationRecord | null,
  next: WorkflowInstallationRecord,
  expected: number | null
): void {
  assertWorkflowInstallationWrite(next, expected);
  if (
    expected === null
      ? previous !== null
      : !previous ||
        previous.version !== expected ||
        previous.id !== next.id ||
        JSON.stringify(personalDataOwnerRef(previous)) !==
          JSON.stringify(personalDataOwnerRef(next)) ||
        previous.tenantId !== next.tenantId ||
        previous.workflowId !== next.workflowId ||
        previous.createdAt.getTime() !== next.createdAt.getTime()
  )
    throw new AgentPlatformError(
      'workflow_installation_conflict',
      'Workflow installation changed; reload before retrying'
    );
}

export function workflowInstallationLimit(options: WorkflowInstallationListOptions): number {
  const limit = options.limit ?? 50;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 101 ||
    (options.beforeId !== undefined && !isEntityId(options.beforeId))
  )
    throw new AgentPlatformError('agent_invalid', 'Invalid installation page');
  return limit;
}

export class WorkflowInstallationService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly authority: WorkflowInstallationAuthority,
    private readonly now: () => Date = () => new Date()
  ) {}

  async get(accountId: string, id: string): Promise<WorkflowInstallationRecord> {
    this.account(accountId);
    const row = await this.store.getWorkflowInstallation(accountId, id);
    if (!row)
      throw new AgentPlatformError(
        'workflow_installation_not_found',
        'Workflow installation not found'
      );
    return row;
  }
  list(accountId: string, options: WorkflowInstallationListOptions = {}) {
    this.account(accountId);
    workflowInstallationLimit(options);
    return this.store.listWorkflowInstallations(accountId, options);
  }
  private account(accountId: string) {
    if (!isAccountReferenceIncludingLegacy(accountId))
      throw new AgentPlatformError('agent_invalid', 'Verified account required');
  }
  private async authorize(
    actor: WorkflowInstallationActor,
    workflowId: string,
    operation: 'install' | 'update' | 'run'
  ) {
    this.account(personalDataOwnerId(actor));
    if (
      !actor.tenantId ||
      !actor.subjectId ||
      !(await this.authority.authorize(actor, { workflowId, operation }))
    )
      throw new AgentPlatformError(
        'workflow_installation_not_authorized',
        'Workflow resource access is not authorized'
      );
  }
  private async release(tenantId: string, workflowId: string, releaseId: string) {
    const release = await this.store.getWorkflowRelease(tenantId, releaseId);
    if (!release || release.workflowId !== workflowId)
      throw new AgentPlatformError('workflow_release_not_found', 'Workflow release not found');
    if (await this.store.getWorkflowReleaseRevocationForRelease(tenantId, releaseId))
      throw new AgentPlatformError('agent_release_revoked', 'Workflow release has been revoked');
    const runtime = await this.store.getWorkflowRuntimeRevisionForRelease(tenantId, releaseId);
    if (
      !runtime ||
      runtime.workflowId !== workflowId ||
      runtime.releaseId !== releaseId ||
      runtime.revisionDigest !== release.revisionDigest
    )
      throw new AgentPlatformError(
        'workflow_runtime_revision_not_found',
        'Workflow runtime revision not found'
      );
    return runtime;
  }
  async install(actor: WorkflowInstallationActor, workflowId: string, releaseId: string) {
    await this.authorize(actor, workflowId, 'install');
    const runtime = await this.release(actor.tenantId, workflowId, releaseId);
    const now = this.now();
    const row: WorkflowInstallationRecord = {
      id: newEntityId(),
      ...personalDataOwnerRef(actor),
      tenantId: actor.tenantId,
      workflowId,
      releaseId,
      runtimeRevisionId: runtime.id,
      runtimeRevisionDigest: runtime.runtimeRevisionDigest,
      status: 'installed',
      version: 1,
      createdAt: now,
      updatedAt: now
    };
    await this.store.putWorkflowInstallation(row, null);
    return row;
  }
  /** Update/reinstall requires an explicit release and observed version; no implicit latest selection. */
  async update(
    actor: WorkflowInstallationActor,
    id: string,
    expectedVersion: number,
    releaseId: string
  ) {
    const old = await this.get(personalDataOwnerId(actor), id);
    if (old.tenantId !== actor.tenantId)
      throw new AgentPlatformError(
        'workflow_installation_not_found',
        'Workflow installation not found'
      );
    await this.authorize(actor, old.workflowId, 'update');
    const runtime = await this.release(old.tenantId, old.workflowId, releaseId);
    const row: WorkflowInstallationRecord = {
      ...old,
      releaseId,
      runtimeRevisionId: runtime.id,
      runtimeRevisionDigest: runtime.runtimeRevisionDigest,
      status: 'installed',
      version: expectedVersion + 1,
      updatedAt: this.now()
    };
    await this.store.putWorkflowInstallation(row, expectedVersion);
    return row;
  }
  /** Removal remains available to the owner after losing resource access. It does not cancel sealed tasks. */
  async remove(accountId: string, id: string, expectedVersion: number) {
    const old = await this.get(accountId, id);
    const row: WorkflowInstallationRecord = {
      ...old,
      status: 'removed',
      version: expectedVersion + 1,
      updatedAt: this.now()
    };
    await this.store.putWorkflowInstallation(row, expectedVersion);
    return row;
  }
  /** Read only the installed immutable input contract after current resource authorization. */
  async runContract(actor: WorkflowInstallationActor, id: string, expectedVersion: number) {
    const { installation, runtime } = await this.resolve(actor, id, expectedVersion);
    const revision = await this.store.getWorkflowRevision(actor.tenantId, runtime.revisionId);
    if (
      !revision ||
      revision.workflowId !== installation.workflowId ||
      revision.revisionDigest !== runtime.revisionDigest
    )
      throw new AgentPlatformError('agent_binding_drift', 'Installed workflow content changed');
    return { installation, spec: revision.canonicalSpec };
  }

  /** Admission consumes this explicit pin; the execution authority must still validate every dependency. */
  async resolve(actor: WorkflowInstallationActor, id: string, expectedVersion: number) {
    const row = await this.get(personalDataOwnerId(actor), id);
    if (row.tenantId !== actor.tenantId)
      throw new AgentPlatformError(
        'workflow_installation_not_found',
        'Workflow installation not found'
      );
    if (row.version !== expectedVersion)
      throw new AgentPlatformError(
        'workflow_installation_conflict',
        'Workflow installation changed'
      );
    if (row.status !== 'installed')
      throw new AgentPlatformError(
        'workflow_installation_removed',
        'Workflow installation removed'
      );
    await this.authorize(actor, row.workflowId, 'run');
    const runtime = await this.release(row.tenantId, row.workflowId, row.releaseId);
    if (
      runtime.id !== row.runtimeRevisionId ||
      runtime.runtimeRevisionDigest !== row.runtimeRevisionDigest
    )
      throw new AgentPlatformError('agent_binding_drift', 'Installed workflow pin changed');
    return { installation: row, runtime };
  }
}
