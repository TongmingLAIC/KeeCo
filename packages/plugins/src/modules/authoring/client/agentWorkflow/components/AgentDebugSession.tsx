import { localizedAssetField } from '@keeco/contracts';

import { useContext, useMemo } from 'react';
import {
  AgentDebugConversationContext,
  type SessionAgentDebugConversationProps
} from '@keeco/shared/pluginUI/agentDebug';
import type { AgentSpec } from '@keeco/contracts/graph-definition';
import type { AuthorizedModelAuthoringView } from '@keeco/shared/api';
import type { PluginProviderSelection } from '@keeco/shared/api/types/agentLifecycle';
import {
  isUnresolvedStudioModelDependency,
  readModelDependencyId
} from '../model/conversationalTemplate';

export interface AgentDebugSessionProps {
  agentId?: string;
  tenantId: string;
  spec: AgentSpec;
  boundWorkflowId?: string;
  avatarUrl?: string;
  models: AuthorizedModelAuthoringView[];
  allowDraftConversation?: boolean;
  dirty?: boolean;
  draftVersion?: number;
  modelListLoading?: boolean;
  modelListFailed?: boolean;
  fixedModelCatalogIds?: Record<string, string>;
  onReloadModels?: () => void;
  inputState?: SessionAgentDebugConversationProps['inputState'];
  onModelChange?: (modelCatalogId?: string) => Promise<void> | void;
  /** Live-catalog plugin selections for drafts with plugin bindings. */
  resolvePluginSelections?: () => Promise<PluginProviderSelection[]>;
  onClose?: () => void;
  showEvidence?: boolean;
  modelRequestsHref?: string;
}

export function AgentDebugSession({
  agentId,
  tenantId,
  spec,
  boundWorkflowId,
  avatarUrl,
  models,
  modelListLoading,
  modelListFailed,
  fixedModelCatalogIds,
  onReloadModels,
  inputState,
  draftVersion,
  dirty,
  allowDraftConversation,
  resolvePluginSelections,
  onClose,
  showEvidence,
  modelRequestsHref
}: AgentDebugSessionProps) {
  const SessionAgentDebugConversation = useContext(AgentDebugConversationContext);
  const dependencyId = readModelDependencyId(spec);
  const modelDependencyId = dependencyId && (fixedModelCatalogIds?.[dependencyId] ?? dependencyId);
  const defaultModel = useMemo(() => {
    if (isUnresolvedStudioModelDependency(modelDependencyId)) return undefined;
    return models.find(
      ({ modelCatalogId }) =>
        modelCatalogId === modelDependencyId || modelCatalogId?.toLowerCase() === modelDependencyId
    );
  }, [modelDependencyId, models]);
  const previewAgentId = agentId ? `studio-preview:${agentId}` : `studio-preview:draft:${tenantId}`;
  const agentName = localizedAssetField(spec.metadata, 'name').trim() || '未命名智能体';
  let unavailableReason: string | undefined;
  if (!agentId) unavailableReason = '请先保存智能体，再开始调试';
  else if (modelListFailed) unavailableReason = '已授权模型读取失败';
  else if (!defaultModel && modelListLoading) unavailableReason = '正在读取已授权模型…';
  else if (!models.length) unavailableReason = '当前没有可用于调试的已授权模型';
  else if (!defaultModel && !isUnresolvedStudioModelDependency(modelDependencyId))
    unavailableReason = '模型已失效';
  else if (!defaultModel) unavailableReason = '请先选择默认模型，再开始调试';

  if (!SessionAgentDebugConversation)
    throw new Error('Authoring requires the host Session debug component');
  return (
    <SessionAgentDebugConversation
      key={previewAgentId}
      agentId={agentId}
      spec={spec}
      boundWorkflowId={boundWorkflowId ?? null}
      agentProfile={{ name: agentName, avatarUrl }}
      model={defaultModel}
      resolvePluginSelections={resolvePluginSelections}
      onClose={onClose}
      allowDraftConversation={allowDraftConversation}
      dirty={dirty}
      draftVersion={draftVersion}
      inputState={inputState}
      onReloadModels={
        agentId && unavailableReason && !modelListLoading ? onReloadModels : undefined
      }
      unavailableReason={unavailableReason}
      showEvidence={showEvidence}
      modelRequestsHref={modelRequestsHref}
    />
  );
}
