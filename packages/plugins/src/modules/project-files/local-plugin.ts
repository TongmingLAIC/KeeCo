import { LocalCodeExecution } from './local-execution.js';
import type { Plugin } from '@keeco/cordis';
import { LocalCodeFiles } from './local-files.js';
import { LocalProjectChanges } from './local-changes.js';
import {
  LocalProjectEnvironments,
  type ProjectDependencyRuntimePort
} from './local-environments.js';

export const localWorkspaceFilesPlugin: Plugin.Object = {
  name: 'keeco-local-workspace-files',
  inject: ['sqliteDatabase', 'localProjectFolders'],
  provide: ['workspaceFiles'],
  async apply(ctx) {
    const files = new LocalCodeFiles(ctx.sqliteDatabase, ctx.localProjectFolders);
    ctx.effect(() => () => files.dispose());
    await files.initialize();
    ctx.provide('workspaceFiles', files);
  }
};

export const localWorkspaceChangesPlugin: Plugin.Object = {
  name: 'keeco-local-workspace-changes',
  inject: ['localProjectFolders'],
  provide: ['workspaceChanges'],
  apply(ctx) {
    const changes = new LocalProjectChanges(ctx.localProjectFolders);
    ctx.effect(() => () => changes.dispose());
    ctx.provide('workspaceChanges', changes);
  }
};

export function createWorkspaceEnvironmentsPlugin(
  directory: string,
  dependencies: () => ProjectDependencyRuntimePort
): Plugin.Object {
  return {
    name: 'keeco-local-workspace-environments',
    inject: ['sqliteDatabase', 'workspaceFiles'],
    provide: ['workspaceEnvironments'],
    async apply(ctx) {
      const environments = new LocalProjectEnvironments(
        ctx.sqliteDatabase,
        ctx.workspaceFiles,
        directory,
        dependencies()
      );
      ctx.effect(() => () => environments.dispose());
      await environments.initialize();
      ctx.provide('workspaceEnvironments', environments);
    }
  };
}

/** A profile can run file snapshots with or without its dependency preparation provider. */
export function createWorkspaceExecutionPlugin(
  directory: string,
  withEnvironments: boolean
): Plugin.Object {
  return {
    name: 'keeco-local-workspace-execution',
    inject: [
      'sqliteDatabase',
      'workspaceFiles',
      'codingSandbox',
      ...(withEnvironments ? ['workspaceEnvironments'] : [])
    ],
    provide: ['workspaceExecution'],
    async apply(ctx) {
      const execution = new LocalCodeExecution(
        ctx.sqliteDatabase,
        ctx.workspaceFiles,
        directory,
        ctx.codingSandbox,
        withEnvironments ? ctx.workspaceEnvironments : undefined
      );
      ctx.effect(() => () => execution.dispose());
      await execution.initialize();
      ctx.provide('workspaceExecution', execution);
    }
  };
}
