import type { LocalProjectFolders, ProjectApplicationGuard } from '@keeco/plugins/projects';
import type { ProjectCheckpoint, ProjectContextSource } from '@keeco/execution-plane';
import type { SqlProjects, SqlProjectFiles, SqlProjectMaterials } from '@keeco/plugins/sessions';
import type { SqliteStatement } from '@keeco/storage';
import { commandDirectories } from './local-session-scope.js';

export interface LocalWorkspaceTarget {
  kind: 'session-folder' | 'project';
  rootId: string;
  revision: number;
}

/** Fence the queries that open or modify the exact workspace selected for this call. */
export function localWorkspaceTargetGuard(
  sessionId: string,
  target: LocalWorkspaceTarget,
  hasSessionFolders: boolean
): SqliteStatement {
  if (target.kind === 'session-folder')
    return {
      sql: 'SELECT 1 FROM session_coding_folders WHERE session_id=? AND root_id=?',
      params: [sessionId, target.rootId],
      expectRows: 1,
      beforeCommit: true
    };
  return {
    sql: `SELECT 1 FROM project_sessions ps JOIN projects p ON p.id=ps.project_id
      WHERE ps.session_id=? AND ps.project_id=? AND p.folder_revision=?
      ${hasSessionFolders ? 'AND NOT EXISTS (SELECT 1 FROM session_coding_folders f WHERE f.session_id=ps.session_id)' : ''}`,
    params: [sessionId, target.rootId, target.revision],
    expectRows: 1,
    beforeCommit: true
  };
}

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
    session: string,
    additional?: { edits: number; commands: number }
  ) => Promise<ProjectCheckpoint | undefined>;
  /** The host can run shell commands, so a session without a project still has a scope. */
  runsCommands?: boolean;
  /** Folders the owner granted to the session besides its scope. */
  grantedFolders?: (
    actor: { tenantId: string; userId: string },
    sessionId: string
  ) => Promise<readonly { path: string; access: 'read' | 'write' }[]>;
  projectDirectories?: LocalProjectFolders['projectDirectories'];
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
  const source: ProjectContextSource = async (actor, sessionId, signal, additional) => {
    signal?.throwIfAborted();
    const folder = await options.sessionFolder?.(actor, sessionId);
    if (folder) {
      const historicalOperations = await options.sessionCheckpoint?.(
        actor,
        folder.id,
        sessionId,
        additional
      );
      return {
        format: 'keeco.session-folder.v1' as const,
        fileRootId: folder.id,
        ...(historicalOperations === undefined ? {} : { historicalOperations }),
        folderRevision: 1,
        instructions: [
          'The user selected a local directory for this conversation. File paths are relative to this directory. Follow the selected plugin’s workflow and use the file operations available at the current step. The folder can be empty or outside Git. Preserve changes made by the user.',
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
              ? '按名称查找本机文件或文件夹时，使用可用的 local.paths.search，按实际检索范围和匹配路径回答。用户还要打开文件时，定位后使用当前可用且获准的桌面操作，确认打开成功后再告诉用户。若无法代为打开，给出已核实的路径和打开方法。'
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
            '当前会话属于此项目。项目文件、聊天附件和已接入资料各有独立来源；附件或资料为空不能说明项目没有文件。按所选插件的工作流程使用当前步骤可用的工具。若插件要求先分析源码，先完成分析，再按它返回的位置补读。已知相对路径时可直接按行读取；路径未知时可按文件名或路径模式查找、按正文关键字定位，或按需列出目录。仅在实际查找后报告未找到；目录结果截断时只说明已查范围，权限或读取失败时说明原因。资料工具可用时，本地文件夹中的 PPTX、PDF、DOCX、XLSX 可用 data.ingest({projectPath:实际相对路径}) 接入，再用 data.query 分析。'
        }
      };
    };
    return options.application
      ? options.application.withPermissions(actor, ['projects.read'], read)
      : read();
  };
  if (!options.runsCommands || (!options.grantedFolders && !options.projectDirectories))
    return source;
  return async (actor, sessionId, signal, additional) => {
    const context = await source(actor, sessionId, signal, additional);
    if (!context) return context;
    const session = await options.grantedFolders?.(actor, sessionId).catch(() => []);
    const project =
      context.format === 'keeco.project-context.v1' &&
      context.projectId &&
      context.lifecycle === 'active' &&
      context.files?.storage === 'local-folder'
        ? await options
            .projectDirectories?.(actor, context.projectId, context.files.folderRevision)
            .catch(() => [])
        : [];
    const folders = commandDirectories(session ?? [], project ?? []);
    if (!folders.length) return context;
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
