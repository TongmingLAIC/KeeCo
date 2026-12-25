import type {
  RunStore,
  RunRecord,
  RunToolEvidence,
  RunHistorySource,
  SessionToolEvidence,
  ToolCapability
} from '@keeco/agent-runtime';
import type {
  SessionPlanOperation,
  SessionCatalogResult,
  SessionCatalogQuery
} from '@keeco/contracts';
import type {
  SessionStore,
  SessionDelegation,
  SessionResources,
  SessionTitles
} from '@keeco/session';
import type { ProjectFileStore } from '@keeco/session/project-files';
import type { GenuiService } from '@keeco/genui';
import type { IntentRouterService } from '@keeco/intent-router';
import type { RevisionTasks } from './revision-tasks.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
export interface SessionAttachmentRequest {
  attachmentId: string;
  digest: string;
  mode: 'structure' | 'pages';
  target?: Record<string, unknown>;
  fromPage?: number;
  count?: number;
}

/** The run ledger surface `agent.plan` and `agent.result` read. */
export interface SessionLedgerPort {
  listNativeDiscoveredTools?(runId: string): Promise<string[]>;
  listCalls(
    runId: string,
    statuses?: string[],
    filter?: unknown
  ): Promise<
    Array<{
      id: string;
      kind: string;
      capabilityId: string;
      input: Record<string, unknown>;
      result: Record<string, unknown> | null;
      createdAt: Date;
    }>
  >;
  listNativeToolResults?(
    runId: string,
    tools?: readonly string[]
  ): Promise<
    Array<{
      callId: string;
      tool: string;
      arguments: Record<string, unknown>;
      value: unknown;
      recordedAt: Date;
    }>
  >;
  readToolEvidence?(runId: string, callId: string): Promise<RunToolEvidence | null>;
  readNativeToolFailure?(runId: string, callId: string): Promise<RunToolEvidence | null>;
}

export interface SessionRuntimeHost {
  planRuntime?: SessionPlanHost;
  revisionTasks?: RevisionTasks;
  genui: GenuiService;
  intentRouter?: IntentRouterService;
  remoteDelegation?: {
    identifier(run: RunRecord, commandKey: string): Promise<string>;
    continuation?(
      run: RunRecord,
      input: { runId: string; target: string; sourceGrantId: string; delegationId: string }
    ): Promise<import('@keeco/agent-runtime').RemoteRunContinuationRef>;
    targets(run: RunRecord): Promise<unknown[]>;
    deadline(run: RunRecord, target: string): Promise<number>;
    reconcile(run: RunRecord): Promise<void>;
    cancel(run: RunRecord, delegationId: string): Promise<unknown>;
    prepare?(run: RunRecord, target: string, key: string, materials: unknown): Promise<unknown>;
    exchange?(
      run: RunRecord,
      delegationId: string,
      action: 'events' | 'respond',
      input: Record<string, unknown>
    ): Promise<unknown>;
  };
  delegations: SessionDelegation;
  resources: SessionResources;
  readProjectMaterial?(input: {
    actor: { tenantId: string; userId: string };
    sessionId: string;
    materialId: string;
    offset: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  titles?: Pick<SessionTitles, 'rename'>;
  attachments?(
    run: RunRecord,
    input: SessionAttachmentRequest,
    signal?: AbortSignal,
    dispatch?: NonNullable<Parameters<BuiltinToolContribution['run']>[3]> & { capability: string }
  ): Promise<Record<string, unknown>>;
  evidence?: {
    read(
      run: RunHistorySource,
      reference: string,
      digest: string,
      signal?: AbortSignal
    ): Promise<SessionToolEvidence>;
  };
}

/** The capability catalogue `tools.load` searches. */
export type CapabilityCatalogPort = CapabilityDiscoveryCatalog;

export interface SessionFinishChecks {
  editPaths: string[];
  goalVerificationCallIds?: string[];
}

export interface AgentRuntimeToolHost {
  beforeFinish?(run: RunRecord, checks: SessionFinishChecks): Promise<void>;
  store: SessionLedgerPort;
  catalog: CapabilityCatalogPort;
  /** Absent on a host that cannot isolate a script. */
  script?: {
    /** The operations a script may call. */
    readonly tools: readonly string[];
    run(
      script: string,
      call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
      signal: AbortSignal
    ): Promise<unknown>;
  };
  moduleForCapability?: (id: string) => string | undefined;
  goalCompletionPreflight?: (
    run: RunRecord,
    report: import('@keeco/contracts').SessionGoalCompletionReport,
    signal?: AbortSignal
  ) => Promise<import('@keeco/contracts').SessionGoalAcceptance | undefined>;
  /** Lazy: the host resolves the authorizer at call time, never at wiring time. */
  resourceAccess?: () => Pick<SessionRuntimeHost, 'resources' | 'readProjectMaterial'> | null;
  planAccess?: () => SessionRuntimeHost | null;
  officeRunEvidence?: () => {
    authorize(run: RunRecord, evidence: RunToolEvidence, signal?: AbortSignal): Promise<void>;
  } | null;
  /** Session owner rechecks sealed history, membership and the original resource authority. */
  historicalResult?: (
    run: RunRecord,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown> | null>;
  memoryEvidence?: (
    run: RunRecord,
    evidence: RunToolEvidence,
    signal?: AbortSignal
  ) => Promise<void>;
  resourceRunEvidence?: (
    owner: string,
    run: RunRecord,
    evidence: RunToolEvidence,
    signal?: AbortSignal
  ) => Promise<void>;
}

export type FileActor = { tenantId: string; userId: string };
export interface PlanWorkspace {
  files: Pick<ProjectFileStore, 'read'>;
  target(
    actor: FileActor,
    sessionId: string
  ): Promise<{ projectId: string; revision?: number } | { unavailable: string } | null>;
  withWorkspaceRead?(
    actor: FileActor,
    sessionId: string,
    expectedId: string,
    task: () => Promise<void>
  ): Promise<void>;
}

export interface SessionPlanHost {
  store: Pick<RunStore, 'readNativeToolDispatch' | 'getRun' | 'listCalls' | 'revalidateSessionRun'>;
  sessions: Pick<SessionStore, 'appendEvents'>;
  commandId(tenantId: string, sessionId: string, key: string): Promise<string>;
  /** The contract of a read `run` may make now without asking, or null for any other tool. */
  operation(
    run: RunRecord,
    capability: string,
    args?: Record<string, unknown>
  ): Promise<SessionPlanOperation | null>;
  workspace?: PlanWorkspace;
}

export interface LiveSessionAsset {
  kind: 'agent' | 'skill';
  id: string;
  name: string;
  description: string;
  file?: { path: string; expectedVersion: number };
}

export interface CapabilityDiscoveryCatalog {
  /** Per-search declaration cap. Exact names and inventory listings are independent. */
  maxSearchTools?: number;
  searchAssets?(
    run: RunRecord,
    query: SessionCatalogQuery
  ): Promise<SessionCatalogResult | undefined>;
  liveSessionAssets?(
    run: RunRecord,
    kind?: LiveSessionAsset['kind']
  ): Promise<readonly LiveSessionAsset[] | undefined>;
  describeCapability(id: string): ToolCapability | null;
  filterDiscoverable?(
    run: RunRecord,
    ids: readonly string[],
    deferred?: Map<string, string>,
    currentCatalog?: readonly LiveSessionAsset[]
  ): Promise<ReadonlySet<string>>;
  unavailableReason?(run: RunRecord, id: string): string | undefined;
}
