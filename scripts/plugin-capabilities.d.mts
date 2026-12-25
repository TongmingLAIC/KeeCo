export function prepareCapabilities(
  directory?: string,
  options?: { check?: boolean }
): Map<string, { scope: string; name: string; group: boolean; files: string[] }>;
