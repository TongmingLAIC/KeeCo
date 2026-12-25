import {
  projectEnvironmentQuerySchema,
  projectEnvironmentStartSchema,
  projectRecoveryResolveSchema,
  projectExecutionQuerySchema,
  projectGitConflictResolveSchema,
  projectGitOperationActionSchema,
  projectGitBranchChangeSchema,
  projectGitCommitSchema,
  projectGitIndexUpdateSchema,
  type ProjectFileChange,
  type ProjectFileView
} from '@keeco/contracts';
import { RouteError } from '@keeco/contracts/host-route';
import {
  projectNavigationRoutes,
  projectRefusalStatus,
  type ProjectNavigationPort,
  type ProjectNavigationRouteContext
} from '@keeco/contracts/project-routes';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { mountHostRoutes } from './host-routes.js';
import { CapabilityProjects } from './capability-projects.js';
import { groupLocalProjectNavigation, projectNavigationPage } from './project-navigation.js';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from '@keeco/session/portable';
import { projectApplicationFailureOf } from './project-application-policy.js';
import {
  projectNavigationWithSessions,
  readProjectSessions,
  type ProjectSessionAccess
} from '@keeco/session';
import type { LocalProjectFolders } from '@keeco/plugins/composition/libraries/workspace/folders';
import type {
  LocalCodeExecution,
  LocalProjectChanges,
  LocalProjectEnvironments
} from '@keeco/plugins/composition/libraries/workspace/execution';
import {
  sessionApplicationFailureOf,
  type SessionApplicationGuard
} from './session-application-policy.js';
import { z } from 'zod';
import type { Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { lstat, rm } from 'node:fs/promises';
import {
  DOCUMENT_APPLICATION_OPERATIONS,
  OfficeServiceError,
  officeHttpEnvelope
} from '@keeco/office';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  type OfficeInvocationPort
} from '@keeco/plugins/composition/libraries/documents/authorization';
import { OFFICE_HTTP_ERROR_STATUS } from './office-invoker.js';
import {
  projectCreateSchema,
  repositoryCloneDirectorySchema,
  projectDirectoryCreateSchema,
  projectFileMoveSchema,
  projectFileCopySchema,
  projectFileCopyToProjectSchema,
  projectFileNodeRemoveSchema,
  projectFileEditSchema,
  projectFilePathSchema,
  projectFileRemoveSchema,
  projectFileWriteSchema,
  projectIdSchema,
  projectMaterialAddSchema,
  projectFolderUpdateSchema
} from '@keeco/contracts';
import {
  type ProjectFileStore,
  type ProjectMaterialStore,
  ProjectError,
  listProjectFilePaths,
  type ProjectRepository,
  type ProjectActor,
  type ProjectMaterialDocument
} from '@keeco/session';
import {
  ProjectSandboxError,
  ProjectWorkspaceManager,
  validStagePaths
} from '@keeco/execution-plane';

/** Document authority for pinning material versions; reads go through its owner checks. */
export type ProjectDocumentSource = (
  actor: { tenantId: string; userId: string },
  documentId: string,
  request: FastifyRequest
) => Promise<ProjectMaterialDocument | null>;

export type WorkspaceVersionControl = Pick<LocalProjectFolders, 'status' | 'diff' | 'log'> & {
  operationReview: ProjectWorkspaceManager['gitOperationReview'];
  operate: ProjectWorkspaceManager['gitOperate'];
  conflict: ProjectWorkspaceManager['gitConflict'];
  resolveConflict: ProjectWorkspaceManager['gitResolveConflict'];
  indexReview: ProjectWorkspaceManager['gitIndexReview'];
  updateIndex: ProjectWorkspaceManager['gitIndexUpdate'];
  branches: ProjectWorkspaceManager['gitBranches'];
  changeBranch: ProjectWorkspaceManager['gitBranchChange'];
  commitReview: ProjectWorkspaceManager['gitCommitPreview'];
  commit: ProjectWorkspaceManager['gitCommitStaged'];
};

