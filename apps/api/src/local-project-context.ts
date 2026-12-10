import type { LocalProjectFolders, ProjectApplicationGuard } from '@keeco/plugins/projects';
import type { ProjectContextSource } from '@keeco/execution-plane';
import type { SqlProjects, SqlProjectFiles, SqlProjectMaterials } from '@keeco/plugins/sessions';

export function localSessionWorkspaceTargets(
  localFolders: Pick<LocalProjectFolders, 'sessionFolder' | 'has'> | undefined,
  files: Pick<SqlProjectFiles, 'target'>
) {
  const workspaceTarget = async (...args: Parameters<typeof files.target>) => {
    const folder = await localFolders?.sessionFolder(...args);
    return folder ? { projectId: folder.id, lifecycle: 'active' as const } : files.target(...args);
  };
  return {
    workspaceTarget,
    async codingRoot(actor: { tenantId: string; userId: string }, sessionId: string) {
      if (!localFolders) return null;
      try {
        const { projectId } = await workspaceTarget(actor, sessionId);
        return (await localFolders.has(actor, projectId)) ? projectId : null;
      } catch (error) {
        if (error instanceof Error && error.message === 'project_session_required') return null;
        throw error;
      }
    }
  };
}

/** Metadata only. Directory discovery and content reads still require tool authorization. */
export function localProjectContextSource(options: {
  canSearchPaths?: (
    actor: { tenantId: string; userId: string },
    sessionId: string
  ) => Promise<boolean>;
  sessionCheckpoint?: (
    actor: { tenantId: string; userId: string },
    root: string,
    session: string
  ) => Promise<unknown>;
  /** The host can run shell commands, so a session without a project still has a scope. */
  runsCommands?: boolean;
  /** Folders the owner granted to the session besides its scope. */
  grantedFolders?: (
    actor: { tenantId: string; userId: string },
    sessionId: string
  ) => Promise<readonly { path: string; access: 'read' | 'write' }[]>;
  sessionFolder?:
    | ((
        actor: { tenantId: string; userId: string },
        id: string
      ) => Promise<{ id: string; path: string } | null>)
    | undefined;
  projects: Pick<SqlProjects, 'get'>;
  application?: ProjectApplicationGuard;
  files: Pick<SqlProjectFiles, 'target'>;
  materials: Pick<SqlProjectMaterials, 'list'>;
}): ProjectContextSource {
  const source: ProjectContextSource = async (actor, sessionId, signal) => {
    signal?.throwIfAborted();
    const folder = await options.sessionFolder?.(actor, sessionId);
    if (folder) {
      if (options.application)
        await options.application.withPermissions(
          actor,
          ['projects.files.read'],
          async () => undefined
        );
      const historicalOperations = await options.sessionCheckpoint?.(actor, folder.id, sessionId);
      return {
        format: 'keeco.session-folder.v1' as const,
        fileRootId: folder.id,
        ...(historicalOperations === undefined ? {} : { historicalOperations }),
        folderRevision: 1,
        instructions: [
          'The user selected a local directory for this conversation. Use the authorized file tools with paths relative to this directory. The folder can be empty or outside Git. Preserve changes made by the user.',
          ...(historicalOperations === undefined
            ? []
            : [
                'When the task requires tests, discover project.process.run for an isolated snapshot of the saved files. Inspect the actual results, fix failures and rerun the relevant tests on the final saved files. On continuation, check historical operations against the current files.'
              ])
        ].join(' ')
      };
    }
    let target;
    try {
      target = await options.files.target(actor, sessionId);
    } catch (error) {
      if (error instanceof Error && error.message === 'project_session_required') {
        if (!options.sessionFolder) return null;
        return {
          format: 'keeco.project-context.v1',
          projectId: null,
          instructions: [
            '当前会话未关联项目。写代码、解释代码或交付独立源码文件可以直接在会话中完成。',
            (await options.canSearchPaths?.(actor, sessionId).catch(() => false))
              ? '用户要按名称查找本机文件或文件夹时，使用可用的 local.paths.search 并按结果报告路径；若检索范围有限，请说明范围。'
              : '',
            options.runsCommands
              ? '需要运行命令或脚本时，可发现 shell.run：它在 KeeCo 为本会话保留的工作目录中执行，回执的 scope.path 是该目录。'
              : '',
            '需要读取、修改指定目录中的内容时，可在「＋」菜单选择「访问本地文件夹」。'
          ]
            .filter(Boolean)
            .join(' ')
        };
      }
      throw error;
    }
    const read = async () => {
      const project = await options.projects.get(actor, target.projectId);
      const materials = await options.materials.list(actor, project.id);
      signal?.throwIfAborted();
      return {
        format: 'keeco.project-context.v1' as const,
        projectId: project.id,
        name: project.name,
        description: project.description,
        lifecycle: project.lifecycle,
        materials: materials
          .filter((m) => m.lifecycle === 'active')
          .map((m) => ({
            id: m.id,
            kind: m.kind,
            title: m.title,
            format: m.format,
            pinnedVersion: m.pinnedVersion,
            source: m.source
          })),
        files: {
          storage: project.localFolder ? ('local-folder' as const) : ('managed' as const),
          folderRevision: project.folderRevision ?? 0,
          instructions:
            '当前会话属于此项目。项目文件与聊天附件、已接入资料是不同来源；附件或资料为空不能说明项目没有文件。优先使用所选插件返回的源码位置。已知路径可直接用 project.files.read，按行读取可传 lines={start,count}。按文件名或路径模式查找用 project.files.glob，例如 *employee* 或 test/**/*.js。按正文关键字查找用 project.files.search 定位；未知目录结构时按需用 project.files.list。本地文件夹中的 PPTX、PDF、DOCX、XLSX 可用 data.ingest({projectPath:实际相对路径}) 接入，再用 data.query 分析。仅在实际查找后报告未找到，权限或读取失败须说明真实原因；目录截断不等于完整清单。'
        }
      };
    };
    return options.application
      ? options.application.withPermissions(actor, ['projects.read'], read)
      : read();
  };
  if (!options.runsCommands || !options.grantedFolders) return source;
  return async (actor, sessionId, signal) => {
    const context = await source(actor, sessionId, signal);
    const folders = await options.grantedFolders!(actor, sessionId).catch(() => []);
    if (!context || !folders.length) return context;
    return {
      ...context,
      grantedFolders: {
        folders: folders.map(({ path, access }) => ({ path, access })),
        instructions:
          'The user also granted these local folders to this conversation. Commands of shell.run reach them by their absolute paths; a folder with access read cannot be changed.'
      }
    };
  };
}
