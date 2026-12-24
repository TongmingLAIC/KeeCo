import type { ComponentType, ReactNode } from 'react';

export interface CatalogCommunity {
  packageKey: string;
  queryKey: readonly string[];
  Directory: ComponentType<{
    group: string | null;
    renderFilters?(options: { value: string; label: string }[]): ReactNode;
    category: 'skills' | 'agents' | 'plugins' | 'mcp';
    search: string;
    clear(): void;
  }>;
  useConnection(
    enabled: boolean,
    mode: 'installed' | 'use'
  ): {
    enabled: boolean;
    canBrowse: boolean;
    needsAccount: boolean;
    isError: boolean;
    isLoading: boolean;
    refetch(): Promise<unknown>;
    authorization: ReactNode;
  };
}
