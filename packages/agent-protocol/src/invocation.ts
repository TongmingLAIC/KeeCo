import { requireDefaultAgentProtocolHash } from './platform-facilities.js';
export type ModelParameterSelections = Readonly<Record<string, string | number | boolean>>;

/**
 * E01 round-9 plus ACP stdio plus messaging channels
 * (P19 batch 45): the provenance vocabulary. The four legacy/user literals
 * keep their exact semantics; the two machine literals carry a
 * BoundMachineAuthorization on the principal (see below). A2A inbound
 * provenance reuses 'http-session' (user) / 'http-api-key' (machine) per the
 * P01c plan §4. `'acp-stdio'` is the host-admitted ACP Agent-role channel — a
 * local process is not itself a principal; the host grant is. It is NOT a
 * machine channel (service subjects under a durable host grant use
 * `'acp-host-grant'`). `'channel'` is the messaging-channel provenance: a
 * user resolved through the channel identity binding plane (feishu/wecom/
 * dingtalk/wechat/telegram admission), driving runs where no browser
 * connection exists — the server-side twin of the WebSocket run.start
 * trigger. Like the session literals it is a user channel: no sealed machine
 * authorization facts.
 */
export type PrincipalSource =
  | 'http-session'
  | 'http-device'
  | 'peer-device'
  | 'ws-session'
  | 'trusted-local'
  | 'channel'
  | 'http-api-key'
  | 'acp-host-grant'
  | 'acp-stdio'
  | 'automation';

/** The machine channels: a principal from one of these always carries machine facts. */
export type MachinePrincipalSource = 'http-api-key' | 'acp-host-grant';

export interface PrincipalSubject {
  readonly kind: 'user' | 'service';
  readonly id: string;
}

/**
 * The five-dim scope ceiling of a service account (identity's
 * ServiceAccountPrincipal arrays, verbatim). Empty array = unrestricted — the
 * legacy scope semantics; this is the shape the authority can RE-READ at
 * dispatch, so it is the only ceiling a binding dares to seal.
 */
export interface ServiceScopeCeiling {
  readonly scopes: readonly string[];
  readonly endpointScope: readonly string[];
  readonly modelScope: readonly string[];
  readonly workspaceScope: readonly string[];
  readonly ipAllowlist: readonly string[];
}

/**
 * C3 non-secret machine provenance sealed with the principal (never a
 * credential: no token, no hash — the reference plus the authorization facts
 * accepted at submission time). Dispatch revalidation re-reads the CURRENT
 * account/credential state and refuses not-yet-started calls when the
 * credential was revoked or the account narrowed below the accepted ceiling;
 * history and already-settled side effects stay in the ledger untouched.
 */
export interface BoundMachineAuthorization {
  /**
   * Non-secret reference to the accepted credential/admission (gateway API key
   * id for 'http-api-key', host-admission handle id for 'acp-host-grant').
   */
  readonly credentialRef: string;
  /** The machine channel that produced this authorization. */
  readonly method: MachinePrincipalSource;
  /**
   * The service-account scope ceiling accepted AT SUBMISSION (a snapshot: a
   * later widening never expands this run, a narrowing refuses new calls).
   * null when the authorizing admission carries no account scope ceiling
   * (user-kind subjects under a host grant).
   */
  readonly scopeCeiling: ServiceScopeCeiling | null;
}

/** Non-secret server proof; domain owners revalidate the durable account session. */
export type AccountSessionProof =
  | {
      readonly kind: 'account-session';
      readonly accountId: string;
      readonly sessionId: string;
    }
  | {
      readonly kind: 'device-resource';
      readonly accountId: string;
      readonly deviceId: string;
      readonly generation: number;
    };

