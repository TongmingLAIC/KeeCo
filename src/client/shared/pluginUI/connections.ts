import type { ConnectionInteractionResponse, ConnectionInteractionView } from '@keeco/contracts';
import type { ComponentType, ReactNode } from 'react';
import type { Authorization } from './workspaceConnections';
import { discoverContributions, uniqueEntries } from './discovery';

export interface ServiceAuthorization {
  providerId: string;
  title: string;
  icon: ReactNode;
  autoOpenAuthorization?: boolean;
  Authorization: ComponentType<Authorization>;
}

const services = discoverContributions<ServiceAuthorization>(
  'session.authorization',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.authorization.ts',
    { eager: true, import: 'default' }
  )
);
export const sessionAuthorizations = uniqueEntries(
  'session.authorization',
  services.map((service) => [service.providerId, service] as const)
);

export interface ConnectionPluginStep {
  note: ReactNode;
  busy: boolean;
  action?: { label: string; apply(): Promise<boolean> };
  alternative?: ReactNode;
}

export interface SessionConnectionRequiredCardProps {
  request: ConnectionInteractionView;
  pluginStep?: ConnectionPluginStep | undefined;
  selectedConnectionId?: string;
  selectedConnected?: boolean;
  onSelect: (connectionId: string, connected?: boolean) => void;
  onRespond: (response: ConnectionInteractionResponse) => void | Promise<void>;
  busy?: boolean;
  error?: string;
}
