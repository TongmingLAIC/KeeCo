import { projectFilePathSchema, type ProjectExecutionQuery } from '@keeco/contracts';
import { HarnessError } from '@keeco/harness/runtime/types';
import type { ProjectCall } from '@keeco/plugins/composition/libraries/workspace/projects';
import type { GitWorkbenchPort } from '@keeco/contracts';
import type {
  ProjectWorkspaceManager,
  CommandOutcome,
  WorkspaceSyncReport
} from './project-workspace.js';

/**
 * Session-domain process and git tools (work packages 3–4). Every call
 * re-resolves the session's owned project and delegates to the workspace
 * manager, so a command sees the database-authoritative tree and its side
 * effects flow back through the same per-path version CAS as the file tools.
 * Absent from NativeSessionCapabilities these tools fail closed.
 */

export interface ProjectProcessCall extends ProjectCall {
  runId?: string;
  callId?: string;
}

export interface ProjectProcessToolsAccess {
  review(
    input: ProjectProcessCall & ProjectExecutionQuery
  ): Promise<import('@keeco/contracts').ProjectExecutionReview>;
  run(
    input: ProjectProcessCall & {
      command: string[];
      cwd?: string;
      sourcePaths?: string[];
      verifyBehavior?: string;
      timeoutMs?: number;
    }
  ): Promise<ReturnType<typeof outcomeJson>>;
}

export interface ProjectGitToolsAccess {
  gitWorkbench: GitWorkbenchPort;
  gitStatus(input: ProjectCall): Promise<Record<string, unknown>>;
  gitDiff(
    input: ProjectCall & { path?: string; staged?: boolean }
  ): Promise<Record<string, unknown>>;
  gitLog(input: ProjectCall & { limit?: number; path?: string }): Promise<{
    ok: boolean;
    exitCode: number | null;
    entries: string[];
    stderr: CommandOutcome['stderr'];
  }>;
  gitCommit(
    input: ProjectCall & { message: string; paths: string[] }
  ): ReturnType<ProjectWorkspaceManager['gitCommit']>;
}

function outcomeJson(outcome: CommandOutcome, sync: WorkspaceSyncReport) {
  return {
    command: outcome.argv.join(' '),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    canceled: outcome.canceled,
    durationMs: outcome.durationMs,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    workspace: {
      changedFiles: sync.changed,
      createdFiles: sync.created,
      removedFiles: sync.removed,
      createdDirectories: sync.createdDirectories,
      removedDirectories: sync.removedDirectories,
      conflicts: sync.conflicts,
      skippedOversized: sync.skippedOversized,
      skippedInvalid: sync.skippedInvalid,
      rejected: sync.rejected,
      ignoredNewEntries: sync.ignoredNew,
      scanTruncated: sync.scanTruncated
    }
  };
}

/** Valid explicit stage paths — directories allowed, '.' and traversal never. */
export function validStagePaths(paths: string[]): string[] | null {
  if (paths.length === 0 || paths.length > 100) return null;
  for (const target of paths) {
    if (target === '.' || target === '..' || target.includes('..')) return null;
    if (target.includes('\\') || target.startsWith('/')) return null;
    if (!projectFilePathSchema.safeParse(target).success) return null;
  }
  return paths;
}

export function createProjectProcessToolsAccess(
  manager: ProjectWorkspaceManager
): ProjectProcessToolsAccess {
  return {
    async review(input) {
      const { projectId } = await manager.resolveOwnedProject(input.actor, input.sessionId);
      return manager.executionReview(input.actor, projectId, input.signal, {
        ...(input.before ? { before: input.before } : {}),
        ...(input.executionId ? { executionId: input.executionId } : {})
      });
    },
    async run(input) {
      if (input.verifyBehavior !== undefined)
        throw new HarnessError(
          'project_behavior_check_unsupported: 仅本机文件夹支持登记补充行为检查，未执行命令。',
          'DISPATCH_REFUSED'
        );
      if (input.sourcePaths !== undefined)
        throw new HarnessError(
          'project_source_paths_unsupported: 仅本机文件夹支持指定运行范围，未执行命令。',
          'DISPATCH_REFUSED'
        );
      const project = await manager.resolveOwnedProject(input.actor, input.sessionId);
      const record = await manager.executeCommand(input.actor, project.projectId, input);
      if (!record.result || !record.result.workspace || record.status !== 'completed')
        throw new Error(
          'project_execution_result_unconfirmed: 请读取项目执行记录，命令未自动重放。'
        );
      return {
        ...outcomeJson(
          { ...record.result, argv: record.command },
          record.result.workspace as WorkspaceSyncReport
        ),
        execution: record,
        sourceCurrent: record.sourceCurrent
      };
    }
  };
}

