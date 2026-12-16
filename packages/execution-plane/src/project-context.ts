import type { Pool } from 'pg';
import type { AgentContextContributor } from '@keeco/agent-context';
import { ReferenceMaterialChangedError } from '@keeco/agent-runtime';
import type { ProjectContextSnapshot, ProjectWorkspaceFactsSnapshot } from '@keeco/contracts';
import { pgProjects, projectContextSnapshot, projectWorkspaceFacts } from '@keeco/plugins/sessions';
import { isDeepStrictEqual } from 'node:util';
import { uncoveredOperations, type ProjectCheckpoint } from './harness/project-operations.js';
export type { ProjectCheckpoint } from './harness/project-operations.js';

/** Owner-scoped read of the bounded project context; PG in production, stubs in tests. */
type SessionFolderContext = {
  format: 'keeco.session-folder.v1';
  fileRootId: string;
  folderRevision: number;
  historicalOperations?: ProjectCheckpoint;
  instructions: string;
};
export type ProjectContextSource = (
  actor: { tenantId: string; userId: string },
  sessionId: string,
  signal?: AbortSignal,
  additional?: { edits: number; commands: number }
) => Promise<
  | ((
      | ProjectContextSnapshot
      | SessionFolderContext
      | { format: 'keeco.project-context.v1'; projectId: null; instructions: string }
    ) & {
      grantedFolders?: {
        folders: { path: string; access: 'read' | 'write' }[];
        instructions: string;
      };
    })
  | null
>;

export function pgProjectContextSource(pool: Pool): ProjectContextSource {
  const projects = pgProjects(pool);
  return (actor, sessionId) => projectContextSnapshot(projects, actor, sessionId);
}

/**
 * Grouping a session into a project adds context for the OWNER only. A shared
 * participant's principal never matches the project owner, so private project
 * material cannot leak through a shared session.
 */
async function readProjectContext(
  source: ProjectContextSource,
  request: Parameters<AgentContextContributor['contribute']>[0]
): Promise<string | null> {
  request.signal?.throwIfAborted();
  const principal = request.principal;
  if (!principal || principal.subject.kind !== 'user') return null;
  if (
    !request.scope ||
    request.scope.tenantId !== principal.tenantId ||
    request.scope.workspaceId !== principal.workspaceId
  )
    throw new Error('Project context scope does not match the submitting principal');
  if (!request.sessionId) return null;
  const visible = request.visibleProjectOperations;
  const snapshot = await source(
    { tenantId: principal.tenantId, userId: principal.subject.id },
    request.sessionId,
    request.signal,
    ...(visible ? [{ edits: visible.edits.length, commands: visible.commands.length }] : [])
  );
  request.signal?.throwIfAborted();
  if (visible && snapshot?.format === 'keeco.session-folder.v1' && snapshot.historicalOperations)
    return JSON.stringify({
      ...snapshot,
      historicalOperations: uncoveredOperations(
        request.runId,
        snapshot.historicalOperations,
        visible
      )
    });
  return JSON.stringify(
    snapshot ?? {
      format: 'keeco.project-context.v1',
      projectId: null,
      instructions:
        '当前会话没有可用的关联项目。可直接回答、编写代码或使用会话文档工具交付文件。读取已有文件时使用会话已授权的工作区。只有任务依赖项目资料或项目会话时才请用户关联项目。'
    }
  );
}

/** Identity drift is a hard error; description/source-state drift allows one reassembly. */
function projectContextIdentity(
  snapshot: ProjectContextSnapshot | SessionFolderContext | { projectId: null }
) {
  if ('fileRootId' in snapshot)
    return { fileRootId: snapshot.fileRootId, folderRevision: snapshot.folderRevision };
  if (snapshot.projectId === null) return { projectId: null };
  return {
    projectId: snapshot.projectId,
    lifecycle: snapshot.lifecycle,
    files: snapshot.files && {
      storage: snapshot.files.storage,
      folderRevision: snapshot.files.folderRevision
    },
    materials: snapshot.materials.map(({ id, kind, pinnedVersion }) => ({
      id,
      kind,
      pinnedVersion
    }))
  };
}

