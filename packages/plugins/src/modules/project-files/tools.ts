import type {
  ProjectFileStore,
  FileWrite,
  FileEdit,
  FileRemove,
  FileSearch
} from '@keeco/session/project-files';
import { z } from 'zod';
import {
  projectFileGlobSchema,
  type ProjectFileGlob,
  type ProjectFilePathIndex,
  type ProjectFileLineRange,
  projectFilePathSchema,
  projectFileMoveSchema,
  projectFileCopySchema,
  projectDirectoryCreateSchema,
  projectFileNodeRemoveSchema,
  projectExecutionQuerySchema,
  type ProjectExecutionQuery
} from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';

/**
 * Project files: the session's project workspace, exposed as a bounded,
 * versioned file tree, plus one command in its isolated container. Paths are
 * workspace-relative; every mutation carries the version last read so
 * concurrent edits surface as conflicts.
 *
 * The workspace store, the container and the git baseline remain owned by the
 * execution plane; this module owns the model-facing definitions and the
 * trusted call context. The ports are structural so no execution-plane import
 * is needed.
 */

export interface ProjectFileCall {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  signal?: AbortSignal;
}

export interface ProjectFileToolsPort {
  list(
    input: ProjectFileCall & { prefix?: string }
  ): Promise<Awaited<ReturnType<ProjectFileStore['list']>> & { projectId: string; note: string }>;
  read(
    input: ProjectFileCall & {
      path: string;
      offset: number;
      expectedVersion?: number;
      lines?: ProjectFileLineRange;
    }
  ): ReturnType<ProjectFileStore['read']>;
  glob(
    input: ProjectFileCall & ProjectFileGlob
  ): Promise<ProjectFilePathIndex & { projectId: string }>;
  search(
    input: ProjectFileCall & FileSearch & { limit: number }
  ): Promise<Awaited<ReturnType<ProjectFileStore['search']>> & { projectId: string; note: string }>;
  write(
    input: ProjectFileCall &
      FileWrite & { native?: import('@keeco/contracts').NativeToolDispatchReference }
  ): Promise<{ file: Awaited<ReturnType<ProjectFileStore['write']>>; note: string }>;
  edit(input: ProjectFileCall & FileEdit): ReturnType<ProjectFileStore['edit']>;
  remove(input: ProjectFileCall & FileRemove): ReturnType<ProjectFileStore['remove']>;
  observe(input: ProjectFileCall & { path: string }): ReturnType<ProjectFileStore['observeNode']>;
  mkdir(input: ProjectFileCall & { path: string }): ReturnType<ProjectFileStore['createDirectory']>;
  move(
    input: ProjectFileCall & Parameters<ProjectFileStore['move']>[2]
  ): ReturnType<ProjectFileStore['move']>;
  copy(
    input: ProjectFileCall & Parameters<ProjectFileStore['copy']>[2]
  ): ReturnType<ProjectFileStore['copy']>;
  remove_node(
    input: ProjectFileCall & Parameters<ProjectFileStore['removeNode']>[2]
  ): ReturnType<ProjectFileStore['removeNode']>;
}

export interface ProjectFileToolHost {
  projectFiles?: ProjectFileToolsPort;
}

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

export const projectFileWriteSchema = z.strictObject({
  path: z.string().min(1).max(512),
  content: z.string().max(1_100_000),
  expectedVersion: z.number().int().nonnegative()
});

export const projectFileReadSchema = z
  .strictObject({
    path: z.string().min(1).max(512),
    offset: z.number().int().min(0).max(64_000_000).optional(),
    lines: z
      .strictObject({
        start: z.number().int().min(1).max(64_000_000),
        count: z.number().int().min(1).max(2000)
      })
      .optional(),
    expectedVersion: z.number().int().positive().optional()
  })
  .refine(
    (page) => page.lines === undefined || page.offset === undefined,
    'Choose a line window or a character offset.'
  )
  .meta({ not: { required: ['lines', 'offset'] } });

type ProjectFileTool = BuiltinToolContribution & {
  readonly sideEffect: 'none' | 'external-unknown';
};