export interface ExecutionPrincipal {
  readonly localOwnerAuthentication?: import('@keeco/contracts').LocalOwnerExecutionProof;
  /** Verified remote transport provenance; it never expands the owner's authority. */
  readonly peerAccess?: {
    readonly pairingId: string;
    readonly grantId: string;
    readonly revision: number;
    readonly deviceId: string;
    readonly sessionId: string;
  };
  readonly accountAuthentication?: AccountSessionProof;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly subject: PrincipalSubject;
  /**
   * Audit provenance of the authentication (which transport derived the
   * identity). NOT part of idempotency semantics: the same subject retrying
   * over HTTP after a WS submission of the same key is a duplicate, not a
   * conflict — business identity is (kind, id) only.
   */
  readonly source: PrincipalSource;
  /** Delegation provenance (one level at most), e.g. a WS command inside a collaboration. */
  readonly delegatedBy: { source: PrincipalSource; subject: PrincipalSubject } | null;
  /**
   * Machine provenance. Present exactly when `source`
   * is a machine channel; ABSENT on user and legacy rows so old persisted
   * principals re-digest byte-identically (stableStringify skips nothing it
   * does not see). Never fabricated from owner/process facts, and
   * delegatedBy stays null: the machine subject IS the service account.
   */
  readonly machine?: BoundMachineAuthorization | null;
}

/**
 * Model reference snapshot. Catalog models with `routing` seal logical identity
 * and ingress protocol; their physical fields record admission-time facts.
 * Historical records and personal provider references retain the original
 * physical digest. Credentials are excluded so rotation is not semantic drift.
 */
export interface BoundModel {
  /** Logical catalog reference; physical fields below are admission-time audit hints. */
  readonly routing?: { readonly version: 1; readonly protocol: string };
  readonly modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
  /** Trusted provenance for presentation; authorization is still revalidated at dispatch. */
  readonly enterpriseProvided?: boolean;
  readonly parameterProfileDigest?: string;
  readonly parameterProfileRevision?: string;
  readonly parameters?: ModelParameterSelections;
  /** Catalog identifier as submitted/resolved (modelId or legacy alias). */
  readonly identifier: string;
  readonly modelCatalogId: string | null;
  readonly routeId: string | null;
  readonly providerId: string;
  readonly routeProtocol: string;
  readonly upstreamModelId: string;
  readonly providerBaseUrl: string;
  /** sha256 over the semantic fields above (never the credential). */
  readonly semanticDigest: string;
}

/** sha256 over the non-secret model semantics; used at build AND revalidation. */
export function modelSemanticDigest(model: Omit<BoundModel, 'semanticDigest'>): string {
  if (model.routing) {
    if (model.routing.version !== 1 || !model.modelCatalogId || !model.routing.protocol)
      throw new Error('model_logical_reference_invalid');
    return logicalModelDigest({
      identifier: model.identifier,
      modelCatalogId: model.modelCatalogId,
      protocol: model.routing.protocol
    });
  }
  return `sha256:${requireDefaultAgentProtocolHash().sha256Hex(
    JSON.stringify({
      identifier: model.identifier,
      modelCatalogId: model.modelCatalogId,
      routeId: model.routeId,
      providerId: model.providerId,
      routeProtocol: model.routeProtocol,
      upstreamModelId: model.upstreamModelId,
      providerBaseUrl: model.providerBaseUrl
    })
  )}`;
}

/** Shared identity for catalog models; physical provider facts belong to each attempt. */
export function logicalModelDigest(model: {
  identifier: string;
  modelCatalogId: string;
  protocol: string;
}): string {
  if (!model.identifier || !model.modelCatalogId || !model.protocol)
    throw new Error('model_logical_reference_invalid');
  return `sha256:${requireDefaultAgentProtocolHash().sha256Hex(JSON.stringify({ version: 'logical-model/v1', identifier: model.identifier, modelCatalogId: model.modelCatalogId, ingressProtocol: model.protocol }))}`;
}

/** Historical physical pins remain immutable; trusted dispatch derives a logical catalog reference. */
export function modelDispatchDigest(model: Omit<BoundModel, 'semanticDigest'>): string {
  return modelSemanticDigest(
    model.modelCatalogId
      ? {
          ...model,
          routing: { version: 1, protocol: model.routing?.protocol ?? model.routeProtocol }
        }
      : model
  );
}

