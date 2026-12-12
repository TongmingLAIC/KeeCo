/**
 * @keeco/protocol-a2a — Cordis A2A 1.0 bidirectional adapter.
 *
 * Inbound: real local HTTP → official SDK JsonRpcTransportHandler →
 * RunBackedA2ARequestHandler → real AgentRunService/RunStore.
 * Outbound: A2AOutboundService → official SDK ClientFactory with
 * origin-pinned fetch to APPROVED peers only, intent persisted before send.
 * Persistence: A2AProtocolStore port (InMemoryA2AProtocolStore; SqlA2AProtocolStore
 * on the host's storage engine).
 */

export type {
  A2AInboundIntentState,
  A2AInboundIntentRecord,
  A2AOutboundIntentRecord,
  A2AOutboundIntentState,
  A2APeerCardRecord,
  A2AProtocolStoreSnapshot,
  A2ATaskBindingRecord,
  A2AWireTaskState
} from './types.js';
export {
  A2A_DEPTH_METADATA_KEY,
  A2A_SERVER_ERROR,
  isTerminalA2ATaskState,
  TERMINAL_A2A_TASK_STATES
} from './types.js';

export type {
  A2AAuthenticationMethod,
  A2AAuthorizationDecision,
  A2AAuthorizationPort,
  A2AHostContext,
  A2AMachineAccountFacts,
  A2AMachineCredentialFacts,
  A2AMachineExecutionPrincipalMint,
  A2AOperation,
  A2ASubjectRef,
  A2ATransportPrincipal
} from './authz.js';
export { isA2ATransportPrincipal, sessionExecutionPrincipalOf, subjectRefOf } from './authz.js';

export type { A2APublishedAgent, A2ACardSource } from './card.js';
export { AgentCard } from '@a2a-js/sdk';
export {
  A2A_JSONRPC_BINDING,
  A2A_PROTOCOL_VERSION,
  agentEndpointUrl,
  projectAgentCard
} from './card.js';

export type {
  BindTaskInput,
  BindTaskOutcome,
  InboundIntentOutcome,
  ListInboundFilter,
  OutboundIntentOutcome,
  RecordInboundIntentInput,
  RecordOutboundIntentInput
} from './store.js';
export { InMemoryA2AProtocolStore } from './store.js';
export type { A2AProtocolStore } from './store.js';

export type {
  A2AInboundBudgets,
  A2AInboundConfig,
  A2AInboundDeps,
  A2ASessionProjection
} from './server.js';
export {
  A2AInboundService,
  A2A_PRINCIPAL_STATE_KEY,
  RunBackedA2ARequestHandler
} from './server.js';

export {
  SqlA2APeerApprovalStore,
  SqlA2APeerCredentialVault,
  SqlA2AProtocolStore
} from './sql-store.js';

export type {
  A2AApprovedPeer,
  A2AOutboundConfig,
  A2AOutboundDeps,
  A2AOutboundSendInput,
  A2AOutboundSendResult,
  A2APeerCredentialRequest,
  A2APeerCredentialResolver,
  A2APeerRegistry,
  A2APeerScope,
  A2ARemoteTaskSnapshot,
  A2AUnknownReason
} from './client.js';
export {
  A2AOutboundClosedError,
  A2AOutboundConflictError,
  A2AOutboundCredentialError,
  A2AOutboundNotOwnedError,
  A2AOutboundRefusedError,
  approvedCardClient,
  sendRegisteredAgentMessage,
  A2AOutboundService,
  A2AUnknownPeerError,
  classifySendFailure,
  guardedFetchFor,
  outboundDepthMetadata,
  wireOfTaskStateEnum
} from './client.js';

export type {
  A2APeerApprovalRecord,
  A2APeerApprovalStore,
  ApprovePeerInput,
  PeerApprovalKey,
  RevokePeerInput,
  UpdatePeerInput
} from './peers.js';
export {
  InMemoryA2APeerApprovalStore,
  LiveApprovedPeerDirectory,
  isPeerApprovalLive
} from './peers.js';

export type {
  A2APeerCredentialAuthority,
  A2APeerCredentialDecision,
  A2APeerCredentialRecord,
  A2APeerCredentialSubject,
  A2APeerCredentialVault,
  PeerCredentialKey,
  RevokePeerCredentialInput,
  SetPeerCredentialInput
} from './peer-credentials.js';
export {
  A2APeerCredentialConflictError,
  InMemoryA2APeerCredentialVault,
  isPeerCredentialLive,
  peerCredentialBinding
} from './peer-credentials.js';

export { createA2AHttpHandler, SSE_DRAIN_TIMEOUT_MS, writeSseFrame } from './http.js';
export type { A2AHttpBridgeOptions, SseWriteTarget } from './http.js';

export type { A2AProtocolPluginConfig, A2AProtocolPluginDeps } from './plugin.js';
export {
  A2AProtocolService,
  defineA2AProtocolPlugin,
  validateA2AProtocolConfig
} from './plugin.js';
