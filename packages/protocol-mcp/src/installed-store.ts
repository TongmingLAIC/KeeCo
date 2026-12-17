import type { StandardResourceContext } from '@keeco/plugin-platform';
import type {
  InvocationContext,
  McpConnectionProfile,
  McpConnectionInfo,
  McpTool
} from './types.js';

export type InstalledMcpPrincipal = InvocationContext['principal'];

/**
 * Operator approval of one installed MCP component's outbound connection. The
 * bundle's declared URL/headers are NEVER the approval: the operator supplies
 * endpoint, resolved addresses, tool allow-list and outbound credential, and
 * the row is bound to the artifact bytes the configuration was derived from.
 * A stdio approval names the operator-approved executable identity
 * instead of an endpoint: url stays '' and the sealed material is the child's
 * environment map, not wire headers.
 */
export interface InstalledMcpApproval {
  id: string;
  tenantId: string;
  /** Monotonic; every re-approval or revocation bumps it so a bound revision can be fenced. */
  revision: number;
  principal: InstalledMcpPrincipal;
  installationId: string;
  componentId: string;
  packageDigest: string;
  configDigest: string;
  artifactId: string;
  artifactDigest: string;
  artifactBytes: number;
  url: string;
  addresses: string[];
  allowPrivateNetwork: boolean;
  /**
   * B06/V89: absent on rows approved before stdio (treated as http). For a
   * stdio approval this is the declared transport identity from the verified
   * artifact bytes; the executableId itself is only spawnable through the
   * composition root's approved executable set.
   */
  transport?: { kind: 'stdio'; executableId: string; isolationProfile: string };
  profile: McpConnectionProfile;
  tools: string[];
  /** SecretsBox ciphertext of the header map (http) or environment map (stdio); AAD binds scope/installation/component/origin/revision. */
  sealedHeaders: string;
  /** Non-secret metadata derived by the owner when saving; absent on older approvals. */
  credentialMethod?: 'none' | 'bearer' | 'headers' | 'environment';
  status: 'approved' | 'revoked';
  createdAt: string;
  updatedAt: string;
}
export type InstalledMcpApprovalView = Omit<InstalledMcpApproval, 'sealedHeaders'> & {
  connectionInfo?: McpConnectionInfo;
};

/**
 * Durable owner binding for one platform acquisition key.
 *
 * - `preparing`: activation/resume in flight; only the private catalog probe may use it.
 * - `ready`: live in the owning process; consumer calls re-authorize per invocation.
 * - `failed`: activation failed; the platform must release before any retry.
 * - `suspended`: the owning process confirmed all owned IO closed at shutdown; another
 *   process may resume it after re-verifying the platform binding.
 * - `releasing`: persistent fence; late acquire/resume are refused while IO is confirmed closed.
 * - `released`: tombstone; the acquisition key can never be reused.
 */
export type InstalledMcpBindingState =
  'preparing' | 'ready' | 'failed' | 'suspended' | 'releasing' | 'released';
export interface InstalledMcpBinding {
  id: string;
  tenantId: string;
  acquisitionKey: string;
  /** Digest of the actor-free resource binding (tenant, installation, revision, control, component, assets). */
  fingerprint: string;
  context: StandardResourceContext;
  ownerId: string;
  /**
   * Durable takeover boundary for a lease-aware owner. The owner stops new
   * admission one cleanup deadline before this instant. `null` denotes a
   * pre-lease row and is deliberately never treated as expired.
   */
  ownerLeaseUntil: string | null;
  packageKey: string | null;
  approvalId: string | null;
  approvalRevision: number | null;
  state: InstalledMcpBindingState;
  tools: McpTool[];
  /** Last successful, verified handshake; historical evidence, not a liveness assertion. */
  connectionInfo?: McpConnectionInfo;
  failure: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface InstalledMcpState {
  approvals: InstalledMcpApproval[];
  bindings: InstalledMcpBinding[];
}
export interface InstalledMcpBindingSnapshot {
  binding: InstalledMcpBinding;
  approval: InstalledMcpApproval | null;
}
export interface InstalledMcpStore {
  readonly durability: 'memory' | 'durable';
  /** Synchronous mutation under one tenant-scoped durable transaction; throwing rolls back. */
  transact<T>(tenantId: string, mutate: (state: InstalledMcpState) => T): Promise<T>;
  /** Read a binding and its named approval from the same committed snapshot. */
  readBinding?(tenantId: string, id: string): Promise<InstalledMcpBindingSnapshot | null>;
  /** Startup index of clean suspensions and lease-expired live owners. */
  listRecoverable(at: string): Promise<{ tenantId: string; id: string }[]>;
}
export class InMemoryInstalledMcpStore implements InstalledMcpStore {
  readonly durability = 'memory' as const;
  private readonly states = new Map<string, InstalledMcpState>();
  async transact<T>(tenantId: string, mutate: (state: InstalledMcpState) => T): Promise<T> {
    // mutate is synchronous, so a tenant mutation is atomic.
    const state = structuredClone(this.states.get(tenantId) ?? { approvals: [], bindings: [] });
    const result = structuredClone(mutate(state));
    this.states.set(tenantId, structuredClone(state));
    return result;
  }
  async listRecoverable(at: string): Promise<{ tenantId: string; id: string }[]> {
    const boundary = Date.parse(at);
    if (!Number.isFinite(boundary)) throw new Error('Invalid MCP recovery boundary');
    const rows: { tenantId: string; id: string }[] = [];
    for (const [tenantId, state] of this.states)
      for (const binding of state.bindings)
        if (
          binding.state === 'suspended' ||
          ((binding.state === 'preparing' || binding.state === 'ready') &&
            binding.ownerLeaseUntil !== null &&
            Date.parse(binding.ownerLeaseUntil) <= boundary)
        )
          rows.push({ tenantId, id: binding.id });
    return rows;
  }
  /** Test/inspection only: a defensive copy of the persisted tenant partition. */
  snapshot(tenantId: string): InstalledMcpState {
    return structuredClone(this.states.get(tenantId) ?? { approvals: [], bindings: [] });
  }
}
