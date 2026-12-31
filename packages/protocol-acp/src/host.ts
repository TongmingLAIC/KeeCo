import {
  IsolatedStdioHost,
  IsolationPolicyError,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  createOsIsolatedAgentHost,
  type CleanupResult,
  type CredentialInjector,
  type IsolationProfileRequest,
  type IsolatedPrincipal,
  type OsIsolatedAgentHostPort,
  type OwnedStdioProcess,
  type PlatformIsolationCapabilities
} from '@keeco/agent-runtime';
import type { AcpTransportPrincipal } from './authz.js';
import type { AcpAgentHostPort } from './client.js';
import type { AcpChildProcess } from './transport.js';

/**
 * OS-isolation host adapters for UNTRUSTED external ACP peers (P25c round 3,
 * P07-L public contacts). Everything here consumes ONLY the exported P07-L
 * surface — this package never spawns a child by itself for untrusted peers.
 *
 * Two composition paths, both ending in `AcpAgentHostPort`:
 *
 *  - `osIsolatedAcpHost` — the path the dispatch names: each connection gets
 *    a host from `createOsIsolatedAgentHost`, built from the approved
 *    registry entry's isolation spec (workspace roots, approved profile,
 *    deny-read paths). Env keys are allowlisted (`env_refused` otherwise);
 *    credentials stay with the host's CredentialInjector.
 *  - `acpHostFromOsIsolatedPort` — adapts a bootstrap-created
 *    `OsIsolatedAgentHostPort` (P07-L.md §4.2: bootstrap injects it into the
 *    client-role deps). `credentialRefs` forward as `spawn.envRefs` (subset
 *    of the factory allowlist; `credential_scope` otherwise). Per-peer
 *    profile id/network/cpu/memory, executable digest and start/exit
 *    deadlines the thin port still cannot carry are refused with a precise
 *    error instead of being silently dropped.
 *  - `isolatedStdioAcpHost` — the full-surface path over the public
 *    `IsolatedStdioHost`: per-peer named credentials (`envRefs` →
 *    CredentialInjector minimal injection), executable digest pinning and
 *    start/exit deadlines. Used where the registry approves those extras.
 *
 * Shared guarantees: the host environment is NEVER inherited (P07-L builds
 * the child env from scratch), `network:'open'` / CPU / memory / non-macOS /
 * unknown profiles are rejected BY THE HOST (`assertStdioProfile` and the
 * capability probe) and surfaced honestly to the caller, and close is only
 * a success when `CleanupResult.released === true` — anything else is an
 * explicit failure.
 */

/**
 * Approved isolation spec for one untrusted peer (business registry fact).
 * REQUIRED for peers spawned through this module's os-isolated hosts.
 */
export interface AcpPeerIsolationSpec {
  /** Approved workspace root (the peer's whole writable world). */
  readonly workspaceRoot: string;
  readonly extraReadRoots?: readonly string[];
  readonly extraWriteRoots?: readonly string[];
  /**
   * Approved isolation profile request. Forwarded to the host, which rejects
   * unimplemented requests (`network:'open'`, cpu, memoryBytes, unknown ids).
   */
  readonly profile?: AcpPeerIsolationProfile;
  /**
   * Named credentials for the host's CredentialInjector (minimal injection
   * by name; values never travel through the registry env table).
   */
  readonly credentialRefs?: readonly string[];
  /** Defense-in-depth deny-read paths (NOT the tenant isolation boundary). */
  readonly denyReadPaths?: readonly string[];
  /** Pins the approved executable by SHA-256 (isolatedStdioAcpHost only). */
  readonly executableSha256?: string;
  readonly startTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
}

/** Profile request shape forwarded to the P07-L host (assertStdioProfile). */
export interface AcpPeerIsolationProfile {
  readonly id?: string;
  readonly version?: string;
  readonly network?: 'none' | 'open' | { readonly egressHosts: readonly string[] };
  readonly cpu?: unknown;
  readonly memoryBytes?: unknown;
}

/** Host-level options shared by the adapter factories. */
export interface AcpOsIsolatedHostOptions {
  /** Host-owned named-credential resolver (minimal injection by name). */
  readonly credentials?: CredentialInjector;
  /** Env keys a registry entry may pass explicitly (default: none). */
  readonly allowedEnvKeys?: readonly string[];
  /** Host-level deny-read paths merged with the per-peer spec. */
  readonly denyReadPaths?: readonly string[];
  /** Bounded, redacted stderr diagnostics from the host. */
  readonly onStderr?: (line: string) => void;
}

function peerProfileOf(spec: AcpPeerIsolationSpec): IsolationProfileRequest {
  const profile = spec.profile ?? {};
  return {
    id: profile.id ?? STDIO_PROFILE_ID,
    version: profile.version ?? STDIO_PROFILE_VERSION,
    ...(profile.network !== undefined ? { network: profile.network } : { network: 'none' }),
    ...(profile.cpu !== undefined ? { cpu: profile.cpu } : {}),
    ...(profile.memoryBytes !== undefined ? { memoryBytes: profile.memoryBytes } : {})
  };
}