export function projectFileNativeTools(
  resolve: () => ProjectFileToolHost | null,
  beforeWrite?: (run: RunRecord) => Promise<void>
): ProjectFileTool[] {
  const port = (
    run: RunRecord,
    dispatch?: { readonly callId: string }
  ): { ctx: ReturnType<typeof sessionToolContext>; files: ProjectFileToolsPort } => {
    const ctx = sessionToolContext(run, dispatch);
    const host = resolve();
    if (!host) throw new Error('session_tool_context_required');
    if (!host.projectFiles) throw new Error('project_file_tools_unavailable');
    return { ctx, files: host.projectFiles };
  };
  return [
    {
      id: 'project.files.list',
      sideEffect: 'none',
      taskReadScope: 'session-folder',
      description:
        'List one level of the file workspace of this session\'s project: files with their version and size, plus subdirectories. Omit prefix for the root or pass a known directory. Use project.files.glob to find files by name or path pattern, or search for text in files. Paths are workspace-relative like "src/index.ts". A truncated listing is not a complete inventory.',
      schema: z.strictObject({
        prefix: z.string().max(512).optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return files.list({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          ...(input['prefix'] ? { prefix: input['prefix'] as string } : {}),
          ...(signal ? { signal } : {})
        });
      }
    },
    {
      id: 'project.files.read',
      sideEffect: 'none',
      taskReadScope: 'session-folder',
      description:
        "Read one file of this session's project workspace, starting with up to 80 lines by default (20000 characters maximum per page). Use a known file path from the user, a plugin, a glob match, a search hit or a listing. Pass lines={start,count} for a 1-based line window, and use nextLine to continue. When a page ends inside a long line, continue with offset=nextOffset. Pin expectedVersion across pages. Only list a directory when paths are unknown. A missing file does not prove that the directory is empty. Returns the file's version and digest; pass that version as expectedVersion when editing so a concurrent change surfaces as a conflict instead of being overwritten. Local folder reads also return applicable AGENTS.md instructions; read and follow their scope before changing source.",
      schema: projectFileReadSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        const lines = input['lines'] as ProjectFileLineRange | undefined;
        const window =
          lines ?? (input['offset'] === undefined ? { start: 1, count: 80 } : undefined);
        return {
          ...(await files.read({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            offset: (input['offset'] as number | undefined) ?? 0,
            ...(window ? { lines: window } : {}),
            ...(input['expectedVersion'] !== undefined
              ? { expectedVersion: input['expectedVersion'] as number }
              : {}),
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.glob',
      taskReadScope: 'session-folder',
      sideEffect: 'none',
      description:
        "Find authorized file paths in this session's project by name or glob pattern. A bare name or pattern like *employee* matches at any depth. Patterns containing / are relative to the project root, e.g. routes/**/*.js or test/**/*.{js,ts}. Supports *, **, ?, character classes and brace alternatives. Returns paths only (default 50, max 100). If truncated, narrow the pattern. Use project.files.read with lines={start,count} to inspect a match, or project.files.search for text inside files.",
      schema: projectFileGlobSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.glob({
            ...projectFileGlobSchema.parse(input),
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.search',
      sideEffect: 'none',
      taskReadScope: 'session-folder',
      description:
        'Search the project workspace files for a phrase, case-insensitive, with 1-based line and column per hit. Optionally scope to a path prefix. Use it to locate code before reading or editing.',
      schema: z.strictObject({
        query: z.string().trim().min(1).max(200),
        prefix: z.string().max(512).optional(),
        limit: z.number().int().min(1).max(50).optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return files.search({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          query: input['query'] as string,
          ...(input['prefix'] ? { prefix: input['prefix'] as string } : {}),
          limit: (input['limit'] as number | undefined) ?? 20,
          ...(signal ? { signal } : {})
        });
      }
    },
    {
      id: 'project.files.write',
      sideEffect: 'external-unknown',
      description:
        "Create or overwrite a file in the current project directory with full text content, including Markdown (.md), plain text (.txt), source code, configuration and checklists. Use this for a requested project file; Office document creation saves to a separate document store and is not a substitute. expectedVersion 0 creates (and fails if the file exists); otherwise it must equal the file's current version, so concurrent edits return a conflict instead of overwriting. Verify the saved path with project.files.read. Keep files under 1 MiB.",
      schema: projectFileWriteSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        await beforeWrite?.(run);
        return files.write({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          ...(dispatch?.native ? { native: dispatch.native } : {}),
          path: input['path'] as string,
          content: input['content'] as string,
          expectedVersion: input['expectedVersion'] as number,
          ...(signal ? { signal } : {})
        });
      }
    },
    {
      id: 'project.files.edit',
      sideEffect: 'external-unknown',
      description:
        'Apply a precise string replacement to a project workspace file. oldString must occur exactly once unless replaceAll is true; include surrounding context to make it unique. expectedVersion must equal the version from your last read — a stale version is a conflict, never a silent overwrite.',
      schema: z.strictObject({
        path: z.string().min(1).max(512),
        oldString: z.string().min(1).max(262_144),
        newString: z.string().max(262_144),
        expectedVersion: z.number().int().positive(),
        replaceAll: z.boolean().optional()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        await beforeWrite?.(run);
        return {
          ...(await files.edit({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            oldString: input['oldString'] as string,
            newString: input['newString'] as string,
            expectedVersion: input['expectedVersion'] as number,
            replaceAll: (input['replaceAll'] as boolean | undefined) ?? false,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.remove',
      sideEffect: 'external-unknown',
      description:
        'Delete a file from the project workspace (tombstone; its version history keeps monotonic). expectedVersion must equal the current version. Removing an already-removed file succeeds idempotently.',
      schema: z.strictObject({
        path: z.string().min(1).max(512),
        expectedVersion: z.number().int().nonnegative()
      }),
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.remove({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            expectedVersion: input['expectedVersion'] as number,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.observe',
      sideEffect: 'none',
      description:
        'Observe a file or complete directory subtree and return its revision. Use that exact revision for move, copy or remove_node. Paths are relative to the current session project.',
      schema: z.strictObject({ path: projectFilePathSchema }),
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.observe({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.mkdir',
      sideEffect: 'external-unknown',
      description:
        'Create an empty directory in the current session project. Existing paths are conflicts; missing parent directories are created within the authorized project.',
      schema: projectDirectoryCreateSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.mkdir({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.move',
      sideEffect: 'external-unknown',
      description:
        'Move or rename a file or directory within the current session project using the revision from observe. No overwrite; stale source revisions fail. Read affected files and scoped AGENTS.md before mutation. Verify state after an uncertain result; never blindly retry.',
      schema: projectFileMoveSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.move({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            destination: input['destination'] as string,
            expectedRevision: input['expectedRevision'] as string,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.copy',
      sideEffect: 'external-unknown',
      description:
        'Copy saved file content or a complete directory, including empty directories, within the current session project using the revision from observe. Source files remain unchanged; unsaved editor drafts are not copied. No overwrite. Native copies can retain partial targets on failure; inspect source and destination before any retry.',
      schema: projectFileCopySchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.copy({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            destination: input['destination'] as string,
            expectedRevision: input['expectedRevision'] as string,
            ...(signal ? { signal } : {})
          }))
        };
      }
    },
    {
      id: 'project.files.remove_node',
      sideEffect: 'external-unknown',
      description:
        'Delete a file or a complete directory subtree using its exact revision from observe. Deleting a directory includes every descendant. Use only within the user-authorized scope; inspect current state after an uncertain result instead of blindly retrying.',
      schema: projectFileNodeRemoveSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files } = port(run, dispatch);
        return {
          ...(await files.remove_node({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            path: input['path'] as string,
            expectedRevision: input['expectedRevision'] as string,
            ...(signal ? { signal } : {})
          }))
        };
      }
    }
  ];
}

// The resource owner supplies the same declaration to dispatch and authorization.
const projectFileDeclarations = new Map(
  projectFileNativeTools(() => null).map(({ id, sideEffect, schema }) => [
    id,
    Object.freeze({
      resourcePermission:
        sideEffect === 'none'
          ? ('projects.files.read' as const)
          : ('projects.files.write' as const),
      schema
    })
  ])
);
export const projectFileDeclaration = (id: string) => projectFileDeclarations.get(id);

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
      executionTimeoutMs: 660_000,
      description:
        "Run a command in this session's isolated copy of the current working folder. Omit cwd for the project root; otherwise use a project-relative directory such as src, never /workspace or a host path. command is an argv array using installed runtime executables (such as node and npm), not host paths. For temporary files use the runtime temp directory (TMPDIR or os.tmpdir()). Network is disabled. For local folder projects, a bounded source snapshot excludes credentials, Git metadata and host dependency caches; generated files are discarded and source edits must use project.files tools. If project.environment tools are available, review and explicitly prepare locked npm dependencies first. Matching prepared archives are installed offline with lifecycle scripts disabled before this command; stale, damaged or incomplete environments fail instead of downloading. Use project.git tools for repository status and diffs, not git commands in this snapshot. The durable receipt records source digest, image, dependency binding when used, exit code, cancellation, timeout and bounded output. A zero exit code proves only this command's result. Other dependencies must already exist in the image or included project files.",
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
