import type {
  McpRegistryEntry,
  DiscoveredMcpService,
  ManagedMcpConnection
} from '@keeco/contracts';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';
import prefixes from './bindings/mcp.prefix.js';

/** A shipped plugin can project its connections after the host resolves current installation facts. */
export type McpRegistryProjection = (context: {
  actor: StandardActor;
  installations: Awaited<ReturnType<StandardPluginService['listInstallations']>>;
  listeners: readonly DiscoveredMcpService[];
  installedUrls: ReadonlySet<string>;
  entries: McpRegistryEntry[];
}) => Promise<McpRegistryEntry[]>;

export interface McpRegistrationProvider {
  integration: string;
  list(
    actor: StandardActor,
    installations: Parameters<McpRegistryProjection>[0]['installations']
  ): Promise<{ connections: readonly { installationId: string }[] }>;
}

export interface McpRegistryContribution {
  project: McpRegistryProjection;
  registrations?: McpRegistrationProvider;
  managedConnection?(
    actor: StandardActor,
    installations: Parameters<McpRegistryProjection>[0]['installations']
  ): Promise<(ManagedMcpConnection & { installationId: string }) | undefined>;
}

export const mcpToolPrefixes: readonly ((
  packageKey: string,
  componentId: string
) => string | undefined)[] = prefixes;
