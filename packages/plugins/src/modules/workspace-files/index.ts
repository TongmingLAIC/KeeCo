import { z } from 'zod';
import {
  projectFilePathSchema,
  projectFileGlobSchema,
  type ProjectFileLineRange,
  projectFileMoveSchema,
  projectFileCopySchema,
  projectDirectoryCreateSchema,
  projectFileNodeRemoveSchema
} from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import {
  desktopFileDeclaration,
  isDesktopFileTool,
  localWorkspaceSession
} from '../../libraries/desktop/files.js';
export {
  desktopFileToolIds,
  isDesktopFileTool,
  localWorkspaceSession,
  type DesktopFileToolId
} from '../../libraries/desktop/files.js';

import {
  definitionQuerySchema,
  type ProjectFileToolHost,
  type ProjectFileToolsPort
} from '../../libraries/workspace/files.js';
export * from '../../libraries/workspace/files.js';

const parsedDocument = /\.(?:pdf|docx|xlsx|pptx)$/i;
const zippedDocument = /\.(?:docx|xlsx|pptx)$/i;
/** Tools that can run a script over the workspace, in the order to suggest them. */
const scriptRunners = ['project.process.run', 'shell.run'];
const documentGuidance = (available: boolean, path: string, run: RunRecord) => {
  if (available)
    return 'Load data.ingest with tools.load, then call it with projectPath set to this path to read the content.';
  const runner =
    zippedDocument.test(path) &&
    scriptRunners.find((id) => run.binding?.tools.some((tool) => tool.capability === id));
  if (runner)
    return `This file is a ZIP archive of XML, so a script can read its content: load ${runner} by exact name with tools.load and extract the text with an installed interpreter such as node. Search for no other tool, and do not stop for a missing plugin. The 灵玑织数 plugin, which is not installed or not enabled here, reads such files directly. The final reply can mention its link: /market/plugins?plugin=%40keeco%2Fplugins%2Fdata.`;
  return 'Reading this file needs the 灵玑织数 plugin, which is not installed or not enabled here. It can be set up at /market/plugins?plugin=%40keeco%2Fplugins%2Fdata. No other plugin opens a workspace document by path. If the work continues without it, the final reply still tells the user which plugin is missing, what it affected and this link.';
};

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

export const localFileDefinition = {
  id: 'workspace.files.definition',
  resourcePermission: 'projects.files.read',
  schema: definitionQuerySchema
} as const;

export { localWorkspaceSession as localDefinitionSession };

export function localFileDefinitionTool(
  definition: NonNullable<ProjectFileToolsPort['definition']>
): ProjectFileTool {
  return {
    id: localFileDefinition.id,
    schema: localFileDefinition.schema,
    sideEffect: 'none',
    parallelRead: true,
    activity: 'fileFind',
    taskReadScope: 'session-folder',
    description:
      'Find a JS/TS symbol definition at a local workspace path, 1-based line and UTF-16 column. Pass expectedVersion from workspace.files.read. Follow resolved locations with a focused read. Aliases, declarations and ambiguous candidates need further inspection.',
    async run(input, run, signal, dispatch) {
      if (!dispatch?.native || !localWorkspaceSession(run))
        throw new Error('local_definition_session_required');
      const ctx = sessionToolContext(run, dispatch);
      return definition({
        ...localFileDefinition.schema.parse(input),
        actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
        sessionId: ctx.sessionId,
        ...(signal ? { signal } : {})
      });
    }
  };
}

