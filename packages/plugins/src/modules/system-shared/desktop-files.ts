import { z } from 'zod';
import {
  projectFilePathSchema,
  type DesktopFileDelivery,
  type PluginDeclaration
} from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionToolContext } from '../tool-context.js';
import {
  desktopFileOperations,
  desktopFileToolIds,
  isDesktopFileTool,
  localPathSearchId,
  type DesktopFileToolId,
  type DesktopToolDisplay
} from './desktop-file-copy.js';
import type { BuiltinToolContribution } from '../types.js';

export { desktopFileToolIds, isDesktopFileTool, type DesktopFileToolId, type DesktopToolDisplay };
export { localPathSearchTool } from './local-path-search.js';

type Action = DesktopFileDelivery['action'];
export const localPathSearchGuidance =
  '按名称查找本机文件或文件夹时，使用可用的 local.paths.search，按实际检索范围和匹配路径回答。用户还要打开文件时，定位后使用当前可用且获准的桌面操作，确认打开成功后再告诉用户。若无法代为打开，给出已核实的路径和打开方法。';

function verdict(label: string, en: string, warning = false) {
  return {
    sessionOutcome: {
      label,
      ...(warning ? { tone: 'warning' } : {}),
      i18n: { defaultLocale: 'zh-CN', translations: { en: { label: en } } }
    }
  };
}

/** The call can complete even when the owner cancels or the original changes. */
export function desktopFilePresentation(id: DesktopFileToolId) {
  return (_args: unknown, value: unknown) => {
    const result = value as Record<string, unknown> | null;
    if (result?.operation === id) {
      if (result.status === 'cancelled') return verdict('已取消', 'Cancelled', true);
      if (result.status === 'changed')
        return verdict('原文件已变化，未继续操作', 'File changed. Action stopped.', true);
      if (id === 'os.files.inspect' && result.status === 'inspected')
        return verdict('已核对文件信息', 'File details checked');
      if (id === 'os.files.reveal' && result.status === 'revealed')
        return verdict('已在文件管理器中定位', 'Revealed in file manager');
      if (id === 'os.files.open' && result.status === 'opened')
        return verdict('已交给默认应用', 'Handed off to the default app');
      if (id === 'os.share.file' && result.status === 'opened')
        return result.platform === 'linux'
          ? verdict(
              '已打开邮件草稿，发送结果未知',
              'Opened email draft. Sending unconfirmed.',
              true
            )
          : verdict(
              '已打开分享菜单，发送结果未知',
              'Opened share menu. Sending unconfirmed.',
              true
            );
    }
    return verdict('结果待核对', 'Result unverified', true);
  };
}

export const toolActions = {
  'os.files.inspect': 'inspect',
  'os.files.open': 'open',
  'os.files.reveal': 'reveal',
  'os.share.file': 'share'
} as const satisfies Record<DesktopFileToolId, Action | 'inspect'>;

export function desktopFileProfile(
  declaration: Extract<PluginDeclaration, { specVersion: '1.1' }>
) {
  const tools = new Map<DesktopFileToolId, DesktopToolDisplay>();
  const declared = declaration.capabilities;
  const owned = (['open', 'reveal', 'export', 'share'] as const).filter((action) =>
    declared.some(
      (item) =>
        item.id === 'file.' + action &&
        item.permissions.some(
          (permission) => permission.resourceType === 'files' && permission.action === 'files.read'
        ) &&
        (action !== 'reveal' ||
          item.permissions.some(
            (permission) =>
              permission.resourceType === 'files' && permission.action === 'files.list'
          ))
    )
  );
  for (const item of declared) {
    if (!isDesktopFileTool(item.id)) continue;
    const action = toolActions[item.id];
    if (
      tools.has(item.id) ||
      !owned.includes(action === 'inspect' ? 'reveal' : action) ||
      !['sessions', 'projects'].every((domain) =>
        item.permissions.some(
          (permission) =>
            permission.resourceType === domain && permission.action === domain + '.files.read'
        )
      ) ||
      item.effect !== (action === 'inspect' ? 'none' : 'external-unknown')
    )
      throw new Error('desktop_workspace_operation_invalid');
    tools.set(item.id, {
      provider: {
        zh: declaration.displayName,
        en: declaration.translations?.en?.displayName ?? declaration.displayName
      },
      operation: item.title
    });
  }

  const paths = declared.find((item) => item.id === localPathSearchId);
  if (
    paths &&
    (paths.kind !== 'session' ||
      paths.effect !== 'none' ||
      !paths.permissions.some(
        (p) => p.resourceType === 'sessions' && p.action === 'sessions.files.read'
      ))
  )
    throw new Error('desktop_path_search_invalid');
  return {
    owned,
    tools,
    search: paths && {
      provider: {
        zh: declaration.displayName,
        en: declaration.translations?.en?.displayName ?? declaration.displayName
      },
      operation: paths.title
    }
  };
}

export function localWorkspaceSession(run: RunRecord) {
  const principal = run.input.principal;
  const session = run.input.sessionContext;
  return Boolean(
    run.executionKind === 'harness' &&
    run.binding &&
    session &&
    principal?.subject.kind === 'user' &&
    principal.source === 'trusted-local' &&
    principal.localOwnerAuthentication &&
    !principal.peerAccess &&
    !principal.delegatedBy &&
    !run.parentRunId &&
    !session.parentRunId &&
    !run.binding.agent &&
    !run.binding.agentDebug &&
    !run.binding.catalogConsultation
  );
}

export const desktopFileDeclaration = {
  resourcePermission: 'projects.files.read',
  schema: z.strictObject({
    path: projectFilePathSchema.refine((path) => !/^[A-Za-z]:/u.test(path), {
      message: 'Use a path relative to the selected folder.'
    }),
    expectedVersion: z.number().int().positive().optional()
  })
} as const;

export function desktopFileTools(
  invoke: (
    id: DesktopFileToolId,
    ...args: Parameters<BuiltinToolContribution['run']>
  ) => ReturnType<BuiltinToolContribution['run']>
): BuiltinToolContribution[] {
  return desktopFileToolIds.map((id) => ({
    id,
    schema: desktopFileDeclaration.schema,
    presentationMeta: desktopFilePresentation(id),
    description:
      desktopFileOperations[id] +
      ' Use a path relative to that directory. Pass expectedVersion from os.files.inspect or workspace.files.read to detect changes.',
    ...(id === 'os.files.inspect'
      ? {
          sideEffect: 'none' as const,
          activity: 'tool' as const,
          taskReadScope: 'session-folder' as const
        }
      : { sideEffect: 'external-unknown' as const }),
    async run(input, run, signal, dispatch) {
      if (
        !localWorkspaceSession(run) ||
        !dispatch?.native ||
        dispatch.native.runId !== run.id ||
        dispatch.native.callId !== 'tool:' + dispatch.callId
      )
        throw new Error('desktop_file_session_required');
      sessionToolContext(run, dispatch);
      signal?.throwIfAborted();
      return invoke(id, desktopFileDeclaration.schema.parse(input), run, signal, dispatch);
    }
  }));
}
