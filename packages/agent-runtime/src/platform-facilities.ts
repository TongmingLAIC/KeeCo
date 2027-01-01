/**
 * Injectable Node-free facility ports for the agent-runtime domain (mobile
 * trusted-bundle portability slice, phase 5b 2026-10-23).
 *
 * Two Node builtins sat inside otherwise portable modules:
 *  - `node:crypto createHash` in `task-working-state.ts`,
 *    `domain/approval.ts`, `graph/request-key.ts`, `graph/model-input.ts`;
 *  - `node:util isDeepStrictEqual` in `domain/driver.ts`,
 *    `model-input-recovery.ts`, `graph/model-input.ts`.
 *
 * Resolution order for BOTH ports (no order-dependent global luck, no
 * test-only setup):
 *  1. an EXPLICIT default installed via the setters below — the Node barrel
 *     installs `node:crypto`/`node:util` at import time (byte-identical to
 *     the previous direct usage); the mobile trusted bundle installs the
 *     NATIVE crypto facility plus the JSON-domain comparator;
 *  2. a PORTABLE FALLBACK built into this module: `@keeco/contracts/sha256`
 *     (audited `@noble/hashes`, byte-identical to `node:crypto`) and
 *     `@keeco/contracts/json-domain` (deep equality over the validated JSON
 *     domain — the actual domain of run inputs, context packs and steer
 *     parts; out-of-domain values THROW instead of approximating
 *     `isDeepStrictEqual`). The fallback keeps DIRECT SOURCE consumers
 *     (tests and subpath imports that never touch the barrel) working
 *     without any Node builtin in their module graph.
 */

import { sha256Hex as portableSha256Hex } from '@keeco/contracts/sha256';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';

export interface AgentRuntimeHashPort {
  /** Hex SHA-256 of the UTF-8 encoding of `text`. */
  sha256Hex(text: string): string;
}

export interface AgentRuntimeDeepEqualPort {
  /**
   * `util.isDeepStrictEqual` semantics for the values compared here. The
   * built-in fallback covers the validated JSON domain only and throws on
   * anything else — it never silently approximates Node behavior.
   */
  deepStrictEqual(left: unknown, right: unknown): boolean;
}

/**
 * Invocation-origin propagation carrier (phase 5d, 2026-10-23):
 * `withModelInvocationOrigin` / `currentModelInvocationOrigin` previously used
 * `node:async_hooks` AsyncLocalStorage directly. On Node the barrel installs
 * the exact AsyncLocalStorage carrier; a portable host with no async-context
 * facility installs nothing and any attempt to ESTABLISH an origin fails
 * loudly (`agent_runtime_invocation_origin_unavailable`) rather than running
 * with a context that silently leaks across suspended awaits. Reading without
 * a carrier stays an honest `undefined` — no origin was ever established.
 */
export interface AgentRuntimeInvocationOriginPort {
  run<T>(origin: unknown, work: () => T): T;
  current(): unknown;
}

let defaultHash: AgentRuntimeHashPort | undefined;
let defaultDeepEqual: AgentRuntimeDeepEqualPort | undefined;
let defaultInvocationOrigin: AgentRuntimeInvocationOriginPort | undefined;

export function setDefaultAgentRuntimeHash(hash: AgentRuntimeHashPort): void {
  defaultHash = hash;
}

export function requireDefaultAgentRuntimeHash(): AgentRuntimeHashPort {
  // Portable fallback: identical digest bytes to node:crypto (pinned by the
  // contracts parity tests), so behavior does not depend on import order.
  defaultHash ??= { sha256Hex: (text) => portableSha256Hex(text) };
  return defaultHash;
}

export function setDefaultAgentRuntimeDeepEqual(equal: AgentRuntimeDeepEqualPort): void {
  defaultDeepEqual = equal;
}

export function requireDefaultAgentRuntimeDeepEqual(): AgentRuntimeDeepEqualPort {
  // Portable fallback: JSON-domain-validated equality (throws outside the
  // domain) — the honest scope for this package's compared values.
  defaultDeepEqual ??= { deepStrictEqual: jsonDomainDeepEqual };
  return defaultDeepEqual;
}

export function setDefaultAgentRuntimeInvocationOrigin(
  port: AgentRuntimeInvocationOriginPort
): void {
  defaultInvocationOrigin = port;
}

export function requireDefaultAgentRuntimeInvocationOrigin(): AgentRuntimeInvocationOriginPort {
  if (!defaultInvocationOrigin) {
    throw new Error(
      'agent_runtime_invocation_origin_unavailable：此宿主未安装异步上下文设施；拒绝建立模型调用来源，以免错误追踪'
    );
  }
  return defaultInvocationOrigin;
}

/** Read side: no carrier installed means no origin was ever established. */
export function currentAgentRuntimeInvocationOrigin(): unknown {
  return defaultInvocationOrigin?.current();
}
