import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useConnections } from './host/connectionsStatus';
export function ConnectionStatusIndicator({
  signedIn,
  identity
}: {
  signedIn: boolean;
  identity?: Parameters<typeof useConnections>[1];
}) {
  const connections = useConnections(signedIn, identity);
  if (connections.data === undefined) return null;
  return (
    <StatusNotice
      as="span"
      tone="info"
      className="system-overview-connections"
      data-tone={connections.data.summary.tone}
      role="status"
      aria-label={interfaceCopy('连接来源：{{v0}}', { v0: connections.data.summary.label })}
      title={
        connections.data.failureBanner === null
          ? connections.data.summary.detail
          : `${connections.data.failureBanner.label} · ${connections.data.failureBanner.detail}`
      }
    >
      <i aria-hidden="true" />
      {connections.data.summary.label}
    </StatusNotice>
  );
}
