import { z } from 'zod';
import {
  projectExecutionQuerySchema,
  projectFilePathSchema,
  type ProjectExecutionQuery
} from '@keeco/contracts';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { ProjectFileCall } from '../workspace-files/index.js';
export * from '../workspace-files/index.js';

export interface ProjectProcessCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
  /** Ledger-issued invocation identity, never model arguments. */
  runId?: string;
  callId?: string;
}

export interface ProjectProcessToolsPort {
  review?(
    input: ProjectFileCall & ProjectExecutionQuery
  ): Promise<import('@keeco/contracts').ProjectExecutionReview>;
  run(
    input: ProjectProcessCall & { command: string[]; cwd?: string; timeoutMs?: number }
  ): Promise<unknown>;
}

export interface ProjectProcessToolHost {
  projectProcess?: ProjectProcessToolsPort;
}

/**
 * `project.process.run`: one command in the session's isolated project
 * container. The container, workspace materialization and git baseline remain
 * owned by the execution plane; this module owns the model-facing operation.
 */
export function projectProcessNativeTools(
  resolve: () => ProjectProcessToolHost | null
): BuiltinToolContribution[] {
  return [
    {
      id: 'project.process.review',
      sideEffect: 'none',
      description:
        'Read durable command execution records for this session project without starting or replaying a command. With no arguments, return the newest 20 records. Pass nextCursor as before to read older pages, or pass a recorded executionId to retrieve that one receipt; do not combine them. A null nextCursor marks the end. Inspect status, actual exit code, cancellation, timeout, truncated output, sourceCurrent and workspace sync conflicts. running/interrupted or a missing result is not success. sourceCurrent compares the recorded source snapshot, not semantic correctness. Recheck current files and authorization before continuing work.',
      schema: projectExecutionQuerySchema,
      async run(input, run, signal, dispatch) {
        const query = projectExecutionQuerySchema.parse(input);
        const ctx = sessionToolContext(run, dispatch);
        signal?.throwIfAborted();
        const review = resolve()?.projectProcess;
        if (!review?.review) throw new Error('project_execution_review_unavailable');
        return {
          ...(await review.review({
            ...query,
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.process.run',
      activity: 'command',
      executionTimeoutMs: 660_000,
      description:
        "Run a command in this session's isolated copy of the current working folder. Omit cwd for the project root; otherwise use a project-relative directory such as src, never /workspace or a host path. command is an argv array using installed runtime executables (such as node and npm), not host paths. For temporary files use the runtime temp directory (TMPDIR or os.tmpdir()). Network is disabled. For local folder projects, a bounded source snapshot excludes credentials, Git metadata and host dependency caches; generated files are discarded and source edits must use workspace.files tools. If project.environment tools are available, review and explicitly prepare locked npm dependencies first. Matching prepared archives are installed offline with lifecycle scripts disabled before this command; stale, damaged or incomplete environments fail instead of downloading. Use git.status and git.diff for repository status and diffs. The durable receipt records source digest, image, dependency binding when used, exit code, cancellation, timeout and bounded output. A zero exit code proves only this command's result. Other dependencies must already exist in the image or included project files.",
      sideEffect: 'external-unknown',
      schema: z.strictObject({
        command: z.array(z.string().min(1).max(2_000)).min(1).max(64),
        cwd: projectFilePathSchema
          .optional()
          .describe(
            'Project-relative directory, for example src. Omit to run at the project root. Absolute container and host paths are not accepted.'
          ),
        timeoutMs: z.number().int().min(1_000).max(600_000).optional()
      }),
      async run(input, run, signal, dispatch) {
        const ctx = sessionToolContext(run, dispatch);
        const host = resolve();
        if (!host) throw new Error('session_tool_context_required');
        if (!host.projectProcess) throw new Error('project_process_tools_unavailable');
        return {
          ...((await host.projectProcess.run({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            runId: run.id,
            callId: ctx.callId,
            command: input['command'] as string[],
            ...(input['cwd'] ? { cwd: input['cwd'] as string } : {}),
            ...(input['timeoutMs'] !== undefined
              ? { timeoutMs: input['timeoutMs'] as number }
              : {}),
            ...(signal ? { signal } : {})
          })) as Record<string, unknown>)
        };
      }
    }
  ];
}
