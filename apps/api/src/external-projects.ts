import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { externalAgentDirectoryProviderSchema, type NativeAgentSource } from '@keeco/contracts';
import type {
  ExternalProjectGrants,
  NativeAgentCatalogLinks
} from '@keeco/plugins/composition/libraries/external-protocol';

/** Mounted only by the local desktop composition; never accepts a caller path. */
export function registerExternalProjectRoutes(
  app: FastifyInstance,
  grants: ExternalProjectGrants,
  pick: () => Promise<string | null>,
  catalog?: Pick<NativeAgentCatalogLinks, 'sources'>,
  projectFolder?: (
    actor: { tenantId: string; userId: string },
    projectId: string
  ) => Promise<{ path: string; validate(): Promise<void> } | undefined>,
  sessionProject?: (
    actor: { tenantId: string; userId: string },
    sessionId: string
  ) => Promise<string | undefined>
) {
  const params = z.object({
    provider: externalAgentDirectoryProviderSchema,
    id: z.string().uuid().optional()
  });
  const reference = z.strictObject({
    sessionId: z.string().uuid().optional(),
    projectId: z.string().uuid().optional()
  });
  async function projectDirectory(actor: { tenantId: string; userId: string }, projectId: string) {
    const access = await projectFolder?.(actor, projectId);
    await access?.validate();
    return access?.path;
  }
  function nativeDirectory(
    provider: z.infer<typeof externalAgentDirectoryProviderSchema>,
    source: NativeAgentSource | undefined
  ) {
    if (!source?.resumeSupported || source.provider !== provider || !source.projectPath)
      throw new Error('native_session_directory_unavailable');
    return source.projectPath;
  }
  let choosing = false;
  function handle(action: 'active' | 'choose' | 'view' | 'approve' | 'revoke') {
    const readOnly = action === 'view' || action === 'active';
    return async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store');
      const actor = request.localActor;
      const accountId = actor?.ownerId;
      if (!accountId) return reply.code(401).send({ error: { code: 'authentication_required' } });
      if (!readOnly && request.headers.origin !== `${request.protocol}://${request.host}`)
        return reply.code(403).send({ error: { code: 'origin_required' } });
      const parsed = params.safeParse(request.params);
      const scope = reference.safeParse(action === 'active' ? request.query : request.body);
      if (
        !parsed.success ||
        (action === 'active' || action === 'choose'
          ? !scope.success
          : !readOnly && !z.strictObject({}).safeParse(request.body).success)
      )
        return reply.code(400).send({ error: { code: 'invalid_project_request' } });
      const { provider, id } = parsed.data;
      try {
        if (action === 'active' && scope.success) {
          const { sessionId, projectId } = scope.data;
          const source = sessionId
            ? (await catalog?.sources(actor, 'session', [sessionId]))?.[sessionId]
            : undefined;
          const parentId = sessionId ? await sessionProject?.(actor, sessionId) : projectId;
          const path = source
            ? nativeDirectory(provider, source)
            : parentId && (await projectDirectory(actor, parentId));
          if (!path) return { grant: null };
          if (sessionId) {
            const grant = await grants.findActive(accountId, provider, path, { sessionId });
            if (grant) return { grant };
          }
          if (!parentId || (source && (await projectDirectory(actor, parentId)) !== path))
            return { grant: null };
          return {
            grant: await grants.findActive(accountId, provider, path, { projectId: parentId })
          };
        }
        if (action === 'choose' && scope.success) {
          if (choosing) return reply.code(409).send({ error: { code: 'project_picker_busy' } });
          choosing = true;
          try {
            const { sessionId, projectId } = scope.data;
            const path = sessionId
              ? nativeDirectory(
                  provider,
                  (await catalog?.sources(actor, 'session', [sessionId]))?.[sessionId]
                )
              : projectId
                ? await projectDirectory(actor, projectId)
                : await pick();
            if (projectId && !path) throw new Error('project_folder_unavailable');
            return {
              grant: path
                ? await grants.propose(
                    accountId,
                    provider,
                    path,
                    sessionId,
                    sessionId ? undefined : projectId
                  )
                : null
            };
          } finally {
            choosing = false;
          }
        }
        if (action === 'approve') {
          const grant = await grants.view(accountId, provider, id!);
          if (grant.projectId && (await projectDirectory(actor, grant.projectId)) !== grant.path)
            throw new Error('project_directory_changed');
        }
        return {
          grant:
            action === 'view'
              ? await grants.view(accountId, provider, id!)
              : await grants.decide(accountId, provider, id!, action === 'approve')
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        const filesystemCode = (error as NodeJS.ErrnoException | undefined)?.code;
        const code =
          filesystemCode === 'ENOENT'
            ? 'project_directory_missing'
            : filesystemCode === 'EACCES' || filesystemCode === 'EPERM'
              ? 'project_directory_inaccessible'
              : reason;
        const messages: Record<string, string> = {
          project_folder_unavailable: '请先在项目中关联可用的文件夹，再授权智能体访问。',
          project_directory_missing:
            '这个目录已移动或删除。请恢复到原路径后重新检查；如需使用其他目录，请新建会话。',
          project_directory_inaccessible:
            'KeeCo 无法读取这个目录。请在系统设置中允许 KeeCo 访问该位置后重新检查。',
          project_directory_denied:
            '此位置不能作为项目目录。请选择普通项目文件夹，不要选择用户主目录、系统目录或应用数据目录。',
          native_session_directory_unavailable:
            '未找到此会话的原项目目录。请重新加载会话；如需使用其他目录，请新建会话。',
          project_grant_expired: '本次确认已过期。请重新检查目录后授权。',
          project_directory_changed: '目录已发生变化。请重新检查并确认当前目录。',
          project_grant_unavailable: '目录授权已失效。请重新选择目录。'
        };
        return reply.code(409).send({
          error: {
            code: messages[code] ? code : 'project_access_unavailable',
            message: messages[code] ?? '暂时无法读取目录授权，请重试。'
          }
        });
      }
    };
  }

  app.get('/api/v1/external-agents/:provider/projects/active', handle('active'));
  app.post('/api/v1/external-agents/:provider/projects/choose', handle('choose'));
  app.get('/api/v1/external-agents/:provider/projects/:id', handle('view'));
  app.post('/api/v1/external-agents/:provider/projects/:id/approve', handle('approve'));
  app.post('/api/v1/external-agents/:provider/projects/:id/revoke', handle('revoke'));
}
