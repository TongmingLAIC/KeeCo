import type { InvocationContext } from '@keeco/agent-protocol';

export interface PluginEngineRegistration {
  entry: string;
  sha256: string;
  configuration: Record<string, string>;
  resources?: 'browser' | 'host';
  capabilities?: string[];
  networkHosts?: string[];
  displayName?: string;
}
export interface PluginEngineCall {
  executableId: string;
  installationId: string;
  invocation: InvocationContext;
  toolName: string;
  arguments: Record<string, unknown>;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  /** True once the plugin's own activation ended. A call stopped by the user is not a revoked one. */
  revoked?(): boolean;
  /** Trusted in-process Bundle dispatch, never accepted from model arguments. */
  bundleGuard?<T>(task: () => Promise<T>): Promise<T>;
  browserBinding?: { resourceId: string; fence: number };
  /** Host callback after the final browser authorization check and lease release. */
  afterBrowserRelease?(): void;
  readOnlyBrowser?: boolean;
  /** Trusted capture tools may follow newly opened same-origin descendants of their starting page. */
  allowSameOriginPopups?: boolean;
  useUniqueBrowser?: boolean;
  browserOrigin?: string;
  /** Compiled site tools require the browser to be returned by its human controller. */
  requireAgentControl?: boolean;
}
export interface PluginEngine {
  dispose?(): Promise<void> | void;
  call(input: {
    page?: unknown;
    host?: { call(operation: string, arguments_: unknown): Promise<unknown> };
    toolName: string;
    arguments: Record<string, unknown>;
    invocationId: string;
    runId: string;
    signal: AbortSignal;
    assertCurrent(): Promise<void>;
    revoked?(): boolean;
  }): Promise<unknown>;
}
