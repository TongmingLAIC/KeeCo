import { createHash } from 'node:crypto';
import { ProjectError } from './project-errors.js';
import {
  PROJECT_FILE_MAX_BYTES,
  PROJECT_FILE_MAX_FILES,
  PROJECT_FILE_MAX_TOTAL_BYTES
} from './project-file-content.js';
import {
  projectPathContains,
  projectPathParents,
  projectTreeNodes,
  requireProjectTreePath,
  requireProjectTreeRevision,
  type ProjectTreeState
} from './project-file-tree.js';

/** An in-memory copy of an observed subtree. Only resource owners construct it;
 * bytes and source identities never travel through the browser clipboard. */
export interface ProjectTreeTransfer {
  source: string;
  sourceLocation?: string;
  nodes: { path: string; kind: 'file' | 'directory'; mode: number; content?: Buffer }[];
}
export function validateProjectTreeTransfer(snapshot: ProjectTreeTransfer, destination: string) {
  return validateTransfer(snapshot, destination);
}
/** Root import strips the transport-only root before applying project path limits. */
export function validateProjectRootTransfer(snapshot: ProjectTreeTransfer) {
  if (snapshot.nodes[0]?.kind !== 'directory')
    throw new ProjectError('project_file_invalid_path', '项目导入必须是文件夹。');
  const plan = validateTransfer(snapshot, null);
  return { ...plan, nodes: plan.nodes.slice(1) };
}
function validateTransfer(snapshot: ProjectTreeTransfer, destination: string | null) {
  requireProjectTreePath(snapshot.source);
  if (destination !== null) requireProjectTreePath(destination);
  if (
    !snapshot.nodes.length ||
    snapshot.nodes.length > 10_000 ||
    snapshot.nodes[0]?.path !== snapshot.source
  )
    throw new ProjectError('project_file_quota', '文件夹条目超过复制上限。');
  const known = new Map<string, 'file' | 'directory'>();
  let files = 0,
    bytes = 0;
  const nodes = snapshot.nodes.map((node) => {
    const root = node.path === snapshot.source;
    const path =
      destination === null
        ? root
          ? ''
          : node.path.slice(snapshot.source.length + 1)
        : destination + node.path.slice(snapshot.source.length);
    if (destination !== null) requireProjectTreePath(node.path);
    if (path || destination !== null) requireProjectTreePath(path);
    if (
      !projectPathContains(snapshot.source, node.path) ||
      known.has(node.path) ||
      (node.path !== snapshot.source &&
        known.get(projectPathParents(node.path).at(-1)!) !== 'directory')
    )
      throw new ProjectError('project_file_invalid_path', '复制的目录结构无效。');
    if (!Number.isInteger(node.mode) || node.mode < 0 || node.mode > 0o777)
      throw new ProjectError('project_file_invalid_path', '文件权限无效。');
    known.set(node.path, node.kind);
    if (node.kind === 'file') {
      if (!node.content || node.content.length > PROJECT_FILE_MAX_BYTES)
        throw new ProjectError('project_file_too_large', '文件超过 1 MiB 复制上限。');
      files++;
      bytes += node.content.length;
    }
    return { ...node, path };
  });
  if (files > PROJECT_FILE_MAX_FILES || bytes > PROJECT_FILE_MAX_TOTAL_BYTES)
    throw new ProjectError('project_file_quota', '复制内容超过 2000 文件 / 32 MiB 上限。');
  return { nodes, files, bytes, kind: snapshot.nodes[0]!.kind };
}
export function buildProjectTreeTransfer(
  state: ProjectTreeState,
  input: { path: string; expectedRevision: string },
  contents: Map<string, Buffer>
): ProjectTreeTransfer {
  requireProjectTreeRevision(state, input.path, input.expectedRevision);
  const snapshot: ProjectTreeTransfer = {
    source: input.path,
    nodes: [...projectTreeNodes(state)]
      .filter(([path]) => projectPathContains(input.path, path))
      .sort(([a], [b]) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      .map(([path, kind]) => {
        const content = contents.get(path);
        if (
          kind === 'file' &&
          (!content ||
            createHash('sha256').update(content).digest('hex') !==
              state.files.find((file) => file.path === path)?.digest)
        )
          throw new ProjectError('project_file_version_conflict', '源文件已变化，请重新复制。');
        return {
          path,
          kind,
          mode: kind === 'directory' ? 0o755 : 0o644,
          ...(content ? { content } : {})
        };
      })
  };
  validateProjectTreeTransfer(snapshot, input.path);
  return snapshot;
}
export function planProjectTreeImport(
  state: Omit<ProjectTreeState, 'files'> & {
    files: (ProjectTreeState['files'][number] & { sizeBytes: number })[];
  },
  snapshot: ProjectTreeTransfer,
  destination: string
) {
  const plan = validateProjectTreeTransfer(snapshot, destination);
  const nodes = projectTreeNodes(state);
  if (nodes.has(destination))
    throw new ProjectError('project_file_exists', '目标位置已存在同名文件或文件夹。');
  const parent = projectPathParents(destination).at(-1);
  if (parent && nodes.get(parent) !== 'directory')
    throw new ProjectError('project_file_not_found', '目标文件夹不存在。');
  if (
    state.files.length + plan.files > PROJECT_FILE_MAX_FILES ||
    state.files.reduce((sum, file) => sum + file.sizeBytes, 0) + plan.bytes >
      PROJECT_FILE_MAX_TOTAL_BYTES
  )
    throw new ProjectError('project_file_quota', '复制后项目文件数量或大小超过上限。');
  return plan;
}
