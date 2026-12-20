import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  AgentInputComposer,
  type AgentInputComposerProps
} from '@keeco/components/advanced/AgentInputComposer';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { useContext, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { SessionInstallationsContext } from '@keeco/shared/pluginUI/sessionExtensions';
import { ComposerClientsContext, usePluginClients } from '../plugins/clientActivation';

function useComposerDecorations(scope: string | undefined, remote: boolean) {
  const { account, modules } = useContext(ComposerClientsContext);
  const [opened, setOpened] = useState<string[]>([]);
  const ids: string[] = [];
  const actions = (remote ? [] : modules).map(({ installationId, generation, moduleId }) => {
    const key = JSON.stringify([account, scope, installationId, generation]);
    const active = opened.includes(key);
    if (active) ids.push(installationId);
    return {
      id: 'composer-client-' + installationId,
      label: interfaceCopy(active ? '关闭' : '打开') + ' ' + moduleId,
      description: interfaceCopy('会话插件'),
      icon: Puzzle,
      onSelect: () =>
        setOpened((previous) =>
          previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key]
        )
    };
  });
  usePluginClients(ids);
  return { actions, ids };
}

function splitCommand(value: string, commands: AgentInputComposerProps['commands']) {
  for (const command of commands ?? []) {
    if (command.placement !== 'leading') continue;
    const token = command.command ?? `/${command.id}`;
    if (!value.startsWith(token) || !/^\s/.test(value.slice(token.length))) continue;
    return { item: command, token, text: value.slice(token.length).replace(/^[ \t]/, '') };
  }
  return undefined;
}

/** Shared input surface for persisted sessions and transient authoring conversations. */
export default function SessionComposerInput(
  props: AgentInputComposerProps & {
    remote?: boolean;
    clientScope?: string;
    remoteAttachments?: boolean;
    remoteOptions?: Partial<AgentInputComposerProps> | undefined;
    /** Dock bridge forwarded to `session.composer.dock` contributions; remote stays disabled. */
    composerDock?: {
      prefill: (
        text: string,
        attach?: {
          selection: import('@keeco/contracts').SessionPluginSelection;
          operations: string[];
        }
      ) => void;
      openTool?: (kind: 'browser') => void;
    };
  }
) {
  useInterfaceLanguage();
  const installations = useContext(SessionInstallationsContext);
  const decorations = useComposerDecorations(props.clientScope, !!props.remote);
  // Persist and submit the canonical wire value. Only its presentation is split,
  // so reloading a draft restores the selection without a second source of state.
  const selected = props.remote ? undefined : splitCommand(props.value, props.commands);
  const remoteProps: Partial<AgentInputComposerProps> = props.remote
    ? {
        permissionStatus: 'remote',
        commands: [],
        capabilities: [],
        extensionActions: [],
        slotActions: [],
        onConfigureActions: undefined,
        agents: [],
        models: [],
        modelProviders: [],
        onModelsConfigure: undefined,
        onModelsReload: undefined,
        onModelProviderSelect: undefined,
        onModelProvidersReload: undefined,
        modelProvidersError: undefined,
        automaticModelMode: undefined,
        modelParameters: undefined,
        onModelParameterChange: undefined,
        onThinkingChange: undefined,
        onSpeedChange: undefined,
        modelsLoading: false,
        modelExpired: false,
        pluginControl: undefined,
        runtimeModes: undefined,
        selectedParticipants: [],
        onFilesSelected: props.remoteAttachments ? props.onFilesSelected : undefined,
        attachments: props.attachments ?? [],
        inputContext: undefined,
        contextControls: undefined,
        headerActions: undefined,
        leadingChrome: undefined,
        modelUnavailableReason: undefined,
        modelsError: undefined,
        compact: undefined,
        taskMode: undefined,
        ...props.remoteOptions,
        placeholder: props.inputDisabled ? props.placeholder : interfaceCopy('输入消息…')
      }
    : {};
  return (
    <AgentInputComposer
      {...props}
      extensionActions={
        decorations.actions.length
          ? [...(props.extensionActions ?? []), ...decorations.actions]
          : props.extensionActions
      }
      {...remoteProps}
      leadingChrome={
        props.remote ? undefined : (
          <>
            {props.leadingChrome}
            <SessionInstallationsContext.Provider value={[...installations, ...decorations.ids]}>
              <PluginSurface
                slot="session.composer.dock"
                composerPrefill={props.composerDock?.prefill}
                composerToolOpen={props.composerDock?.openTool}
              />
            </SessionInstallationsContext.Provider>
          </>
        )
      }
      value={selected?.text ?? props.value}
      onValueChange={(text) =>
        props.onValueChange(
          selected && !splitCommand(text, props.commands) ? `${selected.token} ${text}` : text
        )
      }
      selectedCommand={
        selected
          ? {
              item: selected.item,
              onRemove: () => props.onValueChange(selected.text)
            }
          : undefined
      }
      // Disable legacy prompt templates; registered commands remain available in / and +.
      features={
        props.remote
          ? {
              suggestions: false,
              extensions: Boolean(props.remoteAttachments || props.remoteOptions?.taskMode),
              runtimeModes: false,
              files: Boolean(props.remoteAttachments),
              agents: false,
              quickCommands: false,
              permission: true,
              model: Boolean(props.remoteOptions?.taskMode),
              pluginActions: !props.inputDisabled,
              submit: true
            }
          : { ...props.features, quickCommands: false }
      }
      actionLayout="single"
      submitLabel={props.submitLabel ?? interfaceCopy('发送')}
    />
  );
}
