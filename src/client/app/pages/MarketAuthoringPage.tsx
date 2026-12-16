import SessionAgentDebugConversation from '../session/SessionAgentDebugConversation';
import { useMemo } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import {
  AgentWorkflowAuthoring,
  type AgentWorkflowAuthoringNavigation,
  type WorkbenchKind
} from '@keeco/plugins/authoring/client/agentWorkflow';
import { CapabilitiesWorkspace } from '../workspace/CapabilitiesWorkspace';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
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
} from '../../shared/menu/marketRoutes';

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

/** Marketplace-route adapter for the shared create/edit authoring workbench. */
export default function MarketAuthoringPage({ kind }: { kind: WorkbenchKind }) {
  const { user } = useAuth();
  const mobile = useMobileForm();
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

  const workbench = (
    <AgentWorkflowAuthoring
      DebugConversation={SessionAgentDebugConversation}
      tenantId={user?.tenantId ?? ''}
      kind={kind}
      resourceId={resourceId}
      surface="market"
      navigation={navigation}
    />
  );
  return !mobile ? (
    <CapabilitiesWorkspace editor={kind === 'studio' ? 'agents' : 'workflows'}>
      {workbench}
    </CapabilitiesWorkspace>
  ) : (
    workbench
  );
}
