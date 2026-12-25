import { createHash } from 'node:crypto';
import { defaultMcpConnectionProfile, mcpConnectionProfiles } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { isIP } from 'node:net';
import type {
  StandardActor,
  StandardResourceContext,
  StandardResourceFailureReason,
  StandardResourceOwner
} from '@keeco/plugin-platform';
import {
  McpClientRuntime,
  type McpCall,
  type McpCallOutcome,
  type McpStatefulSession
} from './service.js';
import {
  canonical,
  digest,
  McpBoundaryError,
  type ApprovedMcpConnection,
  type InvocationContext,
  type McpOperation,
  type McpResource,
  type McpResourceContents,
  type McpResourceTemplate,
  type McpTool
} from './types.js';
import type { McpConnectionInfo } from './types.js';
import {
  MCP_OPERATION_KEY,
  matchesMcpInterface,
  type McpOperationRef
} from './business-operation.js';
import type {
  InstalledMcpApproval,
  InstalledMcpApprovalView,
  InstalledMcpBinding,
  InstalledMcpBindingState,
  InstalledMcpPrincipal,
  InstalledMcpState
} from './installed-store.js';
import type {
  ApproveInstalledMcp,
  InstalledMcpAction,
  InstalledMcpOptions,
  InstalledMcpReadyComponent,
  InstalledMcpReleaseReceipt,
  RevokeInstalledMcpApproval
} from './installed-types.js';

const MCP_ASSET = 'mcp.json';
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key'];

type PrepareMode = 'activate' | 'resume';
interface LiveBinding {
  readonly id: string;
  readonly context: StandardResourceContext;
  readonly stop: AbortController;
  readonly mode: PrepareMode;
  preparing: Promise<{ resourceId: string; acquisitionKey: string }>;
  runtime: McpClientRuntime | null;
  session?: McpStatefulSession;
  callTail?: Promise<unknown>;
  ready: boolean;
  packageKey: string | null;
  /** The approval this binding serves (set once prepare binds it); drives revocation teardown. */
  approvalId: string | null;
  principal: InstalledMcpPrincipal | null;
  tools: McpTool[];
  leaseUntilMs: number | null;
  leaseTimer: ReturnType<typeof setTimeout> | null;
}
type DerivedConfiguration =
  | {
      kind: 'http';
      url: string;
      digest: string;
      asset: StandardResourceContext['assets'][number];
    }
  | {
      kind: 'stdio';
      executableId: string;
      isolationProfile: string;
      digest: string;
      asset: StandardResourceContext['assets'][number];
    };
/** The approval row must still name exactly the transport the verified artifact bytes declare. */
const sameApprovalTransport = (
  row: InstalledMcpApproval,
  config: DerivedConfiguration
): boolean => {
  if (config.kind === 'stdio')
    return (
      row.url === '' &&
      row.transport?.kind === 'stdio' &&
      row.transport.executableId === config.executableId &&
      row.transport.isolationProfile === config.isolationProfile
    );
  return row.transport === undefined && row.url === config.url;
};

const denied = (code: string): never => {
  throw new McpBoundaryError(code);
};
const needsCleanupReceipt = (binding: InstalledMcpBinding): boolean =>
  binding.failure === 'cleanup_pending' || binding.failure === 'cleanup_unconfirmed';
const boundary = (error: unknown, fallback: string): McpBoundaryError =>
  error instanceof McpBoundaryError ? error : new McpBoundaryError(fallback);
const actorOf = (principal: InstalledMcpPrincipal): StandardActor => ({
  tenantId: principal.tenantId,
  subjectId: principal.subjectId,
  subjectKind: principal.subjectKind
});
const scopeKey = (principal: InstalledMcpPrincipal): string[] => [
  principal.tenantId,
  principal.workspaceId,
  principal.subjectKind,
  principal.subjectId
];
const sameScope = (a: InstalledMcpPrincipal, b: InstalledMcpPrincipal): boolean =>
  digest(scopeKey(a)) === digest(scopeKey(b));
const bindingIdOf = (context: StandardResourceContext): string =>
  `mcpbind_${digest([context.actor.tenantId, context.acquisitionKey])}`;
/** Actor-free binding identity: a different operator may release what another enabled. */
const fingerprintOf = (context: StandardResourceContext): string =>
  digest({
    tenantId: context.actor.tenantId,
    installationId: context.installationId,
    packageId: context.packageId,
    revisionDigest: context.revisionDigest,
    controlVersion: context.controlVersion,
    acquisitionKey: context.acquisitionKey,
    component: context.component,
    assets: context.assets
  });
const approvalAad = (row: InstalledMcpApprovalView): Buffer =>
  Buffer.from(
    canonical([
      row.id,
      row.tenantId,
      scopeKey(row.principal),
      row.installationId,
      row.componentId,
      row.packageDigest,
      row.url,
      row.configDigest,
      row.revision
    ])
  );
const publicView = (row: InstalledMcpApproval): InstalledMcpApprovalView => {
  const { sealedHeaders, ...view } = row;
  void sealedHeaders; // never leaves this module in a view
  return structuredClone(view);
};
const now = (): string => new Date().toISOString();
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return denied('canceled');
  }
  let abort: () => void = () => undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(new McpBoundaryError('canceled'));
        signal.addEventListener('abort', abort, { once: true });
      })
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * The actual HTTP MCP resource owner for standard installations. It is not another
 * execution or identity authority: the platform owns installation state and the
 * acquisition key, the policy port owns grants, the intent store owns send facts.
 * This class binds them durably and refuses whenever any of them cannot be re-verified.
 */
export class InstalledMcpOwner implements StandardResourceOwner {
  readonly ownerId = newEntityId();
  private readonly live = new Map<string, LiveBinding>();
  private readonly locallyQuiesced = new Set<string>();
  /** Accepted tools/call promises per live connection id (B06 drain facts). */
  private readonly inFlightByConnection = new Map<string, Set<Promise<unknown>>>();
  private closed = false;
  private readonly closeTimeoutMs: number;
  private readonly activationTimeoutMs: number;
  private readonly ownerLeaseTtlMs: number;
  private readonly ownerLeaseRenewMs: number;
  private readonly ownerLeaseTick: ReturnType<typeof setInterval>;
  private leaseRenewal: Promise<void> | null = null;
  constructor(private readonly options: InstalledMcpOptions) {
    this.closeTimeoutMs = options.limits?.closeTimeoutMs ?? 30_000;
    this.activationTimeoutMs = options.activationTimeoutMs ?? 30_000;
    this.ownerLeaseTtlMs = options.ownerLeaseTtlMs ?? 90_000;
    this.ownerLeaseRenewMs = options.ownerLeaseRenewMs ?? 10_000;
    for (const value of [
      this.closeTimeoutMs,
      this.activationTimeoutMs,
      this.ownerLeaseTtlMs,
      this.ownerLeaseRenewMs
    ])
      if (!Number.isSafeInteger(value) || value < 1) denied('invalid_limits');
    if (this.ownerLeaseTtlMs <= this.closeTimeoutMs + this.ownerLeaseRenewMs)
      denied('invalid_limits');
    this.ownerLeaseTick = setInterval(() => {
      this.scheduleLeaseRenewal();
    }, this.ownerLeaseRenewMs);
    this.ownerLeaseTick.unref();
  }

  recentCalls(principal: InstalledMcpPrincipal) {
    return (
      this.options.intents.recent?.([
        principal.tenantId,
        principal.workspaceId,
        principal.subjectKind,
        principal.subjectId
      ]) ?? []
    );
  }

  /** Current-process liveness fence for catalog projections; durable `ready` alone is insufficient. */
  isOwnedReady(bindingId: string): boolean {
    const binding = this.live.get(bindingId);
    return (
      binding?.ready === true &&
      !binding.stop.signal.aborted &&
      binding.leaseUntilMs !== null &&
      Date.now() < binding.leaseUntilMs - this.closeTimeoutMs
    );
  }

  private reportOwnerDiagnostic(
    name: 'lease_renew_failed' | 'lease_lost' | 'lease_cleanup_failed',
    live: LiveBinding,
    message: string
  ): void {
    try {
      this.options.onOwnerDiagnostic?.({
        name,
        tenantId: live.context.actor.tenantId,
        bindingId: live.id,
        message
      });
    } catch {
      // Diagnostics are bounded observations, never owner authority.
    }
  }

  private leaseExpired(binding: InstalledMcpBinding, at = Date.now()): boolean {
    if (binding.ownerLeaseUntil === null || needsCleanupReceipt(binding)) return false;
    const leaseUntil = Date.parse(binding.ownerLeaseUntil);
    return Number.isFinite(leaseUntil) && leaseUntil <= at;
  }

  private leaseAdmits(binding: InstalledMcpBinding, at = Date.now()): boolean {
    if (binding.ownerLeaseUntil === null || needsCleanupReceipt(binding)) return false;
    const leaseUntil = Date.parse(binding.ownerLeaseUntil);
    return Number.isFinite(leaseUntil) && at < leaseUntil - this.closeTimeoutMs;
  }

