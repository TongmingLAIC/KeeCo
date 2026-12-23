import type { PluginRegistration } from '../mount.js';
import type { WebNativeToolSpec } from './web.native.js';
import type {
  InteractionScope,
  InteractionStore,
  OwnedAttachmentPort,
  InteractionAuthority
} from '@keeco/interaction-runtime';
import type { RunContext, BrowserUseService, ProviderRegistry } from '@keeco/browser-use';
/** Side-effect classification the tool bridge consumes. */
export type ToolSideEffect = 'read' | 'write';

export interface BrowserToolSpec {
  readonly id: string;
  readonly description: string;
  readonly sideEffect: ToolSideEffect;
  readonly isIsolatedRead?: (args: unknown) => boolean;
  readonly activity?: import('@keeco/contracts').SessionActivityAction;
  readonly schema: Record<string, unknown>;
}

/** The per-call execution context every tool handler receives. */
export interface BrowserToolContext {
  readonly scope: InteractionScope;
  readonly run: RunContext;
  readonly resourceId?: string;
  readonly signal?: AbortSignal;
}

export type ToolInvoke = (
  id: string,
  args: Record<string, unknown>,
  context: BrowserToolContext
) => Promise<
  Record<string, unknown> & {
    dispatchRefused?: true;
    error?: { code: string; message: string; recovery: string };
  }
>;

export interface BrowserUsePluginDeps {
  readonly nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
  readonly store: InteractionStore;
  readonly authoritySource: ConstructorParameters<typeof InteractionAuthority>[0]['source'];
  readonly launchRoot: string;
  readonly attachments: OwnedAttachmentPort;
  readonly devServices?: ReadonlyArray<{ host: string; port: number; label: string }>;
  readonly node: { nodeId: string; authorityDomain: string };
  readonly launch?: {
    readonly headless?: boolean;
    readonly viewport?: { width: number; height: number };
    readonly closeTimeoutMs?: number;
  };
  readonly attachEndpoints?: ReadonlyArray<{ ref: string; url: string }>;
  readonly enterpriseAttach?: EnterpriseAttachResolver;
  readonly remoteNodeEntitlement?: RemoteNodeEntitlementResolver;
  readonly remoteNodeOf?: (alias: string) => string | null;
  readonly leaseTtlMs?: number;
  readonly capacity?: { maxLive: number };
}

import type { BrowserDriverProvider } from '@keeco/interaction-runtime';
import type { ResourceBinding } from '@keeco/interaction-contracts';
import type {
  EnterpriseAttachResolver,
  RemoteNodeEntitlementResolver,
  ProviderRouter,
  ScreencastCapableProvider
} from '@keeco/browser-use';
export interface BrowserDriver extends BrowserDriverProvider, ScreencastCapableProvider {
  nativePresentation(
    binding: ResourceBinding,
    interactive: boolean,
    expiresAt: number
  ): Promise<{ token: string; expiresAt: number; interactive: boolean } | null>;
  inhibitNative(id: string): Promise<void>;
  borrowApplicationPage<T>(
    binding: ResourceBinding,
    assertCurrent: () => Promise<void>,
    consume: (page: unknown, check: () => Promise<void>) => Promise<T>,
    workflow?: { fence: number; readOnly: boolean; allowSameOriginPopups?: boolean }
  ): Promise<T>;
}

export interface BrowserMount {
  readonly providerId: string;
  readonly service: BrowserUseService;
  readonly provider: BrowserDriver;
  readonly invoke: ToolInvoke;

  registerTools(
    register: (
      definitions: ReadonlyArray<{
        id: string;
        description: string;
        sideEffect: string;
        schema: Record<string, unknown>;
      }>
    ) => () => void
  ): () => void;
  readonly closed: boolean;
  close(): Promise<{ disposed: number; leftovers: number }>;
  readonly router: ProviderRouter;
  registration(): PluginRegistration;
}
export interface BrowserIntegration {
  tools: readonly BrowserToolSpec[];
  nativeTools(): readonly WebNativeToolSpec[];
  bind(service: BrowserUseService): ToolInvoke;
  create(options: BrowserUsePluginDeps, registry: ProviderRegistry): Promise<BrowserMount>;

  modelSchema(tool: BrowserToolSpec): Record<string, unknown>;
  providerId: string;
  version(): string;
  driver(options: {
    launch: NonNullable<BrowserUsePluginDeps['launch']> & {
      rootDir: string;
      allowPublicNetwork?: boolean;
      devServices?: NonNullable<BrowserUsePluginDeps['devServices']>;
    };
    attachments: OwnedAttachmentPort;
  }): BrowserDriver & { dispose(): Promise<{ disposed: number; leftovers: number }> };
}
