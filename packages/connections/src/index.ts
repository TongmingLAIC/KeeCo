export {
  CONNECTION_SCOPE,
  CONNECTOR_OPERATION_DEFAULT_VERSION,
  ConnectionError,
  ConnectorInvokeError,
  ConnectorEffectUnknownError,
  ConnectionsService,
  effectiveConnectionStatus,
  parseLegacyConnectionRecord,
  type PersonalGrant,
  type PersonalConnectorDefinition,
  personalOperations,
  requirePersonalGrant,
  type ManagedConnectorProvider,
  type ConnectionCaller,
  type DeviceConnectionFacts,
  type ConnectorSelection,
  type ConnectionsOptions,
  type ConnectionOperations,
  type ConnectionRecord,
  type ConnectionStatus,
  type ConnectionView,
  type ConnectorCatalogEntry,
  type ConnectorInvokeContext,
  type ConnectorAuthorityReader,
  type ConnectorOperation,
  type ConnectorOperationEffect,
  type ConnectorRefreshResult,
  type ConnectionUseFacts,
  type ConnectorVisibility
} from './connectors.js';
export {
  TEST_CONNECTOR_ID,
  createInMemoryTestConnector,
  type TestConnectorController,
  type TestConnectorHandle
} from './test-connector.js';
export * from './http-request.js';
export * from './plugin.js';
// 2026-10-30 身份、设备与连接器的插件设计：注册表、平台事实、出站网关、
// 核心存储、授权引擎与调用面。
export * from './registry.js';
export * from './host-facts.js';
export * from './egress.js';
export * from './connection-core-store.js';
export * from './module-access.js';
export type {
  ConnectionMigrationStore,
  LegacyConnectionScope,
  LegacyConnectionMigrationPlan
} from './legacy-migration.js';
export {
  LegacyConnectionMigrationService,
  ConnectionMigrationError
} from './legacy-migration-service.js';
export type { AuthorizationCommit } from './auth-commit.js';
export type { RefreshCommit } from './refresh-commit.js';
export * from './management-authorization.js';
export * from './resolve-invoke.js';
export * from './remote-invoke.js';
export * from './tools.js';
export * from './auth/common.js';
export * from './auth/engine.js';
export * from './auth/device-code.js';
export * from './auth/oauth-pkce.js';
export * from './auth/secret-input.js';
export * from './auth/cli.js';
export * from './auth/mcp.js';

export * from './host-network.js';
export * from './device-discovery.js';
export * from './device-discovery-mdns.js';
export * from './peer-tls.js';
export * from './peer-connections.js';
export * from './peer-relay-transport.js';
export * from './peer-advertisement.js';
export * from './peer-relay.js';
export * from './peer-relay-hub.js';
import './peer-relay-node.js';
export * from './peer-webrtc.js';

export * from './peer-sessions.js';
export * from './connected-peer-sessions.js';

export { selectPeerNetwork } from './peer-network-selection.js';

export * from './peer-ice-policy.js';

export { connectionOwnerId, type ConnectionOwnership } from './connectors.js';

export * from './refresh.js';

export * from './egress-audit.js';

export type { AuthAttemptSecretCommit } from './auth-attempt-secret.js';
export * from './public-https-transport.js';

export { authorizationResultPage } from './authorization-result.js';
