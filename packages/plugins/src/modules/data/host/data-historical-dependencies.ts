import { permissionDigest } from '@keeco/plugin-permissions';
import { sessionSourceFiles } from './project-files.js';
import { isBindingIntact, type RunRecord, type RunToolEvidence } from '@keeco/agent-runtime';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import {
  isSessionMaintenancePurpose,
  type ApplicationDependencyResolver,
  type ApplicationHistoricalDependencyResolution,
  type SessionEvidenceSourceScope,
  type SessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceRequest
} from '../../../libraries/evidence/source-scopes.js';
import {
  dataChatSchemas,
  isDataSelection,
  resolveDataCollection,
  type DataInvocation
} from '@keeco/plugins/data';
import { dataPluginContextOf } from './plugin-binding.js';
import { dataSourceScope, validateDataDirectoryEvidence } from './source-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import type { DataSourceDependencyOptions } from './data-dependencies.js';
import { selectAppStoreDataDirectoryDependencies } from './data-directory-dependencies.js';
import { recordedDataResultSources } from '../../../libraries/analysis/recorded.js';
import { resourceDependencies as applicationCallDependencies } from '../../../composition/resource-policy.js';

/** The declaration owner authenticates the original receipt and reader scope first.
 * Select only its retained references; the original Data consumer still verifies
 * every resource's current permission, version and publication retention. */
