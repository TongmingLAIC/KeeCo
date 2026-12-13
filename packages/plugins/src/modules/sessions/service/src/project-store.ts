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
