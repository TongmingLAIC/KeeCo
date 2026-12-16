import { useContext, useMemo } from 'react';
import { AgentDebugConversationContext } from '@keeco/shared/pluginUI/agentDebug';
import { useLocation, useSearchParams } from 'react-router-dom';
import {
  AgentWorkflowAuthoring,
  resolveAgentWorkbenchKind,
  type AgentWorkflowAuthoringNavigation
} from '@keeco/plugins/authoring/client/agentWorkflow';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import {
  agentImportStudioPath,
  agentLibraryPath,
  agentStudioPath,
  workflowCreatePath,
  workflowEditorPath,
  workflowListPath,
  withWorkflowListContext
} from './agentRoutes';
import './AgentWorkbenchPage.css';

export {
  resolveAgentWorkbenchKind,
  resolveAgentWorkbenchMode
} from '@keeco/plugins/authoring/client/agentWorkflow';

export function adminAuthoringNavigation(tenantId: string): AgentWorkflowAuthoringNavigation {
  return {
    agentEditorHref: (agentId, options) => agentStudioPath(tenantId, agentId, options),
    workflowEditorHref: (workflowId) => workflowEditorPath(tenantId, workflowId),
    workflowCreateHref: workflowCreatePath(tenantId),
    agentLibraryHref: agentLibraryPath(tenantId),
    workflowLibraryHref: workflowListPath(tenantId),
    agentImportEditorHref: (kind, agentId) => agentImportStudioPath(tenantId, kind, { agentId }),
    modelRequestsHref: (agentId) => tenantRoute(tenantId, 'traces', { agentId }),
    grantHref: (agentId) => tenantRoute(tenantId, 'agent', { grant: agentId }),
    resourceLibraryHrefs: {
      models: tenantRoute(tenantId, 'models'),
      agents: agentLibraryPath(tenantId),
      workflows: workflowListPath(tenantId),
      plugins: tenantRoute(tenantId, 'plugins'),
      skills: tenantRoute(tenantId, 'skills')
    }
  };
}

/** Management-route adapter for the shared intelligent-agent/workflow editor. */
export default function AgentWorkbenchPage() {
  const { tid: tenantId } = useAdminRouteQuery();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const resourceId = searchParams.get('id')?.trim() || undefined;
  const kind = resolveAgentWorkbenchKind(location.pathname);
  const navigation = useMemo(() => {
    const links = adminAuthoringNavigation(tenantId);
    if (kind === 'workflow') {
      links.workflowLibraryHref = rebaseAdminHref(
        withWorkflowListContext(links.workflowLibraryHref, searchParams),
        location.pathname
      );
    }
    return links;
  }, [tenantId, kind, searchParams, location.pathname]);

  const DebugConversation = useContext(AgentDebugConversationContext);
  if (!DebugConversation) throw new Error('Authoring requires the host Session debug component');

  return (
    <AgentWorkflowAuthoring
      DebugConversation={DebugConversation}
      tenantId={tenantId}
      kind={kind}
      resourceId={resourceId}
      surface="admin"
      navigation={navigation}
    />
  );
}
