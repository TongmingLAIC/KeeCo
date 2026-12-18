import type { ComponentType, ReactNode } from 'react';
import type { ManagedConnection } from '@keeco/contracts';
import type { ConnectServiceForm } from './ConnectServiceForm';
import type { ComponentProps } from 'react';

export interface AccountConnectionDialogProps {
  onClose(): void;
  onConnected(): Promise<void>;
  assertActive(): void;
}
/** Display contributions carry no identity or permission authority. */
export interface AccountPresentation {
  title: string;
  icon?: ReactNode;
  domain?: string;
  connectorIds: readonly string[];
  primaryConnectorId?: string;
  secondaryConnectorId?: string;
  accessTitle?: string;
  connectedDescription?: string;
  defaultAuthentication?: string;
  accountName?(label: string, connector: string): string;
  disconnect?(connection: ManagedConnection): Promise<unknown>;
  ConnectForm?: ComponentType<ComponentProps<typeof ConnectServiceForm>>;
  ConnectionDialog?: ComponentType<AccountConnectionDialogProps>;
  SecondaryConnectionDialog?: ComponentType<AccountConnectionDialogProps>;
  ConnectionMethods?: ComponentType<{
    webAvailable: boolean;
    calendarAvailable: boolean;
    hasWebAccount: boolean;
    onWeb(): void;
    onCalendar(): void;
  }>;
  ResourceDialog?: ComponentType<{
    open: boolean;
    onClose(): void;
    initialConnectionId?: string | undefined;
  }>;
  resourceTitle?: string;
}
