import { mobileNavigationPayloads } from '@keeco/contracts/mobile-native-bridge';
import { RouteError } from '@keeco/contracts/host-route';
import {
  projectNavigationRoutes,
  projectRefusalStatus,
  type ProjectNavigationRouteContext
} from '@keeco/contracts/project-routes';
import { fileReadGrant, type SqliteFileCatalog } from '@keeco/files';
import type { CapabilityPermissions } from '@keeco/execution-plane/harness-portable';
import {
  DEFAULT_SESSION_TITLE,
  ProjectError,
  SqlSessionSearch,
  projectApplicationFailureOf,
  projectApplicationGuardOf,
  projectNavigationWithSessions,
  type ProjectSessionAccess
} from '@keeco/session/portable';
import {
  personalWorkspaceSearchSources,
  workspaceSearchRoute,
  type WorkspaceSearchContext,
  type WorkspaceSearchGrant
} from '@keeco/contracts/workspace-search';
import { z } from 'zod';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { buildTrustedFilesEntries } from './trusted-files-entries.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';
import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import { mobileFeature, type openTrustedPluginRegistry } from './trusted-plugin-registry.js';
import { sameTrustedOwner, trustedRouteEntry } from './trusted-route-entry.js';

/** Reuses the desktop SQLite owners, with a live principal on every request. */
export function buildTrustedNavigationEntries(
  stores: () => TrustedSessionStores,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>,
  plugins: Pick<Awaited<ReturnType<typeof openTrustedPluginRegistry>>, 'retain'> | undefined,
  searchFiles: SqliteFileCatalog['search'] | undefined,
  listMaterials?: ReturnType<typeof buildTrustedFilesEntries>['listProjectMaterials'],
  permissions?: Pick<CapabilityPermissions, 'withApplicationPolicy'>
): Map<string, TrustedEntryHandler> {
  const entries = new Map<string, TrustedEntryHandler>();
  const projectProvider = mobileFeature('projectStorage');
  const sessionProvider = mobileFeature('sessionStorage');
  const documentProvider = mobileFeature('documentReader');
  const authorized = async <T>(userId: string, permission: string, task: () => Promise<T>) => {
    if (!plugins && !permissions) return task();
    try {
      if (!permissions) throw new Error('application_policy_unavailable');
      return await permissions.withApplicationPolicy(userId, permission, task);
    } catch (error) {
      const session = permission.startsWith('sessions.');
      if (error instanceof Error && error.message === 'application_policy_unavailable')
        throw session
          ? new RouteError(503, 'session_application_unavailable', '会话权限服务不可用。')
          : new RouteError(503, 'project_application_unavailable', '项目权限服务不可用。');
      if (
        session &&
        error instanceof Error &&
        'applicationPublicMessage' in error &&
        typeof error.applicationPublicMessage === 'string'
      )
        throw new RouteError(403, 'session_application_denied', error.applicationPublicMessage);
      throw error;
    }
  };
  const projectPolicy = projectApplicationGuardOf({ withApplicationPolicy: authorized });
  for (const route of projectProvider ? projectNavigationRoutes : [])
    entries.set(
      route.operation,
      trustedRouteEntry<ProjectNavigationRouteContext>(route, {
        payload: {
          safeParse(raw) {
            const parsed = mobileNavigationPayloads[route.operation].safeParse(raw ?? null);
            return parsed.success ? { success: true, data: parsed.data ?? {} } : parsed;
          }
        },
        invalid: { ok: false, status: 400, code: 'project_invalid', message: '请检查请求内容。' },
        failure(error) {
          const application = projectApplicationFailureOf(error);
          if (application) return { ok: false, ...application };
          if (error instanceof z.ZodError)
            return { ok: false, status: 400, code: 'project_invalid', message: '请检查请求内容。' };
          if (!(error instanceof ProjectError)) throw error;
          return {
            ok: false,
            status: projectRefusalStatus(error.code),
            code: error.code,
            message: error.message
          };
        },
        async context() {
          const current = await resolveOwner();
          if (!current?.scope || current.scope.status !== 'active')
            throw new RouteError(401, 'authentication_required', '请先登录。');
          const { tenantId, userId } = current.scope;
          const owner = { tenantId, userId };
          const { projects } = stores();
          let sessions: WorkspaceSearchGrant | undefined;
          const sessionAccess: ProjectSessionAccess = async (permission, task) => {
            const allowed = () => authorized(userId, permission, task);
            if (!sessionProvider)
              throw new RouteError(503, 'session_application_unavailable', '会话服务暂不可用。');
            if (!plugins) return allowed();
            sessions ??= await plugins.retain(sessionProvider.domain).catch(() => {
              throw new RouteError(503, 'session_application_unavailable', '会话服务暂不可用。');
            });
            return sessions.run(allowed);
          };
          return {
            async admitted(permission, action) {
              if (!plugins && permission === 'projects.manage')
                throw new RouteError(503, 'project_unavailable', '项目服务暂不可用。');
              const result = await projectPolicy.withPermissions(owner, [permission], () =>
                action(
                  projectNavigationWithSessions(
                    {
                      list: async () => ({
                        ...(await projects.list(owner)),
                        localFoldersAvailable: false
                      }),
                      create: (input) => projects.create(owner, input),
                      update: (id, input) => projects.update(owner, id, input),
                      async materials(id) {
                        if (!listMaterials || !plugins || !documentProvider)
                          throw new RouteError(503, 'project_unavailable', '项目资料暂不可用。');
                        const use = await plugins.retain(documentProvider.domain);
                        return use.run(() => listMaterials(owner, id));
                      },
                      assign: (sessionId, input) =>
                        projects.assign(owner, sessionId, input.projectId, input.expectedRevision),
                      get: (id) => projects.get(owner, id),
                      sessions: (id) => projects.sessions(owner, id),
                      sessionPages: (queries) => projects.sessionPages(owner, queries)
                    },
                    sessionAccess
                  )
                )
              );
              const latest = await resolveOwner();
              if (latest?.scope.status !== 'active' || !sameTrustedOwner(current, latest))
                throw new RouteError(403, 'project_denied', '项目访问权限已变更。');
              return result;
            }
          };
        }
      })
    );
  entries.set(workspaceSearchRoute.operation, async (raw) => {
    const parsed = mobileNavigationPayloads['session.search'].safeParse(raw ?? null);
    if (!parsed.success)
      throw new TrustedEntryFailure('trusted_payload_invalid', 'invalid navigation request');
    const owner = await resolveOwner();
    if (owner?.scope.status !== 'active')
      return { ok: false, status: 401, code: 'unauthenticated', message: '请重新打开 KeeCo。' };
    if (!sessionProvider && !plugins) throw new Error('search_source_unavailable');
    const { tenantId, userId } = owner.scope;
    const actor = { tenantId, userId };
    let projectNames = false;
    let documentContent = false;
    const context: WorkspaceSearchContext = {
      sources: personalWorkspaceSearchSources({
        sessions: async (query, take) => {
          const reader = new SqlSessionSearch(stores().projects, 'personal', projectNames);
          const hits = await reader.sessions(actor, query, take);
          if (query || parsed.data.category === 'all') return hits;
          const { offset, limit } = parsed.data;
          const previews = await reader.recentPreviews(
            actor,
            hits.slice(offset, offset + limit).map((hit) => hit.id)
          );
          return hits.map((hit) => {
            const message = previews.get(hit.id);
            if (!message) return hit;
            const title =
              message.inputPreview &&
              (!hit.title.trim() || hit.title.trim() === DEFAULT_SESSION_TITLE)
                ? message.inputPreview
                : hit.title;
            return { ...hit, title, excerpt: message.preview === title ? '' : message.preview };
          });
        },
        projects:
          plugins && projectProvider
            ? (query, take) => stores().projects.search(actor, query, take)
            : undefined,
        files:
          plugins && searchFiles
            ? (query, take) =>
                searchFiles(actor, {
                  query,
                  take,
                  ...(!documentContent && { titlesOnly: true as const })
                })
            : undefined
      })
    };
    if (plugins) {
      let projects: Promise<WorkspaceSearchGrant> | undefined;
      const retain = async (
        domain: 'projects' | 'sessions' | 'documents'
      ): Promise<WorkspaceSearchGrant> => {
        const provider = {
          projects: projectProvider,
          sessions: sessionProvider,
          documents: documentProvider
        }[domain];
        if (!provider) throw new Error('search_source_unavailable');
        const use = await plugins.retain(provider.domain);
        const check = () => authorized(userId, domain + '.read', async () => undefined);
        await check();
        return {
          run: (read) => use.run(() => authorized(userId, domain + '.read', read)),
          async check() {
            await use.check();
            await check();
          }
        };
      };
      const projectAccess = () => (projects ??= retain('projects'));
      context.authorize = async (category) => {
        if (category === 'files') {
          // The catalog owns names. Only a document grant may admit a body match.
          const { check } = fileReadGrant('files.list', (permission, task) =>
            authorized(userId, permission, task)
          );
          await check();
          const documents = parsed.data.query
            ? await retain('documents').catch(() => undefined)
            : undefined;
          documentContent = Boolean(documents);
          return {
            run: (read) => (documents ? documents.run(read) : read()),
            async check() {
              await documents?.check();
              await check();
            }
          };
        }
        if (category === 'projects') return projectAccess();
        if (category !== 'sessions') throw new Error('search_source_unavailable');
        const sessions = await retain('sessions');
        // A project name can itself match, so withholding it only at display time would leak it.
        const names = await projectAccess().catch(() => undefined);
        if (!names) return sessions;
        projectNames = true;
        return {
          run: (read) => sessions.run(() => names.run(read)),
          async check() {
            await sessions.check();
            await names.check();
          }
        };
      };
    }
    const result = await workspaceSearchRoute.handler(context, {
      body: { ...parsed.data, language: 'zh', category: parsed.data.category ?? 'sessions' },
      query: {},
      params: {}
    });
    const latest = await resolveOwner();
    if (latest?.scope.status !== 'active' || !sameTrustedOwner(owner, latest))
      return { ok: false, status: 403, code: 'search_access_revoked', message: '搜索权限已变更。' };
    return result;
  });
  return entries;
}