export interface BoundPlugin {
  readonly installationId: string;
  /** P10 installation control_version — the actual installed generation. */
  readonly installationControlVersion: number;
  /** Exact candidate plugin resolution sealed by the published release. */
  readonly resolutionDigest?: string;
  readonly packageKey: string;
  /** Exact package revision label (legacy semver or standard content address; never 'latest'). */
  readonly packageVersion: string;
  /** P10 package content digest the installation resolves to. */
  readonly packageDigest: string;
  /**
   * Exact candidate provider closure. Optional only for historical bindings
   * and first-party executors that predate provider revisions. Standard MCP
   * candidate bindings always carry it.
   */
  readonly provider?: {
    readonly definitionRevisionDigest: string;
    readonly providerRevisionId: string;
    readonly providerRevisionDigest: string;
    readonly kind: 'platform' | 'package' | 'skill' | 'agent';
    readonly protocol: 'builtin' | 'http' | 'mcp' | 'agent';
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly sourceRevisionDigest: string;
    readonly interfaceSchemaDigest: string;
    readonly policyDigest: string;
  };
}

/**
 * Trusted invocation context attached to a claimed command at DISPATCH time —
 * never at intent time, because the attempt id/generation only exist once the
 * ledger claims the call (claimDispatch mints the attempt). The service
 * derives this from the claimed facts (persisted binding + fresh attempt) and
 * overlays it onto the command input it hands the target, so a value stored
 * in a (legacy or forged) call input can never impersonate it. Redelivery,
 * recovery and rewind each construct a fresh context for their own attempt —
 * an old attempt can never masquerade as a new metering subject.
 */
export interface InvocationContext {
  /** Minted only by the trusted native model adapter and rechecked against its original ledger. */
  readonly nativeModelDispatch?: {
    readonly kind: 'native-model-dispatch';
    readonly runtimeSessionId: string;
    readonly writerFence: string;
    readonly requestDigest: string;
  };

  readonly runId: string;
  /** Trusted conversation association for user interaction; never an authorization grant. */
  readonly sessionId?: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly bindingDigest: string | null;
  readonly principal: {
    readonly accountAuthentication?: AccountSessionProof;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly subjectId: string;
    readonly subjectKind: 'user' | 'service';
    readonly source: PrincipalSource;
  };
  readonly modelIdentifier: string | null;
  /** Exact catalog identity from the durable binding, including on recovery. */
  readonly modelCatalogId: string | null;
  /**
   * Trusted dispatch semantics: logical identity for catalog models, physical
   * identity for personal provider references. Derived from an intact binding,
   * including historical physical pins, and checked again by the gateway.
   */
  readonly modelSemanticDigest: string | null;
  readonly modelRouting?: BoundModel['routing'];
  /** The sealed binding fixes the session's tool list. Later tools are described in the conversation. */
  readonly keepsToolList?: true;
  readonly modelParameterProfileDigest?: string;
  readonly modelParameters?: ModelParameterSelections;
  /** Only the verified graph node's persisted generation settings. */
  readonly modelGenerationParameters?: import('@keeco/contracts/graph-definition').ModelParameters;
  readonly agentId?: string;
  readonly agentReleaseId: string | null;
  /**
   * B03: the executor registry epoch sealed in the binding for the claimed
   * capability; PluginExecutionTarget uses it for pinned dispatch. Absent on
   * historical bindings (current-registration dispatch).
   */
  readonly executorEpoch?: number;
  /**
   * The sealed tool fact for the CLAIMED capability: derived
   * from the persisted binding at dispatch time so a business execution
   * target (plugin operations) can verify the installation pin and the
   * per-call operation bound WITHOUT trusting the model payload. Null for
   * model calls and for claims whose binding sealed no such tool.
   */
  readonly tool: {
    readonly capability: string;
    readonly capabilityVersion: string;
    readonly application?: import('@keeco/contracts').AppInvocationCapabilityReference;
    readonly plugin: {
      readonly installationId: string;
      readonly installationControlVersion: number;
      readonly packageKey: string;
      readonly packageVersion: string;
      readonly packageDigest: string;
      readonly provider?: NonNullable<BoundPlugin['provider']>;
    } | null;
    readonly operations: readonly string[];
    /** B03: executor registry epoch at seal time; pinned dispatch resolves it. */
    readonly executorEpoch?: number;
    /** B03: digest over the capability's model-facing input schema. */
    readonly schemaDigest?: string;
    /** B03: publication identity of the generation backing the plugin. */
    readonly publicationId?: string;
  } | null;
}
