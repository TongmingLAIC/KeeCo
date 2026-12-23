import { authSubjectId } from '@keeco/shared/auth/subject';
import { useUserDefaultModel } from '../../shared/hooks/useUserDefaultModel';
import { useSessionPlugins } from '../plugins/catalog/useSessionPlugins';
import type { SessionPluginSelection } from '@keeco/contracts';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { CollaborationRuntimeStatus } from '@keeco/shared/api/types/collaborationRuntime';
import type { EntryContextOption } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import {
  AgentInputComposer,
  ATTACHMENT_ONLY_MESSAGE,
  composerAttachmentPreviewUrl,
  type AgentInputComposerAgent,
  type AgentInputComposerAttachment,
  type AgentInputComposerFeatures
} from '@keeco/components/advanced';
import type { ComposerParticipant } from '../pages/agentComposerContext';
import { useUserTaskDefaults } from '../pages/userTaskDefaults';
import { EntryModeControl, type EntryMode } from './EntryModeControl';
import { EntryContextControl } from './EntryContextControl';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { useModelSetupPrompt } from '../onboarding/useModelSetupPrompt';

export interface AgentConversationEntryProps {
  className?: string;
  placeholder?: string;
  /** Quick-start prompts; picking one seeds the composer for editing. */
  suggestions?: readonly string[];
  agents?: AgentInputComposerAgent[];
  agentsLoading?: boolean;
  features?: Partial<AgentInputComposerFeatures>;
  /** Agent the hand-off targets when the composer has no explicit selection. */
  defaultAgentId?: string;
}

/**
 * Thin hand-off adapter for pages that want the homepage composer.
 * The DOM, styles, menus and interaction rules all live in AgentInputComposer.
 */
const useRuntimeStatus =
  optionalContribution<(enabled: boolean) => CollaborationRuntimeStatus>(
    'entry.runtimeStatus',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/entry.runtimeStatus.ts',
      { eager: true, import: 'default' }
    )
  ) ?? (() => undefined);

