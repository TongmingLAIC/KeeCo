import type {
  PluginConnectionDeclaration,
  PluginDeclaration,
  pluginPublicActions
} from '@keeco/contracts';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
export interface PluginDetailSection {
  key: string;
  label?: ReactNode;
  children: ReactNode;
}

export interface PluginDetailMenuLink {
  key: string;
  label: string;
  to: string;
  icon?: ReactNode;
}

type Declaration = Extract<PluginDeclaration, { specVersion: '1.1' }>;

/** Read-only catalog and installation facts for a shipped plugin's detail view. */
export interface CatalogDetailContext {
  pkg: {
    packageKey: string;
    hostKey?: string;
    platformState?: 'active' | 'failed';
    builtin?: string;
    digest: string;
    hostRequirement?: string;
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
}

export interface CatalogDetailContribution {
  accountLayout?: boolean;
  description?: string;
  accounts?: ReactNode;
  settingsStyle?: boolean;
  accessTitle?: string;
  handlesDeclaredAccess?: boolean;
  capabilitiesInDetails?: boolean;
  body?: ReactNode;
  menuLinks?: readonly PluginDetailMenuLink[];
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
