import type { Context } from '@keeco/cordis';
import type { PluginActivationHandle } from '@keeco/plugin-platform';
export interface TrustedRelease {
  readonly sourceNamespace: string;
  readonly packageKey: string;
  readonly version: string;
  readonly digest: string;
  activate(context: Context): PluginActivationHandle | Promise<PluginActivationHandle>;
}
