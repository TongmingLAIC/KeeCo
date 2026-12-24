import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { useContext, useMemo } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import {
  AgentWorkflowAuthoring,
  type AgentWorkflowAuthoringNavigation,
  type WorkbenchKind
} from './agentWorkflow';
import { useAuth } from '@keeco/shared/auth';
import {
  marketAgentBack,
  marketAgentEditorHref,
  marketAgentsPath,
  marketModelsPath,
  marketPluginsPath,
  marketSkillsPath,
  marketWorkflowCreateHref,
  marketWorkflowEditorHref,
  marketWorkflowsPath
} from '@keeco/shared/menu/marketRoutes';

export function marketplaceAuthoringNavigation(
  workflowReturnHref = marketWorkflowsPath,
  agentBack?: { href: string; label: string }
): AgentWorkflowAuthoringNavigation {
  return {
    agentEditorHref: (agentId, options) => {
      const href = marketAgentEditorHref(agentId);
      if (!options?.publish) return href;
      return `${href}&publish=1`;
    },
    workflowEditorHref: marketWorkflowEditorHref,
    workflowCreateHref: marketWorkflowCreateHref(),
    agentLibraryHref: marketAgentsPath,
    ...(agentBack ? { agentBack } : {}),
    workflowLibraryHref: workflowReturnHref,
    resourceLibraryHrefs: {
      models: marketModelsPath,
      agents: marketAgentsPath,
      workflows: marketWorkflowsPath,
      plugins: marketPluginsPath,
      skills: marketSkillsPath
    }
  };
}

function MarketAuthoringPage({ kind }: { kind: WorkbenchKind }) {
  const { user } = useAuth();
  const DebugConversation = useContext(AgentDebugConversationContext);
  const [searchParams] = useSearchParams();
  const resourceId = searchParams.get('id')?.trim() || undefined;
  const location = useLocation();
  const returnTo = location.state?.marketReturnTo;
  // Only a workflow list origin is eligible; never route to caller-supplied external URLs.
  const workflowReturnHref =
    returnTo?.pathname === marketWorkflowsPath
      ? marketWorkflowsPath +
        (typeof returnTo.search === 'string' && returnTo.search.startsWith('?')
          ? returnTo.search
          : '')
      : marketWorkflowsPath;
  const agentBack = marketAgentBack(returnTo);
  const navigation = useMemo(
    () => marketplaceAuthoringNavigation(workflowReturnHref, agentBack),
    [workflowReturnHref, agentBack]
  );

  if (!DebugConversation) throw new Error('Authoring requires the host Session debug component');
  return (
    <AgentWorkflowAuthoring
      DebugConversation={DebugConversation}
      tenantId={user?.tenantId ?? ''}
      kind={kind}
      resourceId={resourceId}
      surface="market"
      navigation={navigation}
    />
  );
}

export function AgentEditorPage() {
  return <MarketAuthoringPage kind="studio" />;
}

export function WorkflowEditorPage() {
  return <MarketAuthoringPage kind="workflow" />;
}
