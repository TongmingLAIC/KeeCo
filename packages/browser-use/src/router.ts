import type {
  ActionReceipt,
  CloseReceipt,
  InteractionError,
  HumanDragAction,
  Observation,
  ProviderCapabilities,
  ResourceBinding,
  WaitRequest
} from '@keeco/interaction-contracts';
import type {
  BrowserDriverProvider,
  DownloadOutcome,
  ObserveRequest,
  ResourceBindingOpen,
  TrustedExecutionEnvelope,
  TrustedResourceSpec,
  ValidatedAction
} from '@keeco/interaction-runtime';
import type { WaitResult } from '@keeco/interaction-runtime';

/**
 * Provider router (WP11 remote-provider slice) — one BrowserDriverProvider
 * seam that multiplexes the local driver and any number of remote-node
 * providers. The service, ResourceManager and OperationController keep their
 * single-provider shape; routing is by the ALIAS that identities already
 * carry: open() routes on spec.providerId, every binding-carrying call routes
 * on binding.providerId (design §6: one alias owns a resource for its whole
 * activation, so the mapping is stable by construction).
 *
 * Aliases are pairing-scoped and host-registered — the local driver sits
 * under `playwright`, a remote node under whatever alias its pairing granted
 * (distinct by construction: registerRemote refuses a duplicate). The router
 * holds no authority and grants nothing; it never falls back to the default
 * for an unknown alias — that would execute a remote resource's action on
 * the local driver.
 *
 * Known first-slice limitations (honest, documented):
 * describe() has no routing context, so it answers the DEFAULT provider —
 * capability LISTING is local; per-resource admission uses describeOf()
 * through the service. noteBinding/surfaceRevision route through the
 * open-time owners map (in-memory; after a restart surfaceRevision falls
 * back to the default's null, which is what a remote would answer anyway).
 */
