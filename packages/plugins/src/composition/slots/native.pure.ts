export interface PureOperation {
  packageName: string;
  packageKey: string;
  version: string;
  entryId: string;
  operation: string;
  displayName: string;
  description: string;
  summary: string;
  inputSchema: Record<string, unknown>;
  matchesPackage(pkg: {
    sourceNamespace: string;
    packageKey: string;
    version: string;
    digest: string;
    contentDigest?: string | undefined;
  }): boolean;
  arguments(input: Record<string, unknown>): Record<string, unknown> | null;
  configuration?(asset: unknown): Record<string, unknown> | null;
  configure?(values: unknown): Record<string, unknown> | null;
}
