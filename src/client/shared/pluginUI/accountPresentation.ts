import type { ComponentType, ReactNode } from 'react';
import type { ManagedConnection } from '@keeco/contracts';
import type { ServiceAuthorization } from '@keeco/shared/pluginUI/connections';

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
  authorization?: ServiceAuthorization;
  accountName?(label: string, connector: string): string;
  disconnect?(connection: ManagedConnection): Promise<unknown>;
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
