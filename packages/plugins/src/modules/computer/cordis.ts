/**
 * Cordis lifecycle for the computer builtin module. Same ownership boundary
 * as the browser family: the composition root assembles the bundle (shared
 * interaction store, authority source, pinned driver installation) and mounts
 * this plugin, which registers `ctx.computerUse`, exposes readiness and
 * releases the provider through `ctx.effect`.
 *
 * Driver isolation is unchanged: `@keeco/computer-use-cua` is imported
 * lazily by the bundle and never by this plugin.
 */

import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { BuiltinToolContribution } from '../types.js';
import { ownBuiltinTools } from '../owned-tools.js';
import type { ComputerProviderPlugin } from './provider-plugin.js';

declare module '@keeco/cordis' {
  interface Context {
    computerUse: ComputerUseHost;
  }
}

/** Product name of the computer Cordis plugin. */
export const COMPUTER_USE_CORDIS_PLUGIN = 'keeco-computer-use';

/** The Cordis-owned computer capability surface (`ctx.computerUse`). */
export class ComputerUseHost extends Service {
  readonly plugin: ComputerProviderPlugin;

  readonly contributions: readonly BuiltinToolContribution[];
  constructor(
    ctx: Context,
    plugin: ComputerProviderPlugin,
    contributions: readonly BuiltinToolContribution[] = []
  ) {
    super(ctx, 'computerUse');
    this.plugin = plugin;
    this.contributions = ownBuiltinTools(ctx, contributions);
  }

  /** Composed and not yet released. */
  get ready(): boolean {
    return !this.plugin.closed;
  }

  get providerId(): string {
    return this.plugin.providerId;
  }

  get tools(): ComputerProviderPlugin['tools'] {
    return this.plugin.tools;
  }

  release(): Promise<{ disposed: number; leftovers: number }> {
    return this.plugin.close();
  }
}

export function createComputerUseCordisPlugin(
  plugin: ComputerProviderPlugin,
  contributions?: readonly BuiltinToolContribution[]
): Plugin.Object {
  return {
    name: COMPUTER_USE_CORDIS_PLUGIN,
    apply(ctx) {
      const host = new ComputerUseHost(ctx, plugin, contributions);
      ctx.effect(() => () => host.release(), COMPUTER_USE_CORDIS_PLUGIN);
    }
  };
}