export function AgentConversationEntry({
  agents = [],
  agentsLoading = false,
  className,
  defaultAgentId,
  features,
  placeholder,
  suggestions = []
}: AgentConversationEntryProps) {
  const navigate = useNavigate();
  const { user, status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const signedIn = status === 'authenticated';
  const runtimeStatus = useRuntimeStatus(signedIn);
  const [defaults, updateDefaults] = useUserTaskDefaults();
  const defaultModel = useUserDefaultModel();
  const [modelId, setModelId] = useState('auto');
  const [modelSetupOpen, setModelSetupOpen, automaticModelSetup] = useModelSetupPrompt(
    authSubjectId(user),
    signedIn &&
      modelId === 'auto' &&
      defaultModel.isSuccess &&
      !defaultModel.data?.available &&
      (!defaultModel.data?.defaultModelId || defaultModel.data.defaultModelId === 'auto')
  );
  const models = useSelfExecutionModels({
    enabled: signedIn,
    includePersonalProviders: true,
    scopeKey: authSubjectId(user),
    selectedModelId:
      modelId === 'auto' ? (defaultModel.data?.effectiveModelId ?? undefined) : modelId
  });
  const [value, setValue] = useState('');
  const [plugins, setPlugins] = useState<SessionPluginSelection[]>([]);
  const sessionPlugins = useSessionPlugins(plugins, setPlugins);
  const [selectedParticipants, setSelectedParticipants] = useState<ComposerParticipant[]>([]);
  const [entryMode, setEntryMode] = useState<EntryMode>('smart');
  const [entryContext, setEntryContext] = useState<EntryContextOption[]>([]);
  const [knowledgeIds, setKnowledgeIds] = useState<string[]>([]);
  const [contextOpen, setContextOpen] = useState(false);
  const [attachments, setAttachments] = useState<AgentInputComposerAttachment[]>([]);
  const pendingFilesRef = useRef(new Map<string, File>());

  function addFiles(files: File[]) {
    if (!files.length) return;
    setAttachments((current) => {
      const next = [...current];
      files.forEach((file, index) => {
        const localId = `${file.name}-${file.lastModified}-${file.size}-${current.length + index}`;
        pendingFilesRef.current.set(localId, file);
        next.push({
          localId,
          name: file.name,
          mediaType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          state: 'ready',
          previewUrl: composerAttachmentPreviewUrl(file)
        });
      });
      return next;
    });
  }

  const [pluginFailure, setPluginFailure] = useState<string>();
  async function submit() {
    const files = [...pendingFilesRef.current.values()];
    const prompt =
      value.trim() ||
      (files.length ? ATTACHMENT_ONLY_MESSAGE : sessionPlugins.control.selectionPrompt);
    if (!prompt) return;
    if (!signedIn && entryMode === 'explicit') {
      requestLogin('missing');
      return;
    }
    if (entryMode === 'explicit' && !entryContext.length && !knowledgeIds.length && !files.length) {
      setContextOpen(true);
      return;
    }
    let currentPlugins: SessionPluginSelection[];
    try {
      currentPlugins = await sessionPlugins.validate();
      setPluginFailure(undefined);
    } catch (error) {
      setPluginFailure(error instanceof Error ? error.message : '请重新检查所选插件。');
      return;
    }
    const params = new URLSearchParams({ prompt, contextPolicy: entryMode });
    if (entryMode === 'explicit') knowledgeIds.forEach((id) => params.append('knowledge', id));
    if (!selectedParticipants.length && defaultAgentId) params.set('id', defaultAgentId);
    navigate(
      { pathname: '/agent', search: `?${params.toString()}` },
      {
        state: {
          composerOptions: { ...defaults, modelId },
          files,
          participants: selectedParticipants,
          entryContext: entryMode === 'explicit' ? entryContext : [],
          sessionPlugins: currentPlugins,
          sendOnArrival: true
        }
      }
    );
  }

  return (
    <>
      <AgentInputComposer
        className={className}
        value={value}
        onValueChange={setValue}
        pluginControl={sessionPlugins.control}
        alert={
          pluginFailure
            ? { message: pluginFailure, onDismiss: () => setPluginFailure(undefined) }
            : undefined
        }
        onSubmit={submit}
        headerActionsAlign="start"
        headerActions={
          <div className="entry-toolbar">
            <EntryModeControl
              value={entryMode}
              onChange={(mode) => {
                setEntryMode(mode);
                if (mode === 'explicit') {
                  if (signedIn) setContextOpen(true);
                  else requestLogin('missing');
                }
              }}
            />
            {entryMode === 'explicit' ? (
              <EntryContextControl
                value={entryContext}
                onChange={setEntryContext}
                knowledgeIds={knowledgeIds}
                onKnowledgeChange={setKnowledgeIds}
                open={contextOpen}
                onOpenChange={setContextOpen}
                disabled={!signedIn}
              />
            ) : null}
          </div>
        }
        placeholder={placeholder}
        features={features}
        suggestions={suggestions}
        connection={
          signedIn && runtimeStatus
            ? {
                status: runtimeStatus,
                label: collaborationRuntimeStatusLabel(runtimeStatus)
              }
            : undefined
        }
        agents={agents}
        agentsLoading={agentsLoading}
        selectedParticipants={selectedParticipants}
        onSelectedParticipantsChange={setSelectedParticipants}
        attachments={attachments}
        onFilesSelected={addFiles}
        onAttachmentRemove={(localId) => {
          pendingFilesRef.current.delete(localId);
          setAttachments((current) => current.filter((item) => item.localId !== localId));
        }}
        permission={defaults.permission}
        onPermissionChange={(permission) => updateDefaults({ permission })}
        onOpenPermissionDocs={() => window.location.assign('/docs/')}
        models={models.data ?? []}
        modelProviders={models.providers}
        modelProvidersError={models.providersError}
        onModelProvidersReload={models.reloadProviders}
        onModelProviderSelect={models.loadProviderModels}
        modelsLoading={models.isFetching}
        modelsError={models.error ? '模型列表加载失败，请重试。' : undefined}
        modelUnavailableReason={modelId === 'auto' ? defaultModel.errorMessage : undefined}
        onModelsConfigure={() =>
          signedIn ? navigate('/settings/models?tab=services') : requestLogin('manual')
        }
        onModelsReload={() => {
          void models.refetch();
          models.reloadProviders();
          void defaultModel.refetch();
        }}
        modelId={signedIn ? modelId : 'auto'}
        defaultModelLabel={defaultModel.label}
        defaultModelId={defaultModel.data?.effectiveModelId ?? undefined}
        defaultModelPending={defaultModel.isLoading}
        defaultModelOrigin={defaultModel.data?.modelOrigin}
        onModelChange={setModelId}
        thinking={defaults.thinking}
        onThinkingChange={(thinking) => updateDefaults({ thinking })}
        speed={defaults.speed}
        onSpeedChange={(speed) => updateDefaults({ speed })}
      />
      {modelSetupOpen && (
        <DefaultModelSetup
          firstUse={automaticModelSetup}
          draft={value}
          onClose={() => setModelSetupOpen(false)}
        />
      )}
    </>
  );
}

function collaborationRuntimeStatusLabel(status: CollaborationRuntimeStatus): string {
  switch (status) {
    case 'connected':
      return '已连接';
    case 'connecting':
      return '正在连接';
    case 'degraded':
      return '连接正常，实时订阅恢复中';
    case 'reconnecting':
      return '正在重连';
    default:
      return '连接不可用';
  }
}
