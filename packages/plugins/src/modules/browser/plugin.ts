/**
 * Browser-use plugin definition — the capability bundle the
 * composition root (apps/api runtime / worker profile) mounts. It now lives
 * in the browser builtin module: the module owns the bundle assembly and the
 * Cordis lifecycle (`cordis.ts`), while the service, provider registry,
 * router and driver stay in `@keeco/browser-use` /
 * `@keeco/browser-use-playwright` (driver isolation unchanged).
 *
 * What mounting means here: one PlaywrightProvider (pinned driver), one
 * provider-registry entry under the `playwright` alias, one BrowserUseService
 * over the shared interaction store + WP04 authority, and the fixed tool
 * whitelist registered on the host's tool runtime through the host-provided
 * registrar — never a second registry or parallel runtime.
 */

import type { BrowserDriverProvider } from '@keeco/interaction-runtime';
import { InteractionAuthority } from '@keeco/interaction-runtime';
import {
  BrowserUseService,
  ProviderRouter,
  type ProviderRegistry,
  type ScreencastCapableProvider
} from '@keeco/browser-use';
import { BROWSER_TOOL_WHITELIST, createBrowserUseToolAccess } from './tools.js';

export const BROWSER_USE_PLUGIN_ID = 'browser-use';

import type { BrowserUsePluginDeps } from '../../composition/slots/browser.integration.js';
export type { BrowserUsePluginDeps };
export interface BrowserUsePlugin {
  readonly id: string;
  readonly providerId: 'playwright';
  readonly tools: typeof BROWSER_TOOL_WHITELIST;
  readonly service: BrowserUseService;
  /**
   * The composed driver — the composition root builds BrowserHumanPort and the
   * BrowserFrameSource on it, so it must carry the screencast surface too
   * (PlaywrightProvider satisfies both).
   */
  readonly provider: BrowserDriverProvider &
    ScreencastCapableProvider &
    Pick<
      import('@keeco/browser-use-playwright').PlaywrightProvider,
      'borrowApplicationPage' | 'nativePresentation' | 'inhibitNative'
    >;
  /**
   * The routing seam over the local driver (WP11 remote-provider slice):
   * remote-node providers register here under their pairing aliases as their
   * capabilities arrive. Present whenever the plugin composed — the service
   * consumes it through `provider`, so absence just means no remotes yet.
   */
  readonly router: ProviderRouter;
  readonly invoke: ReturnType<typeof createBrowserUseToolAccess>;
  /** True once disposal started; the bundle refuses new work from then on. */
  readonly closed: boolean;
  /**
   * Host-shutdown disposal: kills every live driver session. The composition
   * root and the module's Cordis plugin both call it; the underlying dispose
   * runs exactly once and every caller observes the same result. Resource
   * rows stay as-is (lease TTL / recovery owns their expiry, same as a
   * crash).
   */
  close(): Promise<{ disposed: number; leftovers: number }>;
  /** Host-driven registration: the host owns the tool runtime, not this plugin. */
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
}

/**
 * Assemble the browser-use capability. The PlaywrightProvider import is
 * deferred so contract-only consumers of this package do not pay for the
 * driver's browser dependency at load time.
 */
export async function defineBrowserUsePlugin(
  deps: BrowserUsePluginDeps,
  registry: ProviderRegistry
): Promise<BrowserUsePlugin> {
  const { PlaywrightProvider } = await import('@keeco/browser-use-playwright');
  const provider = new PlaywrightProvider({
    ...(deps.nativeBrowser ? { nativeBrowser: deps.nativeBrowser } : {}),
    launch: {
      rootDir: deps.launchRoot,
      ...(deps.launch?.headless === undefined ? {} : { headless: deps.launch.headless }),
      ...(deps.launch?.viewport === undefined ? {} : { viewport: deps.launch.viewport }),
      ...(deps.launch?.closeTimeoutMs === undefined
        ? {}
        : { closeTimeoutMs: deps.launch.closeTimeoutMs }),
      ...(deps.devServices === undefined ? {} : { devServices: deps.devServices })
    },
    attachments: deps.attachments,
    ...(deps.attachEndpoints === undefined || deps.attachEndpoints.length === 0
      ? {}
      : { attach: { endpoints: [...deps.attachEndpoints] } })
  });
  const removeProvider = registry.register('playwright', provider);
  const router = new ProviderRouter({ default: provider, defaultAlias: 'playwright' });
  const authority = new InteractionAuthority({ source: deps.authoritySource });
  const service = new BrowserUseService({
    store: deps.store,
    provider: router,
    resolveProvider: (alias) => router.resolve(alias),
    authority,
    node: deps.node,
    ...(deps.leaseTtlMs === undefined ? {} : { leaseTtlMs: deps.leaseTtlMs }),
    ...(deps.enterpriseAttach === undefined ? {} : { enterpriseAttach: deps.enterpriseAttach }),
    ...(deps.remoteNodeEntitlement === undefined
      ? {}
      : { remoteNodeEntitlement: deps.remoteNodeEntitlement }),
    ...(deps.remoteNodeOf === undefined ? {} : { remoteNodeOf: deps.remoteNodeOf }),
    ...(deps.capacity === undefined ? {} : { capacity: deps.capacity })
  });
  const invoke = createBrowserUseToolAccess(service);
  let closed = false;
  let closing: Promise<{ disposed: number; leftovers: number }> | null = null;
  const registrations = new Set<() => void>();
  const close = (): Promise<{ disposed: number; leftovers: number }> => {
    closed = true;
    closing ??= (async () => {
      const failures: unknown[] = [];
      for (const dispose of [...registrations]) {
        try {
          dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      const result = await provider.dispose();
      if (!result.leftovers) removeProvider();
      if (failures.length)
        throw new AggregateError(failures, 'browser-use_registration_cleanup_failed');
      return result;
    })();
    return closing;
  };
  return {
    id: BROWSER_USE_PLUGIN_ID,
    providerId: 'playwright',
    tools: BROWSER_TOOL_WHITELIST,
    service,
    provider,
    router,
    get closed() {
      return closed;
    },
    async invoke(...args) {
      if (closed) throw new Error('browser-use_plugin_closed');
      return invoke(...args);
    },
    close,
    registerTools(register) {
      if (closed) throw new Error('browser-use_plugin_closed');
      const retract = register(
        BROWSER_TOOL_WHITELIST.map((tool) => ({
          id: tool.id,
          description: tool.description,
          sideEffect: tool.sideEffect,
          schema: tool.schema
        }))
      );
      const dispose = () => {
        if (!registrations.has(dispose)) return;
        retract();
        registrations.delete(dispose);
      };
      registrations.add(dispose);
      return dispose;
    }
  };
}
