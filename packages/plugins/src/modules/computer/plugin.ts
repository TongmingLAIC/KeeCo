/**
 * Computer-use plugin definition (WP08 minimal vertical) — the capability
 * bundle the composition root mounts. It now lives in the computer builtin
 * module: the module owns the bundle assembly and the Cordis lifecycle
 * (`cordis.ts`), while the service, provider registry and the pinned cua
 * driver adapter stay in `@keeco/computer-use` / `@keeco/computer-use-cua`
 * (driver isolation unchanged).
 *
 * What mounting means here: one CuaProvider over the pinned, digest-verified
 * cua-driver binary (CLI transport), one provider-registry entry under the
 * `cua` alias, one ComputerUseService over the shared interaction store +
 * WP04 authority, and the fixed four-tool whitelist registered on the host's
 * tool runtime through the host-provided registrar.
 */

import type { CuaProvider } from '@keeco/computer-use-cua';

import type { ProviderRegistry } from '@keeco/computer-use';
import { defineComputerProviderPlugin, type ComputerProviderPlugin } from './provider-plugin.js';

export { COMPUTER_USE_PLUGIN_ID } from './provider-plugin.js';

import type { ComputerUsePluginDeps } from '../../composition/slots/computer.integration.js';
export type { ComputerUsePluginDeps };
export type ComputerUsePlugin = ComputerProviderPlugin<CuaProvider>;

export async function defineComputerUsePlugin(
  deps: ComputerUsePluginDeps,
  registry: ProviderRegistry
): Promise<ComputerUsePlugin> {
  const { CuaDriverCliClient, CuaProvider } = await import('@keeco/computer-use-cua');
  const client = new CuaDriverCliClient({
    binaryPath: deps.driver.binaryPath,
    ...(deps.driver.socketPath ? { socketPath: deps.driver.socketPath } : {}),
    ...(deps.driver.timeoutMs === undefined ? {} : { timeoutMs: deps.driver.timeoutMs })
  });
  const provider = new CuaProvider({
    client,
    version: deps.driver.version,
    attachments: deps.attachments
  });
  return defineComputerProviderPlugin({ ...deps, providerId: 'cua', provider }, registry);
}
