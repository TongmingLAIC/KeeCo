import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';
import type {
  AppearanceFontSizeLevel,
  ResolvedThemeMode,
  ThemeSelectionId
} from '@keeco/shared/theme';

export interface WorkspaceResourceLauncherProps {
  target: { sessionId?: string; projectId?: string };
  onOpen: (resource: { id: string; title: string }) => boolean;
}

export interface WorkspaceResourceViewProps {
  id: string;
  visible: boolean;
  fontSize: AppearanceFontSizeLevel;
  resolvedThemeMode: ResolvedThemeMode;
  themePackageId: ThemeSelectionId;
  customThemeColor: string;
  onTitle: (title: string) => void;
  onAsk?: (text: string) => void;
}

export interface WorkspaceResourceContribution {
  id: string;
  validateId: (id: string) => boolean;
  close: (id: string) => Promise<void>;
  rename?: (id: string, title: string) => Promise<void>;
  Icon: LucideIcon;
  Launcher?: ComponentType<WorkspaceResourceLauncherProps>;
  load: () => Promise<{ default: ComponentType<WorkspaceResourceViewProps> }>;
}
