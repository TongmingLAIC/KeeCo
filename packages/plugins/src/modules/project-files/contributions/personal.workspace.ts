import { trialTool, verificationTool } from '../trial-tool.js';
import { join } from 'node:path';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import { ConnectorInvokeError } from '@keeco/connections';
import { ProjectError } from '@keeco/session';
import {
  localWorkspaceFilesPlugin,
  localWorkspaceChangesPlugin,
  createWorkspaceEnvironmentsPlugin,
  createWorkspaceExecutionPlugin
} from '../local-plugin.js';
import { createLocalRepositoryClonesPlugin } from '../local-repository-clones.js';
import { createLocalRepositoryPushesPlugin } from '../local-repository-pushes.js';
import { createPeerFilesPlugin } from '../peer-files.js';
import { createPeerHandoffPlugin } from '../peer-handoff-tools.js';
import { createPeerSyncPlugin } from '../peer-sync-tools.js';
import type { PersonalWorkspace } from '../../../composition/slots/personal.workspace.js';
import type { ProjectExecutionRecord } from '@keeco/contracts';
import type {
  LocalCodeExecution,
  LocalProjectEnvironments
} from '../../../libraries/workspace/execution.js';
import { projectProcessNativeTools } from '../tools.js';
import { projectEnvironmentNativeTools } from '../environment-tools.js';

declare module '../../../composition/slots/personal.workspace.js' {
  interface PersonalWorkspaceServices {
    workspaceExecution: LocalCodeExecution;
    workspaceEnvironments: LocalProjectEnvironments;
  }
}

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

export default {
  order: 20,
  value: {
    module: 'project-files',
    registrations({ snapshots, dependencies, sandbox }) {
      return [
        {
          id: 'local-workspace-files',
          name: '@keeco/workspace/files',
          plugin: localWorkspaceFilesPlugin
        },
        {
          id: 'local-workspace-changes',
          name: '@keeco/workspace/changes',
          plugin: localWorkspaceChangesPlugin
        },
        { id: 'local-workspace-sandbox', name: '@keeco/workspace/sandbox', plugin: sandbox() },
        {
          id: 'local-workspace-environments',
          name: '@keeco/workspace/environments',
          plugin: createWorkspaceEnvironmentsPlugin(join(snapshots, 'environments'), dependencies)
        },
        {
          id: 'local-workspace-execution',
          name: '@keeco/workspace/execution',
          plugin: createWorkspaceExecutionPlugin(snapshots, true)
        }
      ];
    },
    repositories: {
      plugins({ runner, transport, ...storage }) {
        return [
          createLocalRepositoryPushesPlugin({ ...storage, ...(transport ? { transport } : {}) }),
          createLocalRepositoryClonesPlugin({ ...storage, ...(runner ? { runner } : {}) })
        ];
      },
      hosting(context) {
        const clones = () => {
          const service = context.get('localRepositoryClones');
          if (!service)
            throw new ConnectorInvokeError('repository_clone_failed', '仓库克隆服务不可用。');
          return service;
        };
        const pushes = () => {
          const service = context.get('localRepositoryPushes');
          if (!service)
            throw new ConnectorInvokeError('repository_push_failed', '仓库推送服务不可用。');
          return service;
        };
        const clone: NonNullable<RepositoryHostingOptions['clone']> = async (input) => {
          try {
            return await clones().start(input);
          } catch (error) {
            if (error instanceof ProjectError)
              throw new ConnectorInvokeError('repository_clone_failed', error.message);
            throw error;
          }
        };
        const cloneJobs: NonNullable<RepositoryHostingOptions['cloneJobs']> = {
          list: (actor) => clones().list(actor),
          get: (actor, id) => clones().get(actor, id),
          cancel: (actor, id) => clones().cancel(actor, id),
          reviewRecovery: (id, authority) => clones().reviewRecovery(id, authority),
          recover: (id, revision, authority) => clones().recover(id, revision, authority)
        };
        const push: NonNullable<RepositoryHostingOptions['push']> = {
          review: (input) => pushes().review(input),
          push: (input) => pushes().push(input),
          fetch: (input) => pushes().fetch(input),
          integrateReview: (input) => pushes().integrateReview(input),
          integrate: (input) => pushes().integrate(input),
          compare: (input) => pushes().compare(input),
          patch: (input) => pushes().patch(input),
          verify: (input) => pushes().verify(input),
          list: (input) => pushes().list(input)
        };

        return { clone, cloneJobs, push };
      }
    },
    peers({ sync, handoff, ...files }) {
      return [
        { service: 'peerFiles', plugin: createPeerFilesPlugin(files) },
        { service: 'peerHandoff', plugin: createPeerHandoffPlugin(handoff, files.authority) },
        { service: 'peerSync', plugin: createPeerSyncPlugin(sync, files.authority) }
      ];
    },
    create({ service, trial, access: accessFolder, workspaceTarget, authorize }) {
      const environmentTools = service('workspaceEnvironments')
        ? projectEnvironmentNativeTools(() => {
            const workspaceEnvironments = service('workspaceEnvironments');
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
                if (!input.runId || !input.callId)
                  throw Error('trusted_execution_identity_required');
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
                    if (!(await authorize(input.runId!, 'project.environment.prepare', args)))
                      throw Error('project_environment_authorization_revoked');
                    const current = await workspaceTarget(input.actor, input.sessionId);
                    if (current.projectId !== target.projectId || current.lifecycle !== 'active')
                      throw Error('project_environment_target_changed');
                    await accessFolder(input.actor, target.projectId);
                  }
                });
              }
            };
          })
        : [];
      const codeProcessTools = service('workspaceExecution')
        ? projectProcessNativeTools(() => {
            const workspaceExecution = service('workspaceExecution');
            if (!workspaceExecution) return {};
            return {
              projectProcess: {
                async review(input) {
                  input.signal?.throwIfAborted();
                  const target = await workspaceTarget(input.actor, input.sessionId);
                  const access = await accessFolder(input.actor, target.projectId);
                  const result = await workspaceExecution.review(input.actor, target.projectId, {
                    ...(input.before ? { before: input.before } : {}),
                    ...(input.executionId ? { executionId: input.executionId } : {})
                  });
                  await access.validate();
                  if (
                    (await workspaceTarget(input.actor, input.sessionId)).projectId !==
                    target.projectId
                  )
                    throw new Error('project_execution_target_changed');
                  input.signal?.throwIfAborted();
                  return result;
                },
                async run(input) {
                  const target = await workspaceTarget(input.actor, input.sessionId);
                  const { runId, callId } = input;
                  if (!runId || !callId) throw new Error('trusted_execution_identity_required');
                  const access = await accessFolder(input.actor, target.projectId);
                  const args = {
                    command: input.command,
                    ...(input.verifyBehavior ? { verifyBehavior: input.verifyBehavior } : {}),
                    ...(input.sourcePaths !== undefined ? { sourcePaths: input.sourcePaths } : {}),
                    ...(input.cwd ? { cwd: input.cwd } : {}),
                    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {})
                  };
                  const validate = async () => {
                    input.signal?.throwIfAborted();
                    if (
                      !(await authorize(runId, 'project.process.run', args, {
                        sessionId: input.sessionId,
                        callId
                      }))
                    )
                      throw new Error('project_execution_authorization_revoked');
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

      return {
        commands: trial
          ? [...codeProcessTools, verificationTool(trial, authorize), trialTool(trial, authorize)]
          : codeProcessTools,
        preparation: environmentTools
      };
    }
  } satisfies PersonalWorkspace
};