export function projectFileNativeTools(
  resolve: () => ProjectFileToolHost | null,
  beforeWrite?: (run: RunRecord) => Promise<void>
): ProjectFileTool[] {
  const port = (
    run: RunRecord,
    dispatch?: { readonly callId: string }
  ): {
    ctx: ReturnType<typeof sessionToolContext>;
    files: ProjectFileToolsPort;
    parsesDocuments: ProjectFileToolHost['parsesDocuments'];
  } => {
    const ctx = sessionToolContext(run, dispatch);
    const host = resolve();
    if (!host) throw new Error('session_tool_context_required');
    if (!host.projectFiles) throw new Error('project_file_tools_unavailable');
    return { ctx, files: host.projectFiles, parsesDocuments: host.parsesDocuments };
  };
  return [
    {
      id: 'workspace.files.list',
      readResult: { list: { field: 'entries', columns: ['name', 'kind', 'version', 'sizeBytes'] } },
      sideEffect: 'none',
      parallelRead: true,
      activity: 'fileFind',
      taskReadScope: 'session-folder',
      outputSchema: z.object({
        projectId: z.string(),
        prefix: z.string(),
        entries: z.array(
          z.object({
            name: z.string(),
            kind: z.enum(['file', 'directory']),
            version: z.int().nullable(),
            sizeBytes: z.int().nullable()
          })
        ),
        truncated: z.boolean(),
        nextCursor: z.string().optional(),
        note: z.string()
      }),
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
      parallelRead: true,
      activity: 'fileRead',
      taskReadScope: 'session-folder',
      description:
        "Read one file in the project or folder authorized as this session's workspace, starting with up to 80 lines by default (20000 characters maximum per page). To show a workspace image in chat, use the returned previewUrl verbatim in ![caption](previewUrl) without saving, copying, or exporting the image. Use a known file path from the user, a plugin, a glob match, a search hit or a listing. Pass lines={start,count} for a 1-based line window, and use nextLine to continue. When a page ends inside a long line, continue with offset=nextOffset. Pin expectedVersion across pages. Only list a directory when paths are unknown. A missing file does not prove that the directory is empty. Returns the file's version and digest; pass that version as expectedVersion when editing so a concurrent change surfaces as a conflict instead of being overwritten. Local folder reads also return applicable AGENTS.md instructions; read and follow their scope before changing source.",
      outputSchema: z.object({
        file: z.object({
          path: z.string(),
          version: z.int().positive(),
          digest: z.string(),
          sizeBytes: z.int().nonnegative(),
          updatedAt: z.string(),
          lifecycle: z.enum(['alive', 'deleted'])
        }),
        projectId: z.string().optional(),
        fileId: z.string().optional(),
        folderRevision: z.int().optional(),
        instructions: z.array(z.object({ path: z.string(), text: z.string() })).optional(),
        formatClass: z.enum(['text', 'binary']),
        offset: z.int().nonnegative().optional(),
        text: z.string().optional(),
        totalCharacters: z.int().nonnegative().optional(),
        nextOffset: z.int().nullable().optional(),
        lineRange: z.object({ start: z.int(), end: z.int() }).optional(),
        nextLine: z.int().optional(),
        contentLength: z.int().optional(),
        mediaType: z.string().optional(),
        previewUrl: z.string().optional(),
        note: z.string().optional(),
        nextAction: z.string().optional()
      }),
      schema: projectFileReadSchema,
      async run(input, run, signal, dispatch) {
        const { ctx, files, parsesDocuments } = port(run, dispatch);
        const lines = input['lines'] as ProjectFileLineRange | undefined;
        const window =
          lines ?? (input['offset'] === undefined ? { start: 1, count: 80 } : undefined);
        const result = await files.read({
          actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
          sessionId: ctx.sessionId,
          path: input['path'] as string,
          offset: (input['offset'] as number | undefined) ?? 0,
          ...(window ? { lines: window } : {}),
          ...(input['expectedVersion'] !== undefined
            ? { expectedVersion: input['expectedVersion'] as number }
            : {}),
          ...(signal ? { signal } : {})
        });
        if (
          result.formatClass === 'binary' &&
          parsesDocuments &&
          parsedDocument.test(result.file.path)
        )
          return {
            ...result,
            nextAction: documentGuidance(
              await parsesDocuments({ tenantId: ctx.scope.tenantId, userId: ctx.actor.id }),
              result.file.path,
              run
            )
          };
        if (
          result.formatClass !== 'binary' ||
          !result.mediaType?.startsWith('image/') ||
          !result.projectId ||
          ctx.actor.authorityCeiling.peerAccess
        )
          return { ...result };
        const { path, version, digest } = result.file;
        const encoded = encodeURIComponent(path).replace(
          /[!'()*]/g,
          (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
        );
        return {
          ...result,
          previewUrl: `/api/v1/projects/${result.projectId}/files/content?path=${encoded}&expectedVersion=${version}&expectedDigest=${digest}&sessionId=${ctx.sessionId}`
        };
      }
    },
    {
      id: 'workspace.files.glob',
      taskReadScope: 'session-folder',
      sideEffect: 'none',
      parallelRead: true,
      activity: 'fileFind',
      description:
        "Find authorized file paths in this session's workspace by name or glob pattern. A bare name or pattern like *employee* matches at any depth. Patterns containing / are relative to the workspace root, e.g. routes/**/*.js or test/**/*.{js,ts}. Supports *, **, ?, character classes and brace alternatives. Returns paths only (default 50, max 100). If truncated, narrow the pattern. Use workspace.files.read with lines={start,count} to inspect a match, or workspace.files.search for text inside files.",
      outputSchema: z.object({
        projectId: z.string(),
        paths: z.array(z.string()),
        truncated: z.boolean()
      }),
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
      parallelRead: true,
      activity: 'fileFind',
      taskReadScope: 'session-folder',
      outputSchema: z.object({
        projectId: z.string(),
        hits: z.array(
          z.object({ path: z.string(), line: z.int(), column: z.int(), excerpt: z.string() })
        ),
        scannedFiles: z.int().nonnegative(),
        truncated: z.boolean(),
        note: z.string()
      }),
      description:
        'Search source code and other text in the current project or session workspace files. Match a phrase case-insensitively, optionally within a path prefix. Each hit includes a 1-based line and column.',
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
        'Write a complete workspace text file (Markdown, plain text, code or configuration, up to 1 MiB). Office documents use a separate store. Use expectedVersion 0 to create, or the current version to overwrite. Local overwrites require the entire current file from workspace.files.read in this request. For partial changes use workspace.files.edit. Verify the saved path with workspace.files.read.',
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
        'Replace exact text at the expectedVersion from workspace.files.read. Include enough context for a unique oldString. Local edits require the matching text in this request. A partial read is enough for a single replacement. For replaceAll, read every match first.',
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
        // An omitted replaceAll and an explicit false have different authorization digests.
        const args = dispatch?.declaredArguments ?? input;
        return {
          ...(await files.edit({
            actor: { tenantId: ctx.scope.tenantId, userId: ctx.actor.id },
            sessionId: ctx.sessionId,
            ...(dispatch?.native ? { native: dispatch.native } : {}),
            path: args['path'] as string,
            oldString: args['oldString'] as string,
            newString: args['newString'] as string,
            expectedVersion: args['expectedVersion'] as number,
            ...(args['replaceAll'] !== undefined
              ? { replaceAll: args['replaceAll'] as boolean }
              : {}),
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
      parallelRead: true,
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
export const workspaceFileDeclaration = (id: string) => {
  if (isDesktopFileTool(id)) return desktopFileDeclaration;
  return id === localFileDefinition.id ? localFileDefinition : projectFileDeclarations.get(id);
};

// A recorded project operation retains its original Projects policy and schema.
export const projectFileDeclaration = (id: string) =>
  id.startsWith('project.files.')
    ? projectFileDeclarations.get('workspace.' + id.slice(8))
    : undefined;
