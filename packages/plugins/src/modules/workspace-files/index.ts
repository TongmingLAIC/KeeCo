import type {
  ProjectFileStore,
  FileWrite,
  FileEdit,
  FileRemove,
  FileSearch
} from '@keeco/session/project-files';
import { z } from 'zod';
import {
  projectFilePathSchema,
  projectFileGlobSchema,
  type ProjectFileGlob,
  type ProjectFilePathIndex,
  type ProjectFileLineRange,
  projectFileMoveSchema,
  projectFileCopySchema,
  projectDirectoryCreateSchema,
  projectFileNodeRemoveSchema
} from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';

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
      id: 'workspace.files.list',
      sideEffect: 'none',
      activity: 'fileFind',
      taskReadScope: 'session-folder',
      description:
        'List one level of the session workspace: files with their version and size, plus subdirectories. Omit prefix for the root or pass a known directory. Use workspace.files.glob to find files by name or path pattern, or search for text in files. Paths are workspace-relative like "src/index.ts". A truncated listing is not a complete inventory.',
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
      id: 'workspace.files.read',
      sideEffect: 'none',
      activity: 'fileRead',
      taskReadScope: 'session-folder',
      description:
        "Read one file in the project or folder authorized as this session's workspace, starting with up to 80 lines by default (20000 characters maximum per page). Use a known file path from the user, a plugin, a glob match, a search hit or a listing. Pass lines={start,count} for a 1-based line window, and use nextLine to continue. When a page ends inside a long line, continue with offset=nextOffset. Pin expectedVersion across pages. Only list a directory when paths are unknown. A missing file does not prove that the directory is empty. Returns the file's version and digest; pass that version as expectedVersion when editing so a concurrent change surfaces as a conflict instead of being overwritten. Local folder reads also return applicable AGENTS.md instructions; read and follow their scope before changing source.",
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
      id: 'workspace.files.glob',
      taskReadScope: 'session-folder',
      sideEffect: 'none',
      activity: 'fileFind',
      description:
        "Find authorized file paths in this session's workspace by name or glob pattern. A bare name or pattern like *employee* matches at any depth. Patterns containing / are relative to the workspace root, e.g. routes/**/*.js or test/**/*.{js,ts}. Supports *, **, ?, character classes and brace alternatives. Returns paths only (default 50, max 100). If truncated, narrow the pattern. Use workspace.files.read with lines={start,count} to inspect a match, or workspace.files.search for text inside files.",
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
      id: 'workspace.files.search',
      sideEffect: 'none',
      activity: 'fileFind',
      taskReadScope: 'session-folder',
      description:
        'Search the session workspace files for a phrase, case-insensitive, with 1-based line and column per hit. Optionally scope to a path prefix. Use it to locate code before reading or editing.',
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
      id: 'workspace.files.write',
      sideEffect: 'external-unknown',
      activity: 'fileWrite',
      description:
        "Create or overwrite a file in the current workspace directory with full text content, including Markdown (.md), plain text (.txt), source code, configuration and checklists. Use this for a requested workspace file; Office document creation saves to a separate document store and is not a substitute. expectedVersion 0 creates (and fails if the file exists); otherwise it must equal the file's current version, so concurrent edits return a conflict instead of overwriting. Verify the saved path with workspace.files.read. Keep files under 1 MiB.",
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
      id: 'workspace.files.edit',
      sideEffect: 'external-unknown',
      activity: 'fileWrite',
      description:
        'Apply a precise string replacement to a workspace file. oldString must occur exactly once unless replaceAll is true; include surrounding context to make it unique. expectedVersion must equal the version from your last read — a stale version is a conflict, never a silent overwrite.',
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
      id: 'workspace.files.remove',
      sideEffect: 'external-unknown',
      activity: 'fileWrite',
      description:
        'Delete a file from the session workspace (tombstone; its version history keeps monotonic). expectedVersion must equal the current version. Removing an already-removed file succeeds idempotently.',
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
      id: 'workspace.files.observe',
      sideEffect: 'none',
      description:
        'Observe a file or complete directory subtree and return its revision. Use that exact revision for move, copy or remove_node. Paths are relative to the authorized session workspace.',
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
      id: 'workspace.files.mkdir',
      sideEffect: 'external-unknown',
      description:
        'Create an empty directory in the authorized session workspace. Existing paths are conflicts; missing parent directories are created within the authorized workspace.',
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
      id: 'workspace.files.move',
      sideEffect: 'external-unknown',
      description:
        'Move or rename a file or directory within the authorized session workspace using the revision from observe. No overwrite; stale source revisions fail. Read affected files and scoped AGENTS.md before mutation. Verify state after an uncertain result; never blindly retry.',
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
      id: 'workspace.files.copy',
      sideEffect: 'external-unknown',
      description:
        'Copy saved file content or a complete directory, including empty directories, within the authorized session workspace using the revision from observe. Source files remain unchanged; unsaved editor drafts are not copied. No overwrite. Native copies can retain partial targets on failure; inspect source and destination before any retry.',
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
      id: 'workspace.files.remove_node',
      sideEffect: 'external-unknown',
      activity: 'fileWrite',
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
export const workspaceFileDeclaration = (id: string) => projectFileDeclarations.get(id);

// A recorded project operation retains its original Projects policy and schema.
export const projectFileDeclaration = (id: string) =>
  id.startsWith('project.files.')
    ? workspaceFileDeclaration('workspace.' + id.slice(8))
    : undefined;
