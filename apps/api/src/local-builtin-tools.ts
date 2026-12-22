import { desktopWorkspaceTools } from './desktop-workspace-tools.js';
import { assertLocalOverwrite } from './local-file-overwrite.js';
import {
  localFileDefinitionTool,
  projectFileNativeTools,
  type FileEditArguments,
  type ProjectFileCall
} from '@keeco/plugins/workspace-files';
import {
  currentCapabilityId,
  type NativeToolDispatchReference,
  type ProjectExecutionRecord
} from '@keeco/contracts';
import { homedir, totalmem } from 'node:os';
import {
  localSessionWorkspaceTargets,
  localWorkspaceTargetGuard,
  type LocalWorkspaceTarget
} from './local-project-context.js';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from '@keeco/plugins/projects';
import type { SessionApplicationGuard } from './session-application-policy.js';
import { createHash } from 'node:crypto';
import { mountLocalComputer, type LocalComputerHost } from './local-computer.js';
import { openLocalBrowserPages } from './local-browser-pages.js';
import { newEntityId } from '@keeco/ids';
import { join } from 'node:path';
import { z } from 'zod';
import type { Context } from '@keeco/cordis';
import {
  nativeToolDispatchQuery,
  executionValueDigest,
  type SqliteRunStore
} from '@keeco/agent-runtime';
import type { configSchema } from '@keeco/config';
type Config = z.infer<typeof configSchema>;
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { applyProjectMaterialsSchema } from '@keeco/local-schema';
import type { ArtifactService } from '@keeco/artifacts';
import {
  SqliteDocumentStore,
  createDocumentContentStore,
  createDocumentPlugin
} from '@keeco/document';
import {
  ProjectError,
  SqliteProjectFiles,
  SqlProjectMaterials,
  migrateIsoTimestamps,
  type FileWrite,
  type SqlProjects,
  type ProjectFileStore
} from '@keeco/plugins/sessions';
import {
  projectProcessNativeTools,
  projectEnvironmentNativeTools,
  type LocalWriteDispatch
} from '@keeco/plugins/project-files';
import { gitTools } from '@keeco/plugins/git';
import { shellTools } from '@keeco/plugins/shell';
import { executionPolicy } from '@keeco/plugins/permission-control';
import { HarnessError } from '@keeco/harness/runtime/types';
import { localSessionScopes } from './local-session-scope.js';
import { projectContextTools } from '@keeco/plugins/projects';
import {
  defineBrowserUsePlugin,
  createBrowserUseCordisPlugin,
  ProviderRegistry
} from '@keeco/plugins/browser';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import {
  openSqliteInteractionStore,
  RecoveryService,
  ResourceManager
} from '@keeco/interaction-runtime';
import {
  createProjectFileToolsAccess,
  createShellPlugin,
  hasShellSandbox,
  installedToolchains,
  openSqliteSessionWorkspaces,
  openSqliteExecutionGrants,
  createProjectToolsAccess,
  SqliteCapabilityPermissionStorage,
  type CapabilityPermissions
} from '@keeco/execution-plane';
import {
  createArtifactOwnedAttachmentPort,
  createLedgerAuthoritySource,
  createInteractionPermissionBoundary,
  createBrowserToolInvoker,
  ActiveBrowserResources,
  browserNativeToolSpecs,
  createSessionResourceRehydrator,
  type InteractionIdentityDirectory
} from './interaction-compose.js';

