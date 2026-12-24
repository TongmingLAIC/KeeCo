import type {
  ApprovalPresentation,
  CallPresentation
} from '@keeco/shared/pluginUI/callPresentation';
import { record } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { currentCapabilityId, projectFilePathSchema } from '@keeco/contracts';
export const workspaceApproval: ApprovalPresentation = {
  describe({ tool, view, reason }) {
    const file = record(view.input);
    if (
      typeof tool === 'string' &&
      currentCapabilityId(tool) === 'workspace.files.write' &&
      typeof file?.path === 'string' &&
      typeof file.content === 'string' &&
      typeof file.expectedVersion === 'number'
    ) {
      return {
        action: view.label,
        target: file.path,
        category: 'edit',
        inheritMode: true,
        reason,
        changes: [
          file.expectedVersion === 0 ? interfaceCopy('新建文件') : interfaceCopy('替换文件内容'),
          interfaceCopy('文件版本发生变化时，本次写入将被拒绝。')
        ],
        fileContent: file.content,
        more: 0
      };
    }
  }
};

function savedFile(itemId: string, callResult: unknown) {
  const file = record(record(callResult)?.file);
  if (!file || file.lifecycle !== 'alive') return;
  const { path, version, digest } = file;
  if (
    typeof path !== 'string' ||
    !projectFilePathSchema.safeParse(path).success ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof digest !== 'string' ||
    !/^(?:sha256:)?[a-f0-9]{64}$/.test(digest)
  )
    return;
  return { itemId, path, version, digest };
}

function changedPath(
  result: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined
) {
  return projectFilePathSchema.safeParse(record(result?.file)?.path ?? result?.path ?? args?.path)
    .data;
}

export const workspaceCalls: CallPresentation = {
  tools: {
    'workspace.files.write': { clause: 'change', file: 'write', savedFile, changedPath },
    'workspace.files.edit': { clause: 'change', file: 'edit', savedFile, changedPath },
    'workspace.files.remove': { clause: 'change', file: 'remove', changedPath },
    'workspace.files.remove_node': {
      clause: 'change',
      file: 'remove',
      changedPath: (result, args) =>
        result?.kind === 'file' ? changedPath(result, args) : undefined
    },
    'workspace.files.read': {
      clause: 'explore',
      file: 'read',
      readPath: (path) => projectFilePathSchema.safeParse(path).data
    },
    'workspace.files.list': { clause: 'explore', file: 'list' },
    'workspace.files.glob': {
      clause: 'explore',
      matches(result, language) {
        return Array.isArray(result?.paths)
          ? interfaceCopy('{{v0}} 个文件', { v0: result.paths.length }, language)
          : undefined;
      }
    },
    'workspace.files.search': {
      clause: 'explore',
      matches(result, language) {
        return Array.isArray(result?.hits)
          ? interfaceCopy('{{v0}} 个匹配{{v1}}', { v0: result.hits.length, v1: '' }, language)
          : undefined;
      }
    }
  }
};
