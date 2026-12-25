import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  createMcpHandler,
  McpServer,
  WebStandardStreamableHTTPServerTransport
} from '@modelcontextprotocol/server';
import { SkillHubClient } from '@keeco/skills';
import {
  MCP_OPERATION_KEY,
  connectMcpInMemory,
  createMcpHttpClient,
  createMcpHttpHandler,
  createMcpToolServer,
  createMcpInputValidator
} from '@keeco/protocol-mcp/sdk';

const identity = { name: 'adapter-test', version: '1.0.0' };

describe('KeeCo official MCP SDK adapter interoperability', () => {
  it('connects the KeeCo HTTP client to an independent SDK server with the caller fetch policy', async () => {
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: 'independent-peer', version: '9.0.0' });
        server.registerTool(
          'echo',
          { inputSchema: z.object({ text: z.string() }) },
          ({ text }) => ({
            content: [{ type: 'text', text }],
            structuredContent: { text }
          })
        );
        return server;
      },
      { maxSubscriptions: 0 }
    );
    const endpoint = new URL('https://peer.example/mcp');
    let requests = 0;
    const client = createMcpHttpClient({
      identity,
      endpoint,
      negotiateVersion: true,
      requestInit: { headers: { Authorization: 'Bearer caller-owned' } },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe(endpoint.href);
        expect(request.headers.get('authorization')).toBe('Bearer caller-owned');
        requests++;
        return handler.fetch(request);
      }
    });
    try {
      await client.connect({ timeout: 1000 });
      expect(client.getServerVersion()).toMatchObject({
        name: 'independent-peer',
        version: '9.0.0'
      });
      expect(client.getNegotiatedProtocolVersion()).toBeTruthy();
      expect((await client.listTools()).tools[0]?.name).toBe('echo');
      expect(await client.callTool({ name: 'echo', arguments: { text: 'hello' } })).toMatchObject({
        content: [{ type: 'text', text: 'hello' }],
        structuredContent: { text: 'hello' }
      });
      expect(requests).toBeGreaterThan(1);
      await client.terminateSession();
    } finally {
      await client.close();
      await handler.close();
    }
  });

  it('serves a KeeCo tool to an independent SDK HTTP client and preserves tool errors', async () => {
    const declaration = { scope: 'order.submit', objectFields: ['id'], checkTool: 'lookup' };
    const ref = { operationId: 'host-operation', inputDigest: 'host-digest' };
    const handler = createMcpHttpHandler(
      () => {
        const server = createMcpToolServer(identity);
        for (const name of ['submit', 'lookup'])
          server.registerTool(
            name,
            {
              inputSchema: z.strictObject({ id: z.string() }),
              annotations: { readOnlyHint: name === 'lookup' },
              businessOperation: declaration
            },
            (_args, context) => ({
              content: [],
              structuredContent: { [MCP_OPERATION_KEY]: context.businessOperation ?? null }
            })
          );
        server.registerTool(
          'read',
          {
            title: 'Read item',
            inputSchema: z.strictObject({ id: z.string() }),
            annotations: { readOnlyHint: true }
          },
          ({ id }) => ({
            content: [{ type: 'text', text: id }],
            structuredContent: { id }
          })
        );
        server.registerTool('denied', { inputSchema: z.object({}) }, () => ({
          isError: true,
          content: [{ type: 'text', text: 'permission denied' }]
        }));
        return server;
      },
      { maxSubscriptions: 0 }
    );
    const client = new Client({ name: 'independent-client', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL('https://keeco.example/mcp'), {
      fetch: (input, init) => handler.fetch(new Request(input, init))
    });
    try {
      await client.connect(transport);
      expect(
        (await client.listTools()).tools.find((tool) => tool.name === 'lookup')?._meta?.[
          MCP_OPERATION_KEY
        ]
      ).toEqual(declaration);
      const query = { name: 'lookup', arguments: { id: 'order' } };
      expect(
        (await client.callTool({ ...query, _meta: { [MCP_OPERATION_KEY]: ref } })).structuredContent
      ).toEqual({ [MCP_OPERATION_KEY]: ref });
      expect((await client.callTool(query)).structuredContent).toEqual({
        [MCP_OPERATION_KEY]: null
      });
      expect((await client.listTools()).tools.find((tool) => tool.name === 'read')).toMatchObject({
        title: 'Read item',
        annotations: { readOnlyHint: true }
      });
      expect(
        (await client.callTool({ name: 'read', arguments: { id: 'item' } })).structuredContent
      ).toEqual({ id: 'item' });
      expect(await client.callTool({ name: 'denied' })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'permission denied' }]
      });
      expect(
        (await client.callTool({ name: 'read', arguments: { id: 'item', actor: 'injected' } }))
          .isError
      ).toBe(true);
    } finally {
      await client.close();
      await handler.close();
    }
  });

  it('forwards cancellation from an in-memory client to the tool handler', async () => {
    const server = createMcpToolServer(identity);
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    server.registerTool('wait', { inputSchema: z.object({}) }, async (_input, context) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      stopped.resolve();
      context.signal.throwIfAborted();
      return { content: [] };
    });
    const client = await connectMcpInMemory(server, identity);
    const abort = new AbortController();
    try {
      const call = client.callTool({ name: 'wait' }, { signal: abort.signal });
      const rejected = expect(call).rejects.toThrow();
      await started.promise;
      abort.abort(new Error('caller_cancelled'));
      await rejected;
      await stopped.promise;
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('validates dynamic input schemas without exposing SDK validator objects', () => {
    const validate = createMcpInputValidator();
    const schema = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false
    };
    expect(validate(schema, { id: 'item' })).toBe(true);
    expect(validate(schema, { id: 123 })).toBe(false);
    expect(validate(schema, { id: 'item', actor: 'injected' })).toBe(false);
  });

  it('keeps Skill Hub platform parameters and pinned fetch when searching through MCP', async () => {
    let searched = false;
    const createPeer = () => {
      const server = new McpServer(identity);
      server.registerTool(
        'search_skills',
        {
          inputSchema: z.object({
            query: z.string(),
            page: z.number(),
            rows: z.number(),
            operatingSystem: z.string(),
            clientType: z.string(),
            excludeAssetIds: z.array(z.string())
          })
        },
        (input) => {
          expect(input).toMatchObject({
            query: 'writer',
            operatingSystem: 'linux',
            clientType: 'desktop'
          });
          searched = true;
          return { content: [], structuredContent: { bo: { rows: [], total: 0 } } };
        }
      );
      return server;
    };
    const hub = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://hub.example' }],
      credentials: { resolveApiKey: async () => null },
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: async (input, init, addresses) => {
        expect(input).toBe('https://hub.example/api/skills/mcp');
        expect(addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
        expect(init.redirect).toBe('error');
        const peer = createPeer();
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        });
        await peer.connect(transport);
        try {
          return await transport.handleRequest(new Request(input, init));
        } finally {
          await peer.close();
        }
      }
    });
    expect(
      await hub.searchMcp('community', {
        queryInfo: 'writer',
        target: { operatingSystem: 'linux', clientType: 'desktop' }
      })
    ).toMatchObject({ sourceKey: 'community', total: 0, items: [], stale: false });
    expect(searched).toBe(true);
  });
});
