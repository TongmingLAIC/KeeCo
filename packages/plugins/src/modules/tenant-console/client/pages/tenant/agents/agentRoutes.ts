import { tenantRoute, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import type { AgentImportStudioKind } from '@keeco/plugins/authoring/client/agentWorkflow';

export function agentStudioPath(
  tenantId: string,
  agentId?: string,
  options?: { publish?: boolean }
) {
  return tenantRoute(tenantId, 'agent/studio', {
    id: agentId,
    publish: options?.publish ? '1' : undefined
  });
}

export type { AgentImportStudioKind } from '@keeco/plugins/authoring/client/agentWorkflow';

export function agentImportStudioPath(
  tenantId: string,
  kind: AgentImportStudioKind,
  options?: { agentId?: string; runId?: string; tab?: string }
) {
  return tenantRoute(tenantId, `agent/${kind}-studio`, {
    id: options?.agentId,
    run: options?.runId,
    tab: options?.tab
  });
}

export function workflowEditorPath(
  tenantId: string,
  workflowId?: string,
  options?: { view?: 'debug' | 'release'; execution?: string; node?: string }
) {
  return tenantRoute(tenantId, 'workflow', {
    id: workflowId,
    view: options?.view,
    execution: options?.execution,
    node: options?.node
  });
}

export function workflowListPath(tenantId: string) {
  return tenantRoute(tenantId, 'workflows');
}

export function withWorkflowListContext(path: string, params: URLSearchParams) {
  return withRouteQuery(path, {
    q: params.get('q'),
    release: params.get('release'),
    attention: params.get('attention'),
    page: params.get('page')
  });
}

export function workflowCreatePath(tenantId: string) {
  return tenantRoute(tenantId, 'workflows', { create: 'workflow' });
}

export function agentLibraryPath(tenantId: string) {
  return tenantRoute(tenantId, 'agent');
}