export class ProviderRouter implements BrowserDriverProvider {
  private readonly remotes = new Map<string, BrowserDriverProvider>();
  private readonly remoteNodes = new Map<string, string>();
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly options: {
      readonly default: BrowserDriverProvider;
      readonly defaultAlias: string;
    }
  ) {}

  /**
   * Register one remote-node provider under its pairing alias. A duplicate
   * alias — including the local default's — refuses: two providers answering
   * one alias would make resource ownership ambiguous.
   */
  registerRemote(input: {
    alias: string;
    nodeId: string;
    provider: BrowserDriverProvider;
  }): { status: 'registered' } | { status: 'refused'; reason: string } {
    if (input.alias === this.options.defaultAlias)
      return { status: 'refused', reason: `alias ${input.alias} is the local provider` };
    if (this.remotes.has(input.alias)) {
      const owner = this.remoteNodes.get(input.alias);
      if (owner === input.nodeId) return { status: 'registered' };
      return {
        status: 'refused',
        reason: `alias ${input.alias} already serves node ${owner ?? 'unknown'}`
      };
    }
    this.remotes.set(input.alias, input.provider);
    this.remoteNodes.set(input.alias, input.nodeId);
    return { status: 'registered' };
  }

  remoteAliases(): string[] {
    return [...this.remotes.keys()];
  }

  /** Resolve the provider an alias names; null when nothing serves it. */
  resolve(alias: string | undefined): BrowserDriverProvider | null {
    if (alias === undefined || alias === this.options.defaultAlias) return this.options.default;
    return this.remotes.get(alias) ?? null;
  }

  /**
   * The node id owning a REGISTERED remote alias — null for the local default
   * (or an alias nothing serves). The open boundary needs the target node
   * before any driver session exists, to ask device entitlement about it.
   */
  nodeOf(alias: string): string | null {
    if (alias === this.options.defaultAlias) return null;
    return this.remoteNodes.get(alias) ?? null;
  }

  /** describe() with an explicit alias — per-resource admission path. */
  async describeOf(alias: string | undefined): Promise<ProviderCapabilities | null> {
    const provider = this.resolve(alias);
    if (provider === null) return null;
    return await provider.describe();
  }

  async describe(): Promise<ProviderCapabilities> {
    return await this.options.default.describe();
  }

  registeredAttachRefs(): string[] {
    return [
      ...this.options.default.registeredAttachRefs(),
      ...[...this.remotes.values()].flatMap((provider) => provider.registeredAttachRefs())
    ];
  }

  sessionCount(): number {
    return (
      this.options.default.sessionCount() +
      [...this.remotes.values()].reduce((sum, provider) => sum + provider.sessionCount(), 0)
    );
  }

  async open(spec: TrustedResourceSpec, signal: AbortSignal): Promise<ResourceBindingOpen> {
    const provider = this.routed(spec.providerId);
    const opened = await provider.open(spec, signal);
    this.owners.set(spec.resourceId, spec.providerId);
    return opened;
  }

  async observe(
    binding: ResourceBinding,
    request: ObserveRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<Observation> {
    return await this.routed(binding.providerId).observe(binding, request, envelope, signal);
  }

  async act(
    validated: ValidatedAction,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<ActionReceipt> {
    return await this.routed(envelope.binding.providerId).act(validated, envelope, signal);
  }

  async humanDrag(
    action: HumanDragAction,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ) {
    const driver = this.routed(envelope.binding.providerId);
    if (!driver.humanDrag) throw new Error('capability_unavailable: live drag unavailable');
    return driver.humanDrag(action, envelope, signal);
  }

  async cancelHumanDrag(resourceId: string) {
    await this.ownerOf(resourceId).cancelHumanDrag?.(resourceId);
  }

  async wait(
    binding: ResourceBinding,
    request: WaitRequest,
    envelope: TrustedExecutionEnvelope,
    signal: AbortSignal
  ): Promise<WaitResult> {
    return await this.routed(binding.providerId).wait(binding, request, envelope, signal);
  }

  async navigate(
    binding: ResourceBinding,
    url: string,
    options?: { timeoutMs?: number; waitUntil?: 'commit' }
  ): Promise<{ url: string; revision: number }> {
    return await this.routed(binding.providerId).navigate(binding, url, options);
  }

  async navigationInfo(binding: ResourceBinding) {
    const provider = this.routed(binding.providerId);
    if (!provider.navigationInfo)
      throw new Error('capability_unavailable: browser history unavailable');
    return provider.navigationInfo(binding);
  }

  async navigateHistory(binding: ResourceBinding, command: 'back' | 'forward' | 'reload') {
    const provider = this.routed(binding.providerId);
    if (!provider.navigateHistory)
      throw new Error('capability_unavailable: browser history unavailable');
    await provider.navigateHistory(binding, command);
  }

  async tabs(binding: ResourceBinding) {
    return await this.routed(binding.providerId).tabs(binding);
  }

  async read(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    budgetChars?: number
  ): Promise<{ text: string; truncated: boolean; revision: number }> {
    return await this.routed(binding.providerId).read(binding, envelope, budgetChars);
  }

  async collectDeliveries(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope
  ): Promise<DownloadOutcome[]> {
    return await this.routed(binding.providerId).collectDeliveries(binding, envelope);
  }

  async uploadFromAttachment(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope,
    input: { attachmentId: string; targetRef: string; observationRevision: number }
  ): Promise<void | InteractionError> {
    return await this.routed(binding.providerId).uploadFromAttachment(binding, envelope, input);
  }

  async diagnostics(binding: ResourceBinding): Promise<{ console: unknown[]; network: unknown[] }> {
    return await this.routed(binding.providerId).diagnostics(binding);
  }

  async close(binding: ResourceBinding, reason: string): Promise<CloseReceipt> {
    return await this.routed(binding.providerId).close(binding, reason);
  }

  noteBinding(resourceId: string, binding: { activationId: string; generation: number }): void {
    this.ownerOf(resourceId).noteBinding(resourceId, binding);
  }

  transformRevision(resourceId: string) {
    const owner = this.ownerOf(resourceId);
    return owner.transformRevision?.(resourceId) ?? owner.surfaceRevision(resourceId);
  }

  surfaceRevision(resourceId: string): number | null {
    return this.ownerOf(resourceId).surfaceRevision(resourceId);
  }

  private routed(alias: string): BrowserDriverProvider {
    const provider = this.resolve(alias);
    if (provider === null)
      throw new Error(
        `capability_unavailable: provider alias ${alias} is not registered on this host (registered: ${[
          this.options.defaultAlias,
          ...this.remoteAliases()
        ].join(', ')})`
      );
    return provider;
  }

  private ownerOf(resourceId: string): BrowserDriverProvider {
    const alias = this.owners.get(resourceId);
    if (alias === undefined) return this.options.default;
    return this.resolve(alias) ?? this.options.default;
  }
}
