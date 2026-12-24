import { z } from 'zod';
import type { HostRoute } from './host-route.js';
import {
  projectAssignmentSchema,
  projectCreateSchema,
  projectIdSchema,
  projectSessionBatchSchema,
  projectUpdateSchema
} from './projects.js';

type ProjectCreate = z.infer<typeof projectCreateSchema>;
type ProjectSessionQueries = z.infer<typeof projectSessionBatchSchema>['queries'];

/** The caller's projects, already bound to the caller. */
export interface ProjectNavigationPort {
  list(): Promise<unknown>;
  create(input: ProjectCreate): Promise<unknown>;
  get(projectId: string): Promise<unknown>;
  update(projectId: string, input: z.infer<typeof projectUpdateSchema>): Promise<unknown>;
  materials(projectId: string): Promise<unknown>;
  assign(sessionId: string, input: z.infer<typeof projectAssignmentSchema>): Promise<void>;
  sessions(projectId: string): Promise<unknown>;
  sessionPages(queries: ProjectSessionQueries): Promise<unknown>;
}

export interface ProjectNavigationRouteContext {
  /**
   * Runs the action under the host's policy for the permission. Input is parsed
   * inside the action, so a refused caller never learns whether it was valid.
   */
  admitted<T>(
    permission: 'projects.read' | 'projects.create' | 'projects.manage',
    action: (projects: ProjectNavigationPort) => Promise<T>
  ): Promise<T>;
}

/** The status every host answers for a project refusal. */
export function projectRefusalStatus(code: string): number {
  switch (code) {
    case 'project_environment_invalid':
      return 422;
    case 'project_denied':
    case 'project_archived':
      return 403;
    case 'project_unavailable':
      return 503;
    case 'project_file_invalid_path':
      return 400;
    case 'project_file_not_found':
      return 404;
    case 'project_file_too_large':
    case 'project_file_quota':
      return 413;
    default:
      return 409;
  }
}

const projectParams = z.object({ projectId: projectIdSchema });
type Route = HostRoute<ProjectNavigationRouteContext>;

export const listProjectsRoute = {
  method: 'GET',
  path: '/api/v1/projects',
  operation: 'project.list' as const,
  handler: (ctx) => ctx.admitted('projects.read', (projects) => projects.list())
} satisfies Route;

export const createProjectRoute = {
  method: 'POST',
  path: '/api/v1/projects',
  operation: 'project.create' as const,
  handler: (ctx, { body }) =>
    ctx.admitted('projects.create', async (projects) => ({
      project: await projects.create(projectCreateSchema.parse(body))
    }))
} satisfies Route;

export const projectSessionPagesRoute = {
  method: 'POST',
  path: '/api/v1/projects/session-pages',
  operation: 'project.sessionPages' as const,
  handler: (ctx, { body }) =>
    ctx.admitted('projects.read', async (projects) => ({
      pages: await projects.sessionPages(projectSessionBatchSchema.parse(body).queries)
    }))
} satisfies Route;

export const getProjectRoute = {
  method: 'GET',
  path: '/api/v1/projects/:projectId',
  operation: 'project.get' as const,
  handler: (ctx, { params }) =>
    ctx.admitted('projects.read', async (projects) => ({
      project: await projects.get(projectParams.parse(params).projectId)
    }))
} satisfies Route;

export const listProjectSessionsRoute = {
  method: 'GET',
  path: '/api/v1/projects/:projectId/sessions',
  operation: 'project.sessions' as const,
  handler: (ctx, { params }) =>
    ctx.admitted('projects.read', async (projects) => ({
      sessions: await projects.sessions(projectParams.parse(params).projectId)
    }))
} satisfies Route;

const updateProjectRoute = {
  method: 'POST',
  path: '/api/v1/projects/:projectId/update',
  operation: 'project.update' as const,
  handler: (ctx, { params, body }) =>
    ctx.admitted('projects.manage', async (projects) => ({
      project: await projects.update(
        projectParams.parse(params).projectId,
        projectUpdateSchema.parse(body)
      )
    }))
} satisfies Route;

const listProjectMaterialsRoute = {
  method: 'GET',
  path: '/api/v1/projects/:projectId/materials',
  operation: 'project.materials' as const,
  handler: (ctx, { params }) =>
    ctx.admitted('projects.read', async (projects) => ({
      materials: await projects.materials(projectParams.parse(params).projectId)
    }))
} satisfies Route;

const assignSessionProjectRoute = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/project',
  operation: 'project.assign' as const,
  handler: (ctx, { params, body }) =>
    ctx.admitted('projects.manage', async (projects) => {
      const { sessionId } = z.object({ sessionId: z.string().min(1).max(128) }).parse(params);
      await projects.assign(sessionId, projectAssignmentSchema.parse(body));
      return { updated: true };
    })
} satisfies Route;

export const projectNavigationRoutes = [
  updateProjectRoute,
  listProjectMaterialsRoute,
  assignSessionProjectRoute,
  listProjectsRoute,
  createProjectRoute,
  projectSessionPagesRoute,
  getProjectRoute,
  listProjectSessionsRoute
];

/** Project application settings intersect the original project/resource authority. */
export const PROJECT_APPLICATION_PERMISSIONS = [
  'projects.read',
  'projects.create',
  'projects.manage',
  'projects.files.read',
  'projects.files.write',
  'projects.execute',
  'projects.git'
] as const;
export type ProjectApplicationPermission = (typeof PROJECT_APPLICATION_PERMISSIONS)[number];