function snapshotFeedback(execution: ProjectExecutionRecord) {
  const { diagnostics, sourceCurrent, failureStage, status, retry } = execution;
  if (status !== 'completed') {
    const notStarted = failureStage === 'snapshot' || failureStage === 'dependencies';
    return {
      note: notStarted
        ? 'Command did not start. Check the recorded error and required inputs, working directory or prepared dependencies before retrying.'
        : 'Execution is unconfirmed. Review the execution record and authorization before continuing.'
    };
  }
  if (execution.command[0] === 'git' || (!diagnostics && sourceCurrent === true))
    return {
      note:
        (retry?.outcome === 'passed'
          ? 'This check recovered. Compare the assertions to the request. For an uncovered edge case, run a focused assertion with verifyBehavior. '
          : '') +
        'The snapshot has no Git metadata. Read git.diff in the repository before claiming changes were reviewed.',
      nextReads: [
        { tool: 'git.diff', arguments: { staged: false } },
        { tool: 'git.diff', arguments: { staged: true } }
      ]
    };
  if (sourceCurrent !== true)
    return {
      note: 'Snapshot changed or could not be checked. Inspect current source before using these results.'
    };
  if (diagnostics?.kind !== 'command')
    return {
      note: 'Check termination and source verification before changing code. This is not a verified pass.'
    };
  const advice =
    retry?.outcome === 'same-failure'
      ? retry.inputsChanged
        ? 'The failure persisted after inputs changed. Trace the caller and revise the suspected cause before editing again.'
        : 'Same failure and unchanged inputs. Avoid repeating this command until you examine a different cause, configuration or dependency.'
      : retry?.outcome === 'different-failure'
        ? 'The failure changed. Compare with the previous execution, preserve confirmed fixes and adjust the remaining plan.'
        : 'Inspect the first relevant failure. Locations are log hints. Check inputs and dependencies before editing.';
  const reads: {
    path: string;
    expectedVersion: number;
    lines: { start: number; count: number };
  }[] = [];
  for (const { path, line, version } of diagnostics.locations) {
    if (
      reads.some(
        (r) =>
          r.path === path &&
          r.expectedVersion === version &&
          line >= r.lines.start &&
          line < r.lines.start + r.lines.count
      )
    )
      continue;
    reads.push({
      path,
      expectedVersion: version,
      lines: { start: Math.max(1, line - 4), count: 9 }
    });
    if (reads.length === 3) break;
  }
  return {
    note:
      advice +
      ' Reuse current reads. For a confirmed fix, load workspace.files.edit with tools.load if needed. Rerun the same command, cwd and sourcePaths.',
    nextReads: [
      ...(retry
        ? [
            {
              tool: 'project.process.review',
              arguments: { executionId: retry.previousExecutionId }
            }
          ]
        : []),
      ...reads.map((args) => ({ tool: 'workspace.files.read', arguments: args }))
    ]
  };
}

