import { externalAgentNames } from './external-agents.js';
import type { PluginCatalogTags } from './plugin-capability-declaration.js';
import { z } from 'zod';

const mcpRegistrationServer = z.union([
  z.strictObject({
    type: z.literal('stdio').optional(),
    command: z.string().min(1).max(200),
    args: z
      .array(
        z
          .string()
          .max(1024)
          .refine((value) => !value.includes('\0'))
      )
      .max(64)
      .optional(),
    env: z
      .record(
        z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/),
        z
          .string()
          .min(1)
          .max(8192)
          .refine((value) => !/[\r\n\0]/.test(value))
      )
      .refine((entries) => Object.keys(entries).length <= 64)
      .optional()
  }),
  z.strictObject({
    type: z.enum(['streamable-http', 'streamableHttp', 'http', 'sse']).optional(),
    url: z.string().trim().url().max(2048),
    headers: z
      .record(
        z
          .string()
          .max(200)
          .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
        z
          .string()
          .min(1)
          .max(8192)
          .refine((value) => !/[\r\n\0]/.test(value))
      )
      .refine(
        (headers) =>
          Object.keys(headers).length ===
          new Set(Object.keys(headers).map((key) => key.toLowerCase())).size
      )
      .optional()
  })
]);

export const mcpRegistrationDocumentSchema = z.strictObject({
  $schema: z.literal('https://agent-plugins.org/schemas/1.0.0/mcp.schema.json').optional(),
  mcpServers: z
    .record(
      z
        .string()
        .min(1)
        .max(100)
        .refine((name) => name === name.trim() && !/[\p{Cc}#]/u.test(name)),
      mcpRegistrationServer
    )
    .refine((servers) => Object.keys(servers).length > 0)
});
export type McpRegistrationDocument = z.infer<typeof mcpRegistrationDocumentSchema>;
export type McpRegistrationServer = z.infer<typeof mcpRegistrationServer>;

export interface McpRegisteredConnection {
  installationId: string;
  packageId: string;
  packageKey: string;
  name: string;
  status: string;
}

export interface McpRegistrationResult {
  plugins: McpRegisteredConnection[];
}

export interface McpRegistrationCredentialDraft {
  packageId: string;
  name: string;
  server: McpRegistrationServer;
}

export function parseMcpRegistrationDocument(text: string): McpRegistrationDocument | undefined {
  try {
    const parsed = mcpRegistrationDocumentSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function mcpRegistrationWithoutCredentials(
  document: McpRegistrationDocument
): McpRegistrationDocument {
  return {
    ...document,
    mcpServers: Object.fromEntries(
      Object.entries(document.mcpServers).map(([name, server]) => {
        if ('command' in server) {
          const { env: _env, ...program } = server;
          return [name, program];
        }
        const { headers: _headers, ...endpoint } = server;
        return [name, endpoint];
      })
    )
  };
}

export function mcpRegistrationCredentialDraft(
  document: McpRegistrationDocument,
  connection: McpRegisteredConnection
): McpRegistrationCredentialDraft | undefined {
  const server = document.mcpServers[connection.name];
  if (server) return { packageId: connection.packageId, name: connection.name, server };
}

/** Directory of connection targets and host contributions visible to the current actor. */
export interface DiscoveredMcpService {
  name: string;
  url: string;
  /** The local service challenged discovery before the MCP handshake. */
  requiresAuthorization?: true;
}

export interface McpPackageSource {
  digest: string;
  version: string | null;
  publisher?: string;
}

export interface ManagedMcpConnection {
  serviceKey: string;
  endpoint?: string;
}

export type McpRegistryEntry = { icon?: string } & (
  | ({ kind: 'discovered'; role: 'client'; managedBy?: string } & DiscoveredMcpService)
  | {
      kind: 'connection';
      role: 'client';
      name: string | Record<string, string>;
      summary?: string | Record<string, string>;
      localizedTags?: PluginCatalogTags;
      packageKey: string;
      installationId: string;
      packageSource?: McpPackageSource;
      componentId: string;
      connected: boolean;
      /** This connection was registered separately by its owner. */
      standaloneMcp?: true;
      /** The service's primary connection also accepts links addressed to that service. */
      management?: { serviceKey: string; primary?: true };
      serverOrigin?: string;
      detectedUrl?: string;
    }
  | {
      kind: 'publication';
      role: 'server';
      name: string | Record<string, string>;
      packageKey: string;
      installationId: string;
      packageSource?: McpPackageSource;
    }
  | {
      kind: 'embedded';
      role: 'server-and-client';
      serviceKey: string;
      upstream?: string;
      version?: string;
      name: string;
      tools: string[];
      managementPath: string;
    }
);

export const mcpFrameworkNames = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  'gemini-cli': 'Gemini CLI',
  'qwen-code': 'Qwen Code',
  'copilot-cli': 'GitHub Copilot CLI'
} as const;
export type McpFramework = keyof typeof mcpFrameworkNames;
export const mcpFrameworks = Object.keys(mcpFrameworkNames) as McpFramework[];
export const mcpClientNames = { ...externalAgentNames, ...mcpFrameworkNames };
export type McpClientKind = keyof typeof mcpClientNames;
export type McpClientInstallations = Partial<Record<McpClientKind, boolean>>;

export function mcpFrameworkForClient(name: string) {
  return mcpFrameworks.find((framework) => mcpFrameworkNames[framework] === name);
}

export interface McpConfiguredPeer {
  name: string;
  framework: McpFramework;
  transport: 'http' | 'sse' | 'stdio';
  origin?: string;
  enabled: boolean;
}

export interface McpClientCall {
  id: string;
  clientId: string;
  client: string;
  lastHandshake: string | null;
  reportedClient: string | null;
  peer: string;
  server: string;
  tool: string;
  scope: string | null;
  outcome: 'succeeded' | 'denied' | 'failed' | 'started';
  at: string;
}

export interface McpRegisteredSource extends McpConfiguredPeer {
  id: string;
  installationId?: string;
}

export interface LocalMcpInventory {
  /** Configuration entries written by this host from plugin sharing receipts. */
  pluginClientNames?: Partial<Record<McpFramework, string[]>>;
  sources?: McpRegisteredSource[];
  listeners: (DiscoveredMcpService & { pid?: number; process?: string; version?: string })[];
  scanFailed: boolean;
  calls: McpClientCall[];
}

export interface McpOutboundCall {
  sessionId: string | null;
  agentId: string | null;
  callerSource: string | null;
  id: string;
  connectionId: string;
  runId: string;
  callId: string;
  tool: string | null;
  state: string;
  at: string;
}
