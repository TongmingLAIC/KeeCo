import type { ProjectNavigationPort } from '@keeco/contracts/project-routes';
import { isExpectationFailure } from './projects-store.js';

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
export interface ProjectApplicationPrincipal {
  readonly tenantId: string;
  readonly userId: string;
}
export interface ProjectApplicationGuard {
  /** Check the current permission when there is no resource task to guard. */
  assertPermission?(
    principal: ProjectApplicationPrincipal,
    permission: ProjectApplicationPermission
  ): Promise<void>;
  withPermissions<T>(
    principal: ProjectApplicationPrincipal,
    permissions: readonly ProjectApplicationPermission[],
    task: () => Promise<T>
  ): Promise<T>;
}

/** The host supplies the existing current application authority, never a second grant store. */
export const projectApplicationGuardOf = (permissions: {
  withApplicationPolicy<T>(
    userId: string,
    permission: ProjectApplicationPermission,
    task: () => Promise<T>
  ): Promise<T>;
}): ProjectApplicationGuard => {
  const assertPermission = (
    principal: ProjectApplicationPrincipal,
    permission: ProjectApplicationPermission
  ) => permissions.withApplicationPolicy(principal.userId, permission, async () => undefined);
  async function guard<T>(
    principal: ProjectApplicationPrincipal,
    required: readonly ProjectApplicationPermission[],
    task: () => Promise<T>
  ): Promise<T> {
    const guarded = required.reduceRight(
      (inner: () => Promise<T>, permission) => () =>
        permissions.withApplicationPolicy(principal.userId, permission, inner),
      task
    );
    try {
      return await guarded();
    } catch (error) {
      if (isExpectationFailure(error)) {
        // The original SQL fence can reject before a nested policy read sees
        // the new settings. Recheck outside this guard to preserve the current
        // authority's public denial, without ever replaying the resource task.
        for (const permission of required) await assertPermission(principal, permission);
      }
      throw error;
    }
  }
  return {
    assertPermission: (principal, permission) =>
      guard(principal, [permission], async () => undefined),
    async withPermissions(principal, required, task) {
      const result = await guard(principal, required, task);
      // Resource readers may await providers without a database commit. Recheck
      // after those awaits as well as retaining the authority's commit fences.
      for (const permission of required) await assertPermission(principal, permission);
      return result;
    }
  };
};

export function projectApplicationFailureOf(error: unknown) {
  if (!(error instanceof Error)) return null;
  const capability = (error as { applicationCapability?: unknown }).applicationCapability;
  // Cross-domain project routes also consume Sessions. Preserve the actual
  // denying authority instead of relabeling its public failure as Projects.
  if (typeof capability === 'string' && !capability.startsWith('projects.')) return null;
  const message = (error as { applicationPublicMessage?: unknown }).applicationPublicMessage;
  if (typeof message !== 'string' || !message) return null;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  const status = statusCode === 409 ? 409 : statusCode === 503 ? 503 : 403;
  return {
    status,
    code:
      status === 409
        ? 'project_application_changed'
        : status === 503
          ? 'project_application_unavailable'
          : 'project_application_denied',
    message
  } as const;
}

export type ProjectSessionAccess = <T>(
  permission: 'sessions.read' | 'sessions.manage',
  task: () => Promise<T>
) => Promise<T>;

export async function readProjectSessions<T>(access: ProjectSessionAccess, read: () => Promise<T>) {
  const result = await access('sessions.read', read);
  // Decoration can await other providers. Recheck before exposing session titles.
  await access('sessions.read', async () => undefined);
  return result;
}

export function projectNavigationWithSessions(
  port: ProjectNavigationPort,
  access: ProjectSessionAccess
): ProjectNavigationPort {
  return {
    ...port,
    assign: (id, input) => access('sessions.manage', () => port.assign(id, input)),
    sessions: (id) => readProjectSessions(access, () => port.sessions(id)),
    sessionPages: (queries) => readProjectSessions(access, () => port.sessionPages(queries))
  };
}