/** Same registration surface as core memory: one shared source for both execution paths. */
export function projectContextContributor(source: ProjectContextSource): AgentContextContributor {
  return {
    id: 'keeco.project-context',
    version: '1',
    order: -90,
    contribute: (request) => readProjectContext(source, request),
    async validate(request, content) {
      const current = await readProjectContext(source, request);
      if (current === null && content === '') return;
      if (!current || !content) throw new Error('project_context_changed_during_assembly');
      if (current === content) return;
      const previousIdentity = projectContextIdentity(JSON.parse(content));
      const currentIdentity = projectContextIdentity(JSON.parse(current));
      if (!isDeepStrictEqual(previousIdentity, currentIdentity))
        throw new Error('project_context_changed_during_assembly');
      throw new ReferenceMaterialChangedError(
        'keeco.project-context',
        'project_context_changed_during_assembly'
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Workspace facts (AGENTS.md index + branch/dirty/last-command)
// ---------------------------------------------------------------------------

/** Owner-scoped bounded workspace facts; PG in production, stubs in tests. */
export type ProjectWorkspaceFactsSource = (
  actor: { tenantId: string; userId: string },
  sessionId: string,
  signal?: AbortSignal
) => Promise<ProjectWorkspaceFactsSnapshot | null>;

export function pgProjectWorkspaceFactsSource(pool: Pool): ProjectWorkspaceFactsSource {
  const projects = pgProjects(pool);
  return async (actor, sessionId) => {
    const snapshot = await projectWorkspaceFacts(projects, actor, sessionId);
    return snapshot && !('unavailable' in snapshot) ? snapshot : null;
  };
}

async function readProjectWorkspaceFacts(
  source: ProjectWorkspaceFactsSource,
  request: Parameters<AgentContextContributor['contribute']>[0]
): Promise<string | null> {
  request.signal?.throwIfAborted();
  const principal = request.principal;
  if (!principal || principal.subject.kind !== 'user') return null;
  if (
    !request.scope ||
    request.scope.tenantId !== principal.tenantId ||
    request.scope.workspaceId !== principal.workspaceId
  )
    throw new Error('Project workspace scope does not match the submitting principal');
  if (!request.sessionId) return null;
  const snapshot = await source(
    { tenantId: principal.tenantId, userId: principal.subject.id },
    request.sessionId,
    request.signal
  );
  request.signal?.throwIfAborted();
  return snapshot ? JSON.stringify(snapshot) : null;
}

/** Identity = which project and which AGENTS.md files; runtime facts may drift within an assembly. */
function projectWorkspaceIdentity(snapshot: ProjectWorkspaceFactsSnapshot) {
  return { projectId: snapshot.projectId, agentsFiles: snapshot.agentsFiles };
}

/**
 * A separate contributor from keeco.project-context: workspace facts change
 * with every command (branch, dirty count, last command), so identity is only
 * project + AGENTS.md index and content drift allows one reassembly instead of
 * failing runs mid-loop.
 */
export function projectWorkspaceContributor(
  source: ProjectWorkspaceFactsSource
): AgentContextContributor {
  return {
    id: 'keeco.project-workspace',
    version: '1',
    order: -89,
    contribute: (request) => readProjectWorkspaceFacts(source, request),
    async validate(request, content) {
      const current = await readProjectWorkspaceFacts(source, request);
      if (current === null && content === '') return;
      if (!current || !content) throw new Error('project_workspace_changed_during_assembly');
      if (current === content) return;
      const previousIdentity = projectWorkspaceIdentity(JSON.parse(content));
      const currentIdentity = projectWorkspaceIdentity(JSON.parse(current));
      if (!isDeepStrictEqual(previousIdentity, currentIdentity))
        throw new Error('project_workspace_changed_during_assembly');
      throw new ReferenceMaterialChangedError(
        'keeco.project-workspace',
        'project_workspace_changed_during_assembly'
      );
    }
  };
}
