import { localWorkspaceGitPlugin } from '../local-plugin.js';
import type { PersonalWorkspace } from '../../../composition/slots/personal.workspace.js';
import type { LocalWorkspaceGit } from '../local-git.js';
import { gitTools } from '../tools.js';

declare module '../../../composition/slots/personal.workspace.js' {
  interface PersonalWorkspaceServices {
    workspaceGit: LocalWorkspaceGit;
  }
}

export default {
  order: 10,
  value: {
    module: 'git',
    registrations: () => [
      {
        id: 'local-workspace-git',
        name: '@keeco/workspace/git',
        plugin: localWorkspaceGitPlugin
      }
    ],
    create({ service, codingRoot }) {
      const gitRoot = async (...args: Parameters<typeof codingRoot>) => {
        const id = await codingRoot(...args);
        if (!id) throw new Error('请为当前会话选择一个 Git 仓库，或打开已关联本地仓库的项目。');
        return id;
      };
      const localGitTools = service('workspaceGit')
        ? gitTools(() => {
            const workspaceGit = service('workspaceGit');
            if (!workspaceGit) return {};
            return {
              git: {
                gitWorkbench: {
                  async review(input) {
                    input.signal?.throwIfAborted();
                    const rootId = await gitRoot(input.actor, input.sessionId);
                    switch (input.view) {
                      case 'index':
                        return workspaceGit.indexReview(input.actor, rootId, input.signal);
                      case 'commit':
                        return workspaceGit.commitReview(input.actor, rootId, input.signal);
                      case 'branches':
                        return workspaceGit.branches(input.actor, rootId, input.signal);
                      case 'operation':
                        return workspaceGit.operationReview(input.actor, rootId, input.signal);
                      case 'conflict':
                        return workspaceGit.conflict(input.actor, rootId, input.path, input.signal);
                    }
                  },
                  async updateIndex({ actor, sessionId, signal, ...change }) {
                    const rootId = await gitRoot(actor, sessionId);
                    return workspaceGit.updateIndex(actor, rootId, change, signal);
                  },
                  async commitStaged({ actor, sessionId, signal, ...change }) {
                    const rootId = await gitRoot(actor, sessionId);
                    return workspaceGit.commit(actor, rootId, change, signal);
                  },
                  async changeBranch({ actor, sessionId, signal, ...change }) {
                    const rootId = await gitRoot(actor, sessionId);
                    return workspaceGit.changeBranch(actor, rootId, change, signal);
                  },
                  async resolveConflict({ actor, sessionId, signal, ...change }) {
                    const rootId = await gitRoot(actor, sessionId);
                    return workspaceGit.resolveConflict(actor, rootId, change, signal);
                  },
                  async operate({ actor, sessionId, signal, ...change }) {
                    const rootId = await gitRoot(actor, sessionId);
                    return workspaceGit.operate(actor, rootId, change, signal);
                  }
                },
                async gitStatus(input) {
                  input.signal?.throwIfAborted();
                  const rootId = await gitRoot(input.actor, input.sessionId);
                  return (await workspaceGit.status(input.actor, rootId, input.signal)).status;
                },
                async gitDiff(input) {
                  input.signal?.throwIfAborted();
                  const rootId = await gitRoot(input.actor, input.sessionId);
                  return workspaceGit.diff(
                    input.actor,
                    rootId,
                    input.path,
                    input.staged,
                    input.signal
                  );
                },
                async gitLog(input) {
                  input.signal?.throwIfAborted();
                  const rootId = await gitRoot(input.actor, input.sessionId);
                  return workspaceGit.log(
                    input.actor,
                    rootId,
                    input.limit ?? 20,
                    input.path,
                    input.signal
                  );
                },
                async gitCommit() {
                  throw new Error('local_project_git_commit_not_enabled');
                }
              }
            };
          }).filter((tool) => tool.id !== 'git.commit')
        : [];

      return { workspace: localGitTools };
    }
  } satisfies PersonalWorkspace
};
