import type { ApplicationIdentity } from '../applications/catalog';
import type { PrincipalFreeCapability } from '../host/hostCapabilities';
import type { NavigationIconName } from '../icons/NavigationIcon';
import type { SpectrumIconName } from '../icons/SpectrumIcon';
import type { peerDirectoryView } from '../menu/homeDevice';
import type { ComponentType } from 'react';
import type { Permission } from '../auth/rbac';

export type RouteLoader = () => Promise<{ default: ComponentType }>;

export type PluginPageRoute = {
  path: string | readonly string[];
  mount?: 'workspace' | 'session' | 'standalone';
  accountTitle?: string;
  resources?: boolean;
  requireAnyPermission?: readonly [Permission, ...Permission[]];
} & (
  | { load: RouteLoader; preload?: boolean; layout?: 'session'; catalogEditor?: string }
  | { redirect: string }
);

export interface WorkspaceRail {
  order: number;
  icon: NavigationIconName;
  mobileIcon?: SpectrumIconName;
  peerView?: ReturnType<typeof peerDirectoryView>;
  label?: string;
  requires?: PrincipalFreeCapability;
}

export interface WorkspaceApplication {
  id: string;
  identity: ApplicationIdentity;
  matches?: (path: string, search: string) => boolean;
  rail?: WorkspaceRail;
  menu?: 'work' | 'personal';
  sidebar?: {
    order: number;
    requires?: PrincipalFreeCapability;
    matches?: (path: string, search: string) => boolean;
  };
  mobileHome?: { requires?: PrincipalFreeCapability };
  nativeSearch?: { feature?: string; requires?: PrincipalFreeCapability };
}
