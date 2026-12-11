import { expect, it } from 'vitest';
import { inspectMcpHttpEndpoint } from '../packages/protocol-mcp/src/transport.js';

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

it('keeps public IPv6 and public IPv4 endpoints classified as non-private', async () => {
  for (const endpoint of [
    'https://[2606:4700:4700::1111]/mcp',
    'https://[64:ff9b::93.184.216.34]/mcp',
    'https://93.184.216.34/mcp'
  ]) {
    const inspected = await inspectMcpHttpEndpoint(endpoint);
    expect(inspected.privateNetwork, endpoint).toBe(false);
  }
});