  private canConfirmWithoutOwner(row: InstalledMcpBinding, previous: InstalledMcpBindingState) {
    if (needsCleanupReceipt(row)) return false;
    return (
      previous === 'suspended' ||
      previous === 'failed' ||
      (previous === 'releasing' && row.ownerLeaseUntil === null) ||
      this.leaseExpired(row)
    );
  }

  private newLeaseUntil(at = Date.now()): string {
    return new Date(at + this.ownerLeaseTtlMs).toISOString();
  }

  private armLease(live: LiveBinding, leaseUntil: string): void {
    const leaseUntilMs = Date.parse(leaseUntil);
    if (!Number.isFinite(leaseUntilMs)) denied('owner_lease_invalid');
    if (live.leaseTimer) clearTimeout(live.leaseTimer);
    live.leaseUntilMs = leaseUntilMs;
    const delay = Math.max(0, leaseUntilMs - Date.now() - this.closeTimeoutMs);
    live.leaseTimer = setTimeout(() => {
      void this.expireLocalLease(live);
    }, delay);
    live.leaseTimer.unref();
  }

  private async expireLocalLease(live: LiveBinding): Promise<void> {
    if (this.live.get(live.id) !== live || live.stop.signal.aborted) return;
    live.ready = false;
    live.stop.abort();
    this.reportOwnerDiagnostic(
      'lease_lost',
      live,
      'MCP owner lease reached its local admission deadline'
    );
    try {
      await raceAbort(this.quiesce(live), AbortSignal.timeout(this.closeTimeoutMs));
      await this.confirmFencedRelease(live.context.actor.tenantId, live.id);
      if (this.live.get(live.id) === live) {
        this.locallyQuiesced.add(live.id);
        this.live.delete(live.id);
      }
    } catch (error) {
      this.locallyQuiesced.delete(live.id);
      try {
        await this.options.store.transact(live.context.actor.tenantId, (state) => {
          const binding = state.bindings.find((row) => row.id === live.id);
          if (!binding || binding.ownerId !== this.ownerId) return;
          if (binding.state === 'releasing') {
            // The fence stays. Record that this owner could not confirm its IO, so its
            // expiring lease is not mistaken for a closure receipt.
            binding.failure = 'cleanup_unconfirmed';
            binding.tools = [];
            binding.updatedAt = now();
            return;
          }
          if (binding.state !== 'preparing' && binding.state !== 'ready') return;
          binding.state = 'failed';
          binding.failure = 'cleanup_unconfirmed';
          binding.tools = [];
          binding.updatedAt = now();
        });
      } catch {
        // If the durable store is also unavailable, the expired lease remains
        // the only takeover boundary. Diagnostics retain the unresolved cleanup.
      }
      this.reportOwnerDiagnostic(
        'lease_cleanup_failed',
        live,
        error instanceof Error ? error.message : 'MCP lease cleanup failed'
      );
    }
  }

  private async renewOwnedLeases(): Promise<void> {
    if (this.closed || this.live.size === 0) return;
    const tenants = new Map<string, LiveBinding[]>();
    for (const live of this.live.values()) {
      const tenantId = live.context.actor.tenantId;
      const rows = tenants.get(tenantId) ?? [];
      rows.push(live);
      tenants.set(tenantId, rows);
    }
    for (const [tenantId, lives] of tenants) {
      const at = Date.now();
      const nextLease = this.newLeaseUntil(at);
      try {
        const renewed = await this.options.store.transact(tenantId, (state) => {
          const ids: string[] = [];
          for (const live of lives) {
            const binding = state.bindings.find((row) => row.id === live.id);
            if (
              !binding ||
              binding.ownerId !== this.ownerId ||
              (binding.state !== 'preparing' && binding.state !== 'ready') ||
              !this.leaseAdmits(binding, at)
            )
              continue;
            binding.ownerLeaseUntil = nextLease;
            binding.updatedAt = new Date(at).toISOString();
            ids.push(binding.id);
          }
          return ids;
        });
        const renewedIds = new Set(renewed);
        for (const live of lives) {
          if (this.live.get(live.id) !== live || this.closed) continue;
          if (renewedIds.has(live.id)) this.armLease(live, nextLease);
          else void this.expireLocalLease(live);
        }
      } catch (error) {
        for (const live of lives)
          this.reportOwnerDiagnostic(
            'lease_renew_failed',
            live,
            error instanceof Error ? error.message : 'MCP owner lease renewal failed'
          );
        // The existing local deadline remains armed. A transient store
        // failure may recover; otherwise this owner self-fences before the
        // durable takeover boundary.
      }
    }
  }

  private scheduleLeaseRenewal(): void {
    if (this.closed || this.leaseRenewal) return;
    const renewal = this.renewOwnedLeases().finally(() => {
      if (this.leaseRenewal === renewal) this.leaseRenewal = null;
    });
    this.leaseRenewal = renewal;
  }

  // ---------------------------------------------------------------- policy

  private async allowed(
    principal: InstalledMcpPrincipal,
    installationId: string,
    componentId: string,
    operation: InstalledMcpAction,
    signal: AbortSignal,
    toolName?: string
  ): Promise<void> {
    if (scopeKey(principal).some((part) => !part)) denied('not_authorized');
    let granted: boolean;
    try {
      granted = await raceAbort(
        this.options.policy.authorize({
          principal,
          installationId,
          componentId,
          operation,
          signal,
          ...(toolName === undefined ? {} : { toolName })
        }),
        signal
      );
    } catch (error) {
      throw boundary(error, 'authority_unavailable');
    }
    if (granted !== true) denied('not_authorized');
  }

  // ------------------------------------------------------------- approvals

