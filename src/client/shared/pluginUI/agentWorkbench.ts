import type { ComponentType } from 'react';
import type { SessionAgentDebugConversationProps } from './agentDebug';
import type { AgentImportStudioKind } from './agentAuthoring';
export type { AgentImportStudioKind } from './agentAuthoring';
import { optionalContribution } from './discovery';
import { UnavailableSurface } from './optionalSurface';
export type WorkbenchKind = 'studio' | 'workflow';
/**
 * Surface controls where the workbench renders. "admin" is the tenant console
 * (`/tenant/workflow?tid=`); "market" is the user-facing marketplace editor
 * (`/market/workflow?id=`) that regular members reach with workflow.author.
 */
export type WorkbenchSurface = 'admin' | 'market';
export interface AgentWorkflowAuthoringNavigation {
  agentEditorHref: (
    agentId: string,
    options?: {
      publish?: boolean;
    }
  ) => string;
  workflowEditorHref: (workflowId?: string) => string;
  workflowCreateHref: string;
  agentLibraryHref: string;
  /** Where the back arrow leads when the editor was opened from somewhere else than the library. */
  agentBack?: {
    href: string;
    label: string;
  };
  workflowLibraryHref: string;
  agentImportEditorHref?: (kind: AgentImportStudioKind, agentId: string) => string;
  modelRequestsHref?: (agentId: string) => string;
  grantHref?: (agentId: string) => string;
  resourceLibraryHrefs: {
    models: string;
    agents: string;
    workflows: string;
    plugins: string;
    skills: string;
  };
}
export interface AgentWorkflowAuthoringProps {
  DebugConversation: ComponentType<SessionAgentDebugConversationProps>;
  tenantId: string;
  kind: WorkbenchKind;
  resourceId?: string;
  surface?: WorkbenchSurface;
  navigation: AgentWorkflowAuthoringNavigation;
}

export function resolveAgentWorkbenchMode(agentId?: string | null): 'create' | 'author' {
  return agentId ? 'author' : 'create';
}

export function resolveAgentWorkbenchKind(pathname: string): WorkbenchKind {
  return /\/workflow\/?$/.test(pathname) ? 'workflow' : 'studio';
}

export type AgentWorkbench = ComponentType<AgentWorkflowAuthoringProps>;
export const AgentWorkflowAuthoring =
  optionalContribution<AgentWorkbench>(
    'agent.workbench',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/agent.workbench.ts',
      { eager: true, import: 'default' }
    )
  ) ?? UnavailableSurface;