function principalOf(principal: AcpTransportPrincipal, connectionId: string): IsolatedPrincipal {
  return {
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    subject: `${principal.kind}:${principal.id}`,
    connectionId
  };
}

function requireSpec(peer: Parameters<AcpAgentHostPort['spawn']>[0]['peer']): AcpPeerIsolationSpec {
  const spec = peer.isolation;
  if (!spec || typeof spec.workspaceRoot !== 'string' || spec.workspaceRoot.length === 0)
    throw new IsolationPolicyError(
      'invalid_args',
      `不受信任的对端 ${peer.peerId} 没有已批准的隔离规格（需要 workspaceRoot）`
    );
  return spec;
}

function assertEnvAllowed(
  env: Readonly<Record<string, string>> | undefined,
  allowedEnvKeys: readonly string[] | undefined,
  peerId: string
): void {
  if (!env) return;
  const allowed = new Set(allowedEnvKeys ?? []);
  for (const key of Object.keys(env)) {
    if (!allowed.has(key))
      throw new IsolationPolicyError(
        'env_refused',
        `stdio 宿主拒绝未批准的环境变量名 ${key}（对端 ${peerId}）；凭据按名称注入，宿主环境永不继承`
      );
  }
}

/**
 * Non-macOS (or any platform without a verified adapter) must be refused,
 * never downgraded: a host without `osIsolation` cannot back the
 * 'os-isolated' label. Honest failure, reported to the caller.
 */
export function assertOsIsolationCapable(capabilities: PlatformIsolationCapabilities): void {
  if (!capabilities.osIsolation)
    throw new IsolationPolicyError(
      'isolation_unavailable',
      `在 ${capabilities.platform} 上没有经过验证的操作系统隔离适配器（适配器：${capabilities.adapter}）；拒绝在没有真实隔离的情况下启动不受信任的对端`
    );
}

/**
 * Adapts a P07-L owned stdio process to the client role's child shape.
 * `killTree` is a success ONLY on `CleanupResult.released === true` — a
 * false `released` is an explicit failure, never a silent one.
 */
export interface IsolatedProcessLike {
  readonly pid: number;
  readonly stdin: OwnedStdioProcess['stdin'];
  readonly stdout: OwnedStdioProcess['stdout'];
  readonly stderr: OwnedStdioProcess['stderr'];
  wait(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): Promise<CleanupResult>;
}

export function acpChildOfIsolatedProcess(owned: IsolatedProcessLike): AcpChildProcess {
  return {
    stdin: owned.stdin,
    stdout: owned.stdout,
    stderr: owned.stderr,
    pid: owned.pid,
    exit: owned.wait(),
    async killTree() {
      const cleanup = await owned.close();
      if (!cleanup.released)
        throw new IsolationPolicyError(
          'cleanup_failed',
          `stdio 关闭未确认隔离完成（${cleanup.reason ?? '未知'}）`
        );
    }
  };
}

/**
 * OS-isolated host adapter built on `createOsIsolatedAgentHost` (the
 * dispatch's named provider): one host per connection, constructed from the
 * approved registry isolation spec. Profile requests reach the host's
 * `assertStdioProfile`, so `network:'open'` / CPU / memory / unknown profile
 * ids are rejected BY THE HOST and surfaced honestly.
 */
export function osIsolatedAcpHost(options: AcpOsIsolatedHostOptions = {}): AcpAgentHostPort {
  return {
    isolation: 'os-isolated',
    async spawn(input) {
      const spec = requireSpec(input.peer);
      const host = createOsIsolatedAgentHost({
        principal: principalOf(input.principal, input.connectionId),
        workspace: {
          root: spec.workspaceRoot,
          ...(spec.extraReadRoots ? { extraReadRoots: spec.extraReadRoots } : {}),
          ...(spec.extraWriteRoots ? { extraWriteRoots: spec.extraWriteRoots } : {})
        },
        ...(spec.profile ? { profile: peerProfileOf(spec) } : {}),
        ...(options.credentials ? { credentials: options.credentials } : {}),
        denyReadPaths: [...(options.denyReadPaths ?? []), ...(spec.denyReadPaths ?? [])],
        ...(spec.credentialRefs && spec.credentialRefs.length > 0
          ? { credentialRefs: [...spec.credentialRefs] }
          : {}),
        ...(input.peer.env ? { allowedEnvKeys: options.allowedEnvKeys ?? [] } : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {})
      });
      assertOsIsolationCapable(host.capabilities);
      assertEnvAllowed(input.peer.env, options.allowedEnvKeys, input.peer.peerId);
      return host.spawn({
        command: input.peer.command,
        args: [...input.peer.args],
        ...(input.peer.env ? { env: input.peer.env } : {}),
        cwd: input.peer.cwd ?? spec.workspaceRoot,
        ...(spec.credentialRefs && spec.credentialRefs.length > 0
          ? { envRefs: [...spec.credentialRefs] }
          : {})
      });
    }
  };
}

