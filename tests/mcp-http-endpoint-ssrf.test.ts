import { expect, it } from 'vitest';
import { inspectMcpHttpEndpoint, McpPinnedHttp } from '../packages/protocol-mcp/src/transport.js';
import { DEFAULT_MCP_LIMITS, McpBoundaryError } from '../packages/protocol-mcp/src/types.js';

it('classifies IPv4-compatible, NAT64-private, and site-local IPv6 endpoints as private', async () => {
  const privateEndpoints = [
    'http://[::127.0.0.1]:8080/mcp',
    'http://[64:ff9b::127.0.0.1]:8080/mcp',
    'http://[64:ff9b::169.254.169.254]:8080/mcp',
    'http://[64:ff9b:1::1]:8080/mcp',
    'http://[fec0::1]:8080/mcp',
    'http://[100::1]:8080/mcp'
  ];

  for (const endpoint of privateEndpoints) {
    const inspected = await inspectMcpHttpEndpoint(endpoint);
    expect(inspected.privateNetwork, endpoint).toBe(true);
  }
});

it('classifies cloud metadata, transition/tunneling IPv6, non-global IPv6, and RFC 6890 special-use IPv4 endpoints as private', async () => {
  const privateEndpoints = [
    'http://168.63.129.16/mcp',
    'http://[64:ff9b::168.63.129.16]/mcp',
    'http://192.0.0.1/mcp',
    'http://192.0.2.1/mcp',
    'http://198.18.0.1/mcp',
    'http://198.51.100.1/mcp',
    'http://203.0.113.1/mcp',
    'http://[64:ff9b::192.0.2.1]/mcp',
    'http://[2002:7f00:1::1]/mcp',
    'http://[2002:a9fe:a9fe::1]/mcp',
    'http://[2001::4136:e378:8000:63bf:3fff:fdd2]/mcp',
    'http://[2001:db8::1]/mcp',
    'http://[2001:2::1]/mcp',
    'http://[2001:10::1]/mcp',
    'http://[2001:20::1]/mcp',
    'http://[::ffff:0:127.0.0.1]/mcp',
    'http://[4000::1]/mcp'
  ];

  for (const endpoint of privateEndpoints) {
    const inspected = await inspectMcpHttpEndpoint(endpoint);
    expect(inspected.privateNetwork, endpoint).toBe(true);
  }
});

it('rejects cloud metadata and IPv6 transition targets in McpPinnedHttp when allowPrivateNetwork is false', async () => {
  const limits = {
    ...DEFAULT_MCP_LIMITS,
    maxFrameBytes: 65536,
    maxResultBytes: 65536,
    timeoutMs: 5000
  };
  for (const [url, address] of [
    ['http://168.63.129.16:80/mcp', '168.63.129.16'],
    ['http://[2002:7f00:1::1]:80/mcp', '2002:7f00:1::1'],
    ['http://[2001::1]:80/mcp', '2001::1']
  ] as const) {
    const controller = new AbortController();
    const http = new McpPinnedHttp(
      {
        kind: 'http',
        url,
        addresses: [address],
        allowPrivateNetwork: false
      },
      limits,
      async () => ({}),
      controller.signal
    );
    try {
      await expect(
        http.fetch(url, { method: 'POST', body: '{}', signal: AbortSignal.timeout(300) })
      ).rejects.toMatchObject({ code: 'network_not_approved' });
    } finally {
      await http.close();
    }
  }
});

it('keeps public IPv6 and public IPv4 endpoints classified as non-private', async () => {
  for (const endpoint of [
    'https://[2606:4700:4700::1111]/mcp',
    'https://[2001:4860:4860::8888]/mcp',
    'https://[64:ff9b::93.184.216.34]/mcp',
    'https://93.184.216.34/mcp'
  ]) {
    const inspected = await inspectMcpHttpEndpoint(endpoint);
    expect(inspected.privateNetwork, endpoint).toBe(false);
  }
});

it('maps DNS lookup failures to McpBoundaryError instead of leaking raw Node DNS errors', async () => {
  const unresolvable = 'http://nonexistent.keeco-test.invalid:8080/mcp';
  let inspectError: unknown;
  try {
    await inspectMcpHttpEndpoint(unresolvable);
  } catch (error) {
    inspectError = error;
  }
  expect(inspectError).toBeInstanceOf(McpBoundaryError);
  expect((inspectError as McpBoundaryError).code).toBe('invalid_endpoint');

  const controller = new AbortController();
  const http = new McpPinnedHttp(
    {
      kind: 'http',
      url: unresolvable,
      addresses: ['93.184.216.34'],
      allowPrivateNetwork: false
    },
    { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 65536, maxResultBytes: 65536, timeoutMs: 2000 },
    async () => ({}),
    controller.signal
  );
  try {
    let fetchError: unknown;
    try {
      await http.fetch(unresolvable, { method: 'POST', body: '{}' });
    } catch (error) {
      fetchError = error;
    }
    expect(fetchError).toBeInstanceOf(McpBoundaryError);
    expect((fetchError as McpBoundaryError).code).toBe('http_transport_failure');
  } finally {
    await http.close();
  }
});

it('fails fast with McpBoundaryError when the per-request signal is already aborted before DNS lookup', async () => {
  const url = 'http://nonexistent.keeco-test.invalid:8080/mcp';
  const controller = new AbortController();
  const http = new McpPinnedHttp(
    {
      kind: 'http',
      url,
      addresses: ['93.184.216.34'],
      allowPrivateNetwork: false
    },
    { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 65536, maxResultBytes: 65536, timeoutMs: 2000 },
    async () => ({}),
    controller.signal
  );
  try {
    const reqController = new AbortController();
    reqController.abort();
    let fetchError: unknown;
    try {
      await http.fetch(url, { method: 'POST', body: '{}', signal: reqController.signal });
    } catch (error) {
      fetchError = error;
    }
    expect(fetchError).toBeInstanceOf(McpBoundaryError);
    expect((fetchError as McpBoundaryError).code).toBe('http_transport_failure');
  } finally {
    await http.close();
  }
});
