import { newEntityId } from '@keeco/ids';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { McpBoundaryError, capabilityId, checkedJson, redact } from '@keeco/protocol-mcp';
import { connection, invocation, runtime, httpFixture } from './fixtures/mcp-host/helpers.js';
let peer: Awaited<ReturnType<typeof httpFixture>>;
beforeEach(async () => {
  peer = await httpFixture();
});
afterEach(async () => {
  await peer.close();
});
const call = {
  invocation,
  connectionId: 'connection',
  toolName: 'echo/a:b.c',
  arguments: { value: 'hello' }
};

describe('MCP runtime boundary', () => {
  it('preserves tool names and separates names/connection IDs without string concatenation collisions', async () => {
    const client = runtime(connection(peer.url));
    try {
      const tools = await client.listTools(invocation, 'connection');
      expect(tools[0]!.name).toBe('echo/a:b.c');
      expect(tools[0]!.capabilityId).toBe(capabilityId('connection', 'echo/a:b.c'));
      expect(capabilityId('a:b', 'c')).not.toBe(capabilityId('a', 'b:c'));
    } finally {
      await client.close();
    }
  });
  it('rejects invalid arguments before a tool wire request', async () => {
    const client = runtime(connection(peer.url));
    try {
      const result = await client.call({ ...call, arguments: { value: 9 } });
      expect(result.record.state).toBe('refused');
      expect(result.record.failure).toBe('invalid_arguments');
      // Field-level violations persist with the refusal so the next model turn
      // can correct the call instead of retrying identical arguments.
      expect(result.record.failureDetail).toContain('/value must be string');
      expect(peer.calls).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
  it('keeps remote isError a tool error', async () => {
    const client = runtime(connection(peer.url));
    try {
      expect((await client.call({ ...call, toolName: 'error', arguments: {} })).record.state).toBe(
        'tool-error'
      );
    } finally {
      await client.close();
    }
  });
  it('current scope and installation authority are mandatory', async () => {
    for (const approved of [null, { ...connection(peer.url), installationId: 'other' }]) {
      const client = runtime(connection(peer.url), {
        authority: { authorize: async () => approved }
      });
      await expect(client.call(call)).rejects.toThrow(McpBoundaryError);
      await client.close();
    }
    expect(peer.wire).toHaveLength(0);
  });
  it('refuses every retired application reference before checking MCP authority', async () => {
    const application = {
      kind: 'invocation' as const,
      installationId: newEntityId(),
      versionId: newEntityId(),
      componentKey: 'fixture',
      controlRevision: 1,
      revisionId: newEntityId(),
      capabilityId: newEntityId()
    };
    const scoped = { ...invocation, tool: { ...invocation.tool!, plugin: null, application } };
    const descriptor = { ...connection(peer.url), installationId: application.installationId };
    const before = peer.wire.length;
    for (const invalid of [
      scoped,
      { ...scoped, tool: { ...scoped.tool, plugin: invocation.tool!.plugin } },
      {
        ...scoped,
        tool: { ...scoped.tool, application: { ...application, installationId: 'untrusted-id' } }
      }
    ]) {
      let checks = 0;
      const denied = runtime(descriptor, {
        authority: {
          authorize: async () => {
            checks++;
            return descriptor;
          }
        }
      });
      try {
        await expect(denied.listTools(invalid, 'connection')).rejects.toThrow(
          'invalid_application_reference'
        );
        expect(checks).toBe(0);
      } finally {
        await denied.close();
      }
    }
    expect(peer.wire).toHaveLength(before);
  });
  it('redacts credentials from actual remote output and persistent replay', async () => {
    const client = runtime(connection(peer.url), {
      credentials: {
        resolve: async ({ invocation: scope }) => {
          expect(scope.principal).toEqual(invocation.principal);
          return {
            headers: { authorization: 'Bearer fixture-secret' },
            sensitiveValues: ['fixture-secret']
          };
        }
      }
    });
    try {
      const input = { ...call, arguments: { value: 'fixture-secret' } };
      const first = await client.call(input);
      expect(JSON.stringify(first)).not.toContain('fixture-secret');
      expect(JSON.stringify(await client.call(input))).not.toContain('fixture-secret');
      expect(peer.wire[0]!.headers.authorization).toBe('Bearer fixture-secret');
    } finally {
      await client.close();
    }
  });
  it('OAuth binding mismatches and private endpoint grants refuse before any wire', async () => {
    const descriptor = {
      ...connection(peer.url),
      oauth: { issuer: 'https://issuer.test', resource: 'resource', clientId: 'client' }
    };
    for (const selected of [
      descriptor,
      {
        ...connection(peer.url),
        transport: {
          ...connection(peer.url).transport,
          kind: 'http' as const,
          url: peer.url,
          addresses: ['127.0.0.1'],
          allowPrivateNetwork: false
        }
      }
    ]) {
      const client = runtime(selected);
      try {
        expect((await client.call(call)).record.state).toBe('refused');
      } finally {
        await client.close();
      }
    }
    expect(peer.wire).toHaveLength(0);
  });
  it('bounds catalog and tools before calls', async () => {
    const client = runtime(connection(peer.url), { limits: { maxTools: 2 } });
    try {
      expect((await client.call(call)).record.failure).toBe('tool_limit');
      expect(peer.calls).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
  it('does not promote non-finite numbers into JSON null and redacts object keys', () => {
    expect(() => checkedJson({ value: NaN }, 100)).toThrow();
    expect(redact({ secret: 'secret' }, ['secret'])).toEqual({ '[REDACTED]': '[REDACTED]' });
  });
  it('surfaces protocol negotiation failures as version_mismatch, not connect_failed', async () => {
    // A server that behaves like the real @playwright/mcp 0.0.83 (official
    // SDK 1.25.2): it answers an unknown protocol proposal with its own
    // older version. The runtime's default pin (2026-07-28) cannot
    // negotiate with it — and that refusal must be reported as the
    // negotiation failure it is, never flattened into connect_failed
    // (error fidelity, discovered during the ④-3 real-server gate).
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const message = JSON.parse(body) as { id?: number; method?: string };
        // The modern handshake starts with server/discover; an old-era
        // server's honest answer lists only its 2025 versions.
        if (message.method === 'server/discover') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { supportedVersions: ['2025-11-25', '2025-06-18'], capabilities: {} }
            })
          );
        } else if (message.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                serverInfo: { name: 'old-era', version: '0' }
              }
            })
          );
        } else {
          res.writeHead(202);
          res.end();
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no listen address');
    const oldEra = `http://127.0.0.1:${address.port}/mcp`;
    try {
      const client = runtime(connection(oldEra), { limits: { timeoutMs: 1_000 } });
      try {
        const failure = await client.listTools(invocation, 'connection').then(
          () => undefined,
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(McpBoundaryError);
        expect((failure as McpBoundaryError).code).not.toBe('connect_failed');
        expect((failure as McpBoundaryError).code).toBe('version_mismatch');
      } finally {
        await client.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});

describe('MCP manual MRTR', () => {
  for (const mode of [
    'accept',
    'default-deny',
    'bad-nonce',
    'invalid-option',
    'late-cancel',
    'revoked'
  ] as const) {
    it(mode, async () => {
      let authorized = true;
      const abort = new AbortController();
      const descriptor = connection(peer.url);
      const client = runtime(descriptor, {
        authority: { authorize: async () => (authorized ? descriptor : null) },
        ...(mode === 'default-deny'
          ? {}
          : {
              decisions: {
                decide: async ({ nonce, invocation: scoped, round }) => {
                  expect(scoped).toEqual(invocation);
                  expect(round).toBe(0);
                  if (mode === 'late-cancel') abort.abort();
                  if (mode === 'revoked') authorized = false;
                  return {
                    nonce: mode === 'bad-nonce' ? 'old' : nonce,
                    action: 'accept' as const,
                    content: { answer: mode === 'invalid-option' ? 'unapproved' : 'yes' }
                  };
                }
              }
            })
      });
      try {
        const result = await client.call({
          ...call,
          toolName: 'confirm',
          arguments: {},
          signal: abort.signal
        });
        const success = mode === 'accept';
        expect(result.record.state).toBe(success ? 'succeeded' : 'unknown');
        expect(peer.calls).toHaveLength(success ? 2 : 1);
        if (success) {
          const wire = peer.wire.filter((entry) => entry.body.method === 'tools/call');
          expect(wire[1]!.body).toMatchObject({
            params: {
              requestState: 'opaque-state',
              inputResponses: { choice: { action: mode === 'accept' ? 'accept' : 'decline' } }
            }
          });
          expect(result.record.result).toMatchObject({ structuredContent: [1, 'any-json', null] });
        }
      } finally {
        await client.close();
      }
    });
  }
});

describe('MCP progress and legacy decisions', () => {
  it('delivers ordered real SSE progress without dropping events', async () => {
    const client = runtime(connection(peer.url));
    const values: unknown[] = [];
    try {
      const result = await client.call({
        ...call,
        toolName: 'progress',
        arguments: {},
        onProgress: (value) => {
          values.push(value);
        }
      });
      expect(result.record.state).toBe('succeeded');
      expect(values).toHaveLength(5);
      expect(values.map((value) => (value as { progress: number }).progress)).toEqual([
        1, 2, 3, 4, 5
      ]);
    } finally {
      await client.close();
    }
  });
  it('bounds progress and marks aborted in-flight work unknown', async () => {
    const client = runtime(connection(peer.url), { limits: { maxProgress: 2 } });
    try {
      expect(
        (await client.call({ ...call, toolName: 'progress', arguments: {} })).record.state
      ).toBe('unknown');
    } finally {
      await client.close();
    }
  });
  it('explicit legacy stdio elicitation uses the same scoped nonce decision port', async () => {
    const { childHost } = await import('./fixtures/mcp-host/helpers.js');
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        profile: '2025-11-25',
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      {
        host: owned.host,
        decisions: {
          decide: async ({ nonce, invocation: scope }) => {
            expect(scope).toEqual(invocation);
            return { nonce, action: 'accept', content: { answer: 'yes' } };
          }
        }
      }
    );
    try {
      const result = await client.call({ ...call, toolName: 'confirm', arguments: {} });
      expect(result.record.state).toBe('succeeded');
      expect(result.record.result).toMatchObject({
        structuredContent: { action: 'accept', content: { answer: 'yes' } }
      });
    } finally {
      await client.close();
    }
  });
});

describe('MCP catalog bounds', () => {
  for (const [mode, failure] of [
    ['cycle', 'pagination_cycle'],
    ['pages', 'page_limit'],
    ['duplicate', 'duplicate_tool']
  ] as const) {
    it(mode, async () => {
      const special = await httpFixture(mode);
      const client = runtime(connection(special.url), { limits: { maxPages: 2 } });
      try {
        await expect(client.listTools(invocation, 'connection')).rejects.toThrow(failure);
        expect(special.calls).toHaveLength(0);
      } finally {
        await client.close();
        await special.close();
      }
    });
  }
  it('refuses an unapproved protocol version before starting transport', async () => {
    const descriptor = Object.assign(connection(peer.url), { profile: '1999-01-01' });
    const client = runtime(connection(peer.url), {
      authority: { authorize: async () => descriptor }
    });
    try {
      await expect(client.listTools(invocation, 'connection')).rejects.toThrow(
        'unsupported_profile'
      );
      expect(peer.wire).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});
