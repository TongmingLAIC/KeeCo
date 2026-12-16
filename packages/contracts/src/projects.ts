import { z } from 'zod';
import { projectAppearanceSchema, type ProjectAppearance } from './project-appearance.js';
export * from './project-appearance.js';

export const projectIdSchema = z.uuidv7().refine((id) => id === id.toLowerCase());
export const projectSessionCursorSchema = z.strictObject({
  updatedAt: z.iso.datetime({ offset: true }),
  id: projectIdSchema
});
export const projectSessionQuerySchema = z.strictObject({
  projectIds: z
    .array(projectIdSchema)
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length),
  before: projectSessionCursorSchema.optional()
});
export const projectSessionBatchSchema = z
  .strictObject({
    queries: z.array(projectSessionQuerySchema).min(1).max(32)
  })
  .refine(
    (value) => value.queries.reduce((count, query) => count + query.projectIds.length, 0) <= 200
  );
export type ProjectSessionQuery = z.infer<typeof projectSessionQuerySchema>;
export interface ProjectSessionEntry {
  scheduledTask?: boolean;
  scheduledAt?: string;
  scheduledTaskId?: string;
  scheduledTaskName?: string;
  id: string;
  projectId: string;
  title: string;
  lifecycle: string;
  revision: number;
  updatedAt: string;
  externalAgent?: import('./external-agents.js').NativeAgentSource;
}
export type ProjectSessionPage =
  | {
      ok: true;
      sessions: ProjectSessionEntry[];
      nextCursor?: z.infer<typeof projectSessionCursorSchema>;
    }
  | { ok: false; error: { code: 'project_denied'; message: string } };
export const projectCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(12000).default(''),
  appearance: projectAppearanceSchema.optional(),
  commandKey: z.string().min(1).max(200)
});
export const projectUpdateSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(12000),
  appearance: projectAppearanceSchema.optional(),
  lifecycle: z.enum(['active', 'archived'])
});
export const projectAssignmentSchema = z.strictObject({
  projectId: projectIdSchema.nullable(),
  expectedRevision: z.number().int().nonnegative()
});
export const projectFolderUpdateSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  selectionToken: z.string().min(32).max(100).nullable()
});
export interface ProjectAuxiliaryFolder {
  id: string;
  path: string;
  access: 'read' | 'write';
}
export interface ProjectView {
  /** Host-confirmed navigation grouping only; never replaces project ownership or grants. */
  navigationGroupId?: string;
  externalAgent?: import('./external-agents.js').NativeAgentSource;
  id: string;
  name: string;
  description: string;
  appearance?: ProjectAppearance;
  lifecycle: 'active' | 'archived';
  revision: number;
  sessionCount: number;
  createdAt: string;
  updatedAt: string;
  /** Present only for a directory explicitly selected on this desktop host. */
  localFolder?: { path: string };
  /** Additional directories granted to this project's commands on the same host. */
  auxiliaryFolders?: ProjectAuxiliaryFolder[];
  /** Changes only when the host folder association changes. */
  folderRevision?: number;
  /** Saved navigation target only; never grants repository access or changes Git config. */
  repository?: ProjectRepositoryLink;
}

/** The server pins the document's current version; the caller supplies no version facts. */
export const projectMaterialAddSchema = z.strictObject({
  documentId: z.string().min(1).max(128),
  commandKey: z.string().min(1).max(200)
});
export interface ProjectMaterialView {
  id: string;
  projectId: string;
  kind: 'document';
  documentId: string;
  title: string;
  format: string;
  pinnedVersion: number;
  pinnedDigest: string;
  lifecycle: 'active' | 'removed';
  source: 'current' | 'revised' | 'missing';
  currentVersion: number | null;
  addedAt: string;
  removedAt: string | null;
}
/** Bounded index projected into model context; bodies are read on demand only. */
export interface ProjectContextMaterial {
  id: string;
  kind: 'document';
  title: string;
  format: string;
  pinnedVersion: number;
  source: 'current' | 'revised' | 'missing';
}
export interface ProjectContextSnapshot {
  format: 'keeco.project-context.v1';
  projectId: string;
  name: string;
  description: string;
  lifecycle: 'active' | 'archived';
  materials: ProjectContextMaterial[];
  files?: {
    storage: 'local-folder' | 'managed';
    folderRevision: number;
    instructions: string;
  };
}

/**
 * Workspace-relative POSIX-style path: 1–512 chars, at most 16 segments, no
 * leading/trailing slash, no `.`/`..`/backslash/control segments. Unicode file
 * names are valid; directories use the same workspace-relative addressing.
 */
export const projectFilePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) => {
      if (path.startsWith('/') || path.endsWith('/')) return false;
      const segments = path.split('/');
      if (segments.length > 16) return false;
      return segments.every(
        (segment) =>
          segment.length >= 1 &&
          segment.length <= 200 &&
          segment !== '.' &&
          segment !== '..' &&
          !segment.includes('\\') &&
          // eslint-disable-next-line no-control-regex -- path hygiene is the point
          !/[\u0000-\u001f\u007f]/u.test(segment)
      );
    },
    { message: '无效的项目文件路径。' }
  );
