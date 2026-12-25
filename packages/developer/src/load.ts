import { constants } from 'node:fs';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { newEntityId } from '@keeco/ids';
import { readDependencies } from './dependencies.js';
import { readBudget, readFolder, readPlainFile, verifyPath, writeTarget } from './folder.js';
import type { ProjectFile } from './problems.js';
import { compileProject, type CompiledProject } from './project.js';

export interface LoadedProject extends CompiledProject {
  files: ProjectFile[];
}

export async function loadProject(directory: string): Promise<LoadedProject> {
  let files: ProjectFile[] = [];
  try {
    const root = await realpath(directory);
    const budget = readBudget();
    files = await readFolder(root, budget);
    const dependencies = await readDependencies(root, files, budget);
    return { files, ...compileProject(files, dependencies) };
  } catch (cause) {
    return {
      files,
      project: null,
      problems: [
        {
          severity: 'error',
          code: 'project_unreadable',
          subject: '项目文件夹',
          message: cause instanceof Error ? cause.message : String(cause)
        }
      ]
    };
  }
}

export async function writeProjectFiles(
  directory: string,
  files: readonly ProjectFile[],
  options: { previous?: readonly ProjectFile[]; validate?: () => Promise<void> } = {}
): Promise<void> {
  const root = await realpath(directory);
  for (const file of files) {
    await options.validate?.();
    const path = await writeTarget(root, file.path);
    const before = options.previous?.find((item) => item.path === file.path);
    const target = before ? `${path}.${newEntityId()}.tmp` : path;
    const handle = await open(
      target,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    );
    try {
      await verifyPath(target);
      await handle.writeFile(file.content);
      if (before) {
        if (!(await readPlainFile(path, before.content.length)).equals(before.content))
          throw new Error('用例文件已经更改，请重新检查项目。');
        await options.validate?.();
        await verifyPath(target);
        await rename(target, path);
      }
    } catch (error) {
      await verifyPath(target)
        .then(() => unlink(target))
        .catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
  }
}
