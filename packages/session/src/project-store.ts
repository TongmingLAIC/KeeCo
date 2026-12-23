import type {
  projectCreateSchema,
  projectUpdateSchema,
  ProjectCatalogView,
  ProjectMaterialView,
  ProjectRepositoryLink,
  ProjectSessionEntry,
  ProjectSessionPage,
  ProjectSessionQuery,
  ProjectView
} from '@keeco/contracts';

export type ProjectActor = { tenantId: string; userId: string };

/** What a hard delete would remove; callers render this as the confirmation content. */
export interface ProjectDeletePreview {
  sessions: number;
  attachments: number;
  /** Present only when the trusted host created this workspace folder for the project. */
  workspaceFolder: string | null;
}

export interface ProjectRepository {
  list(actor: ProjectActor): Promise<ProjectCatalogView>;
  get(actor: ProjectActor, id: string): Promise<ProjectView>;
  /** Hold the project's active ownership through the consumer's resource commits. */
  withActiveProject<T>(actor: ProjectActor, id: string, work: () => Promise<T>): Promise<T>;
  create(
    actor: ProjectActor,
    input: ReturnType<typeof projectCreateSchema.parse>
  ): Promise<ProjectView>;
  update(
    actor: ProjectActor,
    id: string,
    input: ReturnType<typeof projectUpdateSchema.parse>
  ): Promise<ProjectView>;
  setRepository(
    actor: ProjectActor,
    id: string,
    expectedRevision: number,
    repository: ProjectRepositoryLink | null
  ): Promise<ProjectView>;
  sessionProjectSummaries(
    actor: ProjectActor,
    ids: readonly string[]
  ): Promise<Record<string, { id: string; name: string }>>;
  sessionProjects(actor: ProjectActor, ids: readonly string[]): Promise<Record<string, string>>;
  sessions(
    actor: ProjectActor,
    id: string
  ): Promise<Pick<ProjectSessionEntry, 'id' | 'title' | 'lifecycle' | 'revision' | 'updatedAt'>[]>;
  sessionPages(
    actor: ProjectActor,
    queries: readonly ProjectSessionQuery[]
  ): Promise<ProjectSessionPage[]>;
  assign(
    actor: ProjectActor,
    sessionId: string,
    projectId: string | null,
    expectedRevision: number
  ): Promise<void>;
  /** Optional: PostgreSQL deployments answer deletion through a separate composition. */
  deletePreview?(actor: ProjectActor, id: string): Promise<ProjectDeletePreview>;
  /**
   * Hard delete: the project record, every linked session with its messages and
   * attachment references, and the project-scoped file stores. Returns the
   * ladder-created workspace folder for the host to remove from disk after the
   * records are gone, with the identity that folder must still have; user-selected
   * folders are never returned.
   */
  remove?(
    actor: ProjectActor,
    id: string,
    input: { expectedRevision: number }
  ): Promise<{ workspaceFolder: { path: string; device: string; inode: string } | null }>;
}

/** Document facts resolved through the caller's document authority; never client input. */
export interface ProjectMaterialDocument {
  version: number;
  digest: string;
  format: string;
  sourceName: string;
}

export interface ProjectMaterialStore {
  list(actor: ProjectActor, projectId: string): Promise<ProjectMaterialView[]>;
  add(
    actor: ProjectActor,
    projectId: string,
    input: { documentId: string; commandKey: string },
    resolveDocument: (documentId: string) => Promise<ProjectMaterialDocument | null>
  ): Promise<ProjectMaterialView>;
  remove(actor: ProjectActor, projectId: string, materialId: string): Promise<void>;
}
