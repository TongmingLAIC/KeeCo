import type { ComponentType, ReactNode } from 'react';
import type { LinkeeCommunityStatus } from '@keeco/contracts';

export type CatalogCommunityStatus = LinkeeCommunityStatus | { enabled: false };

export interface CatalogCommunity {
  packageKey: string;
  queryKey: readonly string[];
  Directory: ComponentType<{
    group: string | null;
    renderFilters?(options: { value: string; label: string }[]): ReactNode;
    category: 'skills' | 'agents' | 'plugins' | 'mcp';
    search: string;
    clear(): void;
    section?: { limit: number; onViewMore: () => void };
  }>;
  Account: ComponentType<{
    category: 'skills' | 'agents' | 'plugins' | 'mcp';
    status: LinkeeCommunityStatus;
    reload(): Promise<unknown>;
    chipOnly?: boolean;
    noticesOnly?: boolean;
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
  useStatus(
    enabled: boolean,
    mode: 'installed' | 'use'
  ): {
    data: CatalogCommunityStatus | undefined;
    refetch(): Promise<unknown>;
  };
}
