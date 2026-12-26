import type { ComponentType, ReactNode } from 'react';

export interface WorkspaceProjectContribution {
  key: string;
  label: string;
  content: ReactNode;
}

export interface WorkspaceProjectDetailsProps {
  projectId: string;
  embedded?: boolean;
  tab?: string;
  onTabChange?: (tab: string) => void;
  contribution?: WorkspaceProjectContribution;
  onUnavailable?: () => void;
}

export interface WorkspaceProjectDetailsContribution {
  ProjectDetails: ComponentType<WorkspaceProjectDetailsProps>;
}
