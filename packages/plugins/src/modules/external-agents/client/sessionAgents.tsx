import { useMemo, type ReactNode } from 'react';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Link } from 'react-router-dom';
import { composerAgentToken, composerTokenIndex } from '@keeco/components/advanced/composerTags';
import {
  externalAgentDirectoryProviderSchema,
  externalAgentNames,
  externalAgentSelectionSchema,
  type NativeAgentSource,
  type ProjectView,
  type SessionTaskMode,
  type ExternalAgentSelection
} from '@keeco/contracts';
import { externalAgentProfile } from '@keeco/shared/assets/logos/coding-agents';
import { useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { apiGet } from '@keeco/shared/api/client';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { externalAgentDisplay, externalAgentOptions } from './externalAgentPresentation';
import { useExternalAgents } from './hooks/useExternalAgents';

export function nativeAgent(source: NativeAgentSource) {
  return { id: `external:${source.provider}`, name: externalAgentNames[source.provider] };
}

export function nativeProfile(source: NativeAgentSource) {
  return externalAgentProfile(source.provider);
}

export function externalAgentProvider(agentId?: string) {
  return agentId?.startsWith('external:')
    ? externalAgentSelectionSchema.safeParse(agentId.slice('external:'.length)).data
    : undefined;
}

type Delegation = { externalAgent?: ExternalAgentSelection; externalProjectGrantId?: string };

export function useDelegatedAgents({
  signedIn,
  local,
  browsingAgents,
  agentId,
  mention,
  nativeHistory,
  sessionId,
  getProject,
  projectMessage,
  settingsHref
}: {
  signedIn: boolean;
  local: boolean;
  browsingAgents: boolean;
  agentId?: string;
  mention: boolean;
  nativeHistory?: NativeAgentSource | null;
  sessionId?: string;
  getProject?: (id: string) => Promise<{ project: ProjectView }>;
  projectMessage?: (error: unknown) => string;
  settingsHref: (selection: {
    external: string;
    directoryProject?: string;
    directorySession?: string;
  }) => string;
}) {
  const externalProvider = externalAgentProvider(agentId);
  const language = useInterfaceLanguage();
  const registered = useProtocolAgents(
    browsingAgents || (signedIn && !!agentId?.startsWith('external:registered:'))
  );
  const externalAgents = useExternalAgents(
    signedIn && local && !!(mention || externalProvider || nativeHistory),
    'execution',
    false
  );

  const choices = useMemo(
    () => [
      ...(registered.query.data ?? []).map((agent) => ({
        id: 'external:registered:' + agent.id,
        name: agent.name,
        badge: agent.protocol
      })),
      ...externalAgentOptions(externalAgents.data?.agents ?? [])
    ],
    [registered.query.data, externalAgents.data?.agents, language]
  );
  function prepare({
    text,
    reviewedPlan,
    plainText,
    command,
    taskMode,
    currentProjectId,
    isCurrent,
    setNotice
  }: {
    text: string;
    reviewedPlan: boolean;
    plainText: boolean;
    command: boolean;
    taskMode?: SessionTaskMode;
    currentProjectId: string | null;
    isCurrent: () => boolean;
    setNotice: (content: ReactNode) => void;
  }): Delegation | undefined | Promise<Delegation | undefined> {
    if (!reviewedPlan && taskMode && taskMode !== 'execute' && externalProvider) {
      setNotice(interfaceCopy('所选本地智能体暂不支持问答或计划模式，请移除命令后重试。'));
      return;
    }
    if (nativeHistory && !nativeHistory.resumeSupported) {
      setNotice(
        interfaceCopy('此智能体的原有会话暂不支持在 KeeCo 中继续发送，请在原应用中继续或新建会话。')
      );
      return;
    }
    if (nativeHistory && externalProvider !== nativeHistory.provider) {
      setNotice(interfaceCopy('继续这段会话需要选择原智能体；使用其他智能体请新建会话。'));
      return;
    }
    // An explicit mention from an older draft must not fall through to the default model.
    const mention = text.trimStart().toLocaleLowerCase();
    const unavailableAgent = externalAgents.data?.agents.find(
      (agent) =>
        !agent.available &&
        (agent.provider === externalProvider ||
          (!agentId &&
            !reviewedPlan &&
            mention.startsWith('@') &&
            [externalAgentDisplay(agent).name, ...agent.aliases].some(
              (name) =>
                composerTokenIndex(mention, composerAgentToken(name).toLocaleLowerCase()) === 0
            )))
    );
    if (unavailableAgent) {
      setNotice(
        <>
          {interfaceCopy('所选智能体当前不可用。任务内容已保留。')}{' '}
          <Link to={settingsHref({ external: unavailableAgent.provider })}>
            {interfaceCopy('打开智能体设置')}
          </Link>
        </>
      );
      return;
    }
    if (externalProvider && (!plainText || (command && taskMode !== 'execute'))) {
      setNotice(
        interfaceCopy('外部智能体请单独发送文本任务；移除附加资源与插件，并作为下一轮发送。')
      );
      return;
    }

    const directoryProvider = externalAgentDirectoryProviderSchema.safeParse(externalProvider).data;
    if (directoryProvider && (currentProjectId || nativeHistory)) {
      return getDirectoryGrant(directoryProvider);
    }
    return externalProvider ? { externalAgent: externalProvider } : {};

    async function getDirectoryGrant(provider: NonNullable<typeof directoryProvider>) {
      const directorySession = nativeHistory ? sessionId : undefined;
      const directoryProject = !directorySession ? (currentProjectId ?? undefined) : undefined;
      try {
        if (currentProjectId && !getProject) {
          if (isCurrent()) setNotice(interfaceCopy('当前入口不可用。'));
          return;
        }
        const project =
          currentProjectId && getProject ? (await getProject(currentProjectId)).project : undefined;
        if (!isCurrent()) return;
        if (
          nativeHistory &&
          project &&
          (project.localFolder?.path ??
            (project.folderRevision ? undefined : nativeHistory.projectPath)) !==
            nativeHistory.projectPath
        ) {
          setNotice(
            interfaceCopy(
              '项目文件夹已变更或解除关联，无法沿用原会话目录。请恢复原目录关联或新建会话。'
            )
          );
          return;
        }
        if (nativeHistory || project?.localFolder || project?.externalAgent?.projectPath) {
          const { grant } = await apiGet<{ grant: { id: string } | null }>(
            `/api/v1/external-agents/${provider}/projects/active`,
            {
              query: sessionId ? { sessionId } : { projectId: directoryProject }
            }
          );
          if (!isCurrent()) return;
          if (!grant) {
            setNotice(
              <>
                {interfaceCopy('请在智能体管理中授权访问此目录。任务内容已保留。')}{' '}
                <Link
                  to={settingsHref({
                    external: provider,
                    directoryProject,
                    directorySession
                  })}
                >
                  {interfaceCopy('打开智能体设置')}
                </Link>
              </>
            );
            return;
          }
          return { externalAgent: externalProvider, externalProjectGrantId: grant.id };
        }
        return { externalAgent: externalProvider };
      } catch (cause) {
        if (isCurrent()) setNotice(projectMessage?.(cause) ?? interfaceCopy('当前入口不可用。'));
        return;
      }
    }
  }
  return {
    choices,
    loading: registered.query.isLoading || externalAgents.loading,
    prepare,
    goalDisabledReason:
      externalProvider || nativeHistory ? interfaceCopy('外部智能体会话暂不支持目标') : undefined,
    compactDisabledReason: externalProvider
      ? interfaceCopy('外部智能体会话暂不支持压缩')
      : undefined,
    modelLabel: externalProvider ? interfaceCopy('沿用智能体模型') : undefined,
    taskMode: externalProvider ? ('execute' as const) : undefined,
    unavailableModes: externalProvider
      ? {
          ask: interfaceCopy('所选本地智能体暂不支持问答模式'),
          plan: interfaceCopy('所选本地智能体暂不支持计划模式')
        }
      : undefined,
    historyControls: (historyState: string | undefined, refresh: () => unknown) =>
      historyState === 'unavailable' ? (
        <ControlButton
          type="text"
          title={interfaceCopy('原生会话记录读取失败，点击重新加载')}
          onClick={() => void refresh()}
        >
          {interfaceCopy('重新加载会话记录')}
        </ControlButton>
      ) : null
  };
}
