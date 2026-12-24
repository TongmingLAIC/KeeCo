import type { AppConfig } from '@keeco/config';

export interface PublicNetwork {
  request(options: {
    tenantId: string;
    url: string;
    purpose: 'fetch';
    limit: number;
    allowTruncation: false;
    signal: AbortSignal;
    policy(): Promise<{ internetBlacklist: string[]; internalWhitelist: string[] }>;
    authorizeUrl(hop: string): void;
  }): Promise<{ statusCode: number; body: Uint8Array; revalidate(): Promise<void> }>;
  close(): Promise<void>;
}
export interface PublicNetworkProvider {
  open(
    options: Pick<AppConfig['websearch'], 'proxyMode' | 'proxyUrl' | 'noProxy' | 'dnsServers'>
  ): PublicNetwork;
  classify(error: unknown): { reason: string; code: string; message: string } | undefined;
}
