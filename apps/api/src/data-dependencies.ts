import { isBindingIntact, type RunStore, type RunToolEvidence } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import {
  permissionDigest,
  permissionSource,
  type ApplicationDependencyResolver,
  type CapabilityPermissions
} from '@keeco/execution-plane';
import type { LocalOwnerStore } from '@keeco/identity';
import {
  DataPublications,
  SqlDataRepository,
  selectDataGraphSources,
  dataChatSchemas,
  isDataSelection,
  resolveDataCollection,
  type DataDirectoryCompletion,
  type DataInvocation
} from '@keeco/plugins/data';
import { localDataArchives } from '@keeco/plugins/data/host/archives';
import {
  validateDataPluginBinding,
  type DataPluginPort
} from '@keeco/plugins/data/host/plugin-binding';
import {
  sessionSourceFiles,
  type DataProjectFilesPort
} from '@keeco/plugins/data/host/project-files';
import {
  dataSourceEvidenceSchema,
  validateDataDirectoryEvidence
} from '@keeco/plugins/data/host/source-evidence';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { withDataApplicationPolicy } from './data-application-policy.js';
import { selectAppStoreDataDirectoryDependencies } from './data-directory-dependencies.js';
import {
  appStoreDataHistoricalDependencies,
  appStoreDataMaintenanceDependencies
} from './data-historical-dependencies.js';
import {
  hasRecordedDataSourceSelection,
  selectRecordedDataSources
} from './data-recorded-dependencies.js';
import { sqliteEngine } from '@keeco/storage/driver';

type ExecutingDependencyOrigin = Parameters<
  NonNullable<ApplicationDependencyResolver['executing']>
>[3];

const sourceModes = {
  'data.query': 'live',
  'data.sources': 'live',
  'data.read': 'live',
  'data.search': 'live',
  'data.table.describe': 'live',
  'data.table.rows': 'live',
  'data.graph.schema': 'live',
  'data.graph.entities': 'live',
  'data.graph.traverse': 'live',
  'data.graph.replace': 'live',
  'data.graph.forget': 'graph',
  'data.sql': 'live',
  'data.search.semantic': 'live',
  'data.index': 'live',
  'data.index.status': 'live',
  'data.index.remove': 'live',
  'data.status': 'live',
  'data.build.verify': 'build',
  'data.build.freeze': 'build',
  'data.workspace.publish': 'build',
  'data.workspace.export': 'revision',
  'data.workspace.rollback': 'revision',
  'data.workspace.protect': 'revision',
  'data.read.begin': 'revision',
  'data.workspace.prepare': 'prepare',
  'data.workspace.history': 'history',
  'data.workspace.restore': 'archive',
  'data.directory.sync': 'directory'
} as const satisfies Partial<Record<keyof typeof dataChatSchemas, string>>;

export function hasDataSourceDependencies(
  capability: string
): capability is keyof typeof sourceModes {
  return Object.hasOwn(sourceModes, capability);
}

function invisibleProjectSource(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'project_session_required' ||
      ('code' in error && error.code === 'project_file_not_found'))
  );
}

