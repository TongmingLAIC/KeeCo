import { useMemo } from 'react';
import './sessionPanels.css';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  localizedAssetField,
  type SessionCreationView,
  type SessionOptimizationView
} from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import type {
  SessionPanelHost,
  SessionPanelBinding,
  SessionProgressSource
} from '@keeco/shared/pluginUI/sessionPanels';
import { useSessionCreators } from './useSessionCreators';
import { useSessionOptimizations } from './useSessionOptimizations';
import { creationNotice, optimizationNotice } from './notices';
import { SessionAuthoringPanel } from './SessionAuthoringPanel';
import { AgentDraftSessionActions } from './AgentDraftSessionActions';
import WorkflowSessionActions, { workflowExecutionOf } from './WorkflowSessionActions';

export function authoringProgress(
  input: {
    creations: SessionCreationView[];
    creationsLoaded: boolean;
    optimizations: SessionOptimizationView[];
    optimizationsLoaded: boolean;
  },
  language: string
): SessionProgressSource[] {
  return [
    {
      key: 'creation',
      loaded: input.creationsLoaded,
      entries: input.creations.flatMap((job) => {
        const notice = creationNotice(job, language);
        return notice ? [{ revision: JSON.stringify(job), notice }] : [];
      })
    },
    {
      key: 'optimization',
      loaded: input.optimizationsLoaded,
      entries: input.optimizations.map((job) => ({
        revision: JSON.stringify(job),
        notice: optimizationNotice(job, language)
      }))
    }
  ];
}

export function useSessionAuthoring(host: SessionPanelHost): SessionPanelBinding {
  const { user } = useAuth();
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const { sessionId, session, role, enabled, orderedItems } = host;
  const current = !!sessionId && session?.id === sessionId;
  const owner = enabled && role === 'owner' && current;
  const writable = session?.lifecycle === 'open';
  const input = {
    identity: user && enabled ? JSON.stringify([user.tenantId, authSubjectId(user)]) : null,
    sessionId: current ? sessionId : undefined,
    enabled:
      enabled &&
      !!authSubjectId(user) &&
      !user?.unavailableFeatures?.includes('sessionAuthoring') &&
      (!sessionId || owner),
    inputs: current ? host.inputs : [],
    items: current ? host.items : undefined,
    toolActivity: host.toolActivity,
    hasOtherInteraction: host.hasOtherInteraction
  };
  const creators = useSessionCreators(input);
  const optimizers = useSessionOptimizations(input);
  const progress = useMemo(
    () =>
      owner
        ? authoringProgress(
            {
              creations: creators.creations,
              creationsLoaded: host.ready && creators.loaded,
              optimizations: optimizers.jobs,
              optimizationsLoaded: host.ready && optimizers.loaded
            },
            i18n.language
          )
        : [],
    [
      owner,
      creators.creations,
      creators.loaded,
      optimizers.jobs,
      optimizers.loaded,
      host.ready,
      i18n.language
    ]
  );
  const executionId = current && enabled ? workflowExecutionOf(orderedItems, sessionId) : undefined;
  return {
    id: 'authoring',
    composerPolicy:
      enabled && current && session?.agentDraftTarget
        ? {
            placeholder: interfaceCopy('输入草稿修改要求…'),
            taskMode: 'ask',
            taskModeReason: interfaceCopy('草稿建议使用问答模式'),
            modelUnavailable: interfaceCopy('请选择已授权的可用模型后发送。')
          }
        : undefined,
    handback: async (continuation) => {
      if (continuation.sessionId !== sessionId || !enabled)
        throw Error(interfaceCopy('当前会话无法继续该工作流。'));
      await queryClient.invalidateQueries({ queryKey: ['keeco.workflow.progress', sessionId] });
    },
    header:
      owner && writable && session?.agentDraftTarget ? (
        <AgentDraftSessionActions
          sessionId={session.id}
          target={session.agentDraftTarget}
          items={orderedItems}
        />
      ) : null,
    footer:
      executionId && sessionId ? (
        <WorkflowSessionActions
          key={`${sessionId}:${executionId}`}
          sessionId={sessionId}
          executionId={executionId}
          readOnly={!writable || !['owner', 'editor'].includes(role ?? '')}
          onSettled={host.refresh}
        />
      ) : null,
    commands: creators.commands,
    requestCommands: creators.requestCommands,
    humanInput: async (text) =>
      (await optimizers.onHumanInput(text)) || creators.onHumanInput(text),
    progress,
    changes:
      owner && (creators.creations.length > 0 || optimizers.jobs.length > 0) ? (
        <SessionAuthoringPanel
          sessionId={sessionId}
          readOnly={!writable}
          creators={creators}
          optimizers={optimizers}
          onUse={(artifact) => {
            if (!artifact.publication) return;
            void queryClient.invalidateQueries({ queryKey: queryKeys.selfSkills.skills });
            const name = localizedAssetField(artifact, 'name', i18n.language);
            host.onPublished({
              agent:
                artifact.kind === 'agent'
                  ? {
                      id: artifact.entityId,
                      name,
                      subtitle: localizedAssetField(artifact, 'summary', i18n.language)
                    }
                  : undefined,
              clearSkillSelections: artifact.kind === 'agent',
              ...(artifact.kind === 'skill'
                ? {
                    skillReference: {
                      skillId: artifact.entityId,
                      revisionId: artifact.publication.revisionId,
                      name
                    }
                  }
                : {})
            });
          }}
        />
      ) : null
  };
}
