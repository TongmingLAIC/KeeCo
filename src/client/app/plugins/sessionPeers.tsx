import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { ComponentType, ComponentProps, ReactNode } from 'react';
import type {
  PeerSessionDirectoryGroup,
  PeerSessionProject,
  PeerSessionComposer,
  SessionTaskMode
} from '@keeco/contracts';
import type { AgentInputComposerProps } from '@keeco/components/advanced/AgentInputComposer';
import { supportsRemoteSessions, type RemoteSessionTarget } from './sessionTransport';
import { peerHomePath } from '@keeco/shared/menu/homeDevice';
import { remoteSessionLink } from '../session/SessionAccess';
import { SessionDirectory } from '../session/SessionDirectory';

export type RemoteSessionGroup = PeerSessionDirectoryGroup & { refreshFailed?: boolean };
export interface DirectoryHost {
  remoteSessionLink(target: {
    pairingId: string;
    deviceId: string;
    grantId: string;
    sessionId: string;
  }): string;
  peerHomePath(deviceId: string): string;
  Directory: ComponentType<{
    rows: Array<
      PeerSessionDirectoryGroup['sessions'][number] & {
        href: string;
        active: boolean;
        readOnly: boolean;
      }
    >;
    home: boolean;
    projects: Array<PeerSessionProject & { createHref?: string | undefined }>;
    actions?: ReactNode;
    beforeNavigate?: (() => boolean) | undefined;
  }>;
}

type PeerDirectory = DirectoryHost['Directory'];
export type PeerDirectoryProps = ComponentProps<PeerDirectory>;
type NavigationProps = {
  deviceId: string;
  refresh: number;
  showDirectoryError?: boolean;
  beforeNavigate?: (() => boolean) | undefined;
};
type ListProps = {
  group: PeerSessionDirectoryGroup;
  home?: boolean;
  actions?: ReactNode;
  beforeNavigate?: (() => boolean) | undefined;
};
interface PeerViews {
  remoteComposerKey(identity: string, scope: string): string;
  useRemoteComposerOptions(
    key: string,
    composer: PeerSessionComposer | undefined,
    locked: boolean
  ): {
    props: Partial<AgentInputComposerProps>;
    invalid: boolean;
    input: { modelId?: string; executionOptions?: { taskMode: SessionTaskMode } };
    continueInSession(identity: string, key: string): void;
  };
  usePeerComposer(
    session: RemoteSessionTarget | null,
    mobile: boolean
  ): {
    remoteComposer: PeerSessionComposer | undefined;
    canCreateOnDevice: boolean | null | undefined;
  };
  MobileReadOnlyFooter: ComponentType<{ onReturn: () => void }>;
  MobileRemoteFailure: ComponentType<{
    revoked: boolean;
    description?: string | undefined;
    pairingId: string;
    onRetry: () => Promise<void>;
  }>;
  MobileRemoteOrigin: ComponentType<{ label: string; readOnly: boolean; onReturn: () => void }>;
  RemoteSessionList: ComponentType<ListProps & { host: DirectoryHost }>;
  RemoteSessionNavigation: ComponentType<NavigationProps & { host: DirectoryHost }>;
  peerSessionReadOnly(actions: string[]): boolean;
  peerDeviceStatus(group: RemoteSessionGroup): string;
  peerSessionStatus(group: RemoteSessionGroup): string | undefined;
  usePeerSessionDirectory(
    refresh: number,
    id: string,
    enabled: boolean
  ): {
    available: boolean;
    data?: { groups: RemoteSessionGroup[] } | undefined;
    error: unknown;
    isError: boolean;
    isLoading: boolean;
    isFetching: boolean;
    isDirectoryFetching: boolean;
    refreshingDevices: Set<string>;
    hasOlder: boolean;
    loadingOlder: boolean;
    olderFailed: boolean;
    loadOlder(): void;
    refetch(): Promise<unknown>;
    refetchDirectory(): Promise<unknown>;
    refreshDevice(id: string): unknown;
  };
}
const views = optionalContribution<PeerViews>(
  'session.peers',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.peers.ts',
    { eager: true, import: 'default' }
  )
);

export const peerDirectory = supportsRemoteSessions ? views : undefined;
export const usePeerSessionDirectory = peerDirectory?.usePeerSessionDirectory ?? (() => undefined);

function directoryHost(Directory: PeerDirectory = SessionDirectory) {
  return { Directory, remoteSessionLink, peerHomePath };
}

export const sessionPeers = {
  useComposer: peerDirectory?.usePeerComposer ?? (() => undefined),
  useComposerOptions: peerDirectory?.useRemoteComposerOptions ?? (() => undefined),
  composerKey: peerDirectory?.remoteComposerKey,
  readOnly: peerDirectory?.peerSessionReadOnly,
  MobileFailure: peerDirectory?.MobileRemoteFailure,
  MobileOrigin: peerDirectory?.MobileRemoteOrigin,
  ReadOnlyFooter: peerDirectory?.MobileReadOnlyFooter,
  Navigation: ({ Directory, ...props }: NavigationProps & { Directory?: PeerDirectory }) =>
    peerDirectory ? (
      <peerDirectory.RemoteSessionNavigation {...props} host={directoryHost(Directory)} />
    ) : null,
  List: ({ Directory, ...props }: ListProps & { Directory?: PeerDirectory }) =>
    peerDirectory ? (
      <peerDirectory.RemoteSessionList {...props} host={directoryHost(Directory)} />
    ) : null
};