/** Resolves references only. Original resource owners still authorize and read the bytes. */
export interface DataSourceDependencyOptions {
  db: SqliteDatabase;
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  owners: Pick<LocalOwnerStore, 'current'>;
  application: DataPluginPort;
  directoryAccess?: {
    permissions: Pick<CapabilityPermissions, 'offer' | 'allows' | 'withApplicationPolicy'> &
      Partial<Pick<CapabilityPermissions, 'assertApplicationMaintenanceSourcePermission'>>;
    executingCompletion?(
      run: Parameters<ApplicationDependencyResolver>[0],
      capability: string,
      args: Record<string, unknown>,
      origin: ExecutingDependencyOrigin
    ): DataDirectoryCompletion | null;
  };
  archiveAccess?: {
    artifacts: Pick<ArtifactService, 'open' | 'get'>;
    permissions: Pick<CapabilityPermissions, 'offer' | 'allows' | 'withApplicationPolicy'>;
  };
  projectFiles?: DataProjectFilesPort;
  probe(): Promise<unknown>;
}
export function dataSourceDependencies(
  options: DataSourceDependencyOptions
): ApplicationDependencyResolver {
  const resolve = async (
    inputRun: Parameters<ApplicationDependencyResolver>[0],
    capability: string,
    raw: Record<string, unknown>,
    recorded?: RunToolEvidence,
    executing?: ExecutingDependencyOrigin
  ) => {
    if (!hasDataSourceDependencies(capability)) return null;
    const tool = capability;
    if (recorded && tool !== 'data.directory.sync' && !hasRecordedDataSourceSelection(tool))
      return null;
    if (executing && tool !== 'data.directory.sync') return null;
    const mode = sourceModes[tool];
    const args = dataChatSchemas[tool].parse(raw);
    const collectionId = 'collectionId' in args ? args.collectionId : undefined;
    const readId = 'readId' in args ? args.readId : undefined;
    const revisionId = 'revisionId' in args ? args.revisionId : undefined;
    const buildId = 'buildId' in args ? args.buildId : undefined;
    const sourcePage =
      tool === 'data.sources' && !readId ? dataChatSchemas['data.sources'].parse(raw) : null;
    await options.probe();
    const run = await options.runs.getRun(inputRun.id),
      owner = await options.owners.current();
    const principal = run?.input.principal;
    const sessionId = run?.input.sessionContext?.sessionId;
    if (
      !run?.binding ||
      !isBindingIntact(run.binding) ||
      run.status !== 'running' ||
      run.barrier.active ||
      run.binding.closureDigest !== inputRun.binding?.closureDigest ||
      !owner ||
      !sessionId ||
      principal?.subject.kind !== 'user' ||
      principal.subject.id !== owner.userId ||
      principal.tenantId !== owner.tenantId ||
      principal.localOwnerAuthentication?.ownerId !== owner.ownerId ||
      !(await options.runs.revalidateSessionRun?.(run.id))?.ok
    )
      throw new Error('application_dependency_source_unavailable');
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const entry = run.binding.pluginComposition?.find((item) => isDataSelection(item.selection));
    if (!entry || !entry.selection.operations.includes(capability))
      throw new Error('application_dependency_source_unavailable');
    const binding = await validateDataPluginBinding(options.application, actor, entry);
    const inv: DataInvocation = {
      subjectId: owner.ownerId,
      sessionId,
      operationId: run.id,
      installationId: binding.installationId,
      releaseDigest: binding.packageDigest,
      signal: new AbortController().signal
    };
    const publicationInvocation = collectionId
      ? await resolveDataCollection(options.db, inv, collectionId)
      : inv;
    if (mode === 'directory') {
      if (!options.directoryAccess || !options.projectFiles)
        throw new Error('application_dependency_source_unavailable');
      let completion:
        | {
            facts: DataDirectoryCompletion;
            phase: 'executing' | 'recorded';
            assertCurrent?(): void;
          }
        | undefined;
      if (executing) {
        const facts = options.directoryAccess.executingCompletion?.(run, tool, args, executing);
        if (!facts) return null;
        const originalDigest = permissionDigest(facts);
        completion = {
          facts,
          phase: 'executing',
          assertCurrent: () => {
            // The original call's signal and active scope must outlive every read,
            // even before its cancellation becomes visible in the Run ledger.
            const current = options.directoryAccess?.executingCompletion?.(
              run,
              tool,
              args,
              executing
            );
            if (!current || permissionDigest(current) !== originalDigest)
              throw new Error('application_dependency_source_unavailable');
          }
        };
      } else if (recorded) {
        if (
          recorded.tool !== tool ||
          !recorded.arguments ||
          permissionDigest(dataChatSchemas[tool].parse(JSON.parse(recorded.arguments.content))) !==
            permissionDigest(args)
        )
          throw new Error('application_dependency_source_unavailable');
        const output = JSON.parse(recorded.result.content) as Record<string, unknown>;
        completion = {
          facts: validateDataDirectoryEvidence(
            dataSourceEvidenceSchema.parse(output.dataSourceEvidence),
            args,
            output
          ),
          phase: 'recorded'
        };
      }
      return selectAppStoreDataDirectoryDependencies({
        ...options,
        permissions: options.directoryAccess.permissions,
        projectFiles: options.projectFiles,
        run,
        owner,
        binding,
        invocation: publicationInvocation,
        args,
        ...(completion ? { completion } : {})
      });
    }
    const repository = new SqlDataRepository(sqliteEngine(options.db));
    let publication: Pick<
      Awaited<ReturnType<typeof DataPublications.selectReadSources>>,
      'catalog' | 'withRead'
    > | null = null;
    let retainedIdentity: Record<string, unknown> = {};
    if (recorded) {
      const original = await selectRecordedDataSources(
        options.db,
        publicationInvocation,
        tool,
        args,
        recorded
      );
      if (!original) return null;
      publication = original;
      retainedIdentity = { recorded: original.identity };
    } else if (mode === 'archive') {
      const access = options.archiveAccess;
      if (!access) throw new Error('application_dependency_source_unavailable');
      const archiveArgs = dataChatSchemas['data.workspace.restore'].parse(raw);
      const archiveActor = async () => {
        await options.probe();
        const current = await options.runs.getRun(run.id);
        const currentOwner = await options.owners.current();
        if (
          !current?.binding ||
          !isBindingIntact(current.binding) ||
          current.status !== 'running' ||
          current.barrier.active ||
          current.binding.closureDigest !== run.binding!.closureDigest ||
          currentOwner?.ownerId !== owner.ownerId ||
          currentOwner.userId !== owner.userId ||
          currentOwner.tenantId !== owner.tenantId ||
          permissionDigest(current.input.principal) !== permissionDigest(principal) ||
          current.input.sessionContext?.sessionId !== sessionId ||
          !(await options.runs.revalidateSessionRun?.(run.id))?.ok
        )
          throw new Error('application_dependency_source_unavailable');
        await options.application.assert(actor, binding);
        const offer = await access.permissions.offer(current, tool, archiveArgs);
        if (
          !offer ||
          !current.input.principal ||
          !(await access.permissions.allows(
            permissionSource(current.input.principal),
            offer,
            current,
            archiveArgs
          ))
        )
          throw new Error('application_dependency_permission_required');
        return { tenantId: owner.tenantId, userId: owner.userId };
      };
      // Dependency discovery precedes the parent declaration. Reuse current Run
      // permission and the original policy fence, never assert a not-yet-created call.
      const withArchiveAccess = <T>(task: () => Promise<T>) =>
        options.application.withCommit(actor, binding, () =>
          withDataApplicationPolicy(access.permissions, options.db, owner.userId, tool, task)
        );
      const archives = localDataArchives({
        artifacts: access.artifacts,
        subjectId: owner.ownerId,
        actor: archiveActor
      });
      const original = await withArchiveAccess(() =>
        archives.selectSources(
          options.db,
          publicationInvocation,
          archiveArgs.artifactId,
          archiveArgs.digest
        )
      );
      publication = {
        catalog: original.catalog,
        withRead: (task) => withArchiveAccess(() => original.withRead(task))
      };
      // Restore allocates new generation IDs. Its declaration always retains the
      // original immutable archive, including an archive with no enclosed sources.
      retainedIdentity = { archive: original.source, collectionId: collectionId ?? null };
    } else if (mode === 'graph') {
      const { generationId } = dataChatSchemas['data.graph.forget'].parse(raw);
      publication = await selectDataGraphSources(options.db, publicationInvocation, generationId);
      retainedIdentity = { graphGenerationId: generationId };
    } else if (readId) {
      const read = await DataPublications.selectReadSources(
        options.db,
        publicationInvocation,
        readId
      );
      publication = read;
      retainedIdentity = {
        readId,
        revisionId: read.revisionId,
        collectionId: collectionId ?? null
      };
    } else if (mode === 'build') {
      publication = await DataPublications.selectBuildSources(
        options.db,
        publicationInvocation,
        buildId!
      );
      // Freeze and publish legitimately change build state, never its selected sources.
      retainedIdentity = { buildId, collectionId: collectionId ?? null };
    } else if (mode === 'revision' && revisionId) {
      publication = await DataPublications.selectRevisionSources(
        options.db,
        publicationInvocation,
        revisionId
      );
      retainedIdentity = { revisionId, collectionId: collectionId ?? null };
    } else if (mode === 'prepare' || mode === 'revision') {
      const head = await DataPublications.selectHeadSources(options.db, publicationInvocation);
      if (mode === 'revision' && !head.revisionId) throw new Error('data_no_published_revision');
      publication = head;
      retainedIdentity = { headRevisionId: head.revisionId, collectionId: collectionId ?? null };
    } else if (mode === 'history') {
      const { offset, limit } = dataChatSchemas['data.workspace.history'].parse(raw);
      const history = await DataPublications.selectHistorySources(
        options.db,
        publicationInvocation,
        { offset, limit }
      );
      publication = history;
      retainedIdentity = {
        revisionIds: history.revisionIds,
        offset,
        limit,
        collectionId: collectionId ?? null
      };
    }
    // A pinned reader validates its whole publication before serving selected rows.
    // Live operations must declare only the generations they actually consume.
    const readsLive = !publication || (mode === 'prepare' && !recorded);
    const ids = !readsLive
      ? undefined
      : 'generationIds' in args
        ? args.generationIds
        : 'generationId' in args
          ? [args.generationId]
          : undefined;
    if (ids && new Set(ids).size !== ids.length) throw new Error('data_duplicate_source');
    const liveCatalog = readsLive
      ? (await repository.catalog(inv)).filter((row) => !ids || ids.includes(row.id))
      : [];
    if (ids && liveCatalog.length !== ids.length) throw new Error('data_source_unavailable');
    // Preparing a diff reads both explicitly selected live sources and the prior publication.
    const catalog =
      mode === 'prepare' && !recorded
        ? [
            ...new Map(
              [...liveCatalog, ...publication!.catalog].map((row) => [row.id, row])
            ).values()
          ].sort((a, b) => a.id.localeCompare(b.id))
        : (publication?.catalog ?? liveCatalog);
    if (
      mode !== 'prepare' &&
      mode !== 'archive' &&
      !catalog.some(
        (row) =>
          row.source.resource.kind === 'keeco' && row.source.resource.owner === 'project-file'
      )
    )
      return null;
    const limitedSources =
      mode === 'archive'
        ? catalog.filter(
            (row) =>
              row.source.resource.kind === 'keeco' && row.source.resource.owner === 'project-file'
          )
        : catalog;
    if (!sourcePage && limitedSources.length > 512)
      throw new Error('application_dependency_source_limit');
    const files = options.projectFiles;
    const actorRef = { tenantId: owner.tenantId, userId: owner.userId };
    const sources = files && sessionSourceFiles(files, sessionId);
    let target: Awaited<ReturnType<DataProjectFilesPort['target']>> | undefined;
    let selected: { generationId: string; fileId: string; path: string }[] = [];
    const visibility: { generationId: string; fileId: string; path: string | null }[] = [];
    for (const row of catalog) {
      // The prepare diff only reads old-head metadata. Its original bytes are not consumed.
      if (mode === 'prepare' && !recorded && !liveCatalog.some((live) => live.id === row.id))
        continue;
      if (row.source.resource.kind !== 'keeco' || row.source.resource.owner !== 'project-file')
        continue;
      if (!files || !sources) throw new Error('application_dependency_source_unavailable');
      try {
        target ??= await files.target(actorRef, sessionId);
        const reference = {
          generationId: row.id,
          fileId: row.source.resource.entityId,
          path: await sources.sourcePath(actorRef, target.projectId, row.source.resource.entityId)
        };
        selected.push(reference);
        visibility.push(reference);
      } catch (error) {
        // Same visibility rule as the original project resource owner. All other failures deny.
        if (!invisibleProjectSource(error)) throw error;
        visibility.push({ generationId: row.id, fileId: row.source.resource.entityId, path: null });
      }
    }
    if (sourcePage) {
      const visibleIds = new Set(selected.map((row) => row.generationId));
      const pageIds = new Set(
        catalog
          .filter(
            (row) =>
              (row.source.resource.kind !== 'keeco' ||
                row.source.resource.owner !== 'project-file' ||
                visibleIds.has(row.id)) &&
              (!sourcePage.kind || row.kind === sourcePage.kind)
          )
          .slice(sourcePage.offset, sourcePage.offset + sourcePage.limit)
          .map((row) => row.id)
      );
      selected = selected.filter((row) => pageIds.has(row.generationId));
    }
    const dependencies = [...new Set(selected.map((row) => row.path))].sort().map((path) => ({
      capability: 'workspace.files.read',
      arguments: { path }
    }));
    if (!dependencies.length && mode !== 'prepare' && mode !== 'archive') return null;
    const projectId = target?.projectId ?? null;
    const sourceDigest = permissionDigest({
      ownerId: owner.ownerId,
      sessionId,
      binding,
      ...retainedIdentity,
      projectId,
      catalog,
      ...(sourcePage ? { visibility } : {}),
      selected
    });
    // Live reads fence the repository's owner/session heads; pinned reads use
    // the publication owner's reader/manifest/generation fence below.
    const guards: SqliteStatement[] = !readsLive
      ? []
      : [
          {
            sql: `SELECT 1 WHERE (SELECT json_group_array(json_array(id,name,kind,json(source))) FROM (
        SELECT g.id,NULLIF(json_extract(g.representation,'$.name'),'') AS name,
          json_extract(g.representation,'$.kind') AS kind,json_extract(g.representation,'$.source') AS source
        FROM data_heads h JOIN data_generations g ON g.id=h.generation_id AND g.owner_id=h.owner_id
        WHERE h.owner_id=? AND EXISTS(SELECT 1 FROM data_session_sources s
          WHERE s.owner_id=g.owner_id AND s.session_id=? AND s.source_key=json_extract(g.representation,'$.source.resource'))
        ${ids ? 'AND g.id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY g.id))=?`,
            params: [
              owner.ownerId,
              sessionId,
              ...(ids ? [JSON.stringify(ids)] : []),
              JSON.stringify(
                liveCatalog.map((row) => [row.id, row.name ?? null, row.kind, row.source])
              )
            ],
            expectRows: 1,
            beforeCommit: true
          }
        ];
    if (collectionId)
      guards.push({
        sql: 'SELECT 1 FROM data_collections WHERE id=? AND owner_id=? AND installation_id=?',
        params: [collectionId, owner.ownerId, binding.installationId],
        expectRows: 1,
        beforeCommit: true
      });
    const validate = async () => {
      await options.probe();
      const current = await options.owners.current();
      if (
        current?.ownerId !== owner.ownerId ||
        current.userId !== owner.userId ||
        current.tenantId !== owner.tenantId ||
        !(await options.runs.revalidateSessionRun?.(run.id))?.ok
      )
        throw new Error('application_dependency_source_unavailable');
      await options.application.assert(actor, binding);
      if (target) {
        const current = await files!.target(actorRef, sessionId);
        if (current.projectId !== target.projectId || current.revision !== target.revision)
          throw new Error('application_dependency_source_changed');
      }
      // Visibility is evaluated before kind filtering/pagination by the original owner.
      // A formerly hidden entry can shift the page without changing repository metadata.
      for (const row of sourcePage ? visibility : selected) {
        let path: string | null;
        try {
          path = await sources!.sourcePath(actorRef, projectId!, row.fileId);
        } catch (error) {
          if (!sourcePage || !invisibleProjectSource(error)) throw error;
          path = null;
        }
        if (path !== row.path) throw new Error('application_dependency_source_changed');
      }
    };
    await validate();
    return {
      dependencies,
      sourceDigest,
      withRead: <T>(task: () => Promise<T>) => {
        const read = () =>
          options.db.withReadConsumerGuard(() =>
            options.db.withCommitGuard(guards, async () => {
              await validate();
              const value = await task();
              await validate();
              return value;
            })
          );
        const consume = () =>
          options.application.withCommit(actor, binding, () =>
            publication ? publication.withRead(read) : read()
          );
        return target && files?.withWorkspaceRead
          ? files.withWorkspaceRead(actorRef, sessionId, target.projectId, consume)
          : consume();
      }
    };
  };
  return Object.assign((...args: Parameters<ApplicationDependencyResolver>) => resolve(...args), {
    executing: (
      run: Parameters<ApplicationDependencyResolver>[0],
      capability: string,
      args: Record<string, unknown>,
      origin: ExecutingDependencyOrigin
    ) => resolve(run, capability, args, undefined, origin),
    recorded: (...args: Parameters<NonNullable<ApplicationDependencyResolver['recorded']>>) =>
      resolve(...args),
    historical: appStoreDataHistoricalDependencies(options),
    maintenance: appStoreDataMaintenanceDependencies(options)
  });
}
