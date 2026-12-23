import type { Context, Fiber, Plugin } from '@keeco/cordis';
import type {
  PluginActivationHandle,
  PluginActivator,
  PluginInstallationRecord,
  PluginPackageRecord
} from '@keeco/plugin-platform';
import { PluginActivationCleanupError } from '@keeco/plugin-platform';
import releases, { type TrustedRelease } from '@keeco/plugins/composition/bindings/trusted.release';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
/**
 * Trusted plugin module registry: the ONLY code that may be activated
 * in-process. Entries are statically imported first-party modules keyed by
 * `sourceNamespace/packageKey@version#digest` — an explicit allow-list compiled
 * into the application, never derived from bundle bytes, remote
 * sources, or user input. Empty by default: no third-party code runs in the
 * API process until a first-party module is added here.
 */
export const trustedPluginModules: Record<string, Plugin> = {};

/**
 * Cordis activation assembly: applies the allow-listed module
 * under the application's root Context via the official `Context.plugin`
 * API; release is the Fiber's dispose — resolved only after Cordis has run
 * the scope's disposals. A package without a registry entry fails closed.
 */
export class CordisPluginActivator implements PluginActivator {
  constructor(
    private readonly root: Context,
    private readonly registry: Record<string, Plugin> = trustedPluginModules
  ) {}

  async activate(
    pkg: PluginPackageRecord,
    _installation: PluginInstallationRecord
  ): Promise<PluginActivationHandle> {
    const key = `${pkg.sourceNamespace}/${pkg.packageKey}@${pkg.version}#${pkg.digest}`;
    const release = optionalProvider<TrustedRelease>(
      (releases as readonly TrustedRelease[]).filter(
        (item) =>
          item.sourceNamespace === pkg.sourceNamespace &&
          item.packageKey === pkg.packageKey &&
          item.version === pkg.version
      ),
      key
    );
    if (release) {
      if (release.digest !== pkg.digest)
        throw new Error('Package digest does not match the compiled first-party release');
      return release.activate(this.root);
    }
    const plugin = this.registry[key];
    if (!plugin) {
      throw new Error(
        `no trusted module registered for ${key}; bundle loading arrives with P13 artifacts`
      );
    }
    const fiber: Fiber = this.root.plugin(plugin);
    try {
      await fiber;
      if (fiber.state !== 2 /* Cordis FiberState.ACTIVE */)
        throw new Error(`trusted plugin ${key} did not reach active state`);
    } catch (cause) {
      try {
        await fiber.dispose();
      } catch (cleanupError) {
        throw new PluginActivationCleanupError({ release: () => fiber.dispose() }, cleanupError);
      }
      throw cause;
    }
    return {
      release: () => fiber.dispose()
    };
  }
}
