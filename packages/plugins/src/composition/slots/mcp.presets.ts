export interface McpPreset {
  integration: string;
  keyword: string;
  recognizes(name: string): boolean;
  configure(
    packageKey: string,
    name: string,
    url: string
  ): ReturnType<typeof import('@keeco/imports').toStandardPackageSupply>;
}
