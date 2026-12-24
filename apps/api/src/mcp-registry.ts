import type {
  DiscoveredMcpService,
  LocalMcpInventory,
  ManagedMcpConnection,
  McpClientInstallations,
  McpConfiguredPeer,
  McpFramework,
  McpRegistryEntry
} from '@keeco/contracts';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';
import type { McpRegistryContribution } from '@keeco/plugins/composition/mcp-registry';
import type { HostBundle } from './builtin-bundles.js';
import { isStandaloneMcpInstallation } from './custom-mcp-connector.js';
import { standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';

export interface McpRegistrySources {
  contributions?: readonly McpRegistryContribution[];
  listeners?: readonly DiscoveredMcpService[];
  discovery?: readonly DiscoveredMcpService[] | undefined;
  outbound?(actor: StandardActor): Promise<import('@keeco/contracts').McpOutboundCall[]>;
  local?(ownerId: string): Promise<LocalMcpInventory>;
  installations?(): Promise<McpClientInstallations>;
  framework?(framework: McpFramework): Promise<{ peers: McpConfiguredPeer[]; found: boolean }>;
  embedded?: () => Extract<McpRegistryEntry, { kind: 'embedded' }>[];
}

type Installation = Awaited<ReturnType<StandardPluginService['listInstallations']>>[number];
type Ready = {
  installationId: string;
  packageDigest: string;
  controlVersion: number;
  componentId: string;
};

export async function managedMcpConnections(
  actor: StandardActor,
  installations: Installation[],
  sources?: McpRegistrySources
) {
  const connections = new Map<string, ManagedMcpConnection>();
  for (const contribution of sources?.contributions ?? []) {
    const selected = await contribution.managedConnection?.(actor, installations);
    if (!selected) continue;
    const { installationId, ...management } = selected;
    if (connections.has(installationId)) throw new Error('Conflicting MCP connection owners');
    connections.set(installationId, management);
  }
  return connections;
}

export function connectedComponentIds(
  { installation, revision }: Installation,
  ready: readonly Ready[]
) {
  return ready
    .filter(
      (item) =>
        item.installationId === installation.id &&
        item.packageDigest === revision.digest &&
        item.controlVersion === installation.controlVersion
    )
    .map((item) => item.componentId);
}

export async function mcpRegistry(
  actor: StandardActor,
  options: {
    service: StandardPluginService;
    mcpRegistry?: McpRegistrySources;
    sharedMcpPackages?: readonly string[] | undefined;
    hostBundles?: readonly HostBundle[] | undefined;
    connectedMcp?(actor: StandardActor): Promise<readonly Ready[]>;
  }
): Promise<McpRegistryEntry[]> {
  const installations = (await options.service.listInstallations(actor)).filter(
    ({ installation }) => installation.observedState !== 'tombstoned'
  );
  const ready = installations.some(({ revision }) =>
    revision.components.some((c) => c.kind === 'mcp-server')
  )
    ? ((await options.connectedMcp?.(actor)) ?? [])
    : [];
  const entries: McpRegistryEntry[] = [];
  const installedUrls = new Set<string>();
  const embedded = options.mcpRegistry?.embedded?.() ?? [];
  for (const row of installations) {
    const { installation, revision } = row;
    const components = revision.components.filter((c) => c.kind === 'mcp-server');
    const shares =
      options.sharedMcpPackages?.includes(revision.packageKey) &&
      options.hostBundles?.some(
        ({ supply }) =>
          supply.packageKey === revision.packageKey && supply.digest === revision.digest
      );
    if (!components.length && !shares) continue;
    const display = standardPluginCatalogEntry(revision, options.hostBundles ?? []);
    const name =
      typeof display.name === 'string'
        ? display.name
        : {
            'zh-CN': display.name['zh-CN'] ?? revision.packageKey,
            en: display.name.en ?? revision.packageKey
          };
    const reference = {
      ...(display.icon ? { icon: display.icon } : {}),
      installationId: installation.id,
      packageKey: revision.packageKey,
      packageSource: {
        digest: revision.digest,
        version: revision.originalVersion,
        ...(display.publisher ? { publisher: display.publisher } : {})
      }
    };
    if (shares) entries.push({ ...reference, kind: 'publication', role: 'server', name });
    const connected = connectedComponentIds(row, ready);
    for (const component of components) {
      const config = component.descriptor.config;
      let serverOrigin: string | undefined;
      let detectedUrl: string | undefined;
      if (
        config &&
        typeof config === 'object' &&
        'type' in config &&
        config.type === 'streamable-http' &&
        'url' in config &&
        typeof config.url === 'string' &&
        URL.canParse(config.url)
      ) {
        const endpoint = new URL(config.url);
        installedUrls.add(endpoint.href);
        serverOrigin = endpoint.origin;
        detectedUrl = options.mcpRegistry?.listeners?.find(
          (listener) => listener.url === endpoint.href
        )?.url;
      }
      const item = display.components.find((c) => c.id === component.id);
      const icon = (item && 'icon' in item && item.icon) || display.icon;
      entries.push({
        ...reference,
        ...(icon ? { icon } : {}),
        kind: 'connection',
        role: 'client',
        componentId: component.id,
        ...(isStandaloneMcpInstallation(revision.packageKey, installation.idempotencyKey)
          ? { standaloneMcp: true as const }
          : {}),
        name:
          components.length === 1 && /^custom-mcp-[a-f0-9]{40}$/.test(revision.packageKey)
            ? name
            : item && 'displayName' in item
              ? item.displayName
              : component.name,
        ...(item && 'displayName' in item
          ? {
              ...(Object.values(item.summary).some(Boolean) && { summary: item.summary }),
              ...(item.localizedTags && { localizedTags: item.localizedTags })
            }
          : {}),
        ...(detectedUrl ? { detectedUrl } : {}),
        ...(serverOrigin ? { serverOrigin } : {}),
        connected: connected.includes(component.id)
      });
    }
  }
  const registeredUrls = new Set(installedUrls);
  for (const source of options.mcpRegistry?.discovery ?? []) {
    if (installedUrls.has(new URL(source.url).href)) continue;
    installedUrls.add(new URL(source.url).href);
    entries.push({ kind: 'discovered', role: 'client', name: source.name, url: source.url });
  }
  entries.push(...embedded);
  let projected = entries;
  for (const { project } of options.mcpRegistry?.contributions ?? [])
    projected = await project({
      actor,
      installations,
      listeners: options.mcpRegistry?.listeners ?? [],
      installedUrls: registeredUrls,
      entries: projected
    });
  return projected;
}
