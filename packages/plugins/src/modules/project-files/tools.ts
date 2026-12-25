import { z } from 'zod';
import {
  projectExecutionQuerySchema,
  projectFilePathSchema,
  projectSourcePathsSchema,
  type ProjectExecutionQuery
} from '@keeco/contracts';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import type { ProjectFileCall } from '../../libraries/workspace/files.js';
export * from '../../libraries/workspace/files.js';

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
    input: ProjectProcessCall & {
      command: string[];
      cwd?: string;
      sourcePaths?: string[];
      verifyBehavior?: string;
      timeoutMs?: number;
    }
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
      parallelRead: false,
      description:
        'Read saved command records without running a command. Defaults to the latest 20. Pass nextCursor as before for older records until null, or supply only executionId for one receipt. Check status, exit code, cancellation, timeout, truncated output and workspace conflicts. Running, interrupted or missing results cannot prove success. sourceCurrent compares only the recorded inputs (sourcePaths when present). Recheck files and authorization before continuing.',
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
        "Run argv with installed executables (e.g. node, npm) in this session's isolated workspace. Network is disabled. Use TMPDIR or os.tmpdir() for temporary files. Local snapshots exclude credentials, Git metadata and host caches. Generated files are discarded. Edit via workspace.files and inspect the repository via git.status or git.diff. Use project.environment tools when available to review and prepare locked npm dependencies. Matching archives install offline without lifecycle scripts. Other dependencies must exist in the image or snapshot. Check the saved source digest, image, dependency binding, exit code, cancellation, timeout and bounded output. A pass covers only this command and its inputs.",
      sideEffect: 'external-unknown',
      effects: {},
      schema: z.strictObject({
        command: z.array(z.string().min(1).max(2_000)).min(1).max(64),
        verifyBehavior: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            'Local folders only. For a requirement the suite misses, name the behavior checked by this assertion command. Fail with nonzero exit on mismatch. This additional check must pass on current inputs. Omit for exploration.'
          ),
        sourcePaths: projectSourcePathsSchema
          .optional()
          .describe(
            'Local folders only. Snapshot just these root-relative files and recursive directories, without globs. Include tests, config, shared code and dependency manifests as needed. cwd never selects inputs. Omit for the full snapshot.'
          ),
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
            ...(input['verifyBehavior']
              ? { verifyBehavior: input['verifyBehavior'] as string }
              : {}),
            ...(input['sourcePaths'] !== undefined
              ? { sourcePaths: projectSourcePathsSchema.parse(input['sourcePaths']) }
              : {}),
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