export const projectFileGlobSchema = z.strictObject({
  pattern: projectFilePathSchema.refine((pattern) => !/^[A-Za-z]:/u.test(pattern), {
    message: 'Use a project-relative glob pattern.'
  }),
  limit: z.number().int().min(1).max(100).optional()
});
export type ProjectFileGlob = z.infer<typeof projectFileGlobSchema>;

/** `expectedVersion` 0 means "must be new"; otherwise it must match the file's current version. */
export const projectFileWriteSchema = z.strictObject({
  path: projectFilePathSchema,
  content: z.string().max(1_100_000),
  expectedVersion: z.number().int().nonnegative()
});
export const projectFileEditSchema = z.strictObject({
  path: projectFilePathSchema,
  oldString: z.string().min(1).max(262_144),
  newString: z.string().max(262_144),
  expectedVersion: z.number().int().nonnegative(),
  replaceAll: z.boolean().default(false)
});
export const projectFileRemoveSchema = z.strictObject({
  path: projectFilePathSchema,
  expectedVersion: z.number().int().nonnegative()
});
/** A resource-owner observation token, not an entity ID or an authorization grant. */
export const projectFileNodeRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const projectDirectoryCreateSchema = z.strictObject({ path: projectFilePathSchema });
export const projectFileMoveSchema = z.strictObject({
  path: projectFilePathSchema,
  destination: projectFilePathSchema,
  expectedRevision: projectFileNodeRevisionSchema
});
export const projectFileCopySchema = z.strictObject(projectFileMoveSchema.shape);
export const projectFileCopyToProjectSchema = z.strictObject({
  ...projectFileMoveSchema.shape,
  targetProjectId: projectIdSchema
});
export const projectFileNodeRemoveSchema = z.strictObject({
  path: projectFilePathSchema,
  expectedRevision: projectFileNodeRevisionSchema
});
export interface ProjectFileNodeObservation {
  path: string;
  kind: 'file' | 'directory';
  revision: string;
}
export interface ProjectFileMoveResult {
  source: string;
  destination: string;
  kind: 'file' | 'directory';
}
export interface ProjectFileCopyResult {
  source: string;
  destination: string;
  kind: 'file' | 'directory';
}
export interface ProjectFileEntry {
  name: string;
  kind: 'file' | 'directory';
  version: number | null;
  sizeBytes: number | null;
}
export type ProjectFileDirectory = {
  prefix: string;
  entries: ProjectFileEntry[];
  truncated: boolean;
  nextCursor?: string;
};
export interface ProjectFilePathIndex {
  paths: string[];
  truncated: boolean;
}
export interface ProjectFileView {
  path: string;
  version: number;
  digest: string;
  sizeBytes: number;
  updatedAt: string;
  lifecycle: 'alive' | 'deleted';
}
/** Lines a file mutation added and removed, as the file owner compared the two texts. */
export interface ProjectLineChanges {
  added: number;
  removed: number;
}
/** The file after a mutation, with the lines that mutation changed when it compared them. */
export type ProjectFileChange = ProjectFileView & { changes?: ProjectLineChanges };
export interface ProjectFileSearchHit {
  path: string;
  line: number;
  column: number;
  excerpt: string;
}
/** One-based line window in a UTF-8 project file. */
export interface ProjectFileLineRange {
  start: number;
  count: number;
}
export interface ProjectFileTextPage {
  file: ProjectFileView;
  formatClass: 'text';
  /** Actual lines returned by a line-based read. */
  lineRange?: { start: number; end: number };
  /** Present when the next page starts at a complete line. */
  nextLine?: number;
  offset: number;
  text: string;
  totalCharacters: number;
  nextOffset: number | null;
}
export interface ProjectFileBinaryMeta {
  file: ProjectFileView;
  formatClass: 'binary';
  contentLength: number;
  note: string;
}
/** A read is either a bounded text page or honest binary metadata — never a silent substitution. */
export type ProjectFileRead = ProjectFileTextPage | ProjectFileBinaryMeta;

// ---------------------------------------------------------------------------
// Workspace facts (Phase 3 execution environment)
// ---------------------------------------------------------------------------

/** Last command recorded in the project workspace, as shown to the owner and
 *  injected as bounded model context. */
export interface ProjectWorkspaceCommandFact {
  command: string;
  exitCode: number | null;
  at: string;
}
/** Owner-facing projection of project_workspace_state. */
export interface ProjectWorkspaceStateView {
  branch: string | null;
  dirtyFiles: number;
  lastCommand: ProjectWorkspaceCommandFact | null;
  updatedAt: string;
}
/** Snapshot produced by the keeco.project-workspace context contributor. */
export interface ProjectWorkspaceFactsSnapshot {
  format: 'keeco.project-workspace.v1';
  projectId: string;
  branch: string | null;
  dirtyFiles: number;
  lastCommand: ProjectWorkspaceCommandFact | null;
  updatedAt: string | null;
  /** AGENTS.md paths found in the project tree (bounded), each directory-scoped. */
  agentsFiles: string[];
}

export interface ProjectCatalogView {
  available: boolean;
  localFoldersAvailable?: boolean;
  unavailableReason?: 'identity_unavailable' | 'service_unavailable';
  projects: ProjectView[];
}

export interface ProjectRepositoryLink {
  provider: string;
  connectionId: string;
  externalId: string;
  owner: string;
  repo: string;
  branch: string | null;
}
