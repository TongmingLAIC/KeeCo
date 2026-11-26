import { createDesktopAgentCordisPlugin, type SharedPluginInput } from './connection-plugin.js';
import type { ExternalAgentConfigurations } from './discovery.js';
import type { DesktopProvider } from './desktop-protocols.js';
import type { CodexConnectionConfig } from './codex.js';
import type { DesktopExternalAgentSetup } from './setup.js';

/** Supplied only by the trusted desktop host, after its store and authorization ports are ready. */
export interface ExternalConnectionHost {
  shared: SharedPluginInput;
  configured: ExternalAgentConfigurations;
  fallback(provider: string): CodexConnectionConfig;
  configuration: DesktopExternalAgentSetup['configuration'];
}

export function desktopConnectionPlugin(provider: DesktopProvider, host: ExternalConnectionHost) {
  return createDesktopAgentCordisPlugin({
    ...host.shared,
    config: {
      ...host.fallback(provider),
      provider,
      entrypoint: '/not-installed',
      resourceRoot: '/not-installed',
      egressHosts: []
    },
    resolveConfig: async (owner) => {
      const config = await host.configuration(owner, provider);
      if (!('entrypoint' in config) || !('resourceRoot' in config))
        throw new Error('external_agent_runtime_required');
      return {
        ...config,
        provider,
        entrypoint: config.entrypoint,
        resourceRoot: config.resourceRoot,
        egressHosts: config.egressHosts ?? []
      };
    }
  });
}

/** Only the sealed release entry selected above can receive the host facilities. */
export async function loadExternalConnection(
  release: (typeof import('./plugin-catalog.js').externalAgentPlugins)[number],
  host: ExternalConnectionHost
) {
  if (!release.executable) throw new Error('external_agent_read_only');
  const module: {
    createPlugin(input: typeof host): import('./connection-plugin.js').ExternalConnectionPlugin;
  } = await import(release.entry.name);
  return module.createPlugin(host);
}
