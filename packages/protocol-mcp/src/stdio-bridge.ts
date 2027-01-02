import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  Server,
  type Tool,
  type CallToolRequest,
  type CallToolResult
} from '@modelcontextprotocol/server';
import {
  Client,
  StreamableHTTPClientTransport,
  isInitializeRequest,
  isJSONRPCRequest
} from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

/** Bridge an already-authorized local endpoint without interpreting its tools or credentials. */
export async function startMcpStdioBridge(options: {
  endpoint: URL;
  requestInit: RequestInit;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<void> {
  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(options.endpoint, {
    requestInit: options.requestInit,
    fetch: options.fetch
  });
  let initializeId: string | number | undefined;
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    void Promise.allSettled([local.close(), remote.close()]);
  };
  remote.onmessage = (message) => {
    if (
      'result' in message &&
      message.id === initializeId &&
      typeof message.result.protocolVersion === 'string'
    )
      remote.setProtocolVersion(message.result.protocolVersion);
    void local.send(message).catch(closeBoth);
  };
  local.onmessage = (message) => {
    if (isJSONRPCRequest(message) && isInitializeRequest(message)) initializeId = message.id;
    void remote.send(message).catch(() => {
      if (isJSONRPCRequest(message))
        void local
          .send({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32603,
              message: 'KeeCo MCP 请求失败。请检查 KeeCo 是否正在运行且授权处于活跃状态。'
            }
          })
          .catch(() => {});
    });
  };
  // A remote SSE/HTTP failure or a local stdio disconnect must close both sides,
  // otherwise the desktop client is left with a half-open stdio connection. The
  // `closed` guard stops the two onclose handlers from recursing into each other.
  remote.onclose = closeBoth;
  remote.onerror = closeBoth;
  local.onclose = closeBoth;
  if (options.signal) {
    if (options.signal.aborted) {
      closeBoth();
      return;
    }
    options.signal.addEventListener('abort', closeBoth, { once: true });
  }
  try {
    await remote.start();
    await local.start();
  } catch (error) {
    closeBoth();
    if (options.signal?.aborted) return;
    throw error;
  }
}

/** A trusted stdio facade can extend a peer's catalog while preserving its MCP results. */
export async function connectMcpStdioPeer(options: {
  identity: { name: string; version: string };
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}) {
  const client = new Client(options.identity);
  try {
    await client.connect(
      new StdioClientTransport({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        stderr: 'inherit'
      })
    );
    return {
      listTools: () => client.listTools(),
      callTool: (
        params: { name: string; arguments: Record<string, unknown> },
        request: { timeout: number; signal: AbortSignal }
      ) => client.callTool(params, request),
      close: () => client.close()
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export type StdioTool = Tool;

export async function serveMcpStdioTools(options: {
  identity: { name: string; version: string };
  list(): Promise<{ tools: Tool[] }>;
  call(params: CallToolRequest['params'], signal: AbortSignal): Promise<CallToolResult>;
  close(): Promise<void>;
}) {
  const server = new Server(options.identity, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => options.list());
  server.setRequestHandler('tools/call', (request, context) =>
    options.call(request.params, context.mcpReq.signal)
  );
  server.onclose = () => {
    void options.close();
  };
  await server.connect(new StdioServerTransport());
}

export type StdioCallParams = CallToolRequest['params'];
export type StdioToolResult = CallToolResult;
