import { useState, type ReactNode, type ComponentType } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ManagedConnection } from '@keeco/contracts';
import { Button, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiGet } from '@keeco/shared/api';
import type { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { listConnectionProviders } from './connectionAttempt';
import { GenericConnectionDialog } from './GenericConnectionDialog';
import './ConnectServiceForm.css';

import type { ServiceCredentialTarget } from '@keeco/shared/pluginUI/workspaceConnections';
export type {
  ServiceCredentialTarget,
  ServiceProvider
} from '@keeco/shared/pluginUI/workspaceConnections';
export type AccountReview = {
  logo: ReactNode;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | undefined;
  onClose(): void;
};
export interface ApplicationAuthorizationProps {
  review?: AccountReview | undefined;
  provider: string;
  connectionId?: string | undefined;
  disabled?: boolean | undefined;
  onConnected: (connection: ManagedConnection) => unknown | Promise<unknown>;
  onBusyChange?: ((busy: boolean) => void) | undefined;
}
/** Authentication is supplied by the host; applications may contribute a specialized entry. */
export function ConnectServiceForm({
  disabled,
  onConnected,
  initialProvider,
  fixedProvider,
  connection,
  showTitle = true,
  onBusyChange,
  authorization: Authorization,
  review,
  connectorOperation
}: {
  disabled?: boolean | undefined;
  onConnected: (connection: { connectionId: string }) => unknown | Promise<unknown>;
  initialProvider?: string;
  fixedProvider?: string;
  connection?: ServiceCredentialTarget | undefined;
  showTitle?: boolean;
  onBusyChange?: ((busy: boolean) => void) | undefined;
  authorization?: ComponentType<ApplicationAuthorizationProps>;
  review?: AccountReview | undefined;
  connectorOperation?: string;
}) {
  const [selected, setSelected] = useState(connection?.provider ?? initialProvider ?? '');
  const catalog = useQuery({
    queryKey: ['connections-catalog'],
    retry: false,
    enabled: !!Authorization,
    queryFn: () =>
      apiGet<{
        connectors: {
          connectorId: string;
          title: string;
          kind?: string;
          operations: { id: string }[];
        }[];
      }>('/api/v1/connectors')
  });
  const registered = useQuery({
    queryKey: ['connection-providers'],
    retry: false,
    enabled: !Authorization,
    queryFn: listConnectionProviders
  });
  const choices = Authorization
    ? (catalog.data?.connectors ?? [])
        .filter(
          (entry) =>
            entry.kind !== 'device' &&
            (!connectorOperation ||
              entry.operations.some((operation) => operation.id === connectorOperation))
        )
        .map((entry) => ({
          id: entry.connectorId,
          title: entry.title,
          connectors: [entry.connectorId]
        }))
    : (registered.data?.providers ?? []).map((entry) => ({
        id: entry.providerId,
        title: entry.title,
        connectors: entry.connectors.map((connector) => connector.connectorId)
      }));
  const requested = connection?.provider ?? fixedProvider ?? (selected || choices[0]?.id || '');
  const provider = Authorization
    ? requested
    : choices.find((entry) => entry.id === requested || entry.connectors.includes(requested))?.id;
  const pending = Authorization ? catalog.isPending : registered.isPending;
  const failed = Authorization ? catalog.isError : registered.isError;
  return (
    <div className="connection-service-fields">
      {showTitle && (
        <h3>
          {copy(connection ? '重新授权 {{v0}}' : '连接服务账号', {
            v0: connection?.accountLabel ?? ''
          })}
        </h3>
      )}
      {!connection && !fixedProvider && (
        <Select
          aria-label={copy('服务提供方')}
          value={provider || undefined}
          disabled={disabled}
          loading={pending}
          options={choices.map((entry) => ({ value: entry.id, label: entry.title }))}
          onChange={setSelected}
        />
      )}
      {failed && (
        <StatusNotice tone="warning">
          {copy('无法读取可连接的服务。')}
          <Button
            type="text"
            onClick={() => {
              void (Authorization ? catalog : registered).refetch();
            }}
          >
            {copy('重试')}
          </Button>
        </StatusNotice>
      )}
      {!pending && !failed && !provider && (
        <StatusNotice tone="warning">{copy('此应用当前没有可用的连接入口。')}</StatusNotice>
      )}
      {provider &&
        !disabled &&
        (Authorization ? (
          <Authorization
            key={provider + ':' + (connection?.connectionId ?? '')}
            review={review}
            provider={provider}
            connectionId={connection?.connectionId}
            disabled={disabled}
            onConnected={onConnected}
            onBusyChange={onBusyChange}
          />
        ) : (
          <GenericConnectionDialog
            key={provider + ':' + (connection?.connectionId ?? '')}
            open
            contentOnly
            providerId={provider}
            requestedScopes={[]}
            includeGrantedScopes
            connectionId={connection?.connectionId}
            onClose={() => {}}
            onConnected={(row) => {
              void onConnected(row);
            }}
            {...(onBusyChange ? { onBusyChange } : {})}
          />
        ))}
    </div>
  );
}
