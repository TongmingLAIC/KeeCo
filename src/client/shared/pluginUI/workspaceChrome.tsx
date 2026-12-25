import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
import type { FileEntry } from '../api/types/files';

export const HomeNavigation = createContext<{
  href?: string;
  beforeNavigate?: () => boolean;
}>({});

export interface WorkspaceChrome {
  DevicePicker: ComponentType<{
    renderTrigger: (label: string) => ReactNode;
    onSelect: (deviceId: string) => void;
  }>;
  FilePreviewDialog: ComponentType<{
    entry: FileEntry;
    purpose?: 'input' | 'file';
    onClose: () => void;
    registerCloseGuard: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
  }>;
}

export const WorkspaceChromeContext = createContext<WorkspaceChrome | null>(null);

export function useWorkspaceChrome() {
  const chrome = useContext(WorkspaceChromeContext);
  if (!chrome) throw new Error('Workspace controls require a workspace host');
  return chrome;
}
