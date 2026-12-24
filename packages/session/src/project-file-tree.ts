import { createHash } from 'node:crypto';
import { projectFilePathSchema, type ProjectFileNodeObservation } from '@keeco/contracts';
import { ProjectError } from './project-errors.js';
import {
  PROJECT_FILE_MAX_BYTES,
  PROJECT_FILE_MAX_FILES,
  PROJECT_FILE_MAX_TOTAL_BYTES
} from './project-file-content.js';

export interface ProjectTreeFile {
  id: string;
  path: string;
  version: number;
  digest: string;
}
export interface ProjectTreeDirectory {
  id: string;
  path: string;
  revision: number;
}
export interface ProjectTreeState {
  files: ProjectTreeFile[];
  directories: ProjectTreeDirectory[];
}
export const projectPathContains = (parent: string, path: string) =>
  parent === path || path.startsWith(`${parent}/`);
export const projectPathParents = (path: string) =>
  path
    .split('/')
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join('/'));

export function requireProjectTreePath(path: string) {
  if (!projectFilePathSchema.safeParse(path).success)
    throw new ProjectError('project_file_invalid_path', '无效的项目文件路径。');
}

/** Existing path-only records retain their hierarchy until their owner materializes directories. */
export function projectTreeNodes(state: ProjectTreeState) {
  const nodes = new Map<string, 'file' | 'directory'>();
  for (const entry of [...state.directories, ...state.files]) {
    requireProjectTreePath(entry.path);
    for (const parent of projectPathParents(entry.path)) nodes.set(parent, 'directory');
  }
  for (const directory of state.directories) nodes.set(directory.path, 'directory');
  for (const file of state.files) {
    if (nodes.has(file.path))
      throw new ProjectError(
        'project_conflict',
        '同一路径同时包含文件和目录，需先修复项目文件结构。'
      );
    nodes.set(file.path, 'file');
  }
  return nodes;
}

export function observeProjectTreeNode(
  state: ProjectTreeState,
  path: string
): ProjectFileNodeObservation {
  requireProjectTreePath(path);
  const kind = projectTreeNodes(state).get(path);
  if (!kind) throw new ProjectError('project_file_not_found', '文件或文件夹不存在。');
  const members = [
    ...state.files
      .filter((file) => projectPathContains(path, file.path))
      .map((file) => ['file', file.path, file.id, file.version, file.digest]),
    ...state.directories
      .filter((directory) => projectPathContains(path, directory.path))
      .map((directory) => ['directory', directory.path, directory.id, directory.revision])
  ].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  return {
    path,
    kind,
    revision: createHash('sha256')
      .update(JSON.stringify([path, kind, members]))
      .digest('hex')
  };
}

export function requireProjectTreeRevision(
  state: ProjectTreeState,
  path: string,
  revision: string
) {
  const observed = observeProjectTreeNode(state, path);
  if (observed.revision !== revision)
    throw new ProjectError('project_file_version_conflict', '文件或文件夹已变化，请刷新后重试。');
  return observed;
}

export function planProjectTreeMove(
  state: ProjectTreeState,
  input: { path: string; destination: string; expectedRevision: string }
) {
  requireProjectTreePath(input.destination);
  const observed = requireProjectTreeRevision(state, input.path, input.expectedRevision);
  const nodes = projectTreeNodes(state);
  if (input.destination === input.path)
    return { ...observed, destination: input.destination, files: [], directories: [] };
  if (projectPathContains(input.path, input.destination))
    throw new ProjectError('project_file_invalid_path', '不能将文件夹移动到自身内部。');
  if (nodes.has(input.destination))
    throw new ProjectError('project_file_exists', '目标位置已存在同名文件或文件夹。');
  const parent = projectPathParents(input.destination).at(-1);
  if (parent && nodes.get(parent) !== 'directory')
    throw new ProjectError('project_file_not_found', '目标文件夹不存在。');
  const relocate = <T extends { path: string }>(entry: T) => {
    const destination = input.destination + entry.path.slice(input.path.length);
    requireProjectTreePath(destination);
    return { ...entry, destination };
  };
  return {
    ...observed,
    destination: input.destination,
    files: state.files.filter((entry) => projectPathContains(input.path, entry.path)).map(relocate),
    directories: state.directories
      .filter((entry) => projectPathContains(input.path, entry.path))
      .map(relocate)
  };
}

export function planProjectDirectoryCreate(state: ProjectTreeState, path: string) {
  requireProjectTreePath(path);
  const nodes = projectTreeNodes(state);
  if (nodes.has(path)) throw new ProjectError('project_file_exists', '同名文件或文件夹已存在。');
  const paths = [...projectPathParents(path), path];
  if (paths.some((entry) => nodes.get(entry) === 'file'))
    throw new ProjectError('project_file_exists', '父级路径是文件，无法创建文件夹。');
  const explicit = new Set(state.directories.map((entry) => entry.path));
  return paths.filter((entry) => !explicit.has(entry));
}

/** Copies receive new identities; source versions and bytes remain untouched. */
export function planProjectTreeCopy(
  state: Omit<ProjectTreeState, 'files'> & { files: (ProjectTreeFile & { sizeBytes: number })[] },
  input: { path: string; destination: string; expectedRevision: string }
) {
  requireProjectTreePath(input.destination);
  requireProjectTreeRevision(state, input.path, input.expectedRevision);
  if (input.path === input.destination)
    throw new ProjectError('project_file_exists', '目标位置已存在同名文件或文件夹。');
  if (projectPathContains(input.path, input.destination))
    throw new ProjectError('project_file_invalid_path', '不能将文件夹复制到自身内部。');
  const plan = planProjectTreeMove(state, input);
  const files = state.files.filter((file) => projectPathContains(input.path, file.path));
  if (
    files.some((file) => file.sizeBytes > PROJECT_FILE_MAX_BYTES) ||
    state.files.length + files.length > PROJECT_FILE_MAX_FILES ||
    [...state.files, ...files].reduce((total, file) => total + file.sizeBytes, 0) >
      PROJECT_FILE_MAX_TOTAL_BYTES
  )
    throw new ProjectError('project_file_quota', '复制后项目文件数量或大小超过上限。');
  const directories = [...projectTreeNodes(state)]
    .filter(([path, kind]) => kind === 'directory' && projectPathContains(input.path, path))
    .map(([path]) => input.destination + path.slice(input.path.length));
  for (const path of directories) requireProjectTreePath(path);
  return { ...plan, directoryPaths: directories };
}
