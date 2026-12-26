import type { ComponentType } from 'react';

export interface WorkspaceFileTreeContribution {
  Navigation: ComponentType<{ projectId: string }>;
}
