/** Shared peer state machine; native hosts supply transport and OS facilities. */
export * from './peer-connections-core.js';
export * from './peer-relay-transport.js';
export { DeviceDiscoveryService } from './device-discovery.js';
export type {
  HostNetworkPort,
  DeviceDiscoveryDriver,
  DeviceDiscoveryPort
} from './network-facilities.js';
// Relay client protocol only: no ws value imports, so the mobile trusted
// bundle can link it against a facility-backed socket factory.
export {
  PEER_RELAY_ICE_PROTOCOL,
  PEER_RELAY_CONNECTIVITY_PROTOCOL,
  PEER_RELAY_PROTOCOL,
  PEER_RELAY_BOOTSTRAP_PROTOCOL,
  PEER_RELAY_PATH,
  PeerRelayClient,
  setDefaultPeerRelaySocketFactory
} from './peer-relay.js';
export type {
  PeerRelayIceServer,
  PeerRelayConnection,
  PeerRelaySocketFactory
} from './peer-relay.js';

export * from './peer-sessions.js';
export * from './connected-peer-sessions.js';

export { ConnectorInvokeError, connectionOwnerId, type ConnectionOwnership } from './connectors.js';

export { mountAccountProvider, ConnectionInvokeError } from './account-provider.js';
