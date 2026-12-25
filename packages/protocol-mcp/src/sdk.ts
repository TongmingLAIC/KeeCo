/** SDK boundary for host integrations. Public contracts deliberately use KeeCo-owned types. */
import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport
} from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import {
  createMcpHandler,
  InMemoryTransport,
  McpServer,
  WebStandardStreamableHTTPServerTransport
} from '@modelcontextprotocol/server';
import { CallToolResultSchema } from '@modelcontextprotocol/core';
import { z } from 'zod';
import {
  MCP_OPERATION_KEY,
  mcpOperationReference,
  type McpBusinessOperation,
  type McpOperationRef
} from './business-operation.js';

export { MCP_OPERATION_KEY };

export interface McpPeerInfo {
  name: string;
  version: string;
  title?: string;
}

export function createMcpInputValidator(): (
  schema: Record<string, unknown>,
  value: unknown
) => boolean {
  const validator = new AjvJsonSchemaValidator();
  return (schema, value) => validator.getValidator(schema)(value).valid;
}

export interface McpRequestOptions {
  signal?: AbortSignal;
  timeout?: number;
}

/** Caller cancellation can use the same SDK code but carries no timer budget. */
export function isMcpRequestTimeout(error: unknown, timeout: number): boolean {
  return (
    error instanceof SdkError &&
    error.code === SdkErrorCode.RequestTimeout &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'timeout' in error.data &&
    error.data.timeout === timeout
  );
}

export interface McpToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown> | undefined;
    [key: string]: unknown;
  };
}

export interface McpToolClient {
  listTools(): Promise<{ tools: McpListedTool[] }>;
  callTool(
    input: { name: string; arguments?: Record<string, unknown> },
    options?: McpRequestOptions
  ): Promise<McpToolResult>;
  close(): Promise<void>;
}

export interface McpHttpClient extends McpToolClient {
  connect(options?: McpRequestOptions): Promise<void>;
  getServerVersion(): McpPeerInfo | undefined;
  getNegotiatedProtocolVersion(): string | undefined;
  terminateSession(): Promise<void>;
}

export interface McpHttpClientOptions {
  identity: McpPeerInfo;
  endpoint: URL;
  negotiateVersion?: boolean;
  requestInit?: RequestInit;
  fetch?: typeof globalThis.fetch;
}

function toolClient(client: Client): McpToolClient {
  return {
    listTools: async () => ({
      tools: (await client.listTools()).tools.map((tool) => ({
        name: tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema
      }))
    }),
    callTool: async (input, options) => {
      const result = await client.callTool(input, options);
      return {
        content: result.content,
        ...(result.structuredContent
          ? { structuredContent: z.record(z.string(), z.unknown()).parse(result.structuredContent) }
          : {}),
        ...(result.isError !== undefined ? { isError: result.isError } : {})
      };
    },
    close: () => client.close()
  };
}

/** Network policy and credential resolution stay with the caller's authorized fetch. */
export function createMcpHttpClient(options: McpHttpClientOptions): McpHttpClient {
  const client = new Client(
    options.identity,
    options.negotiateVersion ? { versionNegotiation: { mode: 'auto' } } : {}
  );
  const transport = new StreamableHTTPClientTransport(options.endpoint, {
    ...(options.requestInit ? { requestInit: options.requestInit } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {})
  });
  return {
    ...toolClient(client),
    connect: (requestOptions) => client.connect(transport, requestOptions),
    getServerVersion: () => {
      const info = client.getServerVersion();
      return info
        ? { name: info.name, version: info.version, ...(info.title ? { title: info.title } : {}) }
        : undefined;
    },
    getNegotiatedProtocolVersion: () => client.getNegotiatedProtocolVersion(),
    terminateSession: async () => {
      if (transport.sessionId && client.getServerVersion()) await transport.terminateSession();
    }
  };
}

export interface McpToolContext {
  signal: AbortSignal;
  readonly businessOperation?: McpOperationRef;
}

export interface McpToolConfiguration<T extends z.ZodObject> {
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: T;
  businessOperation?: McpBusinessOperation;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolServer {
  registerTool<T extends z.ZodObject>(
    name: string,
    configuration: McpToolConfiguration<T>,
    handler: (input: z.output<T>, context: McpToolContext) => McpToolResult | Promise<McpToolResult>
  ): void;
  close(): Promise<void>;
}

const servers = new WeakMap<McpToolServer, McpServer>();
function sdkServer(server: McpToolServer): McpServer {
  const sdk = servers.get(server);
  if (!sdk) throw new Error('mcp_server_not_owned');
  return sdk;
}

export function createMcpToolServer(identity: McpPeerInfo): McpToolServer {
  const sdk = new McpServer(identity);
  const server: McpToolServer = {
    registerTool(name, configuration, handler) {
      const schema: z.ZodObject = configuration.inputSchema;
      sdk.registerTool(
        name,
        {
          inputSchema: schema,
          ...(configuration.title !== undefined ? { title: configuration.title } : {}),
          ...(configuration.description !== undefined
            ? { description: configuration.description }
            : {}),
          ...(configuration.annotations ? { annotations: configuration.annotations } : {}),
          ...(configuration.businessOperation
            ? { _meta: { [MCP_OPERATION_KEY]: configuration.businessOperation } }
            : {})
        },
        async (input, context) => {
          const businessOperation = configuration.businessOperation
            ? mcpOperationReference(context.mcpReq._meta?.[MCP_OPERATION_KEY])
            : undefined;
          const result = await handler(input as z.output<typeof configuration.inputSchema>, {
            signal: context.mcpReq.signal,
            ...(businessOperation ? { businessOperation } : {})
          });
          // The public result accepts all content variants; the SDK validates their wire shape.
          return CallToolResultSchema.parse(result);
        }
      );
    },
    close: () => sdk.close()
  };
  servers.set(server, sdk);
  return server;
}

export async function connectMcpInMemory(
  server: McpToolServer,
  identity: McpPeerInfo
): Promise<McpToolClient> {
  const client = new Client(identity);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await sdkServer(server).connect(remote);
    await client.connect(local);
    return toolClient(client);
  } catch (error) {
    await Promise.allSettled([client.close(), server.close()]);
    throw error;
  }
}

export interface McpHttpHandler {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export function createMcpHttpHandler(
  createServer: () => McpToolServer,
  options: { maxSubscriptions: number }
): McpHttpHandler {
  const handler = createMcpHandler(() => sdkServer(createServer()), options);
  return { fetch: (request) => handler.fetch(request), close: () => handler.close() };
}

export async function connectMcpHttpServer(
  server: McpToolServer,
  options: { sessionIdGenerator: () => string; enableJsonResponse: boolean }
): Promise<McpHttpHandler> {
  const transport = new WebStandardStreamableHTTPServerTransport(options);
  try {
    await sdkServer(server).connect(transport);
  } catch (error) {
    await server.close();
    throw error;
  }
  return { fetch: (request) => transport.handleRequest(request), close: () => server.close() };
}