  /**
   * Operator approval of endpoint, socket addresses and outbound
   * credential for one installed component at one package revision. The bundle's
   * declared URL must match, but its declared headers are never forwarded.
   */
  async approve(input: ApproveInstalledMcp): Promise<InstalledMcpApprovalView> {
    const copy = structuredClone(input);
    const signal = AbortSignal.timeout(this.activationTimeoutMs);
    await this.allowed(copy.principal, copy.installationId, copy.componentId, 'approve', signal);
    const snapshot = await this.options.platform.inspect(
      actorOf(copy.principal),
      copy.installationId
    );
    if (snapshot.revision.digest !== copy.packageDigest) denied('installation_changed');
    const component =
      snapshot.revision.components.find(
        (row) => row.id === copy.componentId && row.kind === 'mcp-server'
      ) ?? denied('component_missing');
    const context: StandardResourceContext = {
      actor: actorOf(copy.principal),
      installationId: copy.installationId,
      packageId: snapshot.revision.packageId,
      revisionDigest: snapshot.revision.digest,
      controlVersion: snapshot.installation.controlVersion,
      acquisitionKey: 'approval-only',
      component,
      assets: snapshot.revision.assets.filter((asset) => component.assetPaths.includes(asset.path))
    };
    const config = await this.configuration(context, signal);
    if (copy.preserveCredentials) {
      if (Object.keys(copy.headers).length || Object.keys(copy.environment ?? {}).length)
        denied('credential_header_forbidden');
      const previous = await this.options.store.transact(copy.principal.tenantId, (state) =>
        state.approvals.find(
          (row) =>
            row.id ===
            this.approvalId(
              copy.principal,
              copy.installationId,
              copy.componentId,
              copy.packageDigest
            )
        )
      );
      if (
        !previous ||
        previous.status !== 'approved' ||
        previous.revision !== copy.expectedRevision ||
        previous.configDigest !== config.digest
      )
        return denied('approval_conflict');
      const material = JSON.parse(
        this.options.secrets.decrypt(previous.sealedHeaders, approvalAad(previous))
      ) as Record<string, string>;
      if (config.kind === 'stdio') copy.environment = material;
      else copy.headers = material;
    }
    if (config.kind === 'stdio') {
      // stdio: there is no endpoint to pin — the approved identity IS the
      // executable declared by the verified bytes; the environment map is
      // the sealed credential surface (the child inherits NOTHING else).
      if (copy.url !== '' || copy.addresses.length !== 0 || copy.allowPrivateNetwork)
        denied('endpoint_not_approved');
      const envNames = Object.keys(copy.environment ?? {});
      if (
        Object.keys(copy.headers).length !== 0 ||
        envNames.length > 64 ||
        new Set(envNames).size !== envNames.length
      )
        denied('credential_header_forbidden');
      for (const [name, value] of Object.entries(copy.environment ?? {}))
        if (
          ['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(name.toUpperCase()) ||
          !/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name) ||
          typeof value !== 'string' ||
          value.length === 0 ||
          value.length > 8192 ||
          /[\r\n\0]/.test(value)
        )
          denied('credential_header_forbidden');
    } else {
      let endpoint: URL;
      try {
        endpoint = new URL(copy.url);
      } catch {
        return denied('endpoint_not_approved');
      }
      if (
        copy.url !== config.url ||
        endpoint.username ||
        endpoint.password ||
        endpoint.hash ||
        !['https:', 'http:'].includes(endpoint.protocol) ||
        copy.addresses.length === 0 ||
        copy.addresses.length > 16 ||
        copy.addresses.some((address) => !isIP(address))
      )
        denied('endpoint_not_approved');
    }
    const names = Object.keys(copy.headers).map((name) => name.toLowerCase());
    if (new Set(names).size !== names.length) denied('credential_header_forbidden');
    for (const [name, value] of Object.entries(copy.headers))
      if (
        !CREDENTIAL_HEADERS.includes(name.toLowerCase()) ||
        typeof value !== 'string' ||
        value.length === 0 ||
        value.length > 8192 ||
        /[\r\n\0]/.test(value)
      )
        denied('credential_header_forbidden');
    if (copy.profile !== undefined && !mcpConnectionProfiles.includes(copy.profile))
      denied('unsupported_profile');
    const id = this.approvalId(
      copy.principal,
      copy.installationId,
      copy.componentId,
      copy.packageDigest
    );
    await this.allowed(copy.principal, copy.installationId, copy.componentId, 'approve', signal);
    const view = await this.options.store.transact(copy.principal.tenantId, (state) => {
      const old = state.approvals.find((row) => row.id === id);
      if ((old?.revision ?? null) !== copy.expectedRevision) denied('approval_conflict');
      const view: InstalledMcpApprovalView = {
        id,
        tenantId: copy.principal.tenantId,
        revision: (old?.revision ?? 0) + 1,
        principal: copy.principal,
        installationId: copy.installationId,
        componentId: copy.componentId,
        packageDigest: copy.packageDigest,
        configDigest: config.digest,
        artifactId: config.asset.artifactId,
        artifactDigest: config.asset.digest,
        artifactBytes: config.asset.sizeBytes,
        url: config.kind === 'stdio' ? '' : copy.url,
        addresses: config.kind === 'stdio' ? [] : copy.addresses,
        allowPrivateNetwork: config.kind === 'stdio' ? false : copy.allowPrivateNetwork,
        ...(config.kind === 'stdio'
          ? {
              transport: {
                kind: 'stdio' as const,
                executableId: config.executableId,
                isolationProfile: config.isolationProfile
              }
            }
          : {}),
        // Historical clients may still submit a pin; installed connections always negotiate.
        profile: defaultMcpConnectionProfile,
        tools: [],
        credentialMethod:
          config.kind === 'stdio'
            ? Object.keys(copy.environment ?? {}).length
              ? 'environment'
              : 'none'
            : Object.keys(copy.headers).length === 0
              ? 'none'
              : Object.entries(copy.headers).length === 1 &&
                  Object.entries(copy.headers).some(
                    ([name, value]) =>
                      name.toLowerCase() === 'authorization' && /^Bearer\s+\S+/i.test(value)
                  )
                ? 'bearer'
                : 'headers',
        status: 'approved',
        createdAt: old?.createdAt ?? now(),
        updatedAt: now()
      };
      const row: InstalledMcpApproval = {
        ...view,
        sealedHeaders: this.options.secrets.encrypt(
          JSON.stringify(config.kind === 'stdio' ? (copy.environment ?? {}) : copy.headers),
          approvalAad(view)
        )
      };
      if (old) state.approvals[state.approvals.indexOf(old)] = row;
      else state.approvals.push(row);
      return publicView(row);
    });
    // A changed approval cannot keep advertising the old live connection.
    // Existing runs retain their binding and are fenced; new activation uses
    // the freshly approved revision after the platform's stop/start lifecycle.
    await this.withdrawApprovalBindings(copy.principal.tenantId, id);
    return view;
  }
  /**
   * Revocation drops the sealed secret and bumps the revision so every bound session is
   * fenced — and it withdraws the SERVED component, not only future calls:
   * the durable release protocol runs for every binding this approval feeds. A
   * binding this process owns closes its transport now (revoked tools leave the
   * advertised set on the next catalog-change notification, not the next poll);
   * a foreign-held binding is fenced `releasing` durably first, so adoption and
   * every new call refuse immediately even before its owner confirms the IO.
   */
  async revokeApproval(input: RevokeInstalledMcpApproval): Promise<InstalledMcpApprovalView> {
    const copy = structuredClone(input);
    const signal = AbortSignal.timeout(this.activationTimeoutMs);
    await this.allowed(copy.principal, copy.installationId, copy.componentId, 'approve', signal);
    const id = this.approvalId(
      copy.principal,
      copy.installationId,
      copy.componentId,
      copy.packageDigest
    );
    const view = await this.options.store.transact(copy.principal.tenantId, (state) => {
      const row = state.approvals.find((value) => value.id === id) ?? denied('approval_missing');
      if (row.revision !== copy.expectedRevision) denied('approval_conflict');
      row.revision += 1;
      row.status = 'revoked';
      row.sealedHeaders = '';
      row.updatedAt = now();
      return publicView(row);
    });
    await this.withdrawApprovalBindings(copy.principal.tenantId, id);
    return view;
  }
  private async withdrawApprovalBindings(tenantId: string, id: string): Promise<void> {
    const bound = await this.options.store.transact(tenantId, (state) =>
      structuredClone(
        state.bindings.filter(
          (row) => row.approvalId === id && (row.state === 'ready' || row.state === 'preparing')
        )
      )
    );
    for (const binding of bound) {
      try {
        await this.release(structuredClone(binding.context));
      } catch (error) {
        // The durable `releasing` fence has already landed for this binding;
        // the platform's release reconciliation retries the IO confirmation.
        this.options.onOwnerDiagnostic?.({
          name: 'lease_cleanup_failed',
          tenantId: binding.tenantId,
          bindingId: binding.id,
          message: `revocation release did not confirm: ${
            error instanceof Error ? error.message : String(error)
          }`
        });
      }
    }
    this.options.onCatalogChange?.();
  }
  private approvalId(
    principal: InstalledMcpPrincipal,
    installationId: string,
    componentId: string,
    packageDigest: string
  ): string {
    return `mcpa_${digest([scopeKey(principal), installationId, componentId, packageDigest])}`;
  }

  // ------------------------------------------------------- configuration