/**
 * Adapts a bootstrap-created `OsIsolatedAgentHostPort` (P07-L.md §4.2 — the
 * root wiring path). The thin port bakes principal/workspace/profile at
 * construction and accepts only command/args/env/cwd per spawn, so a peer
 * whose approved spec declares extras this port cannot carry is REFUSED with
 * a precise error rather than silently spawned under weaker terms.
 */
export function acpHostFromOsIsolatedPort(port: OsIsolatedAgentHostPort): AcpAgentHostPort {
  return {
    isolation: 'os-isolated',
    async spawn(input) {
      assertOsIsolationCapable(port.capabilities);
      const spec = input.peer.isolation;
      if (spec) {
        const unsupported: string[] = [];
        const profile = spec.profile;
        if (profile) {
          // Per-peer profile id/version/network/cpu/memory still cannot
          // override the factory-baked profile. credentialRefs now forward
          // as spawn.envRefs (subset of the factory allowlist).
          if (profile.id !== undefined || profile.version !== undefined)
            unsupported.push('profile id/version (fixed at host construction)');
          if (profile.network !== undefined && profile.network !== 'none')
            unsupported.push(`network ${JSON.stringify(profile.network)}`);
          if (profile.cpu !== undefined || profile.memoryBytes !== undefined)
            unsupported.push('cpu/memory limits');
        }
        if (spec.executableSha256 !== undefined) unsupported.push('executableSha256');
        if (spec.startTimeoutMs !== undefined || spec.exitTimeoutMs !== undefined)
          unsupported.push('start/exit deadlines');
        if (unsupported.length > 0)
          throw new IsolationPolicyError(
            'invalid_args',
            `对端 ${input.peer.peerId} 要求的隔离条款无法由精简的 OsIsolatedAgentHostPort 转发：${unsupported.join('; ')}；请接入 isolatedStdioAcpHost 或扩展该端口`
          );
      }
      return port.spawn({
        command: input.peer.command,
        args: [...input.peer.args],
        ...(input.peer.env ? { env: input.peer.env } : {}),
        ...(input.peer.cwd !== undefined ? { cwd: input.peer.cwd } : {}),
        ...(spec?.credentialRefs && spec.credentialRefs.length > 0
          ? { envRefs: [...spec.credentialRefs] }
          : {})
      });
    }
  };
}

/**
 * Full-surface OS-isolated host adapter over the public `IsolatedStdioHost`
 * (the engine `createOsIsolatedAgentHost` wraps). Supports what only the
 * launch-level surface can: per-peer named credentials (`envRefs` →
 * CredentialInjector minimal injection), executable SHA-256 pinning and
 * start/exit deadlines.
 */
export function isolatedStdioAcpHost(options: AcpOsIsolatedHostOptions = {}): AcpAgentHostPort {
  const host = new IsolatedStdioHost({
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.onStderr ? { onStderr: options.onStderr } : {})
  });
  return {
    isolation: 'os-isolated',
    async spawn(input) {
      assertOsIsolationCapable(host.capabilities);
      const spec = requireSpec(input.peer);
      assertEnvAllowed(input.peer.env, options.allowedEnvKeys, input.peer.peerId);
      const owned = await host.spawn({
        executable: input.peer.command,
        args: [...input.peer.args],
        profile: peerProfileOf(spec),
        principal: principalOf(input.principal, input.connectionId),
        workspace: {
          root: spec.workspaceRoot,
          ...(spec.extraReadRoots ? { extraReadRoots: spec.extraReadRoots } : {}),
          ...(spec.extraWriteRoots ? { extraWriteRoots: spec.extraWriteRoots } : {})
        },
        ...(spec.credentialRefs && spec.credentialRefs.length > 0
          ? { envRefs: [...spec.credentialRefs] }
          : {}),
        ...(input.peer.env ? { allowedEnv: input.peer.env } : {}),
        denyReadPaths: [...(options.denyReadPaths ?? []), ...(spec.denyReadPaths ?? [])],
        ...(spec.executableSha256 !== undefined ? { executableSha256: spec.executableSha256 } : {}),
        ...(spec.startTimeoutMs !== undefined ? { startTimeoutMs: spec.startTimeoutMs } : {}),
        ...(spec.exitTimeoutMs !== undefined ? { exitTimeoutMs: spec.exitTimeoutMs } : {})
      });
      return acpChildOfIsolatedProcess(owned);
    }
  };
}
