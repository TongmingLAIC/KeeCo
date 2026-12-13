import type { WorkbenchKind } from './AgentWorkflowAuthoring';

export function resolveAgentWorkbenchMode(agentId?: string | null): 'create' | 'author' {
  return agentId ? 'author' : 'create';
}

export function resolveAgentWorkbenchKind(pathname: string): WorkbenchKind {
  return /\/workflow\/?$/.test(pathname) ? 'workflow' : 'studio';
}
