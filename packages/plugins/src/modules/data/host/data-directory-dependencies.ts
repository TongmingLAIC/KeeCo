import { permissionDigest, permissionSource } from '@keeco/plugin-permissions';
import { isBindingIntact, type RunRecord, type RunStore } from '@keeco/agent-runtime';
import {
  type ApplicationDependencyResolution,
  type CapabilityPermissions,
  type SessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest
} from '../../../libraries/evidence/source-scopes.js';
import type { LocalOwnerStore } from '@keeco/identity';
import {
  selectDataDirectoryCompletion,
  selectDataDirectoryObservation,
  type DataDirectoryCompletion,
  type DataDirectoryPort,
  type DataInvocation
} from '@keeco/plugins/data';
import type { DataPluginBinding, DataPluginPort } from './plugin-binding.js';
import {
  localDataProjectFiles,
  sessionSourceFiles,
  type DataProjectFilesPort
} from './project-files.js';
import { dataSourceScope } from './source-evidence.js';
import type { SqliteDatabase } from '@keeco/storage';
import { withDataApplicationPolicy } from './data-application-policy.js';

/** Initial declarations enumerate without reading bytes. Retained completion facts
 * come only from the authenticated original call or successful ledger receipt. */
export async function selectAppStoreDataDirectoryDependencies(
  options: (
    | { run: RunRecord; maintenance?: never }
    | {
        run?: never;
        maintenance: {
          request: SessionMaintenanceSourceRequest;
          sourceScope: SessionMaintenanceEvidenceScope;
          validate(): Promise<void>;
        };
      }
  ) & {
    db: SqliteDatabase;
    runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
    owners: Pick<LocalOwnerStore, 'current'>;
    owner: { ownerId: string; userId: string; tenantId: string };
    application: DataPluginPort;
    binding: DataPluginBinding;
    invocation: DataInvocation;
    args: Record<string, unknown>;
    permissions: Pick<CapabilityPermissions, 'offer' | 'allows' | 'withApplicationPolicy'> &
      Partial<Pick<CapabilityPermissions, 'assertApplicationMaintenanceSourcePermission'>>;
    projectFiles: DataProjectFilesPort;
    completion?: {
      facts: DataDirectoryCompletion;
      phase: 'executing' | 'recorded';
      assertCurrent?(): void;
    };
    probe(): Promise<unknown>;
  }
): Promise<ApplicationDependencyResolution> {
  const { owner, binding, invocation: inv, projectFiles: originalFiles } = options;
  const withCurrentCall = async <T>(task: () => Promise<T>): Promise<T> => {
    options.completion?.assertCurrent?.();
    const value = await task();
    options.completion?.assertCurrent?.();
    return value;
  };
  // Permission and target lookups may yield. Recheck the original call at each
  // actual host access, including the second version read after extraction.
  const files: DataProjectFilesPort = {
    ...originalFiles,
    target: (...args) => withCurrentCall(() => originalFiles.target(...args)),
    extract: (...args) => withCurrentCall(() => originalFiles.extract(...args)),
    files: {
      readBytes: (...args) => withCurrentCall(() => originalFiles.files.readBytes(...args)),
      sourcePath: (...args) => withCurrentCall(() => originalFiles.files.sourcePath(...args)),
      list: (...args) => withCurrentCall(() => originalFiles.files.list(...args))
    }
  };
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const applicationActor = {
    tenantId: owner.tenantId,
    subjectId: owner.userId,
    subjectKind: 'user' as const
  };
  const scopeDigest = permissionDigest(dataSourceScope(inv));
  const currentRun = async () => {
    options.completion?.assertCurrent?.();
    inv.signal.throwIfAborted();
    await options.probe();
    if (options.maintenance) {
      const { request, sourceScope, validate } = options.maintenance;
      const currentOwner = await options.owners.current();
      if (
        !options.completion ||
        options.completion.phase !== 'recorded' ||
        !sourceScope.active ||
        request.sessionId !== inv.sessionId ||
        request.principal.subject.kind !== 'user' ||
        request.principal.subject.id !== owner.userId ||
        request.principal.tenantId !== owner.tenantId ||
        request.principal.localOwnerAuthentication?.ownerId !== owner.ownerId ||
        currentOwner?.ownerId !== owner.ownerId ||
        currentOwner.userId !== owner.userId ||
        currentOwner.tenantId !== owner.tenantId
      )
        throw new Error('application_dependency_source_unavailable');
      await validate();
      inv.signal.throwIfAborted();
      return null;
    }
    const current = await options.runs.getRun(options.run.id);
    const currentOwner = await options.owners.current();
    if (
      !current?.binding ||
      !isBindingIntact(current.binding) ||
      current.status !== 'running' ||
      current.barrier.active ||
      current.binding.closureDigest !== options.run.binding?.closureDigest ||
      currentOwner?.ownerId !== owner.ownerId ||
      currentOwner.userId !== owner.userId ||
      currentOwner.tenantId !== owner.tenantId ||
      permissionDigest(current.input.principal) !== permissionDigest(options.run.input.principal) ||
      current.input.sessionContext?.sessionId !== inv.sessionId ||
      !(await options.runs.revalidateSessionRun?.(current.id))?.ok
    )
      throw new Error('application_dependency_source_unavailable');
    await options.application.assert(applicationActor, binding);
    options.completion?.assertCurrent?.();
    return current;
  };
  const authorize = async (capability: string, args: Record<string, unknown>) => {
    const run = await currentRun();
    if (options.maintenance) {
      const { request, sourceScope, validate } = options.maintenance;
      if (!options.permissions.assertApplicationMaintenanceSourcePermission)
        throw new Error('application_dependency_permission_required');
      await options.permissions.assertApplicationMaintenanceSourcePermission(
        request,
        sourceScope,
        capability,
        args
      );
      await validate();
      options.completion?.assertCurrent?.();
      return;
    }
    if (!run) throw new Error('application_dependency_source_unavailable');
    const offer = await options.permissions.offer(run, capability, args);
    if (
      !offer ||
      !run.input.principal ||
      !(await options.permissions.allows(permissionSource(run.input.principal), offer, run, args))
    )
      throw new Error('application_dependency_permission_required');
    options.completion?.assertCurrent?.();
  };
  const assertInvocation = async (candidate: DataInvocation) => {
    if (
      candidate.signal !== inv.signal ||
      permissionDigest(dataSourceScope(candidate)) !== scopeDigest
    )
      throw new Error('data_directory_scope_changed');
    await authorize('data.directory.sync', options.args);
  };
  let declaredTarget: Awaited<ReturnType<DataProjectFilesPort['target']>> | undefined;
  const withAccess = async <T>(task: () => Promise<T>): Promise<T> => {
    options.completion?.assertCurrent?.();
    const consume = () =>
      options.application.withCommit(applicationActor, binding, () =>
        withDataApplicationPolicy(
          options.permissions,
          options.db,
          owner.userId,
          'data.directory.sync',
          task
        )
      );
    return files.withWorkspaceRead
      ? files.withWorkspaceRead(actor, inv.sessionId!, declaredTarget?.projectId, consume)
      : consume();
  };
  const project = localDataProjectFiles({
    port: files,
    actor,
    sessionId: inv.sessionId!,
    subjectId: inv.subjectId,
    signal: inv.signal,
    authorize: async (path, operation = 'read') => {
      await assertInvocation(inv);
      await authorize(
        operation === 'list' ? 'workspace.files.list' : 'workspace.files.read',
        operation === 'list' ? { prefix: path } : { path }
      );
    }
  });
  const scopedFiles = sessionSourceFiles(files, inv.sessionId!);
  const port: DataDirectoryPort = {
    assertInvocation,
    target: async () => {
      await assertInvocation(inv);
      const target = await files.target(actor, inv.sessionId!);
      declaredTarget ??= target;
      if (
        target.projectId !== declaredTarget.projectId ||
        target.revision !== declaredTarget.revision
      )
        throw new Error('data_project_changed');
      await assertInvocation(inv);
      return target;
    },
    list: async (path) => {
      await assertInvocation(inv);
      await authorize('workspace.files.list', { prefix: path });
      const { projectId } = await files.target(actor, inv.sessionId!);
      const listed = await scopedFiles.list(actor, projectId, path);
      await authorize('workspace.files.list', { prefix: path });
      if ((await files.target(actor, inv.sessionId!)).projectId !== projectId)
        throw new Error('data_project_changed');
      await assertInvocation(inv);
      return listed;
    },
    read: async (path: string) => {
      if (options.completion) return project.read(path);
      throw new Error('data_directory_declaration_read_forbidden');
    }
  };
  const observed = await withAccess(async () => {
    if (options.completion) {
      const selected = await selectDataDirectoryCompletion(
        options.db,
        port,
        inv,
        options.completion.facts,
        options.completion.phase
      );
      return { ...selected.facts, withRead: selected.withRead };
    }
    return selectDataDirectoryObservation(options.db, port, inv, options.args);
  });
  const { withRead, ...facts } = observed;
  return {
    dependencies: [
      ...observed.listing.directories.map((prefix) => ({
        capability: 'workspace.files.list',
        arguments: { prefix }
      })),
      ...observed.listing.paths.map((path) => ({
        capability: 'workspace.files.read',
        arguments: { path }
      }))
    ],
    sourceDigest: permissionDigest({
      ownerId: owner.ownerId,
      tenantId: owner.tenantId,
      userId: owner.userId,
      binding,
      invocation: dataSourceScope(inv),
      directory: facts
    }),
    withRead: (task) => withAccess(() => withRead(task))
  };
}
