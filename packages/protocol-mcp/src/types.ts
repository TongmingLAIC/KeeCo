import { createHash } from 'node:crypto';
import type { InvocationContext } from '@keeco/agent-runtime';
import type { McpConnectionProfile } from '@keeco/contracts';
import type { Readable, Writable } from 'node:stream';

export type { InvocationContext } from '@keeco/agent-runtime';
export type { McpProfile, McpConnectionProfile, McpConnectionInfo } from '@keeco/contracts';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type McpOperation = 'connect' | 'list' | 'call' | 'input' | 'recover';
export interface ApprovedMcpConnection {
  readonly expectedServerName?: string;
  readonly id: string;
  readonly revision: string;
  readonly installationId: string;
  readonly profile?: McpConnectionProfile;
  readonly credentialRef: string | null;
  readonly oauth?: {
    readonly issuer: string;
    readonly resource: string;
    readonly clientId: string;
  };
  readonly transport:
    | { readonly kind: 'stdio'; readonly executableId: string; readonly isolationProfile: string }
    | {
        readonly kind: 'http';
        readonly url: string;
        readonly addresses: readonly string[];
        readonly allowPrivateNetwork: boolean;
      };
}
/** The business authority MUST validate current subject, installation/release and operation grants. */
export interface McpAuthority {
  authorize(input: {
    readonly invocation: InvocationContext;
    readonly connectionId: string;
    readonly operation: McpOperation;
    readonly signal: AbortSignal;
    readonly toolName?: string;
  }): Promise<ApprovedMcpConnection | null>;
}
export interface McpCredentialLease {
  readonly headers: Readonly<Record<string, string>>;
  /** Explicit allowlisted environment for an approved isolated host; never inherit the host environment. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly sensitiveValues: readonly string[];
  readonly oauth?: {
    readonly issuer: string;
    readonly resource: string;
    readonly clientId: string;
  };
}
/** Credentials are resolved afresh with the actual subject; this adapter never runs implicit OAuth flows. */
export interface McpCredentials {
  resolve(input: {
    readonly invocation: InvocationContext;
    readonly connection: ApprovedMcpConnection;
    readonly signal: AbortSignal;
  }): Promise<McpCredentialLease>;
}
export interface McpOwnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exited: Promise<void>;
  /** Must confirm ALL owned processes and pipes closed; reject if cleanup cannot be proven. */
  close(): Promise<void>;
}
export interface McpProcessHost {
  /** A trusted composition-root port: implementations must enforce the approved OS policy. */
  open(input: {
    readonly invocation: InvocationContext;
    readonly connection: ApprovedMcpConnection;
    readonly environment: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }): Promise<McpOwnedProcess>;
}
export interface McpInputDecisionPort {
  decide(input: {
    readonly invocation: InvocationContext;
    readonly connectionId: string;
    readonly intentId: string;
    readonly round: number;
    readonly nonce: string;
    readonly request: Json;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly nonce: string;
    readonly action: 'accept' | 'decline' | 'cancel';
    readonly content?: Json;
  }>;
}
export interface McpTool {
  readonly businessOperation?: import('@keeco/contracts').BusinessOperationDeclaration;
  readonly name: string;
  readonly capabilityId: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}
export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType?: string;
}
export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType?: string;
}
export interface McpResourceContents {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  /** Base64 payload for binary resources; never decoded inside the boundary. */
  readonly blob?: string;
}
export interface McpLimits {
  readonly timeoutMs: number;
  /** Failure deadline only: expiration rejects close and does not assert resource release. */
  readonly closeTimeoutMs: number;
  readonly maxFrameBytes: number;
  readonly maxResultBytes: number;
  readonly maxPages: number;
  readonly maxTools: number;
  readonly maxResources: number;
  readonly maxConnections: number;
  readonly maxActive: number;
  readonly maxQueued: number;
  readonly maxInputRounds: number;
  readonly maxInputRequests: number;
  readonly maxProgress: number;
}
export const DEFAULT_MCP_LIMITS: McpLimits = {
  timeoutMs: 30_000,
  closeTimeoutMs: 30_000,
  maxFrameBytes: 1024 * 1024,
  maxResultBytes: 1024 * 1024,
  maxPages: 16,
  maxTools: 256,
  maxResources: 256,
  maxConnections: 32,
  maxActive: 8,
  maxQueued: 32,
  maxInputRounds: 4,
  maxInputRequests: 8,
  maxProgress: 256
};
export class McpBoundaryError extends Error {
  /** Field-level detail (e.g. validator violations) so callers can correct the call. */
  readonly detail?: string;
  constructor(
    readonly code: string,
    detail?: string
  ) {
    super(`MCP boundary: ${code}${detail ? `: ${detail.slice(0, 500)}` : ''}`);
    this.name = 'McpBoundaryError';
    if (detail !== undefined) this.detail = detail.slice(0, 500);
  }
}
function canonicalize(value: unknown, ancestors: Set<object>): string {
  if (typeof value === 'number' && !Number.isFinite(value))
    throw new McpBoundaryError('invalid_json');
  // JSON.stringify throws a native TypeError for BigInt. Reject it here so
  // every non-JSON value surfaces as the same typed boundary error.
  if (typeof value === 'bigint') throw new McpBoundaryError('invalid_json');
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new McpBoundaryError('invalid_json');
    return encoded;
  }
  // A cycle used to recurse until the stack overflowed (RangeError). Tracking
  // only the active ancestor chain rejects cycles while still allowing the
  // same object to appear in sibling positions.
  if (ancestors.has(value)) throw new McpBoundaryError('invalid_json');
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return `[${value.map((item) => canonicalize(item, ancestors)).join(',')}]`;
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v, ancestors)}`)
      .join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}
export function canonical(value: unknown): string {
  return canonicalize(value, new Set());
}
export const digest = (value: unknown): string =>
  createHash('sha256').update(canonical(value)).digest('hex');
export const scopeOf = (i: InvocationContext): readonly string[] => [
  i.principal.tenantId,
  i.principal.workspaceId,
  i.principal.subjectKind,
  i.principal.subjectId
];
export const capabilityId = (connectionId: string, toolName: string): string =>
  `mcp.${digest([connectionId, toolName])}`;
export function checkedJson(value: unknown, maxBytes: number): Json {
  const encoded = canonical(value);
  if (Buffer.byteLength(encoded) > maxBytes) throw new McpBoundaryError('size_limit');
  return JSON.parse(encoded) as Json;
}
export function redact(value: Json, secrets: readonly string[]): Json {
  if (typeof value === 'string')
    return secrets.reduce(
      (text, secret) => (secret ? text.split(secret).join('[REDACTED]') : text),
      value
    );
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        String(redact(key, secrets)),
        redact(item, secrets)
      ])
    );
  return value;
}
