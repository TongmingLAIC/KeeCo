import type { AgentCatalogView } from '../api';
import type { UseQueryResult } from '@tanstack/react-query';
import type {
  ProjectCatalogView,
  PeerSessionDirectoryGroup,
  MemoryScopeView
} from '@keeco/contracts';

export interface InstalledSessionAgent {
  id: string;
  installationId: string;
  installationRevisionId?: string | undefined;
  name: string;
  description?: string | undefined;
  badge: string;
  enterpriseProvided: boolean;
}

export interface InstalledSessionAgentDirectory {
  isSuccess: boolean;
  isLoading: boolean;
  data?: readonly InstalledSessionAgent[] | undefined;
}

export interface AgentDirectory {
  useAgentCatalog(
    search?: string,
    options?: { enabled?: boolean; retry?: false }
  ): UseQueryResult<AgentCatalogView[]>;
  useInstalledSessionAgents(enabled: boolean): InstalledSessionAgentDirectory;
}

export interface ProjectDirectory {
  listProjects(): Promise<ProjectCatalogView>;
  projectManagementHref(id: string): string;
  projectHref(id: string): string;
  announceProjectsChanged(): void;
}
export interface PeerDirectory {
  peerDeviceStatus(group: PeerSessionDirectoryGroup): string;
  peerSessionStatus(group: PeerSessionDirectoryGroup): string | undefined;
  peerSessionReadOnly(actions: PeerSessionDirectoryGroup['sessions'][number]['actions']): boolean;
  usePeerSessionDirectory(
    refresh?: number,
    deviceId?: string,
    selectedOnly?: boolean
  ): {
    enabled: boolean;
    isSuccess: boolean;
    isLoading: boolean;
    isError: boolean;
    isDirectoryFetching: boolean;
    data?: { groups: PeerSessionDirectoryGroup[] } | undefined;
    refetchDirectory(): Promise<unknown>;
  };
  remoteSessionLink(target: {
    deviceId: string;
    pairingId: string;
    grantId: string;
    sessionId: string;
  }): string;
}
export type ListMemoryScopes = (options: { signal: AbortSignal }) => Promise<MemoryScopeView[]>;
