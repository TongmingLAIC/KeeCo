import type { ComponentType, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { QueryClient } from '@tanstack/react-query';
import type { ConnectionCode, ManagedConnection, PeerConnectionsStatus } from '@keeco/contracts';
import type { SessionConnectionRequiredCardProps } from './connections';
import type { reserveAuthorizationWindow } from '../authorizationWindow';
import { optionalContribution } from './discovery';
import { UnavailableSurface, UnavailableDialog } from './optionalSurface';

export type ConnectionSection = 'devices' | 'enterprise';
export type AccountReview = {
  logo: ReactNode;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | undefined;
  onClose(): void;
};
type Management = { section: string | null; manage(value: ConnectionSection | null): void };
type Scan = {
  open: boolean;
  onClose(): void;
  title?: string;
  startCamera?: boolean;
  renderManualEntry?(preview: (value: string) => void, error: string): ReactNode;
};
export type Authorization = {
  review?: AccountReview | undefined;
  provider: string;
  connectionId?: string | undefined;
  disabled?: boolean | undefined;
  onConnected: (connection: ManagedConnection) => unknown;
  onBusyChange?: ((busy: boolean) => void) | undefined;
};
export type ServiceProvider = string;
export type ServiceCredentialTarget = {
  connectionId: string;
  provider: ServiceProvider;
  accountLabel: string;
};
export interface ConnectionViews {
  AccountConnectionCode: ComponentType<{ label?: string; onConnected?(): void }>;
  PeerConnectDialog: ComponentType<{
    remoteAvailable: boolean;
    clientOnly?: boolean | undefined;
    name: string;
    onClose(): void;
    onChanged(): void;
    initialTab?: 'join' | 'invite' | 'nearby';
  }>;
  ConnectionManagement: ComponentType<Management & { local: boolean }>;
  useConnectionManagement(): Management;
  AccountConnectionDialog: ComponentType<
    Omit<Scan, 'startCamera'> & { enterprise?: boolean; onAccountConnected(): void }
  >;
  SystemScanDialog: ComponentType<Scan>;
  InvitationInputActions: ComponentType<{
    onCode(code: string): void;
    onError(error: string): void;
    disabled: boolean;
    compactClipboardIcon?: ReactNode;
    allowOtherCodes?: boolean;
  }>;
  peerCommand<T>(action: string, body?: unknown): Promise<T>;
  preparePeerConnection(code?: string): Promise<PeerConnectionsStatus>;
  usePeerRecovery(
    client: QueryClient,
    status: PeerConnectionsStatus | undefined,
    refresh: () => Promise<unknown>
  ): void;
  ConnectServiceForm: ComponentType<{
    disabled?: boolean;
    onConnected: (connection: { connectionId: string }) => unknown;
    initialProvider?: string;
    fixedProvider?: string;
    connection?: ServiceCredentialTarget | undefined;
    showTitle?: boolean;
    onBusyChange?: ((busy: boolean) => void) | undefined;
    authorization?: ComponentType<Authorization>;
    review?: AccountReview | undefined;
    connectorOperation?: string;
  }>;
  ConnectionReview: ComponentType<{
    logo: ReactNode;
    title: string;
    hint: ReactNode;
    domain: string;
    phase?: 'review' | 'waiting' | 'connected' | 'failed';
    beforeLines?: ReactNode;
    lines: readonly (readonly [LucideIcon, ReactNode, ReactNode])[];
    children?: ReactNode;
    actions: ReactNode;
  }>;
  ConnectionQRCode: ComponentType<{ value: string; size?: number }>;
  EnterpriseInviteDialog: ComponentType<{
    open: boolean;
    onCancel(): void;
    enterpriseName?: string;
    emailDraft?: { email: string; role: string; team?: string };
  }>;
  ConnectionVerification: ComponentType<{ code?: string; comparison?: boolean }>;
  ConnectionConfirmation: ComponentType<{
    open: boolean;
    onClose(): void;
    onRescan?(): void;
    onAccountConnected?(): void;
    onUseInvitation?(): void;
    enterpriseName?: string;
    connection: ConnectionCode;
  }>;
  SessionConnectionRequiredCard: ComponentType<SessionConnectionRequiredCardProps>;
}
const views = optionalContribution<ConnectionViews>(
  'workspace.connections',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.connections.ts',
    { eager: true, import: 'default' }
  )
);
export const hasConnectionViews = !!views;
export const useConnectionManagement = views?.useConnectionManagement ?? (() => undefined);
export const usePeerRecovery = views?.usePeerRecovery ?? (() => undefined);
export const peerCommand = views?.peerCommand;
export const preparePeerConnection = views?.preparePeerConnection;
export const AccountConnectionCode = views?.AccountConnectionCode ?? UnavailableSurface;
export const PeerConnectDialog = views?.PeerConnectDialog ?? UnavailableSurface;
export const ConnectionManagement = views?.ConnectionManagement ?? UnavailableSurface;
export const AccountConnectionDialog = views?.AccountConnectionDialog ?? UnavailableDialog;
export const SystemScanDialog = views?.SystemScanDialog ?? UnavailableDialog;
export const InvitationInputActions = views?.InvitationInputActions ?? UnavailableSurface;
export const ConnectServiceForm = views?.ConnectServiceForm ?? UnavailableSurface;
export const ConnectionReview = views?.ConnectionReview ?? UnavailableSurface;
export const ConnectionQRCode = views?.ConnectionQRCode ?? UnavailableSurface;
export const EnterpriseInviteDialog = views?.EnterpriseInviteDialog ?? UnavailableDialog;
export const ConnectionVerification = views?.ConnectionVerification ?? UnavailableSurface;
export const ConnectionConfirmation = views?.ConnectionConfirmation ?? UnavailableDialog;
export const SessionConnectionRequiredCard =
  views?.SessionConnectionRequiredCard ?? UnavailableSurface;
