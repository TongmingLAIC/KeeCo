import type { PluginCompatibilityFinding, PluginPackageRequest } from '@keeco/contracts';

type Files = readonly { path: string; content: Uint8Array }[];
export interface MarketSource {
  id: string;
  default?: boolean;
  parse(
    data: unknown,
    url: string
  ): {
    index: unknown;
    select(name: string, version: string): PluginPackageRequest | undefined;
  };
  adapt(
    source: PluginPackageRequest,
    files: Files
  ): Promise<{
    name: string;
    files: Files;
    findings: readonly PluginCompatibilityFinding[];
    sourceDigest: string;
    targetDigest: string | null;
  }>;
}