/** Local dependencies for the same builtin plugins. No managed-data fallback. */
export async function mountLocalBuiltinTools(input: {
  canSearchLocalPaths:
    ((run: import('@keeco/agent-runtime').RunRecord) => Promise<boolean>) | undefined;
  workspaceOf(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<LocalWorkspaceTarget | null>;
  desktopFilePlugins?: import('./desktop-file-plugins.js').DesktopFilePlugins;
  nativeComputer?: LocalComputerHost;
  nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
  resolveSystemProxy?: import('@keeco/contracts').HostNetworkResolver;
  db: SqliteDatabase;
  projects: SqlProjects;
  context: Context;
  runs: SqliteRunStore;
  permissions: CapabilityPermissions;
  documentAccess: import('@keeco/document').DocumentConsumerGuard;
  projectApplication?: ProjectApplicationGuard;
  sessionApplication?: SessionApplicationGuard;
  artifacts: ArtifactService;
  config: Config;
  root: string;
  documentVersionsRoot: string;
}) {
  const { db, context, runs, permissions, artifacts, config, root } = input;
  const documents = new SqliteDocumentStore(
    db,
    createDocumentContentStore({ directory: input.documentVersionsRoot, s3: null })
  );
  await documents.initialize();
  const documentFiber = context.plugin(createDocumentPlugin(documents));
  await documentFiber;
  const files = await SqliteProjectFiles.open(db);
  await applyProjectMaterialsSchema(db, migrateIsoTimestamps);
  const materials = new SqlProjectMaterials(input.projects);
  const localFolders = context.localProjectFolders;
  const { workspaceTarget, codingRoot } = localSessionWorkspaceTargets(localFolders, files);
  const workspaceFiles = () => {
    const owner = context.get('workspaceFiles');
    if (!owner) throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
    return owner;
  };
  const hasLocalWriteEvidence = Boolean(context.get('workspaceFiles'));
  const sessionWorkspaces = await openSqliteSessionWorkspaces(db, root);
  // Deletion has several entry points; reclaiming by state covers them all.
  const reclaimWorkspaces = () => void sessionWorkspaces.reclaim().catch(() => {});
  reclaimWorkspaces();
  const workspaceReclaim = setInterval(reclaimWorkspaces, 3_600_000);
  workspaceReclaim.unref();
  const executionGrants = await openSqliteExecutionGrants(db);
  const sessionScope = localSessionScopes({
    localFolders,
    workspaces: sessionWorkspaces,
    target: workspaceTarget,
    codingRoot,
    sourceDigest: async (actor, id) => (await workspaceFiles().snapshot(actor, id)).digest
  });
  const shellFiber = hasShellSandbox()
    ? context.plugin(
        createShellPlugin(
          db,
          {
            proxyMode: config.websearch.proxyMode,
            proxyUrl: config.websearch.proxyUrl,
            noProxy: config.websearch.noProxy,
            dnsServers: config.websearch.dnsServers,
            ...(input.resolveSystemProxy
              ? {
                  systemProxy: async (url: string) =>
                    (await input.resolveSystemProxy!(url)).proxyUrl
                }
              : {})
          },
          async (capability, native) => {
            const run = await runs.getRun(native.runId);
            const intent = await runs.readNativeToolDispatch(native);
            const principal = run?.input.principal;
            const sessionId = run?.input.sessionContext?.sessionId;
            if (
              !run ||
              principal?.subject.kind !== 'user' ||
              !sessionId ||
              !intent ||
              intent.capabilityId !== capability ||
              intent.capabilityVersion !== '1.0.0' ||
              !native.callId.startsWith('tool:')
            )
              throw Error('shell_dispatch_invalid');
            const args = intent.arguments;
            const callId = native.callId.slice(5);
            const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
            const { authorize, ...scope } = await sessionScope(actor, sessionId);
            const validate = async () => {
              if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
                throw Error('session_authorization_revoked');
              await permissions.assertCall(run, capability, args, callId);
              await authorize();
              await scope.validate();
            };
            const call = { ...scope, actor, sessionId, runId: run.id, callId, validate };
            if (capability !== 'shell.run') return { args, scope: call };
            await validate();
            const current = executionValueDigest([
              scope.kind,
              scope.id,
              scope.root,
              scope.revision,
              scope.directories
            ]);
            const toolchains = await installedToolchains();
            const verdict = await executionGrants.issue(
              { runId: run.id, callId, scope: current },
              (previous) =>
                executionPolicy.decide({
                  scope,
                  httpsHosts: Array.isArray(args.httpsHosts)
                    ? args.httpsHosts.filter((host) => typeof host === 'string')
                    : undefined,
                  continuity: { previous, current },
                  toolchains,
                  host: { home: homedir(), memoryBytes: totalmem() }
                })
            );
            if (verdict.kind === 'refuse')
              throw new HarnessError(verdict.reason, 'DISPATCH_REFUSED');
            return { args, scope: { ...call, grant: verdict.grant } };
          }
        )
      )
    : undefined;
  if (shellFiber) await shellFiber;
  const shellContributions = shellFiber ? shellTools(context.shell) : [];
  const environmentTools = context.get('workspaceEnvironments')
    ? projectEnvironmentNativeTools(() => {
        const workspaceEnvironments = context.get('workspaceEnvironments');
        if (!workspaceEnvironments) return undefined;
        return {
          async review(input) {
            input.signal?.throwIfAborted();
            const target = await workspaceTarget(input.actor, input.sessionId);
            const result = await workspaceEnvironments.review(input.actor, target.projectId, {
              ...(input.root ? { root: input.root } : {})
            });
            input.signal?.throwIfAborted();
            return result;
          },
          async prepare(input) {
            const target = await workspaceTarget(input.actor, input.sessionId);
            if (!input.runId || !input.callId) throw Error('trusted_execution_identity_required');
            const args = {
              expectedDigest: input.expectedDigest,
              ...(input.root ? { root: input.root } : {})
            };
            return workspaceEnvironments.prepare({
              ...input,
              runId: input.runId,
              callId: input.callId,
              projectId: target.projectId,
              validate: async () => {
                const run = await runs.getRun(input.runId!);
                if (
                  !run ||
                  run.status !== 'running' ||
                  !(await runs.revalidateSessionRun?.(run.id))?.ok ||
                  !(await permissions.offer(run, 'project.environment.prepare', args))
                )
                  throw Error('project_environment_authorization_revoked');
                const current = await workspaceTarget(input.actor, input.sessionId);
                if (current.projectId !== target.projectId || current.lifecycle !== 'active')
                  throw Error('project_environment_target_changed');
                await localFolders.access(input.actor, target.projectId);
              }
            });
          }
        };
      })
    : [];
  const source = async (actor: { tenantId: string; userId: string }, id: string) =>
    localFolders && (await localFolders.has(actor, id)) ? workspaceFiles() : files;
  const routedFiles: ProjectFileStore = {
    readBytes: async (actor, id, path, version) =>
      (await source(actor, id)).readBytes(actor, id, path, version),
    observeNode: async (actor, id, path) => (await source(actor, id)).observeNode(actor, id, path),
    createDirectory: async (actor, id, input) =>
      (await source(actor, id)).createDirectory(actor, id, input),
    move: async (actor, id, input) => (await source(actor, id)).move(actor, id, input),
    copy: async (actor, id, input) => (await source(actor, id)).copy(actor, id, input),
    exportTree: async (actor, id, input) => (await source(actor, id)).exportTree(actor, id, input),
    importTree: async (actor, id, snapshot, destination) =>
      (await source(actor, id)).importTree(actor, id, snapshot, destination),
    removeNode: async (actor, id, input) => (await source(actor, id)).removeNode(actor, id, input),
    list: async (actor, id, prefix, page) => {
      const owner: ProjectFileStore = await source(actor, id);
      return owner.list(actor, id, prefix, page);
    },
    read: async (actor, id, path, offset, version, lines) =>
      (await source(actor, id)).read(actor, id, path, offset, version, lines),
    search: async (actor, id, input) => (await source(actor, id)).search(actor, id, input),
    write: async (actor, id, input) => (await source(actor, id)).write(actor, id, input),
    edit: async (actor, id, input) => (await source(actor, id)).edit(actor, id, input),
    remove: async (actor, id, input) => (await source(actor, id)).remove(actor, id, input)
  };
  async function withFileDispatch<T>(
    input: ProjectFileCall & { native: NativeToolDispatchReference },
    projectId: string,
    args: FileWrite | FileEditArguments,
    local: (dispatch: LocalWriteDispatch) => Promise<T>,
    managed: () => Promise<T>
  ) {
    const { native, actor, sessionId } = input;
    const capability = 'content' in args ? 'workspace.files.write' : 'workspace.files.edit';
    const declaredDigest = executionValueDigest(args);
    const validate = async () => {
      input.signal?.throwIfAborted();
      const run = await runs.getRun(native.runId);
      const original = await runs.readNativeToolDispatch(native);
      if (
        !run ||
        run.input.sessionContext?.sessionId !== sessionId ||
        run.tenantId !== actor.tenantId ||
        run.input.principal?.subject.kind !== 'user' ||
        run.input.principal.subject.id !== actor.userId ||
        !original ||
        currentCapabilityId(original.capabilityId) !== capability ||
        executionValueDigest(original.arguments) !== declaredDigest ||
        !(await runs.revalidateSessionRun?.(run.id, sessionId))?.ok
      )
        throw new Error('project_write_dispatch_invalid');
      await permissions.assertCall(run, original.capabilityId, args, native.callId.slice(5));
      const current = await workspaceTarget(actor, sessionId);
      if (current.projectId !== projectId || current.lifecycle !== 'active')
        throw new Error('project_execution_target_changed');
      if (!(await runs.readNativeToolDispatch(native)))
        throw new Error('project_write_dispatch_invalid');
    };
    return db.coordinate('agent-run:' + native.runId, async () => {
      const run = await runs.getRun(native.runId);
      const guards: SqliteStatement[] = [
        { ...nativeToolDispatchQuery(native, true), expectRows: 1 }
      ];
      if (run?.input.principal?.peerAccess) {
        const subjectGuards = await runs.nativeSessionSubjectGuards(run);
        if (!subjectGuards?.length) throw new Error('peer_session_authorization_revoked');
        guards.push(...subjectGuards);
      }
      return db.withCommitGuard(guards, async () => {
        await validate();
        if (localFolders && (await localFolders.has(actor, projectId)))
          return local({
            native,
            sessionId,
            assertOverwrite: (file, folderRevision, text) =>
              assertLocalOverwrite(db, runs, {
                native,
                projectId,
                file,
                folderRevision,
                text,
                args
              }),
            validate
          });
        if (
          hasLocalWriteEvidence &&
          (
            await db.query(
              'SELECT 1 FROM local_folder_write_evidence WHERE run_id=? AND call_id=?',
              [native.runId, native.callId]
            )
          ).rows.length
        )
          throw new Error('project_execution_target_changed');
        return managed();
      });
    });
  }
  const projectFiles = createProjectFileToolsAccess(
    {
      files: routedFiles,
      async writeBound(input, resolveProject) {
        const projectId = await resolveProject();
        const { actor, path, content, expectedVersion } = input;
        const args = { path, content, expectedVersion };
        return withFileDispatch(
          input,
          projectId,
          args,
          (dispatch) => workspaceFiles().writeBound(actor, projectId, args, dispatch),
          () => files.write(actor, projectId, args)
        );
      },
      async editBound(input, resolveProject) {
        const projectId = await resolveProject();
        const { actor, path, oldString, newString, expectedVersion, replaceAll } = input;
        const args = {
          path,
          oldString,
          newString,
          expectedVersion,
          ...(replaceAll !== undefined ? { replaceAll } : {})
        };
        return withFileDispatch(
          input,
          projectId,
          args,
          (dispatch) => workspaceFiles().editBound(actor, projectId, args, dispatch),
          () => files.edit(actor, projectId, { ...args, replaceAll: replaceAll ?? false })
        );
      },
      ...(localFolders
        ? {
            sessionFolder: (actor, id) => localFolders.sessionFolder(actor, id),
            ...(context.get('workspaceFiles')
              ? {
                  async definition(actor, id, query, signal) {
                    if (!(await localFolders.has(actor, id)))
                      throw new Error('local_folder_required');
                    return workspaceFiles().definition(actor, id, query, signal);
                  }
                }
              : {})
          }
        : {}),
      target: (actor, id) => workspaceTarget(actor, id)
    },
    input.projectApplication
  );
  const codeProcessTools = context.get('workspaceExecution')
    ? projectProcessNativeTools(() => {
        const workspaceExecution = context.get('workspaceExecution');
        if (!workspaceExecution) return {};
        return {
          projectProcess: {
            async review(input) {
              input.signal?.throwIfAborted();
              const target = await workspaceTarget(input.actor, input.sessionId);
              const access = await localFolders.access(input.actor, target.projectId);
              const result = await workspaceExecution.review(input.actor, target.projectId, {
                ...(input.before ? { before: input.before } : {}),
                ...(input.executionId ? { executionId: input.executionId } : {})
              });
              await access.validate();
              if (
                (await workspaceTarget(input.actor, input.sessionId)).projectId !== target.projectId
              )
                throw new Error('project_execution_target_changed');
              input.signal?.throwIfAborted();
              return result;
            },
            async run(input) {
              const target = await workspaceTarget(input.actor, input.sessionId);
              const { runId, callId } = input;
              if (!runId || !callId) throw new Error('trusted_execution_identity_required');
              const access = await localFolders.access(input.actor, target.projectId);
              const args = {
                command: input.command,
                ...(input.verifyBehavior ? { verifyBehavior: input.verifyBehavior } : {}),
                ...(input.sourcePaths !== undefined ? { sourcePaths: input.sourcePaths } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {})
              };
              const validate = async () => {
                input.signal?.throwIfAborted();
                const run = await runs.getRun(runId);
                if (
                  !run ||
                  run.status !== 'running' ||
                  !(await runs.revalidateSessionRun?.(run.id, input.sessionId))?.ok
                )
                  throw new Error('project_execution_authorization_revoked');
                await permissions.assertCall(run, 'project.process.run', args, callId);
                const current = await workspaceTarget(input.actor, input.sessionId);
                if (current.projectId !== target.projectId || current.lifecycle !== 'active')
                  throw new Error('project_execution_target_changed');
                await access.validate();
              };
              const execution = await workspaceExecution.run({
                ...input,
                runId,
                callId,
                projectId: target.projectId,
                validate
              });
              await validate();
              return {
                ...execution,
                executionContext: {
                  kind: 'source-snapshot',
                  gitMetadataIncluded: false,
                  writesPersisted: false,
                  ...snapshotFeedback(execution)
                }
              };
            }
          }
        };
      })
    : [];
  const gitRoot = async (...args: Parameters<typeof codingRoot>) => {
    const id = await codingRoot(...args);
    if (!id) throw new Error('请为当前会话选择一个 Git 仓库，或打开已关联本地仓库的项目。');
    return id;
  };
  const localGitTools = context.get('workspaceGit')
    ? gitTools(() => {
        const workspaceGit = context.get('workspaceGit');
        if (!workspaceGit) return {};
        return {
          git: {
            gitWorkbench: {
              async review(input) {
                input.signal?.throwIfAborted();
                const rootId = await gitRoot(input.actor, input.sessionId);
                switch (input.view) {
                  case 'index':
                    return workspaceGit.indexReview(input.actor, rootId, input.signal);
                  case 'commit':
                    return workspaceGit.commitReview(input.actor, rootId, input.signal);
                  case 'branches':
                    return workspaceGit.branches(input.actor, rootId, input.signal);
                  case 'operation':
                    return workspaceGit.operationReview(input.actor, rootId, input.signal);
                  case 'conflict':
                    return workspaceGit.conflict(input.actor, rootId, input.path, input.signal);
                }
              },
              async updateIndex({ actor, sessionId, signal, ...change }) {
                const rootId = await gitRoot(actor, sessionId);
                return workspaceGit.updateIndex(actor, rootId, change, signal);
              },
              async commitStaged({ actor, sessionId, signal, ...change }) {
                const rootId = await gitRoot(actor, sessionId);
                return workspaceGit.commit(actor, rootId, change, signal);
              },
              async changeBranch({ actor, sessionId, signal, ...change }) {
                const rootId = await gitRoot(actor, sessionId);
                return workspaceGit.changeBranch(actor, rootId, change, signal);
              },
              async resolveConflict({ actor, sessionId, signal, ...change }) {
                const rootId = await gitRoot(actor, sessionId);
                return workspaceGit.resolveConflict(actor, rootId, change, signal);
              },
              async operate({ actor, sessionId, signal, ...change }) {
                const rootId = await gitRoot(actor, sessionId);
                return workspaceGit.operate(actor, rootId, change, signal);
              }
            },
            async gitStatus(input) {
              input.signal?.throwIfAborted();
              const rootId = await gitRoot(input.actor, input.sessionId);
              return (await workspaceGit.status(input.actor, rootId, input.signal)).status;
            },
            async gitDiff(input) {
              input.signal?.throwIfAborted();
              const rootId = await gitRoot(input.actor, input.sessionId);
              return workspaceGit.diff(input.actor, rootId, input.path, input.staged, input.signal);
            },
            async gitLog(input) {
              input.signal?.throwIfAborted();
              const rootId = await gitRoot(input.actor, input.sessionId);
              return workspaceGit.log(
                input.actor,
                rootId,
                input.limit ?? 20,
                input.path,
                input.signal
              );
            },
            async gitCommit() {
              throw new Error('local_project_git_commit_not_enabled');
            }
          }
        };
      }).filter((tool) => tool.id !== 'git.commit')
    : [];
  const projects = createProjectToolsAccess(materials, documents, input.documentAccess, {
    ...(input.projectApplication ? { projectApplication: input.projectApplication } : {}),
    ...(input.sessionApplication ? { sessionApplication: input.sessionApplication } : {})
  });
  const identity = await SqliteCapabilityPermissionStorage.open(db, runs);
  const accountOf = async (source: Parameters<typeof identity.identity>[0]) => {
    try {
      return (await identity.identity(source)).ownerId;
    } catch {
      return null;
    }
  };
  const directory: InteractionIdentityDirectory = {
    kind: 'local-owner',
    subjectOfAuthentication: async () => null,
    subjectOfUser: accountOf,
    async ownerContextOfSubject(ownerId) {
      const row = (
        await db.query('SELECT owner_user_id FROM host_owners WHERE owner_id=?', [ownerId])
      ).rows[0];
      if (!row) return null;
      try {
        const who = await identity.identity(String(row.owner_user_id));
        return who.ownerId === ownerId
          ? { userId: who.contexts[0]!.id, tenantId: who.contexts[0]!.tenantId }
          : null;
      } catch {
        return null;
      }
    }
  };
  const interactionStore = await openSqliteInteractionStore(db);
  const browserPages = await openLocalBrowserPages(db, interactionStore, runs);
  // Drivers cannot survive restart. Fence their old resources and preserve
  // uncertain effects through the shared recovery policy; never replay them.
  const recovery = new RecoveryService({
    store: interactionStore,
    journal: { queryReceipt: async () => null }
  });
  for (const r of await interactionStore.listResourcesByStatuses([
    'requested',
    'provisioning',
    'ready',
    'active',
    'draining'
  ])) {
    const now = new Date();
    await interactionStore.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: r.id,
      reason: 'local_host_restarted',
      now
    });
    for (const lease of await interactionStore.listActiveLeases())
      if (lease.resourceId === r.id) {
        if (r.kind === 'browser' && lease.holder.kind === 'run')
          await browserPages.interrupted(r, lease.holder.runId);
        await interactionStore.revokeLease({
          leaseId: lease.id,
          reason: 'local_host_restarted',
          now
        });
      }
    for (const operation of await interactionStore.listOperations({
      resourceId: r.id,
      states: ['accepted', 'dispatched', 'executing', 'awaiting_verification']
    })) {
      if (operation.state === 'accepted')
        await interactionStore.archiveOperation(operation.id, 'local_host_restarted', now);
      else await recovery.reconcile(operation, now);
    }
    const current = await interactionStore.getResource(r.id);
    if (current)
      await interactionStore.transitionResource(
        r.id,
        current.version,
        { status: 'unavailable', statusReason: 'local_host_restarted' },
        now
      );
  }
  await db.migrate('local-browser-host', 1, [
    {
      sql: 'CREATE TABLE local_browser_host(id TEXT PRIMARY KEY, singleton INTEGER NOT NULL UNIQUE CHECK(singleton=1))'
    }
  ]);
  let hostRow = (await db.query('SELECT id FROM local_browser_host WHERE singleton=1')).rows[0];
  if (!hostRow) {
    await db.query('INSERT INTO local_browser_host VALUES(?,1)', [newEntityId()]);
    hostRow = (await db.query('SELECT id FROM local_browser_host WHERE singleton=1')).rows[0]!;
  }
  await db.migrate('native-invocation-identities', 1, [
    {
      sql: 'CREATE TABLE native_invocation_identities(run_id TEXT NOT NULL REFERENCES agent_runs(id),tool_call_id TEXT NOT NULL,capability TEXT NOT NULL,args_digest TEXT NOT NULL,invocation_id TEXT NOT NULL UNIQUE,PRIMARY KEY(run_id,tool_call_id))'
    }
  ]);
  const invocationIdFor = async (i: {
    runId: string;
    callId: string;
    capability: string;
    args: Record<string, unknown>;
  }) =>
    db.coordinate(`native-invocation:${i.runId}:${i.callId}`, async () => {
      const digest = createHash('sha256').update(JSON.stringify(i.args)).digest('hex');
      const row = (
        await db.query(
          'SELECT * FROM native_invocation_identities WHERE run_id=? AND tool_call_id=?',
          [i.runId, i.callId]
        )
      ).rows[0];
      if (row) {
        if (row.capability !== i.capability || row.args_digest !== digest)
          throw new Error('native_invocation_identity_conflict');
        return String(row.invocation_id);
      }
      const id = newEntityId();
      await db.query('INSERT INTO native_invocation_identities VALUES(?,?,?,?,?)', [
        i.runId,
        i.callId,
        i.capability,
        digest,
        id
      ]);
      return id;
    });
  const boundary = createInteractionPermissionBoundary(permissions);
  const attachments = createArtifactOwnedAttachmentPort({ artifacts, identity: directory });
  const computer = input.nativeComputer
    ? await mountLocalComputer({
        ...input.nativeComputer,
        directory,
        store: interactionStore,
        permissions,
        runs,
        attachments,
        invocationIdFor
      })
    : null;
  const browser = await defineBrowserUsePlugin(
    {
      store: interactionStore,
      authoritySource: boundary.authority(
        createLedgerAuthoritySource({ runStore: runs, directory })
      ),
      launchRoot: join(root, 'browser'),
      attachments,
      node: {
        nodeId: String(hostRow.id),
        authorityDomain: config.browserUse?.authorityDomain ?? 'personal-local'
      },
      ...(input.nativeBrowser ? { nativeBrowser: input.nativeBrowser } : {}),
      launch: { headless: config.browserUse?.headless ?? true },
      devServices: config.browserUse?.devServices ?? [],
      capacity: { maxLive: config.browserUse?.maxLiveResourcesPerNode ?? 3 }
    },
    new ProviderRegistry()
  );
  const browserFiber = context.plugin(createBrowserUseCordisPlugin(browser));
  await browserFiber;
  const activeBrowsers = new ActiveBrowserResources();
  const invoke = boundary.invoker(
    createBrowserToolInvoker({
      permissions,
      recordPage: browserPages.record,
      discardPage: async (resourceId) => {
        await new ResourceManager({ store: interactionStore, provider: browser.provider }).close({
          resourceId,
          reason: 'user_stop'
        });
      },
      invocationIdFor,
      invoke: browser.invoke,
      activeResources: activeBrowsers,
      directory,
      recordSessionResource: async (i) =>
        interactionStore.associateSessionResource({ ...i, now: new Date() }),
      rehydrateResource: createSessionResourceRehydrator({
        store: interactionStore,
        kind: 'browser'
      }),
      recordDeliveries: async (i) => {
        for (const f of i.files)
          await interactionStore.recordDelivery({
            deliveryId: newEntityId(),
            callId: i.callId,
            resourceId: i.resourceId,
            ownerSubjectId: i.ownerSubjectId,
            ...f,
            now: new Date()
          });
      }
    })
  );
  const browserTools: BuiltinToolContribution[] = browserNativeToolSpecs().map((spec) => ({
    id: spec.id,
    description: spec.description,
    schema: z.fromJSONSchema(spec.schema) as z.ZodObject,
    sideEffect: spec.sideEffect,
    ...(spec.display ? { display: spec.display } : {}),
    ...(spec.activity ? { activity: spec.activity } : {}),
    run: async (args, run, signal, dispatch) => invoke(spec.id, args, run, signal, dispatch)
  }));
  const workspaceTools = [
    ...projectFileNativeTools(() => ({ projectFiles })),
    ...(projectFiles.definition ? [localFileDefinitionTool(projectFiles.definition)] : []),
    ...localGitTools
  ];
  const guardedWorkspaceTools = workspaceTools.map((tool): BuiltinToolContribution => ({
    ...tool,
    async run(args, run, signal, dispatch) {
      const principal = run.input.principal;
      const sessionId = run.input.sessionContext?.sessionId;
      const native = dispatch?.native;
      if (!sessionId || principal?.subject.kind !== 'user' || !native || native.runId !== run.id)
        throw new Error('workspace_dispatch_invalid');
      const declared = await runs.readNativeToolDispatch(native);
      if (
        declared?.capabilityId !== tool.id ||
        executionValueDigest(declared.arguments) !==
          executionValueDigest(dispatch.declaredArguments ?? args)
      )
        throw new Error('workspace_dispatch_invalid');
      const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
      const workspace = await input.workspaceOf(actor, sessionId);
      if (!workspace) throw new Error('workspace_folder_changed');
      await permissions.assertCall(
        run,
        tool.id,
        declared.arguments,
        dispatch.callId,
        undefined,
        workspace
      );
      const guard = localWorkspaceTargetGuard(sessionId, workspace, Boolean(localFolders));
      return db.withCommitGuard([guard], () => tool.run(args, run, signal, dispatch));
    }
  }));
  return {
    computer,
    activeBrowsers,
    browserPages,
    browser,
    attachments,
    nodeId: String(hostRow.id),
    maxLive: config.browserUse?.maxLiveResourcesPerNode ?? 3,
    documents,
    files: routedFiles,
    projectFiles,
    projectFileTarget: files.target.bind(files),
    codingRoot,
    runsCommands: Boolean(shellFiber),
    async sessionFileScope(
      actor: { tenantId: string; userId: string },
      sessionId: string,
      permission: ProjectApplicationPermission,
      peer: boolean
    ) {
      try {
        const folder = await localFolders?.sessionFolder(actor, sessionId);
        if (folder) return peer ? null : ('workspace' as const);
        const target = await files.target(actor, sessionId);
        if (!target) return null;
        await localFolders?.assertApplicationPermission(actor, permission);
        return 'workspace' as const;
      } catch (error) {
        if (!(error instanceof Error && error.message === 'project_session_required')) throw error;
        return input.desktopFilePlugins?.pathSearch?.enabled() &&
          (await localFolders?.canSearchPaths(actor, sessionId))
          ? ('desktop' as const)
          : null;
      }
    },

    workspaceSourceFiles: {
      list: routedFiles.list,
      readBytes: async (...args: Parameters<typeof files.readBytes>) =>
        (await source(args[0], args[1])).readBytes(...args),
      sourcePath: async (...args: Parameters<typeof files.sourcePath>) =>
        (await source(args[0], args[1])).sourcePath(...args)
    },
    materials,
    readProjectMaterial: projects.readMaterial,
    interactionStore,
    directory,
    tools: [
      ...guardedWorkspaceTools,
      ...desktopWorkspaceTools(input),
      ...projectContextTools(() => ({ projects })),
      ...codeProcessTools,
      ...shellContributions,
      ...environmentTools,
      ...browserTools,
      ...(computer?.tools ?? [])
    ],
    async close() {
      clearInterval(workspaceReclaim);
      await computer?.close();
      await browser.close();
      await browserFiber.dispose();
      await shellFiber?.dispose();
      await documentFiber.dispose();
    }
  };
}