export function appStoreDataHistoricalDependencies(
  options: DataSourceDependencyOptions
): NonNullable<ApplicationDependencyResolver['historical']> {
  return (...[run, ...args]) =>
    selectRetainedDataDependencies(options, { kind: 'run', run }, ...args);
}
export function appStoreDataMaintenanceDependencies(
  options: DataSourceDependencyOptions
): NonNullable<ApplicationDependencyResolver['maintenance']> {
  return (...[request, ...args]) =>
    selectRetainedDataDependencies(options, { kind: 'maintenance', request }, ...args);
}
async function selectRetainedDataDependencies(
  options: DataSourceDependencyOptions,
  accessInput:
    | { kind: 'run'; run: RunRecord }
    | { kind: 'maintenance'; request: SessionMaintenanceSourceRequest },
  sourceInput: RunRecord,
  capability: string,
  rawInput: Record<string, unknown>,
  receiptInput: RunToolEvidence,
  scope: SessionEvidenceSourceScope | SessionMaintenanceEvidenceScope,
  declaration: Readonly<{ dependencySourceDigest?: string }>
): Promise<ApplicationHistoricalDependencyResolution | null> {
  if (!Object.hasOwn(dataChatSchemas, capability)) return null;
  const access = structuredClone(accessInput),
    source = structuredClone(sourceInput);
  const raw = structuredClone(rawInput),
    receipt = structuredClone(receiptInput);
  const assertScope = () => {
    if (!scope.active) throw new Error('application_dependency_source_unavailable');
  };
  const observed = async <T>(task: () => Promise<T>): Promise<T> => {
    assertScope();
    const value = await task();
    assertScope();
    return value;
  };
  return options.db.withLifecycleCommitGuard(scope, async () => {
    assertScope();
    const tool = capability as keyof typeof dataChatSchemas;
    const args = dataChatSchemas[tool].parse(raw);
    if (
      receipt.tool !== tool ||
      !receipt.arguments ||
      permissionDigest(dataChatSchemas[tool].parse(JSON.parse(receipt.arguments.content))) !==
        permissionDigest(args)
    )
      throw new Error('application_dependency_source_unavailable');
    const output = JSON.parse(receipt.result.content) as Record<string, unknown>;
    const material = recordedDataResultSources(tool, args, output);
    const owner = await observed(() => options.owners.current());
    const sessionId = source.input.sessionContext?.sessionId;
    const principal = access.kind === 'run' ? access.run.input.principal : access.request.principal;
    const accessSessionId =
      access.kind === 'run' ? access.run.input.sessionContext?.sessionId : access.request.sessionId;
    const sourcePrincipal = source.input.principal;
    if (
      !owner ||
      !sessionId ||
      (access.kind === 'run' && access.run.id === source.id) ||
      (access.kind === 'maintenance' &&
        (!isSessionMaintenancePurpose(access.request.purpose) ||
          scope.kind !== 'session-maintenance-evidence-scope')) ||
      !source.binding ||
      !isBindingIntact(source.binding) ||
      !['succeeded', 'failed', 'canceled'].includes(source.status) ||
      principal?.tenantId !== source.tenantId ||
      principal?.workspaceId !== source.workspaceId ||
      accessSessionId !== sessionId ||
      principal?.peerAccess !== undefined ||
      permissionDigest(source.binding.principal) !== permissionDigest(sourcePrincipal) ||
      (access.kind === 'run' &&
        (!access.run.binding ||
          !isBindingIntact(access.run.binding) ||
          permissionDigest(access.run.binding.principal) !== permissionDigest(principal))) ||
      sourcePrincipal?.subject.kind !== 'user' ||
      sourcePrincipal.subject.id !== principal?.subject.id ||
      sourcePrincipal.tenantId !== source.tenantId ||
      sourcePrincipal.workspaceId !== source.workspaceId ||
      sourcePrincipal.peerAccess !== undefined ||
      !sameLocalOwnerExecutionAuthority(
        sourcePrincipal.localOwnerAuthentication,
        principal?.localOwnerAuthentication
      ) ||
      principal?.subject.kind !== 'user' ||
      principal.subject.id !== owner.userId ||
      principal.tenantId !== owner.tenantId ||
      principal.localOwnerAuthentication?.ownerId !== owner.ownerId
    )
      throw new Error('application_dependency_source_unavailable');
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const actorRef = { tenantId: owner.tenantId, userId: owner.userId };
    const current = async () => {
      await observed(() => options.probe());
      if (access.kind === 'run') {
        const run = await observed(() => options.runs.getRun(access.run.id));
        if (
          !run?.binding ||
          run.status !== 'running' ||
          run.barrier.active ||
          // Compare the entire current binding, including its digest, to the
          // private snapshot whose closure was authenticated above.
          !isDeepStrictEqual(run.binding, access.run.binding) ||
          !isDeepStrictEqual(run.input.principal, principal) ||
          !isDeepStrictEqual(run.input.sessionContext, access.run.input.sessionContext) ||
          !(await observed(async () => options.runs.revalidateSessionRun?.(run.id)))?.ok
        )
          throw new Error('application_dependency_source_unavailable');
      }
      const original = await observed(() => options.runs.getRun(source.id));
      const who = await observed(() => options.owners.current());
      if (
        !original ||
        !isDeepStrictEqual(original, source) ||
        who?.ownerId !== owner.ownerId ||
        who.userId !== owner.userId ||
        who.tenantId !== owner.tenantId
      )
        throw new Error('application_dependency_source_unavailable');
    };
    await current();
    const entry = source.binding.pluginComposition?.find((item) => isDataSelection(item.selection));
    if (!entry || !entry.selection.operations.includes(tool))
      throw new Error('application_dependency_source_unavailable');
    const originalBinding = dataPluginContextOf(entry);
    if (!originalBinding) throw new Error('data_application_binding_required');
    const binding = await observed(() =>
      options.application.resolveHistorical(actor, originalBinding)
    );
    const controller = new AbortController();
    scope.onDispose(() => controller.abort(new Error('application_dependency_source_unavailable')));
    const invocation: DataInvocation = {
      subjectId: owner.ownerId,
      sessionId,
      operationId: source.id,
      installationId: binding.installationId,
      releaseDigest: binding.packageDigest,
      signal: controller.signal
    };
    const expected = dataSourceScope(invocation);
    if (
      material.evidence &&
      (permissionDigest(material.evidence.invocation) !== permissionDigest(expected) ||
        material.evidence.sources.some(({ invocation: candidate }) => {
          const { collectionId, ...base } = candidate;
          return (
            permissionDigest(base) !== permissionDigest(expected) ||
            (collectionId !== undefined &&
              (!('collectionId' in args) || collectionId !== args.collectionId))
          );
        }))
    )
      throw new Error('application_dependency_source_unavailable');
    const validate = async () => {
      await current();
      await observed(() => options.application.assert(actor, binding));
    };
    if (material.evidence?.coverage === 'directory') {
      if (!options.directoryAccess || !options.projectFiles)
        throw new Error('application_dependency_source_unavailable');
      const facts = validateDataDirectoryEvidence(material.evidence, args, output);
      const inv = facts.invocation.collectionId
        ? await observed(() =>
            resolveDataCollection(options.db, invocation, facts.invocation.collectionId!)
          )
        : invocation;
      const selected = await observed(() =>
        selectAppStoreDataDirectoryDependencies({
          ...options,
          permissions: options.directoryAccess!.permissions,
          projectFiles: options.projectFiles!,
          ...(access.kind === 'run'
            ? { run: access.run }
            : {
                maintenance: {
                  request: access.request,
                  sourceScope: scope as SessionMaintenanceEvidenceScope,
                  validate
                }
              }),
          owner,
          binding,
          invocation: inv,
          args,
          completion: { facts, phase: 'recorded', assertCurrent: assertScope }
        })
      );
      return {
        ...selected,
        withRead: <T>(task: () => Promise<T>) =>
          options.db.withLifecycleCommitGuard(scope, () =>
            selected.withRead(async () => {
              await validate();
              const value = await task();
              await validate();
              return value;
            })
          )
      };
    }
    const projectSources = material.sources.filter(
      (ref) => ref.resource.kind === 'keeco' && ref.resource.owner === 'project-file'
    );
    const files = options.projectFiles;
    if (projectSources.length && !files)
      throw new Error('application_dependency_source_unavailable');
    const target = projectSources.length
      ? await observed(() => files!.target(actorRef, sessionId))
      : undefined;
    const projectId = target?.projectId;
    const sources = files && sessionSourceFiles(files, sessionId);
    const selected: { fileId: string; path: string }[] = [];
    for (const ref of projectSources) {
      if (ref.resource.kind !== 'keeco')
        throw new Error('application_dependency_source_unavailable');
      const fileId = ref.resource.entityId;
      selected.push({
        fileId,
        path: await observed(() => sources!.sourcePath(actorRef, projectId!, fileId))
      });
    }
    const staticDependencies = applicationCallDependencies(tool, args);
    const dependencies = [
      ...new Map(
        [
          ...staticDependencies,
          ...selected.map(({ path }) => ({
            capability: 'workspace.files.read',
            arguments: { path }
          }))
        ].map((dependency) => [permissionDigest(dependency), dependency])
      ).values()
    ];
    const staticHistory =
      declaration.dependencySourceDigest === undefined &&
      permissionDigest(dependencies) === permissionDigest(staticDependencies);
    const validatePaths = async () => {
      await validate();
      if (target) {
        const current = await observed(() => files!.target(actorRef, sessionId));
        if (current.projectId !== target.projectId || current.revision !== target.revision)
          throw new Error('application_dependency_source_changed');
      }
      for (const row of selected) {
        if (
          (await observed(() => sources!.sourcePath(actorRef, projectId!, row.fileId))) !== row.path
        )
          throw new Error('application_dependency_source_changed');
      }
    };
    await validatePaths();
    return {
      ...(staticHistory ? { declarationBasis: 'static' as const } : {}),
      dependencies,
      sourceDigest: permissionDigest({
        sourceRun: source.id,
        receipt,
        binding,
        projectId,
        selected
      }),
      withRead: <T>(task: () => Promise<T>) =>
        options.db.withLifecycleCommitGuard(scope, () => {
          const consume = () =>
            options.application.withCommit(actor, binding, () =>
              options.db.withReadConsumerGuard(async () => {
                await validatePaths();
                const value = await task();
                await validatePaths();
                return value;
              })
            );
          return dependencies.length && files?.withWorkspaceRead
            ? files.withWorkspaceRead(actorRef, sessionId, projectId, consume)
            : consume();
        })
    };
  });
}
