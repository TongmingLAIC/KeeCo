import { Server } from '@modelcontextprotocol/server';

/**
 * First-party loopback MCP server (official SDK 2.0.0) for the installed-MCP tests.
 * `peer.authorization()` is supplied by the HTTP layer so `whoami` can echo the
 * credential it actually received — the leak check asserts it never reaches results.
 */
export function installedFixtureServer(peer, name = 'installed-mcp-fixture') {
  const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => {
    peer.lists += 1;
    if (peer.listGate) await peer.listGate;
    // R08.6: a catalog override lets a test simulate a server-side schema
    // change or withdrawal between calls.
    if (peer.catalog) return { tools: peer.catalog };
    return {
      tools: [
        {
          name: 'echo',
          description: 'Echo the value',
          inputSchema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
            additionalProperties: false
          }
        },
        {
          name: 'whoami',
          description: 'Return the authorization header this server received',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false }
        },
        { name: 'hang', inputSchema: { type: 'object', properties: {} } },
        { name: 'error', inputSchema: { type: 'object', properties: {} } },
        { name: 'confirm', inputSchema: { type: 'object', properties: {} } },
        { name: 'unapproved', inputSchema: { type: 'object', properties: {} } }
      ]
    };
  });
  server.setRequestHandler('tools/call', async (request, ctx) => {
    peer.calls.push({ name: request.params.name, arguments: request.params.arguments ?? {} });
    if (peer.handleTool) return peer.handleTool(request.params.name, request.params._meta ?? {});
    switch (request.params.name) {
      case 'whoami':
        return { content: [{ type: 'text', text: peer.authorization() ?? '' }] };
      case 'memory_recall':
        return {
          content: [],
          structuredContent: {
            results: [{ id: 'fixture', content: name, kind: 'note', person: 'fixture' }]
          }
        };
      case 'hang':
        await new Promise((resolve) =>
          ctx.mcpReq.signal.addEventListener('abort', resolve, { once: true })
        );
        return { content: [] };
      case 'error':
        return { content: [{ type: 'text', text: 'remote tool error' }], isError: true };
      case 'confirm':
        // Modern (2026-07-28) input-required flow: first round asks, the retry
        // carries inputResponses. Without an advertised elicitation capability
        // the client declines, so this tool only succeeds through a decision.
        if (!ctx.mcpReq.inputResponses)
          return {
            resultType: 'input_required',
            requestState: 'opaque-installed-state',
            inputRequests: {
              choice: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Approve the sensitive action?',
                  requestedSchema: {
                    type: 'object',
                    properties: { answer: { type: 'string', enum: ['yes', 'no'] } },
                    required: ['answer']
                  }
                }
              }
            }
          };
        return {
          content: [],
          structuredContent: {
            response: ctx.mcpReq.inputResponses,
            state: ctx.mcpReq.requestState()
          }
        };
      default:
        return { content: [{ type: 'text', text: String(request.params.arguments?.value ?? '') }] };
    }
  });
  return server;
}