export function createProjectGitToolsAccess(
  manager: ProjectWorkspaceManager
): ProjectGitToolsAccess {
  return {
    gitWorkbench: {
      async review(input) {
        const { projectId } = await manager.resolveOwnedProject(input.actor, input.sessionId);
        switch (input.view) {
          case 'index':
            return manager.gitIndexReview(input.actor, projectId, input.signal);
          case 'commit':
            return manager.gitCommitPreview(input.actor, projectId, input.signal);
          case 'branches':
            return manager.gitBranches(input.actor, projectId, input.signal);
          case 'operation':
            return manager.gitOperationReview(input.actor, projectId, input.signal);
          case 'conflict':
            return manager.gitConflict(input.actor, projectId, input.path, input.signal);
        }
      },
      async updateIndex({ actor, sessionId, signal, ...change }) {
        const { projectId } = await manager.resolveOwnedProject(actor, sessionId);
        return manager.gitIndexUpdate(actor, projectId, change, signal);
      },
      async commitStaged({ actor, sessionId, signal, ...change }) {
        const { projectId } = await manager.resolveOwnedProject(actor, sessionId);
        return manager.gitCommitStaged(actor, projectId, change, signal);
      },
      async changeBranch({ actor, sessionId, signal, ...change }) {
        const { projectId } = await manager.resolveOwnedProject(actor, sessionId);
        return manager.gitBranchChange(actor, projectId, change, signal);
      },
      async resolveConflict({ actor, sessionId, signal, ...change }) {
        const { projectId } = await manager.resolveOwnedProject(actor, sessionId);
        return manager.gitResolveConflict(actor, projectId, change, signal);
      },
      async operate({ actor, sessionId, signal, ...change }) {
        const { projectId } = await manager.resolveOwnedProject(actor, sessionId);
        return manager.gitOperate(actor, projectId, change, signal);
      }
    },
    async gitStatus(input) {
      const project = await manager.resolveOwnedProject(input.actor, input.sessionId);
      const status = await manager.gitStatus(input.actor, project.projectId, input.signal);
      return {
        ok: status.exitCode === 0,
        ...status
      };
    },

    async gitDiff(input) {
      const project = await manager.resolveOwnedProject(input.actor, input.sessionId);
      if (input.path && !projectFilePathSchema.safeParse(input.path).success)
        throw new Error('project_git_invalid_path: 无效的路径。');
      const diff = await manager.gitDiff(input.actor, project.projectId, {
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.path ? { path: input.path } : {}),
        ...(input.staged !== undefined ? { staged: input.staged } : {})
      });
      return {
        ok: diff.exitCode === 0,
        exitCode: diff.exitCode,
        patch: diff.stdout.text,
        truncated: diff.stdout.truncated,
        totalBytes: diff.stdout.totalBytes,
        stderr: diff.stderr
      };
    },

    async gitLog(input) {
      const project = await manager.resolveOwnedProject(input.actor, input.sessionId);
      if (input.path && !projectFilePathSchema.safeParse(input.path).success)
        throw new Error('project_git_invalid_path: 无效的路径。');
      const log = await manager.gitLog(input.actor, project.projectId, {
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.path ? { path: input.path } : {})
      });
      return {
        ok: log.exitCode === 0,
        exitCode: log.exitCode,
        entries: log.stdout.text
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .slice(0, Math.min(Math.max(input.limit ?? 20, 1), 50)),
        stderr: log.stderr
      };
    },

    async gitCommit(input) {
      const paths = validStagePaths(input.paths);
      if (!paths)
        throw new Error('project_git_invalid_paths: 需要显式路径（1–100 个，不含 . 或 ..）。');
      const message = input.message.trim();
      if (message.length < 1 || message.length > 500)
        throw new Error('project_git_invalid_message: 提交说明需要 1–500 字符。');
      const project = await manager.resolveOwnedProject(input.actor, input.sessionId);
      return manager.gitCommit(input.actor, project.projectId, { message, paths }, input.signal);
    }
  };
}
