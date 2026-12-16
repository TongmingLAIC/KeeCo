import { createContext } from 'react';
import type { ScopedPluginOffer, useManagementScopes } from '../auth/useManagementScopes';

export interface PluginDestination {
  label: string;
  href: string;
  scopeId?: string;
}

export const ScopedCatalogContext = createContext<{
  web: boolean;
  presentation: ReadonlyMap<string, { source: string; status: string; update: boolean }>;
  offers: ScopedPluginOffer[];
  grants: ReturnType<typeof useManagementScopes>;
  destinations: ReadonlyMap<string, PluginDestination[]>;
} | null>(null);
