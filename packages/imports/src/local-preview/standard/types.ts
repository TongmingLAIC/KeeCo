import type { RawImportFile } from '../formats/types.js';

export const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
export interface StandardDiagnostic {
  layer: 'format' | 'component' | 'admission' | 'resource';
  code: string;
  path: string;
  message: string;
}
export interface PackageLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
}
export const DEFAULT_PACKAGE_LIMITS: Readonly<PackageLimits> = {
  maxFiles: 512,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxDepth: 16
};
export interface AgentPluginBundle {
  market: 'agent-plugins';
  files: RawImportFile[];
  /** Optional directory inventory, including empty directories. Not filesystem proof. */
  directories?: string[];
  /** Denied reads from a reader, never bytes from the denied path. */
  pathErrors?: { path: string; code: string }[];
}
export interface StandardSkill {
  kind: 'agent-skill';
  name: string;
  path: string;
  metadata: Record<string, unknown>;
  body: string;
  digest: string;
  /** A declaration, not a platform grant. */
  allowedTools: string | null;
}
export type StandardMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: 'streamable-http' | 'sse'; url: string; headers?: Record<string, string> };
export interface StandardServer {
  kind: 'mcp-server';
  name: string;
  config: StandardMcpServer;
  /** Package-relative paths whose actual kinds/containment the reader must verify. */
  paths: { path: string; declaredPath: string; kind: 'file' | 'directory' }[];
}
export interface StandardPluginPackage {
  format: 'agent-plugins';
  specVersion: '1.0.0';
  name: string;
  originalVersion: string | null;
  originalManifest: Record<string, unknown>;
  /** Only recognized core fields; extensions are preserved without interpretation. */
  manifest: Record<string, unknown>;
  sourceDigest: string;
  files: RawImportFile[];
  directories: string[];
  skills: StandardSkill[];
  servers: StandardServer[];
  diagnostics: StandardDiagnostic[];
  /** null when unsupported extension namespaces intentionally remain unvalidated. */
  schemaConformant: boolean | null;
  provenance: 'supplied-bytes' | 'directory-read';
  containment: 'unverified' | 'verified-at-read';
  trust: 'untrusted';
  executable: false;
  admission: { installable: false; reasons: string[] };
}
export type StandardPluginResult =
  | { ok: true; pkg: StandardPluginPackage }
  | { ok: false; error: string; diagnostics: StandardDiagnostic[] };
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function diagnostic(
  layer: StandardDiagnostic['layer'],
  code: string,
  path: string,
  message: string
): StandardDiagnostic {
  return { layer, code, path, message };
}
export function packageLimits(input: Partial<PackageLimits> = {}): PackageLimits {
  const result = { ...DEFAULT_PACKAGE_LIMITS, ...input };
  for (const value of Object.values(result)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('包资源上限无效');
  }
  return result;
}
/** Canonical inventory names, not declaration values such as MCP args. */
export function validPackagePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    !path.includes('\\') &&
    !hasControlCharacters(path) &&
    !path.startsWith('/') &&
    !/^[A-Za-z]:/.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}
export function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
  );
}