  /**
   * Connection configuration is derived only from the registered component and the
   * verified artifact bytes it maps to; a declared stdio/sse transport is refused here
   * (no isolated host has been accepted for production), never silently downgraded.
   */
  private async configuration(
    context: StandardResourceContext,
    signal: AbortSignal
  ): Promise<DerivedConfiguration> {
    if (context.component.kind !== 'mcp-server') denied('component_kind');
    const asset =
      context.assets.find((row) => row.path === MCP_ASSET) ?? denied('mcp_asset_missing');
    if (!Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes > MAX_CONFIG_BYTES)
      denied('size_limit');
    let opened: Awaited<ReturnType<InstalledMcpOptions['artifacts']['openReader']>>;
    try {
      opened = await raceAbort(
        this.options.artifacts.openReader(context.actor.tenantId, asset.artifactId, { signal }),
        signal
      );
    } catch (error) {
      throw boundary(error, 'artifact_unavailable');
    }
    try {
      const record = opened.record;
      if (
        record.id !== asset.artifactId ||
        record.tenantId !== context.actor.tenantId ||
        record.status !== 'available' ||
        record.digest !== asset.digest ||
        record.sizeBytes !== asset.sizeBytes
      )
        denied('artifact_binding_changed');
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        if (signal.aborted) denied('canceled');
        const next = await opened.reader.next();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > asset.sizeBytes) denied('artifact_bytes_changed');
        chunks.push(next.value);
      }
      if (signal.aborted) denied('canceled');
      const bytes = Buffer.concat(chunks);
      if (
        total !== asset.sizeBytes ||
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest
      )
        denied('artifact_bytes_changed');
      let document: unknown;
      try {
        document = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      } catch {
        return denied('invalid_mcp_artifact');
      }
      if (!document || typeof document !== 'object' || Array.isArray(document))
        denied('invalid_mcp_artifact');
      const root = document as Record<string, unknown>;
      const servers = root['mcpServers'];
      if (
        root['$schema'] !== MCP_SCHEMA ||
        !servers ||
        typeof servers !== 'object' ||
        Array.isArray(servers)
      )
        denied('invalid_mcp_artifact');
      const config = (servers as Record<string, unknown>)[context.component.name];
      if (
        !config ||
        typeof config !== 'object' ||
        Array.isArray(config) ||
        digest(config) !== digest(context.component.descriptor['config'])
      )
        denied('component_config_changed');
      const descriptor = config as Record<string, unknown>;
      // Portable declarations are prepared by the host; package bytes cannot
      // supply an executable identity or bypass the normal approval boundary.
      if (descriptor['type'] === 'stdio') {
        if (typeof descriptor['command'] !== 'string' || !descriptor['command'].trim())
          denied('invalid_mcp_artifact');
        if (!this.options.standardStdio) return denied('stdio_host_missing');
        const prepared = await this.options.standardStdio.prepare(context, descriptor, signal);
        return { kind: 'stdio', ...prepared, digest: digest(config), asset };
      }
      const url = descriptor['url'];
      if (descriptor['type'] !== 'streamable-http' || typeof url !== 'string')
        return denied('transport_not_enabled');
      const selected = this.options.resolveHttpPeer?.(context);
      if (selected === null) return denied('component_config_changed');
      const target = this.options.resolveHttpEndpoint
        ? this.options.resolveHttpEndpoint(context, url)
        : (selected?.url ?? url);
      if (!target || (selected && target !== selected.url))
        return denied('component_config_changed');
      return {
        kind: 'http',
        url: target,
        digest: digest(target === url ? config : { ...descriptor, url: target }),
        asset
      };
    } finally {
      // A hanging or failing byte-reader close makes the surrounding operation fail; it is not ignored.
      await opened.reader.close();
    }
  }

  // ------------------------------------------------------ platform fences

  private async checkActivating(context: StandardResourceContext): Promise<string> {
    const snapshot = await this.options.platform.inspect(context.actor, context.installationId);
    if (
      snapshot.installation.packageId !== context.packageId ||
      snapshot.installation.controlVersion !== context.controlVersion ||
      snapshot.installation.desiredState !== 'enabled' ||
      snapshot.control.phase !== 'activating' ||
      snapshot.revision.digest !== context.revisionDigest
    )
      denied('installation_changed');
    const acquisition = snapshot.control.acquisitions.find(
      (row) =>
        row.key === context.acquisitionKey &&
        !row.released &&
        row.componentId === context.component.id
    );
    const component = snapshot.revision.components.find((row) => row.id === context.component.id);
    const assets = snapshot.revision.assets.filter((row) =>
      component?.assetPaths.includes(row.path)
    );
    if (
      !acquisition ||
      !component ||
      digest(component) !== digest(context.component) ||
      digest(assets) !== digest(context.assets)
    )
      denied('component_binding_changed');
    return snapshot.revision.packageKey;
  }
  private async checkResumable(context: StandardResourceContext): Promise<string> {
    const current = await this.options.platform.authorizeComponent(
      context.actor,
      context.installationId,
      context.component.id,
      context.controlVersion,
      context.revisionDigest
    );
    if (fingerprintOf(current) !== fingerprintOf(context)) denied('component_binding_changed');
    const snapshot = await this.options.platform.inspect(context.actor, context.installationId);
    if (snapshot.revision.digest !== context.revisionDigest) denied('installation_changed');
    return snapshot.revision.packageKey;
  }
  private recheck(live: LiveBinding): Promise<string> {
    return live.mode === 'activate'
      ? this.checkActivating(live.context)
      : this.checkResumable(live.context);
  }

  // ----------------------------------------------------- acquire / resume

  failureReason(cause: unknown): StandardResourceFailureReason | null {
    if (!(cause instanceof McpBoundaryError)) return null;
    switch (cause.code) {
      case 'connection_not_approved':
      case 'approval_missing':
        return 'connection_approval_required';
      case 'approval_changed':
      case 'approval_binding_changed':
      case 'endpoint_not_approved':
      case 'network_not_approved':
      case 'tool_not_approved':
        return 'connection_approval_changed';
      case 'connect_failed':
      case 'http_transport_failure':
      case 'process_failure':
      case 'stdio_protocol_failure':
      case 'stdout_pollution':
        return 'connection_failed';
      case 'mcp_authentication_failed':
      case 'mcp_access_denied':
      case 'mcp_endpoint_invalid':
      case 'mcp_service_unavailable':
        return cause.code;
      case 'redirect_denied':
        return 'mcp_endpoint_invalid';
      case 'version_mismatch':
      case 'unsupported_profile':
        return 'protocol_incompatible';
      case 'credentials_unavailable':
        return 'credentials_unavailable';
      case 'stdio_host_missing':
      case 'transport_not_enabled':
      case 'closed':
        return 'host_unavailable';
      case 'not_authorized':
      case 'principal_mismatch':
        return 'permission_denied';
      case 'installation_changed':
      case 'component_binding_changed':
      case 'component_config_changed':
      case 'artifact_binding_changed':
      case 'artifact_bytes_changed':
        return 'package_changed';
      case 'owner_cleanup_unconfirmed':
      case 'cleanup_unconfirmed':
      case 'cleanup_failed':
      case 'release_not_fenced':
        return 'cleanup_unconfirmed';
      case 'canceled':
        return 'operation_canceled';
      default:
        return null;
    }
  }

  acquire(
    context: StandardResourceContext
  ): Promise<{ resourceId: string; acquisitionKey: string }> {
    const copied = structuredClone(context);
    const id = bindingIdOf(copied);
    if (this.closed) return Promise.reject(new McpBoundaryError('closed'));
    const existing = this.live.get(id);
    if (existing) {
      if (fingerprintOf(existing.context) !== fingerprintOf(copied))
        return Promise.reject(new McpBoundaryError('binding_conflict'));
      return existing.preparing;
    }
    return this.publish(id, copied, 'activate').preparing;
  }
  /** Publish ownership before the first await so a concurrent acquire/release sees it. */
  private publish(id: string, context: StandardResourceContext, mode: PrepareMode): LiveBinding {
    if (this.closed) denied('closed');
    this.locallyQuiesced.delete(id);
    const live: LiveBinding = {
      id,
      context,
      stop: new AbortController(),
      mode,
      runtime: null,
      ready: false,
      packageKey: null,
      approvalId: null,
      principal: null,
      tools: [],
      leaseUntilMs: null,
      leaseTimer: null,
      preparing: Promise.resolve({ resourceId: id, acquisitionKey: context.acquisitionKey })
    };
    this.live.set(id, live);
    live.preparing = this.prepare(live);
    return live;
  }
  private async prepare(
    live: LiveBinding
  ): Promise<{ resourceId: string; acquisitionKey: string }> {
    const { id, context } = live;
    const tenantId = context.actor.tenantId;
    const fingerprint = fingerprintOf(context);
    const signal = AbortSignal.any([
      live.stop.signal,
      AbortSignal.timeout(this.activationTimeoutMs)
    ]);
    try {
      const ownerLeaseUntil = await this.options.store.transact(tenantId, (state) => {
        const old = state.bindings.find((row) => row.id === id);
        const nextLease = this.newLeaseUntil();
        if (!old) {
          if (live.mode === 'resume') denied('binding_missing');
          state.bindings.push({
            id,
            tenantId,
            acquisitionKey: context.acquisitionKey,
            fingerprint,
            context,
            ownerId: this.ownerId,
            ownerLeaseUntil: nextLease,
            packageKey: null,
            approvalId: null,
            approvalRevision: null,
            state: 'preparing',
            tools: [],
            failure: null,
            createdAt: now(),
            updatedAt: now()
          });
          return nextLease;
        }
        if (old.fingerprint !== fingerprint) denied('binding_conflict');
        if (old.state === 'released' || old.state === 'releasing') denied('binding_revoked');
        if (live.mode === 'resume') {
          if (
            old.state !== 'suspended' &&
            !((old.state === 'preparing' || old.state === 'ready') && this.leaseExpired(old))
          )
            denied('binding_not_resumable');
          old.ownerId = this.ownerId;
          old.ownerLeaseUntil = nextLease;
          old.state = 'preparing';
          old.tools = [];
          old.failure = null;
          old.updatedAt = now();
          return nextLease;
        }
        if (old.ownerId !== this.ownerId) denied('owner_unconfirmed');
        if (old.state !== 'preparing') denied('binding_requires_release');
        if (!this.leaseAdmits(old)) denied('owner_lease_expired');
        old.ownerLeaseUntil = nextLease;
        old.updatedAt = now();
        return nextLease;
      });
      this.armLease(live, ownerLeaseUntil);
      const packageKey = await this.recheck(live);
      const principal =
        (await raceAbort(this.options.policy.activationPrincipal(context, signal), signal)) ??
        denied('not_authorized');
      if (
        principal.tenantId !== context.actor.tenantId ||
        principal.subjectId !== context.actor.subjectId ||
        principal.subjectKind !== context.actor.subjectKind
      )
        denied('principal_mismatch');
      await this.allowed(
        principal,
        context.installationId,
        context.component.id,
        'connect',
        signal
      );
      const config = await this.configuration(context, signal);
      // B06/V89: a stdio activation without a composed process host is a
      // hard refusal — never a silent downgrade to another transport and
      // never a spawn outside the approved executable set.
      if (config.kind === 'stdio' && !this.options.host) denied('stdio_host_missing');
      const approval = await this.options.store.transact(tenantId, (state) => {
        const binding = this.owned(state, id, 'preparing');
        const row =
          state.approvals.find(
            (candidate) =>
              candidate.status === 'approved' &&
              sameScope(candidate.principal, principal) &&
              candidate.installationId === context.installationId &&
              candidate.componentId === context.component.id &&
              candidate.packageDigest === context.revisionDigest
          ) ?? denied('connection_not_approved');
        if (
          row.configDigest !== config.digest ||
          row.artifactId !== config.asset.artifactId ||
          row.artifactDigest !== config.asset.digest ||
          row.artifactBytes !== config.asset.sizeBytes ||
          !sameApprovalTransport(row, config)
        )
          denied('approval_binding_changed');
        binding.approvalId = row.id;
        binding.approvalRevision = row.revision;
        binding.packageKey = packageKey;
        binding.updatedAt = now();
        return publicView(row);
      });
      if (signal.aborted) denied('canceled');
      await this.recheck(live);
      live.packageKey = packageKey;
      live.approvalId = approval.id;
      live.principal = structuredClone(principal);
      live.runtime = new McpClientRuntime({
        store: this.options.intents,
        onConnection: (info) => this.recordConnection(live, info),
        authority: {
          authorize: (input) =>
            this.authorizeBinding(
              id,
              input.invocation,
              input.operation,
              input.signal,
              input.toolName
            )
        },
        credentials: { resolve: (input) => this.credentials(id, input.invocation, input.signal) },
        ...(this.options.host ? { host: this.options.host } : {}),
        ...(this.options.decisions ? { decisions: this.options.decisions } : {}),
        ...(this.options.limits ? { limits: this.options.limits } : {})
      });
      const probe = this.activationInvocation(context, approval.principal, id, packageKey);
      const catalog = this.options.holdSession?.(packageKey)
        ? await (async () => {
            live.session = await live.runtime!.openSession({
              invocation: probe,
              connectionId: id,
              signal: live.stop.signal
            });
            return { tools: await live.session.listTools(probe, signal), start: () => {} };
          })()
        : await live.runtime.watchTools(probe, id, live.stop.signal, signal, (tools) =>
            this.observeCatalog(live, tools)
          );
      await this.recheck(live);
      const tools = catalog.tools;
      await this.options.store.transact(tenantId, (state) => {
        const binding = this.owned(state, id, 'preparing');
        const current = state.approvals.find((row) => row.id === approval.id);
        if (!current || current.status !== 'approved' || current.revision !== approval.revision)
          denied('approval_changed');
        binding.state = 'ready';
        binding.tools = tools;
        binding.updatedAt = now();
      });
      live.tools = tools;
      live.ready = true;
      catalog.start();
      this.options.onCatalogChange?.();
      return { resourceId: id, acquisitionKey: context.acquisitionKey };
    } catch (error) {
      const failure = boundary(
        error,
        live.mode === 'activate' ? 'activation_failed' : 'resume_failed'
      );
      let cleanup: string | null = null;
      if (live.runtime) {
        try {
          await raceAbort(live.runtime.close(), AbortSignal.timeout(this.closeTimeoutMs));
          live.runtime = null;
        } catch {
          cleanup = 'cleanup_unconfirmed';
        }
      }
      await this.options.store
        .transact(tenantId, (state) => {
          const binding = state.bindings.find((row) => row.id === id);
          if (
            binding &&
            binding.ownerId === this.ownerId &&
            binding.state !== 'released' &&
            binding.state !== 'releasing'
          ) {
            binding.state = 'failed';
            binding.failure = cleanup ?? failure.code;
            binding.tools = [];
            if (cleanup === null) binding.ownerLeaseUntil = null;
            binding.updatedAt = now();
          }
        })
        .catch(() => undefined);
      if (cleanup === null) {
        if (live.leaseTimer) clearTimeout(live.leaseTimer);
        live.leaseTimer = null;
        live.leaseUntilMs = null;
        if (this.live.get(id) === live) this.live.delete(id);
      }
      throw failure;
    }
  }
  private owned(state: InstalledMcpState, id: string, expected: 'preparing'): InstalledMcpBinding {
    const binding = state.bindings.find((row) => row.id === id) ?? denied('binding_missing');
    if (binding.ownerId !== this.ownerId) denied('owner_unconfirmed');
    if (binding.state !== expected) denied('binding_revoked');
    if (!this.leaseAdmits(binding)) denied('owner_lease_expired');
    return binding;
  }
  private activationInvocation(
    context: StandardResourceContext,
    principal: InstalledMcpPrincipal,
    id: string,
    packageKey: string
  ): InvocationContext {
    return {
      runId: `activation:${id}`,
      callId: `catalog:${id}`,
      attemptId: id,
      generation: 1,
      bindingDigest: fingerprintOf(context),
      principal,
      modelIdentifier: null,
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: null,
      tool: {
        capability: `plugin.${packageKey}`,
        capabilityVersion: '1',
        plugin: {
          installationId: context.installationId,
          installationControlVersion: context.controlVersion,
          packageKey,
          packageVersion: `content:${context.revisionDigest}`,
          packageDigest: context.revisionDigest
        },
        operations: []
      }
    };
  }

  // -------------------------------------------------- per-operation fence

  private async readBinding(tenantId: string, id: string) {
    const store = this.options.store;
    const snapshot = store.readBinding
      ? await store.readBinding(tenantId, id)
      : await store.transact(tenantId, (state) => {
          const binding = state.bindings.find((row) => row.id === id);
          return binding
            ? {
                binding,
                approval: state.approvals.find((row) => row.id === binding.approvalId) ?? null
              }
            : null;
        });
    return snapshot ?? denied('binding_missing');
  }

  private async current(
    id: string,
    tenantId: string
  ): Promise<{ binding: InstalledMcpBinding; approval: InstalledMcpApproval }> {
    const { binding, approval } = await this.readBinding(tenantId, id);
    if (binding.ownerId !== this.ownerId) denied('owner_unconfirmed');
    if (binding.state !== 'preparing' && binding.state !== 'ready') denied('binding_revoked');
    if (!this.leaseAdmits(binding)) denied('owner_lease_expired');
    if (
      !approval ||
      approval.id !== binding.approvalId ||
      approval.revision !== binding.approvalRevision ||
      approval.status !== 'approved'
    )
      return denied('connection_not_approved');
    return { binding, approval };
  }
  private async authorizeBinding(
    id: string,
    invocation: InvocationContext,
    operation: McpOperation,
    signal: AbortSignal,
    toolName?: string
  ): Promise<ApprovedMcpConnection> {
    if (signal.aborted) denied('canceled');
    const { binding, approval } = await this.current(id, invocation.principal.tenantId);
    const context = binding.context;
    if (!sameScope(invocation.principal, approval.principal)) denied('not_authorized');
    const pin = invocation.tool?.plugin ?? denied('installation_missing');
    if (
      pin.installationId !== context.installationId ||
      pin.installationControlVersion !== context.controlVersion ||
      pin.packageDigest !== context.revisionDigest
    )
      denied('installation_changed');
    const live = this.live.get(id) ?? denied('owner_unconfirmed');
    if (binding.state === 'preparing') {
      // Only this owner's private catalog probe may run against a not-yet-active component.
      if (
        (operation !== 'list' && operation !== 'connect') ||
        toolName !== undefined ||
        invocation.runId !== `activation:${id}` ||
        invocation.callId !== `catalog:${id}` ||
        invocation.attemptId !== id
      )
        denied('activation_only');
      await this.recheck(live);
    } else {
      const authorized = await this.options.platform.authorizeComponent(
        actorOf(invocation.principal),
        context.installationId,
        context.component.id,
        pin.installationControlVersion,
        pin.packageDigest
      );
      if (
        authorized.acquisitionKey !== context.acquisitionKey ||
        fingerprintOf(authorized) !== fingerprintOf(context)
      )
        denied('component_binding_changed');
      if (toolName !== undefined) {
        if (
          !live.tools.some((tool) => tool.name === toolName) ||
          !invocation.tool?.operations.includes(toolName)
        )
          denied('tool_not_approved');
      }
    }
    await this.allowed(
      invocation.principal,
      context.installationId,
      context.component.id,
      operation === 'input' ? 'call' : operation,
      signal,
      toolName
    );
    const final = await this.current(id, invocation.principal.tenantId);
    if (final.approval.revision !== approval.revision) denied('approval_changed');
    const selected = this.options.resolveHttpPeer?.(context);
    if (selected === null || (selected && selected.url !== approval.url))
      denied('component_config_changed');
    return {
      id,
      revision: digest([id, approval.revision, context.revisionDigest, context.controlVersion]),
      installationId: context.installationId,
      // Honor the current connection policy even for approvals saved by older versions.
      profile: defaultMcpConnectionProfile,
      ...(selected ? { expectedServerName: selected.serverName } : {}),
      credentialRef: approval.id,
      transport: approval.transport
        ? {
            kind: 'stdio',
            executableId: approval.transport.executableId,
            isolationProfile: approval.transport.isolationProfile
          }
        : {
            kind: 'http',
            url: approval.url,
            addresses: approval.addresses,
            allowPrivateNetwork: approval.allowPrivateNetwork
          }
    };
  }
  /**
   * Sealed material is opened per request under the approval's AAD; a tampered row
   * cannot yield a secret. For an http approval it is the wire header map; for a
   * stdio approval it is the child's ENTIRE environment — the lease
   * carries it as `environment` and the process host passes exactly that to the
   * spawn, so the host environment is never inherited.
   */
  private async credentials(
    id: string,
    invocation: InvocationContext,
    signal: AbortSignal
  ): Promise<{
    headers: Record<string, string>;
    sensitiveValues: string[];
    environment?: Record<string, string>;
  }> {
    await this.authorizeBinding(id, invocation, 'connect', signal);
    const { approval } = await this.current(id, invocation.principal.tenantId);
    const plaintext = this.options.secrets.decrypt(approval.sealedHeaders, approvalAad(approval));
    const sealed = JSON.parse(plaintext) as Record<string, string>;
    if (approval.transport) {
      for (const [name, value] of Object.entries(sealed))
        if (
          !/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name) ||
          typeof value !== 'string' ||
          value.length > 8192 ||
          /[\r\n\0]/.test(value)
        )
          denied('credential_header_forbidden');
      return {
        headers: {},
        environment: { ...sealed },
        sensitiveValues: Object.values(sealed)
      };
    }
    const headers = sealed;
    for (const [name, value] of Object.entries(headers))
      if (!CREDENTIAL_HEADERS.includes(name.toLowerCase()) || typeof value !== 'string')
        denied('credential_header_forbidden');
    return { headers, sensitiveValues: Object.values(headers) };
  }

  // --------------------------------------------------------- consumption

  private async forInvocation(
    invocation: InvocationContext,
    componentId: string
  ): Promise<{ binding: InstalledMcpBinding; approval: InstalledMcpApproval; live: LiveBinding }> {
    if (this.closed) denied('closed');
    const pin = invocation.tool?.plugin ?? denied('installation_missing');
    const context = await this.options.platform.authorizeComponent(
      actorOf(invocation.principal),
      pin.installationId,
      componentId,
      pin.installationControlVersion,
      pin.packageDigest
    );
    const id = bindingIdOf(context);
    const { binding: stored, approval } = await this.readBinding(invocation.principal.tenantId, id);
    if (stored.fingerprint !== fingerprintOf(context)) denied('binding_conflict');
    let live = this.live.get(id);
    if (!live) {
      // A clean suspension or an expired lease may be claimed only through the
      // durable owner-token transition in prepare(). A pre-lease live row is
      // deliberately not recoverable without a trusted release receipt.
      if (
        stored.state !== 'suspended' &&
        !((stored.state === 'preparing' || stored.state === 'ready') && this.leaseExpired(stored))
      ) {
        if (stored.state === 'preparing' || stored.state === 'ready') denied('owner_unconfirmed');
        // A binding fenced by approval revocation keeps naming the APPROVAL
        // as the refusal cause — that is the operator-visible fact; the
        // release mechanics behind it stay secondary.
        if (approval?.status === 'revoked') denied('connection_not_approved');
        denied('binding_revoked');
      }
      if (this.closed) denied('closed');
      live = this.publish(id, stored.context, 'resume');
    }
    await live.preparing;
    if (this.closed) denied('closed');
    const current = await this.current(id, invocation.principal.tenantId);
    if (this.closed) denied('closed');
    if (current.binding.state !== 'ready' || !live.runtime || !live.ready)
      denied('binding_not_ready');
    return { ...current, live };
  }
  async listTools(
    invocation: InvocationContext,
    componentId: string,
    signal?: AbortSignal
  ): Promise<McpTool[]> {
    const { live } = await this.forInvocation(invocation, componentId);
    const tools = await live.runtime!.listTools(invocation, live.id, signal);
    // R08.6: a real per-call list reconciles the projection — the freshly
    // observed catalog is the authority, not the prepare-time snapshot.
    await this.observeCatalog(live, tools);
    await this.current(live.id, invocation.principal.tenantId);
    return tools.filter((tool) => invocation.tool?.operations.includes(tool.name));
  }
  /** Discovery read of one component's resource catalog (approval scope: list). */
  async listResources(
    invocation: InvocationContext,
    componentId: string,
    signal?: AbortSignal
  ): Promise<McpResource[]> {
    const { live } = await this.forInvocation(invocation, componentId);
    const resources = await live.runtime!.listResources(invocation, live.id, signal);
    await this.current(live.id, invocation.principal.tenantId);
    return resources;
  }
  async listResourceTemplates(
    invocation: InvocationContext,
    componentId: string,
    signal?: AbortSignal
  ): Promise<McpResourceTemplate[]> {
    const { live } = await this.forInvocation(invocation, componentId);
    const templates = await live.runtime!.listResourceTemplates(invocation, live.id, signal);
    await this.current(live.id, invocation.principal.tenantId);
    return templates;
  }
  /** One resources/read; the remote read carries the same boundary as a tool call. */
  async readResource(
    invocation: InvocationContext,
    componentId: string,
    uri: string,
    signal?: AbortSignal
  ): Promise<McpResourceContents[]> {
    const { live } = await this.forInvocation(invocation, componentId);
    const contents = await live.runtime!.readResource(invocation, live.id, uri, signal);
    await this.current(live.id, invocation.principal.tenantId);
    return contents;
  }
  private async recordConnection(live: LiveBinding, info: McpConnectionInfo): Promise<void> {
    if (this.live.get(live.id) !== live || live.stop.signal.aborted) denied('binding_revoked');
    await this.options.store.transact(live.context.actor.tenantId, (state) => {
      const binding = state.bindings.find((row) => row.id === live.id) ?? denied('binding_revoked');
      if (
        binding.ownerId !== this.ownerId ||
        !['preparing', 'ready'].includes(binding.state) ||
        !this.leaseAdmits(binding) ||
        !state.approvals.some(
          (row) =>
            row.id === binding.approvalId &&
            row.revision === binding.approvalRevision &&
            row.status === 'approved'
        )
      )
        denied('binding_revoked');
      binding.connectionInfo = structuredClone(info);
    });
  }

  /**
   * R08.6: reconcile the served tool set from a freshly observed server
   * catalog (schema updates, additions and server-side withdrawals act on
   * the actual registered handles — the projection never outlives what the
   * server exposes). Durable first, then live, under the same fences as
   * every owner write; a refused fence throws so the surrounding call
   * fails closed instead of executing against an unacknowledged catalog.
   */
  private async observeCatalog(live: LiveBinding, observed: readonly McpTool[]): Promise<void> {
    if (this.live.get(live.id) !== live || !live.ready || live.stop.signal.aborted) return;
    const tenantId = live.context.actor.tenantId;
    const { approval } = await this.current(live.id, tenantId);
    const next = [...observed];
    if (digest(next) === digest(live.tools)) return;
    await this.options.store.transact(tenantId, (state) => {
      const binding = state.bindings.find((row) => row.id === live.id) ?? denied('binding_revoked');
      if (
        binding.ownerId !== this.ownerId ||
        binding.state !== 'ready' ||
        !this.leaseAdmits(binding)
      )
        denied('binding_revoked');
      const bound = state.approvals.find(
        (row) =>
          row.id === approval.id && row.revision === approval.revision && row.status === 'approved'
      );
      if (!bound) denied('approval_changed');
      binding.tools = structuredClone(next);
      binding.updatedAt = now();
    });
    live.tools = structuredClone(next);
    // B06: the served catalog just changed observably — a projection hooked
    // here re-syncs now instead of waiting out its poll interval.
    this.options.onCatalogChange?.();
  }
  async call(
    invocation: InvocationContext,
    componentId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    operation?: McpOperationRef
  ): Promise<McpCallOutcome> {
    return this.callInstalled(
      undefined,
      invocation,
      componentId,
      toolName,
      args,
      signal,
      operation
    );
  }
  createCallScope() {
    let runtime: McpClientRuntime | undefined;
    let group: ReturnType<McpClientRuntime['createCallScope']> | undefined;
    let closing: Promise<void> | undefined;
    const pending = new Set<Promise<McpCallOutcome>>();
    const dispatch = (current: McpClientRuntime, input: McpCall) => {
      if (runtime && current !== runtime) throw new McpBoundaryError('connection_changed');
      runtime = current;
      group ??= current.createCallScope();
      return group.call(input);
    };
    return {
      call: (...args: Parameters<InstalledMcpOwner['call']>) => {
        if (closing) return Promise.reject(new McpBoundaryError('closed'));
        const work = this.callInstalled(dispatch, ...args);
        pending.add(work);
        void work.then(
          () => pending.delete(work),
          () => pending.delete(work)
        );
        return work;
      },
      close: () =>
        (closing ??= (async () => {
          await Promise.allSettled([...pending]);
          await group?.close();
        })())
    };
  }
  private async callInstalled(
    dispatch: ((runtime: McpClientRuntime, input: McpCall) => Promise<McpCallOutcome>) | undefined,
    invocation: InvocationContext,
    componentId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    operation?: McpOperationRef
  ): Promise<McpCallOutcome> {
    const { live } = await this.forInvocation(invocation, componentId);
    let dispatched = false;
    const input = {
      invocation,
      connectionId: live.id,
      toolName,
      ...(live.session || operation
        ? {
            hostMetadata: {
              ...(live.session
                ? {
                    'ac.cn.tlaic.keeco/conversation': digest([
                      ...scopeKey(invocation.principal),
                      invocation.sessionId ? 'session' : 'run',
                      invocation.sessionId ?? invocation.runId
                    ])
                  }
                : {}),
              ...(operation
                ? {
                    [MCP_OPERATION_KEY]: {
                      operationId: operation.operationId,
                      inputDigest: operation.inputDigest
                    }
                  }
                : {})
            }
          }
        : {}),
      arguments: args,
      signal: AbortSignal.any([live.stop.signal, ...(signal ? [signal] : [])]),
      onDispatch: () => {
        dispatched = true;
      },
      onCatalog: async (tools: readonly McpTool[]) => {
        await this.observeCatalog(live, tools);
        const pin = invocation.tool?.plugin;
        const schema = pin?.provider?.interfaceSchemaDigest;
        if (!matchesMcpInterface(tools, schema === pin?.packageDigest ? undefined : schema))
          throw new McpBoundaryError('operation_contract_changed');
      }
    };
    const tracked = live.session
      ? (live.callTail ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => {
            input.signal.throwIfAborted();
            return live.session!.call(input);
          })
      : dispatch
        ? dispatch(live.runtime!, input)
        : live.runtime!.call(input);
    if (live.session) live.callTail = tracked;
    // B06: accepted calls are in-flight facts — the connection's quiesce
    // drains them (bounded by the close timeout) BEFORE the transport and
    // its stdio subprocess exit; a call never races its own process death.
    let flights = this.inFlightByConnection.get(live.id);
    if (!flights) {
      flights = new Set<Promise<unknown>>();
      this.inFlightByConnection.set(live.id, flights);
    }
    flights.add(tracked as Promise<unknown>);
    try {
      return await tracked;
    } catch (error) {
      // A journal or transport cleanup failure can escape after a write reached the peer.
      if (dispatched && operation) throw new McpBoundaryError('operation_unconfirmed');
      throw error;
    } finally {
      flights.delete(tracked as Promise<unknown>);
      if (flights.size === 0) this.inFlightByConnection.delete(live.id);
    }
  }
  /**
   * Startup recovery: re-verify and resume every binding a previous process suspended
   * cleanly. Each failure is reported (and persisted as `failed`), never hidden.
   */
  async resumeRecoverable(): Promise<{
    resumed: string[];
    failed: { id: string; tenantId: string; code: string }[];
  }> {
    if (this.closed) denied('closed');
    const resumed: string[] = [];
    const failed: { id: string; tenantId: string; code: string }[] = [];
    const recoverable = await this.options.store.listRecoverable(now());
    if (this.closed) denied('closed');
    for (const { tenantId, id } of recoverable) {
      const stored = await this.options.store.transact(tenantId, (state) =>
        structuredClone(state.bindings.find((row) => row.id === id) ?? null)
      );
      if (this.closed) denied('closed');
      if (
        !stored ||
        stored.tenantId !== tenantId ||
        (stored.state !== 'suspended' &&
          !(
            (stored.state === 'preparing' || stored.state === 'ready') &&
            this.leaseExpired(stored)
          ))
      )
        continue;
      const live = this.live.get(id) ?? this.publish(id, stored.context, 'resume');
      try {
        await live.preparing;
        resumed.push(id);
      } catch (error) {
        failed.push({ id, tenantId, code: boundary(error, 'resume_failed').code });
      }
    }
    return { resumed, failed };
  }
  /** Backward-compatible name; recovery now also includes expired owner leases. */
  resumeSuspended(): Promise<{
    resumed: string[];
    failed: { id: string; tenantId: string; code: string }[];
  }> {
    return this.resumeRecoverable();
  }
  /** Components this process currently serves; a synchronous projection for executor operation lists. */
  readyComponents(): InstalledMcpReadyComponent[] {
    const rows: InstalledMcpReadyComponent[] = [];
    for (const live of this.live.values()) {
      if (
        !live.ready ||
        !live.runtime ||
        live.packageKey === null ||
        live.leaseUntilMs === null ||
        Date.now() >= live.leaseUntilMs - this.closeTimeoutMs
      )
        continue;
      rows.push({
        ...(live.principal
          ? {
              principal: {
                tenantId: live.principal.tenantId,
                workspaceId: live.principal.workspaceId,
                subjectKind: live.principal.subjectKind,
                subjectId: live.principal.subjectId,
                source: live.principal.source
              }
            }
          : {}),
        tenantId: live.context.actor.tenantId,
        installationId: live.context.installationId,
        controlVersion: live.context.controlVersion,
        packageKey: live.packageKey,
        packageDigest: live.context.revisionDigest,
        componentId: live.context.component.id,
        componentName: live.context.component.name,
        tools: structuredClone(live.tools)
      });
    }
    return rows;
  }

  /** Admission metadata across owners. This never acquires a transport or grants
   * local dispatch: execution still requires this process's readyComponents. */
  async availableComponents(
    principal: InstalledMcpPrincipal,
    installationId?: string
  ): Promise<InstalledMcpReadyComponent[]> {
    return this.readComponentContext(principal, true, installationId);
  }

  /** Search facts only. Callers must still authorize the selected component before use. */
  async componentContext(
    principal: InstalledMcpPrincipal,
    installationId?: string
  ): Promise<InstalledMcpReadyComponent[]> {
    return this.readComponentContext(principal, false, installationId);
  }

  private async readComponentContext(
    principal: InstalledMcpPrincipal,
    authorize: boolean,
    installationId?: string
  ): Promise<InstalledMcpReadyComponent[]> {
    const state = await this.options.store.transact(principal.tenantId, (value) =>
      structuredClone(value)
    );
    const components: InstalledMcpReadyComponent[] = [];
    for (const binding of state.bindings) {
      if (installationId && binding.context.installationId !== installationId) continue;
      if (binding.state !== 'ready' || !this.leaseAdmits(binding) || !binding.packageKey) continue;
      const approval = state.approvals.find(
        (row) =>
          row.id === binding.approvalId &&
          row.revision === binding.approvalRevision &&
          row.status === 'approved'
      );
      if (!approval || scopeKey(approval.principal).join('\0') !== scopeKey(principal).join('\0'))
        continue;
      const context = binding.context;
      if (authorize)
        try {
          await this.allowed(
            principal,
            context.installationId,
            context.component.id,
            'list',
            AbortSignal.timeout(this.activationTimeoutMs)
          );
          const current = await this.options.platform.authorizeComponent(
            actorOf(principal),
            context.installationId,
            context.component.id,
            context.controlVersion,
            context.revisionDigest
          );
          if (fingerprintOf(current) !== binding.fingerprint) continue;
        } catch (error) {
          if (error instanceof McpBoundaryError || (error instanceof Error && 'code' in error))
            continue;
          throw error;
        }
      components.push({
        principal: structuredClone(approval.principal),
        tenantId: binding.tenantId,
        installationId: context.installationId,
        controlVersion: context.controlVersion,
        packageKey: binding.packageKey,
        packageDigest: context.revisionDigest,
        componentId: context.component.id,
        componentName: context.component.name,
        tools: structuredClone(binding.tools)
      });
    }
    return components;
  }

  // ------------------------------------------------------------- release

  async release(context: StandardResourceContext): Promise<void> {
    const copied = structuredClone(context);
    const id = bindingIdOf(copied);
    const tenantId = copied.actor.tenantId;
    const fingerprint = fingerprintOf(copied);
    // The persistent fence comes first: a late acquire or resume for this key is refused
    // from here on, regardless of which process observes it.
    const fenced = await this.options.store.transact(tenantId, (state) => {
      const row = state.bindings.find((value) => value.id === id);
      if (row) {
        if (row.fingerprint !== fingerprint) denied('binding_conflict');
        const previous = row.state;
        if (previous !== 'released') {
          row.state = 'releasing';
          row.updatedAt = now();
        }
        return { row: structuredClone(row), previous };
      }
      const tombstone: InstalledMcpBinding = {
        id,
        tenantId,
        acquisitionKey: copied.acquisitionKey,
        fingerprint,
        context: copied,
        ownerId: this.ownerId,
        ownerLeaseUntil: null,
        packageKey: null,
        approvalId: null,
        approvalRevision: null,
        state: 'released',
        tools: [],
        failure: 'revoked_before_acquire',
        createdAt: now(),
        updatedAt: now()
      };
      state.bindings.push(tombstone);
      return { row: structuredClone(tombstone), previous: 'released' as const };
    });
    if (fenced.previous === 'released') return;
    // `suspended` and (non-cleanup) `failed` rows were persisted only after their owner
    // confirmed all IO closed; every other live state needs this process or a receipt.
    // The fence replaces the row's state but keeps its lease and failure. A row it fenced
    // from `preparing`/`ready` therefore stays confirmable once that lease has expired,
    // and one it fenced from a closed state stays confirmable at once: a release that
    // arrives early must not strand the key in `releasing` for good.
    const confirmedClosed = this.canConfirmWithoutOwner(fenced.row, fenced.previous);
    try {
      let ownerConfirmed = false;
      if (fenced.row.ownerId === this.ownerId) {
        const live = this.live.get(id);
        if (live) {
          await raceAbort(this.quiesce(live), AbortSignal.timeout(this.closeTimeoutMs));
          this.live.delete(id);
          ownerConfirmed = true;
        } else if (this.locallyQuiesced.has(id) && !needsCleanupReceipt(fenced.row)) {
          ownerConfirmed = true;
        } else if (!confirmedClosed) denied('owner_cleanup_unconfirmed');
      } else if (!confirmedClosed) {
        ownerConfirmed = await this.remoteRelease(fenced.row);
      }
      await this.options.store.transact(tenantId, (state) => {
        const row = state.bindings.find((value) => value.id === id) ?? denied('binding_missing');
        if (row.ownerId !== fenced.row.ownerId) denied('binding_changed');
        if (row.state === 'released') return;
        if (row.state !== 'releasing') denied('binding_changed');
        // Cleanup evidence can change after the waiter observes an expired lease.
        if (!ownerConfirmed && !this.canConfirmWithoutOwner(row, fenced.previous))
          denied('owner_cleanup_unconfirmed');
        row.state = 'released';
        row.ownerLeaseUntil = null;
        row.tools = [];
        if (needsCleanupReceipt(row)) row.failure = null;
        row.updatedAt = now();
      });
      this.locallyQuiesced.delete(id);
      this.options.onCatalogChange?.();
    } catch (error) {
      // The fence stays in place; the platform records release_failed and recover retries.
      const unconfirmed = new McpBoundaryError('owner_cleanup_unconfirmed');
      unconfirmed.cause = error;
      throw unconfirmed;
    }
  }
  /** Report whether the owner confirmed closure or the waiter reached the lease boundary. */
  private async remoteRelease(row: InstalledMcpBinding): Promise<boolean> {
    // The live owner observes the durable release fence during renewal and
    // acknowledges only after its transport has actually closed. Lease expiry
    // alone is never a cleanup receipt for an owner that found it could not close.
    if (!this.options.remoteRelease && this.options.store.durability !== 'memory') {
      // Without an owner router no other process can vouch for that owner. For a row
      // that was live under a lease, the lease is the durable boundary: an owner that
      // is still running acknowledges before it expires (or records that it could not),
      // and one that has crashed never will. Wait for that boundary instead of giving
      // up while it is still ahead.
      const remaining = Date.parse(row.ownerLeaseUntil ?? '') - Date.now();
      const deadline =
        Date.now() + Math.max(this.closeTimeoutMs, Number.isFinite(remaining) ? remaining : 0);
      for (;;) {
        const current = await this.options.store.transact(row.tenantId, (state) => {
          const found = state.bindings.find((binding) => binding.id === row.id);
          if (!found || found.ownerId !== row.ownerId) return denied('binding_changed');
          return structuredClone(found);
        });
        if (current.state === 'released') return true;
        if (current.state !== 'releasing') denied('binding_changed');
        // Nothing further can arrive for a row whose owner could not confirm its IO.
        if (current.failure === 'cleanup_unconfirmed') break;
        if (this.leaseExpired(current)) return false;
        if (current.failure !== 'cleanup_pending' && current.ownerLeaseUntil === null) break;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      denied('owner_cleanup_unconfirmed');
    }
    const router = this.options.remoteRelease ?? denied('owner_cleanup_unconfirmed');
    const receipt: InstalledMcpReleaseReceipt = await raceAbort(
      router({
        tenantId: row.tenantId,
        bindingId: row.id,
        ownerId: row.ownerId
      }),
      AbortSignal.timeout(this.closeTimeoutMs)
    );
    if (
      receipt.released !== true ||
      receipt.bindingId !== row.id ||
      receipt.ownerId !== row.ownerId
    )
      denied('owner_cleanup_unconfirmed');
    return true;
  }
  /** Trusted owner-router entry: the persistent release fence must exist before local IO is confirmed. */
  async closeOwned(input: {
    tenantId: string;
    bindingId: string;
    ownerId: string;
  }): Promise<InstalledMcpReleaseReceipt> {
    const binding = await this.options.store.transact(input.tenantId, (state) =>
      structuredClone(
        state.bindings.find((row) => row.id === input.bindingId) ?? denied('binding_missing')
      )
    );
    if (
      input.ownerId !== this.ownerId ||
      binding.ownerId !== this.ownerId ||
      (binding.state !== 'releasing' && binding.state !== 'released')
    )
      denied('release_not_fenced');
    const live = this.live.get(binding.id);
    if (!live) {
      if (binding.state === 'released') {
        this.locallyQuiesced.delete(binding.id);
        return { bindingId: binding.id, ownerId: this.ownerId, released: true };
      }
      if (this.locallyQuiesced.has(binding.id) && !needsCleanupReceipt(binding)) {
        await this.confirmFencedRelease(input.tenantId, binding.id);
        this.locallyQuiesced.delete(binding.id);
        return { bindingId: binding.id, ownerId: this.ownerId, released: true };
      }
      return denied('owner_cleanup_unconfirmed');
    }
    await raceAbort(this.quiesce(live), AbortSignal.timeout(this.closeTimeoutMs));
    await this.confirmFencedRelease(input.tenantId, binding.id);
    this.live.delete(binding.id);
    return { bindingId: binding.id, ownerId: this.ownerId, released: true };
  }
  private async confirmFencedRelease(tenantId: string, bindingId: string): Promise<void> {
    await this.options.store.transact(tenantId, (state) => {
      const row = state.bindings.find((binding) => binding.id === bindingId);
      if (!row || row.ownerId !== this.ownerId) return;
      if (row.state === 'releasing') {
        row.state = 'released';
        row.ownerLeaseUntil = null;
        row.tools = [];
        if (needsCleanupReceipt(row)) row.failure = null;
      } else if (row.failure === 'cleanup_pending') {
        row.failure = null;
      } else return;
      row.updatedAt = now();
    });
  }
  /** Stop admission, wait the activation to settle, then confirm the runtime released its IO. */
  private async quiesce(live: LiveBinding): Promise<void> {
    if (live.leaseTimer) {
      clearTimeout(live.leaseTimer);
      live.leaseTimer = null;
    }
    live.ready = false;
    live.stop.abort();
    // Record the outstanding cleanup before waiting on IO. It can still be
    // draining when the durable lease reaches its takeover deadline.
    await this.options.store
      .transact(live.context.actor.tenantId, (state) => {
        const row = state.bindings.find((binding) => binding.id === live.id);
        if (
          row?.ownerId === this.ownerId &&
          (row.state === 'preparing' || row.state === 'ready' || row.state === 'releasing') &&
          !needsCleanupReceipt(row)
        ) {
          row.failure = 'cleanup_pending';
          row.updatedAt = now();
        }
      })
      .catch(() => undefined);
    await live.preparing.catch(() => undefined);
    // B06: drain accepted calls (bounded) BEFORE the transport and its stdio
    // subprocess exit — an unconfirmed call settles by its own outcome
    // (unknown where unobservable), never by process death racing it (I-08).
    const flights = this.inFlightByConnection.get(live.id);
    if (flights && flights.size > 0) {
      await raceAbort(
        Promise.allSettled([...flights]),
        AbortSignal.timeout(this.closeTimeoutMs)
      ).catch(() => undefined);
      this.inFlightByConnection.delete(live.id);
    }
    if (live.runtime) {
      await live.runtime.close();
      live.runtime = null;
    }
  }

  // ------------------------------------------------------------ shutdown

  /**
   * Process shutdown: confirm every owned runtime closed, then persist `suspended` so a
   * later process can resume after re-verification. Unconfirmed IO leaves the binding
   * `ready` under this owner id, which no other process may adopt without a receipt.
   */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.ownerLeaseTick);
    await this.leaseRenewal?.catch(() => undefined);
    const results = await Promise.allSettled(
      [...this.live.values()].map((live) => this.suspend(live))
    );
    this.locallyQuiesced.clear();
    if (results.some((result) => result.status === 'rejected')) denied('owner_cleanup_unconfirmed');
  }
  private async suspend(live: LiveBinding): Promise<void> {
    const wasReady = live.ready;
    await raceAbort(this.quiesce(live), AbortSignal.timeout(this.closeTimeoutMs));
    await this.options.store.transact(live.context.actor.tenantId, (state) => {
      const row = state.bindings.find((value) => value.id === live.id);
      if (!row || row.ownerId !== this.ownerId) return;
      if (row.state === 'ready') {
        row.state = 'suspended';
        row.ownerLeaseUntil = null;
      } else if (row.state === 'preparing') {
        row.state = 'failed';
        row.failure = 'owner_closed';
        row.ownerLeaseUntil = null;
      } else if (row.state === 'releasing') {
        row.state = 'released';
        row.ownerLeaseUntil = null;
        row.tools = [];
      }
      if ((row.state === 'suspended' || row.state === 'released') && needsCleanupReceipt(row))
        row.failure = null;
      row.updatedAt = now();
    });
    this.live.delete(live.id);
    if (wasReady) this.options.onCatalogChange?.();
  }
}