export function registerProjectRoutes(
  app: FastifyInstance,
  storage: {
    projects: ProjectRepository;
    office?: () => OfficeInvocationPort | undefined;
    sessionApplication?: SessionApplicationGuard;
    projectApplication?: ProjectApplicationGuard;
    localFolders?: LocalProjectFolders;
    workspaceFilesAvailable?: () => boolean;
    capabilityAssets?: import('./capability-source.js').CapabilityAssets;
    checkCapabilitySession?: (
      actor: ProjectActor,
      ownerId: string,
      sessionId: string
    ) => Promise<{ nextInputSeq: number } | null>;
    workspaceExecution?: Pick<LocalCodeExecution, 'review'>;
    workspaceEnvironments?: LocalProjectEnvironments;
    workspaceChanges?: Pick<LocalProjectChanges, 'observe'>;
    workspaceGit?: WorkspaceVersionControl | undefined;
    folderGitReads?: Pick<LocalProjectFolders, 'status' | 'diff' | 'log'>;
    automationSessions?: import('@keeco/automation').AutomationSessionLookup;
    nativeSources?: Pick<
      import('@keeco/plugins/composition/libraries/external-protocol').NativeAgentCatalogLinks,
      'sources'
    >;
    materials?: ProjectMaterialStore;
    files?: ProjectFileStore;
    workspaceState?: (
      actor: ProjectActor,
      projectId: string
    ) => Promise<import('@keeco/contracts').ProjectWorkspaceStateView | null>;
  },
  workspace?: ProjectWorkspaceManager,
  documents?: ProjectDocumentSource,
  applications?: {
    withOfficeAccess?: <T>(
      request: FastifyRequest,
      actor: ProjectActor,
      domain: 'files' | 'documents',
      permissions: readonly string[],
      work: () => Promise<T>,
      writes: boolean
    ) => Promise<T>;
    withProjectAccess?: <T>(
      request: FastifyRequest,
      actor: ProjectActor,
      required: readonly ProjectApplicationPermission[],
      read: () => Promise<T>,
      commitsWrite: boolean
    ) => Promise<T>;
    sessionApplicationForRequest?: (request: FastifyRequest) => SessionApplicationGuard;
    projectApplication?: ProjectApplicationGuard;
    sessionApplication?: SessionApplicationGuard;
  }
): ProjectRepository {
  const { projects, localFolders, nativeSources, materials, files, workspaceState } = storage;
  const projectApplication = storage.projectApplication ?? applications?.projectApplication;
  const sessionPolicy = (request: FastifyRequest) =>
    applications?.sessionApplicationForRequest?.(request) ??
    storage.sessionApplication ??
    applications?.sessionApplication;
  const sessionAccess =
    (request: FastifyRequest, actor: ProjectActor): ProjectSessionAccess =>
    (permission, task) => {
      const policy = sessionPolicy(request);
      return policy ? policy.withPermissions(actor, [permission], task) : task();
    };
  const readSessions = <T>(
    request: FastifyRequest,
    actor: ProjectActor,
    read: () => Promise<T>
  ): Promise<T> => readProjectSessions(sessionAccess(request, actor), read);
  const withSource = async (
    actor: ProjectActor,
    project: import('@keeco/contracts').ProjectView
  ) => {
    const sources = await nativeSources?.sources(actor, 'project', [project.id]);
    return { ...project, ...(sources?.[project.id] ? { externalAgent: sources[project.id] } : {}) };
  };
  const requireMaterials = () => {
    if (!materials) throw new ProjectError('project_unavailable', '本地项目资料服务尚未启用。');
    return materials;
  };
  const requireFiles = () => {
    if (!files) throw new ProjectError('project_unavailable', '本地项目文件服务尚未启用。');
    return files;
  };
  // The lines a mutation reports belong to the conversation receipt; the file API returns the view.
  const fileView = ({ changes: _changes, ...file }: ProjectFileChange): ProjectFileView => file;
  const actorOf = (request: FastifyRequest): ProjectActor | null => {
    const local = request.localActor;
    const user =
      request.sessionPrincipal?.user ??
      (local ? { id: local.userId, tenantId: local.tenantId } : undefined);
    return user ? { tenantId: user.tenantId, userId: user.id } : null;
  };
  const admitted = async <T>(
    request: FastifyRequest,
    actor: ProjectActor,
    required: readonly ProjectApplicationPermission[],
    execute: () => Promise<T>
  ): Promise<T> => {
    const checked = required.filter(
      (p) => p === 'projects.read' || p === 'projects.files.read' || p === 'projects.files.write'
    );
    const authorized = () =>
      projectApplication && required.length
        ? projectApplication.withPermissions(actor, required, execute)
        : execute();
    return applications?.withProjectAccess && checked.length
      ? applications.withProjectAccess(
          request,
          actor,
          checked,
          authorized,
          required.some((p) => p !== 'projects.read' && p !== 'projects.files.read')
        )
      : authorized();
  };
  const refusalOf = (error: unknown): RouteError => {
    if (error instanceof OfficeServiceError)
      return new RouteError(OFFICE_HTTP_ERROR_STATUS[error.code], error.code, error.message);
    const application = projectApplicationFailureOf(error) ?? sessionApplicationFailureOf(error);
    if (application)
      return new RouteError(application.status, application.code, application.message);
    if (error instanceof ProjectSandboxError)
      return new RouteError(503, 'project_sandbox_unavailable', error.message);
    if (error instanceof z.ZodError)
      return new RouteError(400, 'project_invalid', '请检查请求内容。');
    if (!(error instanceof ProjectError)) throw error;
    return new RouteError(projectRefusalStatus(error.code), error.code, error.message);
  };
  const use =
    (
      required: readonly ProjectApplicationPermission[],
      operation: (
        actor: ProjectActor,
        request: FastifyRequest,
        reply: FastifyReply
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      const actor = actorOf(request);
      if (!actor)
        return reply
          .code(401)
          .send({ error: { code: 'authentication_required', message: '请先登录。' } });
      try {
        return await admitted(request, actor, required, () => operation(actor, request, reply));
      } catch (error) {
        const refusal = refusalOf(error);
        return reply
          .code(refusal.status)
          .send({ error: { code: refusal.code, message: refusal.message } });
      }
    };
  const idOf = (request: FastifyRequest) =>
    projectIdSchema.parse((request.params as { projectId: string }).projectId);
  // The project route alone can supply a project-scoped template catalog to Office.
  const operations = [
    'listtemplates',
    'previewtemplate',
    'savetemplate',
    'confirmtemplate',
    'revoketemplate',
    'create'
  ] as const;
  app.post('/api/v1/projects/:projectId/templates/:operation', async (request, reply) => {
    const operation = operations.find(
      (name) => name === (request.params as { operation: string }).operation
    );
    if (!operation) return reply.code(404).send({ error: { code: 'not_found' } });
    const writes = operation !== 'listtemplates' && operation !== 'previewtemplate';
    return use(
      writes ? ['projects.read', 'projects.files.write'] : ['projects.read'],
      async (actor) => {
        const id = idOf(request);
        const assertAccess = async () => {
          const project = await projects.get(actor, id);
          if (writes && project.lifecycle !== 'active')
            throw new ProjectError('project_archived', '归档项目的模板库仅供查看。');
        };
        await assertAccess();
        const { input } = z
          .object({ input: z.record(z.string(), z.unknown()) })
          .parse(request.body);
        if (operation === 'create' && !input['template'])
          throw new OfficeServiceError('invalid_request', '请选择项目中的模板。');
        const office = storage.office?.();
        if (!office) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
        const principal = (request as { keecoPrincipal?: Principal }).keecoPrincipal;
        const callId = newEntityId();
        const key = request.headers['idempotency-key'];
        const invoke = async () =>
          officeHttpEnvelope(
            await office.invokeWithContext(
              {
                actor,
                installationId: OFFICE_DEPLOYMENT_INSTALLATION,
                callId,
                turnId: callId,
                source: 'human',
                projectTemplates: { id, assertAccess },
                ...(principal && principal.kind !== 'agent-run'
                  ? { application: { kind: 'human', principal } as const }
                  : {})
              },
              operation,
              JSON.stringify(input),
              typeof key === 'string' ? key : ''
            )
          );
        const policy = applications?.withOfficeAccess;
        const authorized = () =>
          writes ? projects.withActiveProject(actor, id, invoke) : invoke();
        if (!policy) return authorized();
        const execute = () =>
          policy(
            request,
            actor,
            'documents',
            [...new Set(['documents.read', DOCUMENT_APPLICATION_OPERATIONS[operation]])],
            authorized,
            writes
          );
        return typeof input['attachmentId'] === 'string'
          ? policy(request, actor, 'files', ['files.read'], execute, writes)
          : execute();
      }
    )(request, reply);
  });
  const environments = async (actor: ProjectActor, id: string) => {
    await projects.get(actor, id);
    const environment = storage.workspaceEnvironments;
    if (!environment || !localFolders || !(await localFolders.has(actor, id)))
      throw new ProjectError('project_environment_invalid', '当前项目运行端暂不支持依赖准备。');
    return environment;
  };
  app.get(
    '/api/v1/projects/:projectId/workspace/environment',
    use(['projects.files.read'], async (actor, request) =>
      (await environments(actor, idOf(request))).review(
        actor,
        idOf(request),
        projectEnvironmentQuerySchema.parse(request.query)
      )
    )
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/environment/cache',
    use(['projects.files.read'], async (actor, request) =>
      (await environments(actor, idOf(request))).cache(actor, idOf(request))
    )
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/environment/prepare',
    use(['projects.execute'], async (actor, request, reply) => {
      const record = await (
        await environments(actor, idOf(request))
      ).start(actor, idOf(request), projectEnvironmentStartSchema.parse(request.body));
      reply.code(record.status === 'preparing' ? 202 : 200);
      return record;
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/environment/clear',
    use(['projects.manage'], async (actor, request) => {
      z.strictObject({}).parse(request.body);
      return (await environments(actor, idOf(request))).clear(actor, idOf(request));
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/environment/cancel',
    use([], async (actor, request) => {
      const { id } = z.strictObject({ id: projectIdSchema }).parse(request.body);
      return (await environments(actor, idOf(request))).cancel(actor, idOf(request), id);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/executions',
    use(['projects.files.read'], async (actor, request, reply) => {
      const projectId = idOf(request);
      const query = projectExecutionQuerySchema.parse(request.query);
      if (storage.workspaceExecution && localFolders && (await localFolders.has(actor, projectId)))
        return storage.workspaceExecution.review(actor, projectId, query);
      if (workspace) return workspace.executionReview(actor, projectId, undefined, query);
      await projects.get(actor, projectId);
      return reply.code(503).send({
        error: { code: 'project_workspace_unavailable', message: '项目执行环境尚未配置。' }
      });
    })
  );
  app.get(
    '/api/v1/session-folders',
    use([], async (_actor, request) => ({
      available: Boolean(request.localActor && localFolders && storage.workspaceFilesAvailable?.())
    }))
  );
  if (localFolders) {
    const requireLocalOrigin = (request: FastifyRequest) => {
      if (!request.localActor || request.headers.origin !== `${request.protocol}://${request.host}`)
        throw new ProjectError('project_denied', '请从本机应用选择项目文件夹。');
    };
    if (storage.workspaceFilesAvailable) {
      const accessFor = (action: Parameters<CapabilityProjects['handle']>[2]) =>
        action === 'init' || action === 'save'
          ? 'projects.files.write'
          : action === 'check'
            ? 'projects.files.read'
            : 'projects.execute';
      const capabilities = new CapabilityProjects(
        projects,
        localFolders,
        {
          async open(actor, projectId, action) {
            const validate = async () => {
              if (!projectApplication || !storage.workspaceFilesAvailable?.())
                throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
              await projectApplication.withPermissions(
                actor,
                ['projects.read', 'projects.files.read'],
                async () => undefined
              );
            };
            await validate();
            const folder = await localFolders.access(actor, projectId, accessFor(action));
            return {
              ...folder,
              async validate() {
                await validate();
                await folder.validate();
              }
            };
          },
          async checkSession(actor, ownerId, sessionId) {
            if (!storage.sessionApplication || !storage.checkCapabilitySession) return null;
            const check = storage.checkCapabilitySession;
            return storage.sessionApplication.withPermissions(
              actor,
              ['sessions.read', 'sessions.manage'],
              () => check(actor, ownerId, sessionId)
            );
          }
        },
        storage.capabilityAssets
      );
      app.addHook('onClose', async () => capabilities.close());
      const capability = (action: Parameters<CapabilityProjects['handle']>[2]) => {
        const required: ProjectApplicationPermission[] = ['projects.read', 'projects.files.read'];
        const permission = accessFor(action);
        if (permission !== 'projects.files.read') required.push(permission);
        return use(required, async (actor, request, reply) => {
          requireLocalOrigin(request);
          const local = request.localActor;
          if (
            !local ||
            actor.tenantId !== local.tenantId ||
            actor.userId !== local.userId ||
            (await localFolders.ownerId(actor, idOf(request))) !== local.ownerId
          )
            throw new ProjectError('project_denied', '请从本机应用打开自己的项目。');
          const controller = new AbortController();
          const abort = () => controller.abort();
          reply.raw.once('close', abort);
          try {
            return await sessionAccess(request, actor)(
              action === 'trial' ? 'sessions.manage' : 'sessions.read',
              () =>
                capabilities.handle(actor, idOf(request), action, request.body, controller.signal)
            );
          } finally {
            reply.raw.off('close', abort);
          }
        });
      };
      app.post('/api/v1/projects/:projectId/capability/init', capability('init'));
      app.post('/api/v1/projects/:projectId/capability/check', capability('check'));
      app.post('/api/v1/projects/:projectId/capability/run', capability('run'));
      app.post('/api/v1/projects/:projectId/capability/test', capability('test'));
      app.post('/api/v1/projects/:projectId/capability/save', capability('save'));
      app.post('/api/v1/projects/:projectId/capability/trial', capability('trial'));
      app.post(
        '/api/v1/session-folders/choose',
        use([], async (actor, request) => {
          requireLocalOrigin(request);
          if (!storage.workspaceFilesAvailable?.())
            throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
          z.strictObject({}).parse(request.body);
          return readSessions(request, actor, async () => ({
            selection: await localFolders.choose(actor, 'session')
          }));
        })
      );
      app.get(
        '/api/v1/sessions/:sessionId/coding-folder',
        use([], async (actor, request) => {
          if (!request.localActor) throw new ProjectError('project_denied', '需要当前设备的身份。');
          const { sessionId } = z.object({ sessionId: z.uuidv7() }).parse(request.params);
          return readSessions(request, actor, async () => ({
            folder: await localFolders.sessionFolder(actor, sessionId)
          }));
        })
      );
      app.post(
        '/api/v1/sessions/:sessionId/coding-folder',
        use([], async (actor, request) => {
          requireLocalOrigin(request);
          if (!storage.workspaceFilesAvailable?.())
            throw new ProjectError('project_unavailable', '工作区文件服务已停用。');
          const { sessionId } = z.object({ sessionId: z.uuidv7() }).parse(request.params);
          const { selectionToken } = z
            .strictObject({ selectionToken: z.string().min(32).max(100) })
            .parse(request.body);
          const bind = async () => ({
            folder: await localFolders.bindSession(actor, sessionId, selectionToken)
          });
          const policy = sessionPolicy(request);
          return policy ? policy.withPermissions(actor, ['sessions.manage'], bind) : bind();
        })
      );
      const grantedFolderParams = z.object({ sessionId: z.uuidv7(), folderId: z.uuidv7() });
      app.get(
        '/api/v1/sessions/:sessionId/granted-folders',
        use([], async (actor, request) => {
          if (!request.localActor) throw new ProjectError('project_denied', '需要当前设备的身份。');
          const { sessionId } = z.object({ sessionId: z.uuidv7() }).parse(request.params);
          return readSessions(request, actor, async () => ({
            folders: await localFolders.grantedFolders(actor, sessionId)
          }));
        })
      );
      app.post(
        '/api/v1/sessions/:sessionId/granted-folders',
        use([], async (actor, request) => {
          requireLocalOrigin(request);
          const { sessionId } = z.object({ sessionId: z.uuidv7() }).parse(request.params);
          const { selectionToken, access } = z
            .strictObject({
              selectionToken: z.string().min(32).max(100),
              access: z.enum(['read', 'write'])
            })
            .parse(request.body);
          const grant = async () => ({
            folders: await localFolders.grantFolder(actor, sessionId, selectionToken, access)
          });
          const policy = sessionPolicy(request);
          return policy ? policy.withPermissions(actor, ['sessions.manage'], grant) : grant();
        })
      );
      app.post(
        '/api/v1/sessions/:sessionId/granted-folders/:folderId/delete',
        use([], async (actor, request) => {
          requireLocalOrigin(request);
          const { sessionId, folderId } = grantedFolderParams.parse(request.params);
          const revoke = async () => ({
            folders: await localFolders.revokeFolder(actor, sessionId, folderId)
          });
          const policy = sessionPolicy(request);
          return policy ? policy.withPermissions(actor, ['sessions.manage'], revoke) : revoke();
        })
      );
    }
    const selectionTokenSchema = z.string().min(32).max(100);
    const folderAccess = z.enum(['read', 'write']);
    const selectedFolder = z.strictObject({
      selectionToken: selectionTokenSchema,
      access: folderAccess
    });
    const savedFolder = z.strictObject({ id: z.uuidv7(), access: folderAccess });
    app.post(
      '/api/v1/projects/local-folder/choose',
      use(['projects.manage'], async (actor, request) => {
        requireLocalOrigin(request);
        const { purpose } = z
          .strictObject({ purpose: z.literal('auxiliary').optional() })
          .parse(request.body);
        return { selection: await localFolders.choose(actor, purpose) };
      })
    );
    app.post(
      '/api/v1/projects/:projectId/local-folder',
      use(['projects.manage'], async (actor, request) => {
        requireLocalOrigin(request);
        const input = projectFolderUpdateSchema.parse(request.body);
        return {
          project: await withSource(
            actor,
            await localFolders.update(
              actor,
              idOf(request),
              input.expectedRevision,
              input.selectionToken
            )
          )
        };
      })
    );
    app.post(
      '/api/v1/projects/local-folder/create',
      use(['projects.create'], async (actor, request) => {
        requireLocalOrigin(request);
        const { selectionToken, auxiliaryFolders, ...input } = projectCreateSchema
          .extend({
            selectionToken: selectionTokenSchema,
            auxiliaryFolders: z.array(selectedFolder).optional()
          })
          .parse(request.body);
        return {
          project: await localFolders.create(actor, input, selectionToken, auxiliaryFolders)
        };
      })
    );
    // Default workspace (feat/project-default-workspace): the client supplies a
    // folder NAME only; the trusted host ladder owns the root. requireLocalOrigin
    // keeps model/remote callers out of filesystem creation.
    app.post(
      '/api/v1/projects/workspace/resolve',
      use(['projects.create'], async (actor, request) => {
        requireLocalOrigin(request);
        const { name } = z
          .strictObject({ name: z.string().max(120).default('') })
          .parse(request.body);
        return { workspace: await localFolders.resolveDefaultWorkspace(actor, name) };
      })
    );
    app.post(
      '/api/v1/projects/workspace/create',
      use(['projects.create'], async (actor, request) => {
        requireLocalOrigin(request);
        const { folderName, ...input } = projectCreateSchema
          .extend({
            folderName: repositoryCloneDirectorySchema
          })
          .parse(request.body);
        return {
          project: await withSource(
            actor,
            await localFolders.createWithDefaultWorkspace(actor, input, folderName)
          )
        };
      })
    );
    app.post(
      '/api/v1/projects/:projectId/workspace/create',
      use(['projects.manage'], async (actor, request) => {
        requireLocalOrigin(request);
        const { expectedRevision } = z
          .strictObject({ expectedRevision: z.number().int().positive() })
          .parse(request.body);
        return {
          project: await withSource(
            actor,
            await localFolders.createWorkspaceForProject(actor, idOf(request), expectedRevision)
          )
        };
      })
    );
    app.post(
      '/api/v1/projects/:projectId/auxiliary-folders',
      use(['projects.manage'], async (actor, request) => {
        requireLocalOrigin(request);
        const { expectedRevision, auxiliaryFolders } = z
          .strictObject({
            expectedRevision: z.number().int().positive(),
            auxiliaryFolders: z.array(z.union([selectedFolder, savedFolder]))
          })
          .parse(request.body);
        const project = await localFolders.updateAuxiliaryFolders(
          actor,
          idOf(request),
          expectedRevision,
          auxiliaryFolders
        );
        return { project: await withSource(actor, project) };
      })
    );
  }
  const decorated = async <S extends { id: string }>(actor: ProjectActor, sessions: S[]) => {
    const ids = sessions.map((s) => s.id);
    const sources = await nativeSources?.sources(actor, 'session', ids);
    const automation = await storage.automationSessions?.(actor, ids);
    return sessions.map((session) => ({
      ...session,
      ...automation?.[session.id],
      ...(sources?.[session.id] ? { externalAgent: sources[session.id] } : {})
    }));
  };
  mountHostRoutes(app, projectNavigationRoutes, {
    context(request): ProjectNavigationRouteContext {
      const actor = actorOf(request);
      if (!actor) throw new RouteError(401, 'authentication_required', '请先登录。');
      const bound: ProjectNavigationPort = {
        async list() {
          const pages = await Promise.all(
            (request.resourceActors ?? [actor]).map((subject) =>
              projectNavigationPage(
                subject,
                projects,
                nativeSources,
                request.localActor && localFolders ? groupLocalProjectNavigation : undefined
              )
            )
          );
          return {
            available: pages.some((page) => page.available),
            ...(localFolders ? { localFoldersAvailable: true } : {}),
            projects: pages
              .flatMap((page) => page.projects)
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          };
        },
        create: (input) => projects.create(actor, input),
        update: (id, input) => projects.update(actor, id, input),
        materials: (id) => requireMaterials().list(actor, id),
        assign: (sessionId, input) =>
          projects.assign(actor, sessionId, input.projectId, input.expectedRevision),
        get: async (id) => withSource(actor, await projects.get(actor, id)),
        sessions: async (id) => decorated(actor, await projects.sessions(actor, id)),
        sessionPages: async (queries) => {
          const pages = await projects.sessionPages(actor, queries);
          const sessions = await decorated(
            actor,
            pages.flatMap((page) => (page.ok ? page.sessions : []))
          );
          const byId = new Map(sessions.map((session) => [session.id, session]));
          return pages.map((page) =>
            page.ok ? { ...page, sessions: page.sessions.map((s) => byId.get(s.id) ?? s) } : page
          );
        }
      };
      const navigation = projectNavigationWithSessions(bound, sessionAccess(request, actor));
      return {
        admitted: (permission, action) =>
          admitted(request, actor, [permission], () => action(navigation))
      };
    },
    invalid: () => new RouteError(400, 'project_invalid', '请检查请求内容。'),
    failure: refusalOf,
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
  app.get(
    '/api/v1/projects/:projectId/delete-preview',
    use(['projects.read'], async (actor, request) => {
      if (!projects.deletePreview)
        throw new ProjectError('project_unavailable', '此部署暂不支持项目删除。');
      return projects.deletePreview(actor, idOf(request));
    })
  );
  app.post(
    '/api/v1/projects/:projectId/delete',
    use(['projects.manage'], async (actor, request) => {
      if (!projects.remove)
        throw new ProjectError('project_unavailable', '此部署暂不支持项目删除。');
      const input = z
        .strictObject({ expectedRevision: z.number().int().positive() })
        .parse(request.body);
      const id = idOf(request);
      const { workspaceFolder } = await projects.remove(actor, id, input);
      if (!workspaceFolder) return { removed: true, workspaceDirectory: null };
      const { path } = workspaceFolder;
      // Records are already committed; a failed disk removal never rolls them
      // back. Another folder that took this path belongs to the user.
      try {
        const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (stat) {
          if (
            String(stat.dev) !== workspaceFolder.device ||
            String(stat.ino) !== workspaceFolder.inode
          )
            throw new Error('project_folder_replaced');
          await rm(path, { recursive: true, force: true, maxRetries: 2 });
        }
        return { removed: true, workspaceDirectory: { path, removed: true } };
      } catch (cause) {
        return {
          removed: true,
          workspaceDirectory: {
            path,
            removed: false,
            error: cause instanceof Error ? cause.message : String(cause)
          }
        };
      }
    })
  );
  app.post(
    '/api/v1/projects/:projectId/materials',
    use(['projects.manage'], async (actor, request, reply) => {
      if (!documents)
        return reply.code(503).send({
          error: { code: 'project_unavailable', message: '项目资料等待服务更新。' }
        });
      const input = projectMaterialAddSchema.parse(request.body);
      const material = await requireMaterials().add(actor, idOf(request), input, (documentId) =>
        documents(actor, documentId, request)
      );
      return { material };
    })
  );
  app.post(
    '/api/v1/projects/:projectId/materials/:materialId/remove',
    use(['projects.manage'], async (actor, request) => {
      const materialId = z
        .string()
        .min(1)
        .max(200)
        .parse((request.params as { materialId: string }).materialId);
      await requireMaterials().remove(actor, idOf(request), materialId);
      return { updated: true };
    })
  );
  // Project file workspace: read-side listings/pages plus the same conditional
  // writes the session tools use — one authority, no separate surface.
  app.get(
    '/api/v1/projects/:projectId/files/content',
    use(['projects.files.read'], async (actor, request, reply) => {
      const query = z
        .strictObject({
          path: projectFilePathSchema,
          expectedVersion: z.coerce.number().int().positive(),
          sessionId: z.uuidv7().optional(),
          expectedDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional()
        })
        .parse(request.query);
      const files = requireFiles();
      if (!files.readBytes)
        throw new ProjectError('project_unavailable', '此文件来源暂不支持内容预览。');
      const projectId = idOf(request);
      const { sessionId } = query;
      const read = async () => {
        if (sessionId && request.localActor && files.readSessionImage) {
          const image = await files.readSessionImage(actor, projectId, query.path);
          if (image) return image;
        }
        const result = await files.readBytes!(actor, projectId, query.path, query.expectedVersion);
        if (
          result.file.version !== query.expectedVersion ||
          (query.expectedDigest !== undefined && result.file.digest !== query.expectedDigest)
        )
          throw new ProjectError('project_file_version_conflict', '文件已变化，请重新读取。');
        return result.bytes;
      };
      const checkWorkspace = async (sessionId: string) => {
        const bound = await localFolders?.sessionFolder(actor, sessionId);
        const rootId = bound?.id ?? (await projects.sessionProjects(actor, [sessionId]))[sessionId];
        if (rootId !== projectId || !query.expectedDigest)
          throw new ProjectError('project_denied', '此文件不在当前会话的工作区中。');
      };
      const result = sessionId
        ? await readSessions(request, actor, async () => {
            await checkWorkspace(sessionId);
            const content = await read();
            await checkWorkspace(sessionId);
            return content;
          })
        : await read();
      if (result.byteLength > 30 * 1024 * 1024)
        throw new ProjectError('project_file_too_large', '文件超过当前预览大小限制。');
      reply.header('X-Content-Type-Options', 'nosniff');
      // Return only after the enclosing guards have revalidated access.
      return Buffer.from(result);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/files',
    use(['projects.files.read'], async (actor, request) => {
      const query = z
        .object({
          prefix: z.string().optional(),
          page: z.literal('1').optional(),
          cursor: z
            .string()
            .max(1024)
            .regex(/^[df]:.+$/s)
            .optional()
        })
        .parse(request.query);
      const files = requireFiles();
      const id = idOf(request);
      const prefix = query.prefix || undefined;
      return query.page || query.cursor
        ? files.list(actor, id, prefix, { after: query.cursor })
        : files.list(actor, id, prefix);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/files/changes',
    use(['projects.files.read'], async (actor, request) => {
      const id = idOf(request);
      await projects.get(actor, id);
      if (storage.workspaceChanges && localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceChanges.observe(actor, id);
      return { state: 'periodic', revision: null };
    })
  );
  app.get(
    '/api/v1/projects/:projectId/files/node',
    use(['projects.files.read'], async (actor, request) => {
      const query = z.strictObject({ path: projectFilePathSchema }).parse(request.query);
      return requireFiles().observeNode(actor, idOf(request), query.path);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/files/directories',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) =>
      requireFiles().createDirectory(
        actor,
        idOf(request),
        projectDirectoryCreateSchema.parse(request.body)
      )
    )
  );
  app.post(
    '/api/v1/projects/:projectId/files/move',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) =>
      requireFiles().move(actor, idOf(request), projectFileMoveSchema.parse(request.body))
    )
  );
  app.post(
    '/api/v1/projects/:projectId/files/copy',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) =>
      requireFiles().copy(actor, idOf(request), projectFileCopySchema.parse(request.body))
    )
  );
  app.post(
    '/api/v1/projects/:projectId/files/copy-to-project',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) => {
      const input = projectFileCopyToProjectSchema.parse(request.body);
      const sourceId = idOf(request);
      if (input.targetProjectId === sourceId) return requireFiles().copy(actor, sourceId, input);
      // Check both project identities before reading any subtree; each resource
      // owner rechecks its own grant/lifecycle at the read or write boundary.
      await projects.get(actor, sourceId);
      await projects.get(actor, input.targetProjectId);
      const snapshot = await requireFiles().exportTree(actor, sourceId, input);
      return requireFiles().importTree(actor, input.targetProjectId, snapshot, input.destination);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/files/remove-node',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) =>
      requireFiles().removeNode(
        actor,
        idOf(request),
        projectFileNodeRemoveSchema.parse(request.body)
      )
    )
  );
  app.get(
    '/api/v1/projects/:projectId/files/entry',
    use(['projects.files.read'], async (actor, request) => {
      const query = z
        .strictObject({
          path: projectFilePathSchema,
          offset: z.coerce.number().int().min(0).max(64_000_000).optional(),
          expectedVersion: z.coerce.number().int().positive().optional()
        })
        .parse(request.query);
      return requireFiles().read(
        actor,
        idOf(request),
        query.path,
        query.offset ?? 0,
        query.expectedVersion
      );
    })
  );
  app.get(
    '/api/v1/projects/:projectId/files/search',
    use(['projects.files.read'], async (actor, request) => {
      const query = z
        .strictObject({
          query: z.string().trim().min(1).max(200),
          prefix: z.string().max(512).optional(),
          limit: z.coerce.number().int().min(1).max(50).optional()
        })
        .parse(request.query);
      return requireFiles().search(actor, idOf(request), {
        query: query.query,
        ...(query.prefix ? { prefix: query.prefix } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {})
      });
    })
  );
  app.get(
    '/api/v1/projects/:projectId/files/paths',
    use(['projects.files.read'], async (actor, request, reply) => {
      const controller = new AbortController();
      const closed = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', closed);
      try {
        return await listProjectFilePaths(requireFiles(), actor, idOf(request), controller.signal);
      } finally {
        reply.raw.off('close', closed);
      }
    })
  );
  app.post(
    '/api/v1/projects/:projectId/files/write',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) => ({
      file: fileView(
        await requireFiles().write(actor, idOf(request), projectFileWriteSchema.parse(request.body))
      )
    }))
  );
  app.post(
    '/api/v1/projects/:projectId/files/edit',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) => {
      const edited = await requireFiles().edit(
        actor,
        idOf(request),
        projectFileEditSchema.parse(request.body)
      );
      return { ...edited, file: fileView(edited.file) };
    })
  );
  app.post(
    '/api/v1/projects/:projectId/files/remove',
    use(['projects.files.read', 'projects.files.write'], async (actor, request) => ({
      file: fileView(
        await requireFiles().remove(
          actor,
          idOf(request),
          projectFileRemoveSchema.parse(request.body)
        )
      )
    }))
  );
  // Workspace panel (work packages 3–4): owner-facing projections of the real
  // execution workspace — recorded state, live diff, history readback and a
  // controlled commit. Without the operator-configured workspaces directory
  // every route answers 503 instead of pretending a workspace exists.
  const workspaceUnavailable = (reply: FastifyReply) =>
    reply.code(503).send({
      error: {
        code: 'project_workspace_unavailable',
        message: '未配置项目执行工作区目录（projects.workspacesDirectory），进程与 Git 能力未开启。'
      }
    });
  app.get(
    '/api/v1/projects/:projectId/workspace/recovery',
    use(['projects.files.read'], async (actor, request) => {
      await projects.get(actor, idOf(request));
      return workspace
        ? workspace.recoveryReview(actor, idOf(request))
        : { available: false, revision: '', entries: [], truncated: false };
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/recovery/download',
    use(['projects.files.read'], async (actor, request, reply) => {
      await projects.get(actor, idOf(request));
      const query = z
        .strictObject({ path: projectFilePathSchema, revision: z.string().regex(/^[a-f0-9]{64}$/) })
        .parse(request.query);
      if (!workspace) return workspaceUnavailable(reply);
      const bytes = await workspace.recoveryDownload(
        actor,
        idOf(request),
        query.path,
        query.revision
      );
      reply
        .type('application/octet-stream')
        .header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(query.path.split('/').at(-1)!)}`
        );
      return bytes;
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/recovery/entry',
    use(['projects.files.read'], async (actor, request, reply) => {
      await projects.get(actor, idOf(request));
      const query = z.strictObject({ path: projectFilePathSchema }).parse(request.query);
      return workspace
        ? workspace.recoveryFile(actor, idOf(request), query.path)
        : workspaceUnavailable(reply);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/recovery/resolve',
    use(['projects.manage'], async (actor, request, reply) => {
      await projects.get(actor, idOf(request));
      const input = projectRecoveryResolveSchema.parse(request.body);
      return workspace
        ? workspace.resolveRecovery(actor, idOf(request), input)
        : workspaceUnavailable(reply);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace',
    use(['projects.files.read'], async (actor, request, reply) => {
      if (localFolders && (await localFolders.has(actor, idOf(request))))
        return (
          (storage.workspaceGit ?? storage.folderGitReads)?.status(actor, idOf(request)) ??
          workspaceUnavailable(reply)
        );
      if (!workspace || !workspaceState) return workspaceUnavailable(reply);
      const projectId = idOf(request);
      const [state, status] = await Promise.all([
        workspaceState(actor, projectId),
        workspace.gitStatus(actor, projectId)
      ]);
      return { state, status };
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/diff',
    use(['projects.files.read'], async (actor, request, reply) => {
      const query = z
        .strictObject({
          path: projectFilePathSchema.optional(),
          staged: z.stringbool().optional()
        })
        .parse(request.query);
      if (localFolders && (await localFolders.has(actor, idOf(request))))
        return (
          (storage.workspaceGit ?? storage.folderGitReads)?.diff(
            actor,
            idOf(request),
            query.path,
            query.staged
          ) ?? workspaceUnavailable(reply)
        );
      if (!workspace) return workspaceUnavailable(reply);
      const diff = await workspace.gitDiff(actor, idOf(request), {
        ...(query.path ? { path: query.path } : {}),
        ...(query.staged !== undefined ? { staged: query.staged } : {})
      });
      return {
        exitCode: diff.exitCode,
        patch: diff.stdout.text,
        truncated: diff.stdout.truncated,
        totalBytes: diff.stdout.totalBytes
      };
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/log',
    use(['projects.files.read'], async (actor, request, reply) => {
      const query = z
        .strictObject({
          limit: z.coerce.number().int().min(1).max(50).optional(),
          path: projectFilePathSchema.optional()
        })
        .parse(request.query);
      if (localFolders && (await localFolders.has(actor, idOf(request))))
        return (
          (storage.workspaceGit ?? storage.folderGitReads)?.log(
            actor,
            idOf(request),
            query.limit ?? 20,
            query.path
          ) ?? workspaceUnavailable(reply)
        );
      if (!workspace) return workspaceUnavailable(reply);
      const log = await workspace.gitLog(actor, idOf(request), {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.path ? { path: query.path } : {})
      });
      return {
        exitCode: log.exitCode,
        entries: log.stdout.text
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .slice(0, query.limit ?? 20)
      };
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/operation',
    use(['projects.files.read'], async (actor, request, reply) => {
      const id = idOf(request);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.operationReview(actor, id)
          : workspaceUnavailable(reply);
      return workspace ? workspace.gitOperationReview(actor, id) : workspaceUnavailable(reply);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/operation',
    use(['projects.git'], async (actor, request, reply) => {
      const id = idOf(request);
      const input = projectGitOperationActionSchema.parse(request.body);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.operate(actor, id, input)
          : workspaceUnavailable(reply);
      return workspace ? workspace.gitOperate(actor, id, input) : workspaceUnavailable(reply);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/conflict',
    use(['projects.files.read'], async (actor, request, reply) => {
      const id = idOf(request);
      const { path } = z.object({ path: projectFilePathSchema }).parse(request.query);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.conflict(actor, id, path)
          : workspaceUnavailable(reply);
      return workspace ? workspace.gitConflict(actor, id, path) : workspaceUnavailable(reply);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/conflict',
    use(['projects.git'], async (actor, request, reply) => {
      const id = idOf(request);
      const input = projectGitConflictResolveSchema.parse(request.body);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.resolveConflict(actor, id, input)
          : workspaceUnavailable(reply);
      return workspace
        ? workspace.gitResolveConflict(actor, id, input)
        : workspaceUnavailable(reply);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/index',
    use(['projects.files.read'], async (actor, request, reply) => {
      const id = idOf(request);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.indexReview(actor, id)
          : workspaceUnavailable(reply);
      if (!workspace) return workspaceUnavailable(reply);
      return workspace.gitIndexReview(actor, id);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/index',
    use(['projects.git'], async (actor, request, reply) => {
      const id = idOf(request);
      const input = projectGitIndexUpdateSchema.parse(request.body);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.updateIndex(actor, id, input)
          : workspaceUnavailable(reply);
      if (!workspace) return workspaceUnavailable(reply);
      return workspace.gitIndexUpdate(actor, id, input);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/branches',
    use(['projects.files.read'], async (actor, request, reply) => {
      const id = idOf(request);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.branches(actor, id)
          : workspaceUnavailable(reply);
      return workspace ? workspace.gitBranches(actor, id) : workspaceUnavailable(reply);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/branches',
    use(['projects.git'], async (actor, request, reply) => {
      const id = idOf(request);
      const input = projectGitBranchChangeSchema.parse(request.body);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.changeBranch(actor, id, input)
          : workspaceUnavailable(reply);
      return workspace ? workspace.gitBranchChange(actor, id, input) : workspaceUnavailable(reply);
    })
  );
  app.get(
    '/api/v1/projects/:projectId/workspace/commit-preview',
    use(['projects.files.read'], async (actor, request, reply) => {
      const id = idOf(request);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.commitReview(actor, id)
          : workspaceUnavailable(reply);
      if (!workspace) return workspaceUnavailable(reply);
      return workspace.gitCommitPreview(actor, id);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/commit-staged',
    use(['projects.git'], async (actor, request, reply) => {
      const id = idOf(request);
      const input = projectGitCommitSchema.parse(request.body);
      if (localFolders && (await localFolders.has(actor, id)))
        return storage.workspaceGit
          ? storage.workspaceGit.commit(actor, id, input)
          : workspaceUnavailable(reply);
      if (!workspace) return workspaceUnavailable(reply);
      return workspace.gitCommitStaged(actor, id, input);
    })
  );
  app.post(
    '/api/v1/projects/:projectId/workspace/commit',
    use(['projects.git'], async (actor, request, reply) => {
      if (!workspace) return workspaceUnavailable(reply);
      const input = z
        .strictObject({
          message: z.string().trim().min(1).max(500),
          paths: z.array(z.string().min(1).max(512)).min(1).max(100)
        })
        .parse(request.body);
      const paths = validStagePaths(input.paths);
      if (!paths)
        return reply.code(400).send({
          error: {
            code: 'project_git_invalid_paths',
            message: '需要显式路径（1–100 个，不含 . 或 ..）。'
          }
        });
      return workspace.gitCommit(actor, idOf(request), { message: input.message, paths });
    })
  );
  return projects;
}
