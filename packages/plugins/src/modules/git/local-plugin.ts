import type { Plugin } from '@keeco/cordis';
import { LocalWorkspaceGit } from './local-git.js';

declare module '@keeco/cordis' {
  interface Context {
    workspaceGit: LocalWorkspaceGit;
  }
}

export const localWorkspaceGitPlugin: Plugin.Object = {
  name: 'keeco-local-workspace-git',
  inject: ['localProjectFolders', 'workspaceFiles'],
  provide: ['workspaceGit'],
  apply(ctx) {
    const git = new LocalWorkspaceGit(ctx.localProjectFolders, ctx.workspaceFiles);
    ctx.effect(() => () => git.dispose());
    ctx.provide('workspaceGit', git);
  }
};
