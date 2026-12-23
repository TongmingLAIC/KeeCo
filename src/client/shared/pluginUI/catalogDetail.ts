import type {
  AppStoreInstallation,
  PluginConnectionDeclaration,
  PluginDeclaration,
  pluginPublicActions
} from '@keeco/contracts';
import type { LucideIcon } from 'lucide-react';
import { createContext, type ComponentType, type ReactNode } from 'react';

import type {
  PluginResourceDetail,
  PluginResourceInstallationDetail
} from '../api/pluginResources';

export interface CatalogResourceControls {
  Actions: ComponentType<{
    compact?: boolean;
    detail: PluginResourceDetail;
    installations: AppStoreInstallation[];
    queryScope: string[];
    onInstalled(): void;
  }>;
  Settings: ComponentType<{ installation: PluginResourceInstallationDetail; queryScope: string[] }>;
}

export const AccountConnectionControls = createContext<ReactNode>(null);
export const CatalogRuntimeSidebar = createContext<HTMLElement | null>(null);

export interface PluginDetailSection {
  key: string;
  label?: ReactNode;
  action?: ReactNode;
  /** Supplementary reading can be opened in place below the task controls. */
  collapsible?: boolean;
  children: ReactNode;
}

export interface PluginDetailMenuLink {
  key: string;
  label: string;
  to: string;
  icon?: ReactNode;
}

type Declaration = Extract<PluginDeclaration, { specVersion: '1.1' }>;
export type CatalogPlatformState =
  'not-installed' | 'active' | 'failed' | 'unavailable' | 'installed_disabled';

/** Read-only catalog and installation facts for a shipped plugin's detail view. */
export interface CatalogDetailContext {
  search?: URLSearchParams;
  pkg: {
    packageKey: string;
    hostKey?: string;
    platformState?: CatalogPlatformState;
    runtimeControl?: { active: boolean };
    builtin?: string;
    digest: string;
    hostRequirement?: string;
    calendarSource?: string;
    capabilityGroups?: Declaration['capabilityGroups'];
    declaredCapabilities?: PluginDeclaration['capabilities'];
    declaredConnections?: PluginConnectionDeclaration[];
    publicActions?: ReturnType<typeof pluginPublicActions>;
    contents?: { tools: string[]; templateLibrary?: string };
  };
  serverIds: string[];
  matchingIds: string[];
  installed: boolean;
  enabledId: string | undefined;
  active: boolean;
  localOwner: boolean;
  management: boolean;
  manageAccounts: boolean;
  busy: boolean;
  onInstall(endpoint?: string): void;
  onManage(): void;
  hostAccountConnection: ReactNode;
  resourceControls?: CatalogResourceControls;
  renderCapabilities?(groups?: readonly string[]): ReactNode;
}

export interface CatalogOverview {
  title?: string;
  featureLinks?: readonly (string | undefined)[];
  summary?: string;
  workflow?: {
    steps: readonly { title: string; description: string; icon: LucideIcon }[];
    example: { title: string; description: string };
    about: string;
  };
  highlights?: readonly {
    key: string;
    title: string;
    summary: string;
    icon: LucideIcon;
    operations?: readonly string[];
  }[];
}

export interface CatalogDetailContribution {
  overview?: CatalogOverview;
  primaryAction?: ReactNode;
  runtimeView?: ReactNode;
  hideActiveBadges?: boolean;
  hideSkills?: boolean;
  accountLayout?: boolean;
  description?: string;
  accounts?: ReactNode;
  settingsStyle?: boolean;
  accessTitle?: string;
  handlesDeclaredAccess?: boolean;
  capabilitiesInDetails?: boolean;
  body?: ReactNode;
  menuLinks?: readonly PluginDetailMenuLink[];
  leadingSections?: PluginDetailSection[];
  sections?: PluginDetailSection[];
  primarySections?: string[];
  representedServers?: string[];
  ownsLifecycle?: boolean;
  enablePrompt?: { title: string; label: string; description: string };
}
export type CatalogDetailProvider = (
  context: CatalogDetailContext
) => CatalogDetailContribution | undefined;

export interface ProductDisplayContribution {
  features?: { icon: LucideIcon; title: string; description: string }[];
  permission?: string;
  sections?: PluginDetailSection[];
}
export type ProductDisplayProvider = (identity: {
  sourceNamespace: string;
  packageKey: string;
}) => ProductDisplayContribution | undefined;

export interface CatalogDetailRegistration {
  detail: CatalogDetailProvider;
  ownsLifecycle?(pkg: Pick<CatalogDetailContext['pkg'], 'builtin'>): boolean;
}

export interface CatalogCommand {
  command: string;
  operationLabel?(operation: string): string | undefined;
}
