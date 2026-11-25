import { HarnessError } from '@keeco/harness/runtime/types';
import {
  ProjectEffectUnconfirmedError,
  ProjectFilePreconditionError
} from '@keeco/session/portable';
import type {
  ProjectApplicationGuard,
  ProjectApplicationPermission
} from '@keeco/plugins/projects';
import type { NativeToolDispatchReference, ProjectFileView } from '@keeco/contracts';
import type { ProjectFileToolsPort, ProjectFileCall } from '@keeco/plugins/project-files';
import {
  listProjectFilePaths,
  ProjectError,
  type ProjectFileStore,
  type SessionProjectFileTarget
} from '@keeco/session/project-files';

type FileActor = ProjectFileCall['actor'];

/**
 * The workspace lives inside the project, not beside it: session → owned
 * project → file tree, resolved per call. Shared-session participants keep
 * their own identities and resolve nothing here.
 */
export interface ProjectFileToolStorage {
  files: Omit<ProjectFileStore, 'exportTree' | 'importTree'>;
  target(actor: FileActor, sessionId: string): Promise<SessionProjectFileTarget>;
  /** Resolve the active project inside the dispatch owner's commit boundary. */
  writeBound?(
    input: Parameters<ProjectFileToolsPort['write']>[0] & { native: NativeToolDispatchReference },
    resolveProject: () => Promise<string>
  ): Promise<ProjectFileView>;
}

export function createProjectFileToolsAccess(
  storage: ProjectFileToolStorage,
  application?: ProjectApplicationGuard
): ProjectFileToolsPort {
  const { files } = storage;
  async function target(actor: FileActor, sessionId: string, signal?: AbortSignal) {
    const resolved = await storage.target(actor, sessionId);
    signal?.throwIfAborted();
    if (!resolved) throw new Error('project_session_required');
    if ('unavailable' in resolved) throw new Error(resolved.unavailable);
    return resolved;
  }
  // Domain errors carry user-facing messages; the model gets the code plus the
  // message so a version conflict names the current version to re-read.
  async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProjectError) {
        const message = `${error.code}: ${error.message}`;
        // A mutation that began applying and then failed leaves its effect
        // unconfirmed; the ledger must keep that uncertainty.
        if (error instanceof ProjectEffectUnconfirmedError)
          throw new HarnessError(message, 'EXTERNAL_UNKNOWN', { cause: error });
        // These checks happen before staging or replacing a file.
        if (
          error instanceof ProjectFilePreconditionError ||
          error.code === 'project_file_edit_no_match' ||
          error.code === 'project_file_edit_ambiguous'
        )
          throw new HarnessError(message, 'DISPATCH_REFUSED', { cause: error });
        throw new Error(message, { cause: error });
      }
      throw error;
    }
  }
  const access: ProjectFileToolsPort = {
    async list(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      const result = await call(() => files.list(input.actor, projectId, input.prefix));
      return {
        projectId,
        ...result,
        note: '目录一次列一层；子目录用它的名称作为新的 prefix 继续。truncated 为 true 时还有更多条目。'
      };
    },
    async read(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      return call(() =>
        files.read(
          input.actor,
          projectId,
          input.path,
          input.offset,
          input.expectedVersion,
          input.lines
        )
      );
    },
    async glob(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      const { pattern, limit } = input;
      const result = await call(() =>
        listProjectFilePaths(files, input.actor, projectId, input.signal, { pattern, limit })
      );
      return { projectId, ...result };
    },
    async search(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      const result = await call(() =>
        files.search(input.actor, projectId, {
          query: input.query,
          ...(input.prefix ? { prefix: input.prefix } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {})
        })
      );
      return {
        projectId,
        ...result,
        note: '结果按文件分组、按行定位；编辑前用 project.files.read 核对原文与版本。'
      };
    },
    async write(input) {
      const resolveProject = async () => {
        input.signal?.throwIfAborted();
        const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
        if (lifecycle !== 'active')
          throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
        return projectId;
      };
      const file = await call(async () => {
        if (input.native) {
          if (!storage.writeBound) throw new Error('project_write_dispatch_unavailable');
          return storage.writeBound({ ...input, native: input.native }, resolveProject);
        }
        return files.write(input.actor, await resolveProject(), {
          path: input.path,
          content: input.content,
          expectedVersion: input.expectedVersion
        });
      });
      return {
        file,
        note: '已保存；后续修改把这个 version 作为 expectedVersion 传入，版本不符会得到明确冲突而不是覆盖。'
      };
    },
    async edit(input) {
      input.signal?.throwIfAborted();
      const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
      if (lifecycle !== 'active')
        throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
      return call(() =>
        files.edit(input.actor, projectId, {
          path: input.path,
          oldString: input.oldString,
          newString: input.newString,
          expectedVersion: input.expectedVersion,
          replaceAll: input.replaceAll
        })
      );
    },
    async remove(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      return call(() =>
        files.remove(input.actor, projectId, {
          path: input.path,
          expectedVersion: input.expectedVersion
        })
      );
    },
    async observe(input) {
      input.signal?.throwIfAborted();
      const { projectId } = await target(input.actor, input.sessionId, input.signal);
      return call(() => files.observeNode(input.actor, projectId, input.path));
    },
    async mkdir(input) {
      input.signal?.throwIfAborted();
      const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
      if (lifecycle !== 'active')
        throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
      return call(() => files.createDirectory(input.actor, projectId, { path: input.path }));
    },
    async move(input) {
      input.signal?.throwIfAborted();
      const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
      if (lifecycle !== 'active')
        throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
      return call(() =>
        files.move(input.actor, projectId, {
          path: input.path,
          destination: input.destination,
          expectedRevision: input.expectedRevision
        })
      );
    },
    async copy(input) {
      input.signal?.throwIfAborted();
      const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
      if (lifecycle !== 'active')
        throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
      return call(() =>
        files.copy(input.actor, projectId, {
          path: input.path,
          destination: input.destination,
          expectedRevision: input.expectedRevision
        })
      );
    },
    async remove_node(input) {
      input.signal?.throwIfAborted();
      const { projectId, lifecycle } = await target(input.actor, input.sessionId, input.signal);
      if (lifecycle !== 'active')
        throw new Error('project_archived: 项目已归档，恢复后才能修改文件。');
      return call(() =>
        files.removeNode(input.actor, projectId, {
          path: input.path,
          expectedRevision: input.expectedRevision
        })
      );
    }
  };
  if (!application) return access;
  const protect =
    <I extends { actor: FileActor }, T>(
      permission: ProjectApplicationPermission,
      work: (input: I) => Promise<T>
    ) =>
    (input: I) =>
      application.withPermissions(input.actor, [permission], () => work(input));
  return {
    list: protect('projects.files.read', access.list),
    read: protect('projects.files.read', access.read),
    glob: protect('projects.files.read', access.glob),
    search: protect('projects.files.read', access.search),
    observe: protect('projects.files.read', access.observe),
    write: protect('projects.files.write', access.write),
    edit: protect('projects.files.write', access.edit),
    remove: protect('projects.files.write', access.remove),
    mkdir: protect('projects.files.write', access.mkdir),
    move: protect('projects.files.write', access.move),
    copy: protect('projects.files.write', access.copy),
    remove_node: protect('projects.files.write', access.remove_node)
  };
}
