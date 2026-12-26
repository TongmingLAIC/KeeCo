import type { ComponentType, ReactNode } from 'react';
import type { useRunningAgents } from '../hooks/useRunningAgents';
import type { KeePanelSinkView } from './keePanel';

export interface WorkspaceKeeCount {
  value?: number;
  partial?: boolean;
  failed?: boolean;
}

export interface WorkspaceKeePanelProps {
  running: WorkspaceKeeCount;
  runningTasks?: ReactNode;
  view?: KeePanelSinkView;
  onViewChange?: (view: KeePanelSinkView) => void;
  embedded?: boolean;
  onOpenConversation?: () => void;
}

export interface WorkspaceKeeBinding {
  data?: { homeSessionId?: string } | null;
}

export interface WorkspaceKeePanelContribution {
  Panel: ComponentType<WorkspaceKeePanelProps>;
  RunningTasks: ComponentType<{
    running: ReturnType<typeof useRunningAgents>;
    count: number;
  }>;
  useBinding(scope: unknown[], key: unknown[], enabled: boolean): WorkspaceKeeBinding;
}
