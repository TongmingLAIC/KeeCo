import { z } from 'zod';

export interface NetworkReaderTransport {
  request(input: {
    url: string;
    tenantId: string;
    signal: AbortSignal;
    authorizeUrl(url: string): void;
    purpose: 'fetch';
    limit: number;
    allowTruncation: false;
    manualRedirects: true;
    policy(): Promise<{ internetBlacklist: string[]; internalWhitelist: string[] }>;
  }): Promise<{
    revalidate(): Promise<void>;
    body: Buffer;
    finalUrl: string;
    statusCode: number;
    contentType: string;
    location?: string | null;
  }>;
}

export function pluginNetworkReader(
  network: NetworkReaderTransport,
  hosts: string[],
  tenantId: string,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>
) {
  let networkCalls = 0,
    totalBytes = 0;
  const validateUrl = (value: string) => {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (url.port && url.port !== '443') ||
      !hosts.includes(url.hostname)
    )
      throw new Error('app_host_network_scope_denied');
  };
  return async (value: unknown) => {
    await assertCurrent();
    const request = z
      .strictObject({
        url: z.string().max(8192),
        limit: z.number().int().min(1).max(4000000)
      })
      .parse(value);
    if (++networkCalls > 80) throw new Error('app_host_network_budget_exhausted');
    validateUrl(request.url);
    const result = await network.request({
      ...request,
      tenantId: tenantId,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      authorizeUrl: validateUrl,
      purpose: 'fetch',
      allowTruncation: false,
      manualRedirects: true,
      policy: async () => {
        await assertCurrent();
        return { internetBlacklist: [], internalWhitelist: [] };
      }
    });
    await result.revalidate();
    totalBytes += result.body.length;
    if (totalBytes > 24000000) throw new Error('app_host_network_budget_exhausted');
    return {
      url: result.finalUrl,
      status: result.statusCode,
      contentType: result.contentType,
      location: result.location ?? null,
      body: result.body.toString('base64')
    };
  };
}
