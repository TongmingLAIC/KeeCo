import type { Context, Plugin as CordisPlugin } from '@keeco/cordis';

/** The session host publishes this registration port in the active Cordis scope. */
export interface SessionCapabilityRegistry {
  register(
    context: Context,
    capabilities: readonly string[],
    options?: { initiallyVisible?: readonly string[] }
  ): void;
}

declare module '@keeco/cordis' {
  interface Context {
    sessionCapabilities: SessionCapabilityRegistry;
  }
}

/** KeeCo catalog declarations; the Cordis kernel neither interprets nor owns them. */
export interface PluginMetadata {
  /** Uses kernel capabilities only. The host mounts it in a scope that holds nothing else. */
  readonly kernel?: true;
  session?: {
    readonly plugin: Plugin;
    /** Governed capability declarations, never an authorization grant. */
    readonly capabilities?: readonly string[];
    readonly config?: unknown;
  };
  /** Public form schema only; Config remains the runtime validator. */
  ConfigSchema?: Readonly<Record<string, unknown>>;
}

export type Plugin<T = unknown> = CordisPlugin<T> & PluginMetadata;
export type PluginObject<T = unknown> = CordisPlugin.Object<T> & PluginMetadata;

/** Declare an existing host tool surface and mount only the operations sealed for this Session. */
export function sessionCapabilityModule(
  name: string,
  capabilities: readonly string[],
  initiallyVisible: readonly string[] = []
): NonNullable<PluginMetadata['session']> {
  return {
    capabilities,
    plugin: {
      name,
      inject: ['sessionCapabilities'],
      apply(ctx) {
        const host = ctx.get('sessionCapabilities')!;
        host.register(ctx, capabilities, { initiallyVisible });
      }
    }
  };
}
