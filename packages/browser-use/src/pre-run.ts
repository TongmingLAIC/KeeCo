/**
 * WP13 step 2 运行前校验 (A24 长期任务) — verify the facts a long browser
 * task depends on BEFORE it starts, at browser.open:
 *
 * - node online — the node that will own the resource has a live provider
 *   (local process) or control session (remote node);
 * - run authority — the driving run is live, its session authorization is
 *   still valid (login expiry maps to a takeover request, not silent
 *   continuation);
 * - run budget — the run still has call headroom and its deadline has not
 *   passed.
 *
 * A24's honesty rules, enforced by shape: a failed precondition is a
 * SYNCHRONOUS structured refusal (`{opened:false, error:{code, message,
 * recovery}}`) — the task never "越权续跑" past a dead authority and never
 * reports a background execution that is not happening. The per-call
 * authority boundaries (authority.ts / BrowserToolTarget revalidation)
 * remain the dispatch-time authority; this gate is the pre-TASK layer.
 */

/** One precondition's answer. `recovery` follows the service error vocabulary
 *  plus `takeover` — WP13: 临时登录失效请求接管 (a human action, not a retry). */
export type PreRunCheckResult =
  | { ok: true }
  | {
      ok: false;
      code: string;
      message: string;
      recovery: 'retry' | 'reconfigure' | 'takeover';
    };

export type PreRunCheckName = 'node_online' | 'run_authority' | 'run_budget';

/** Composition-supplied facts; every method fails CLOSED (no fact → refuse). */
export interface BrowserPreRunFacts {
  nodeOnline(nodeId: string): Promise<PreRunCheckResult>;
  runAuthority(runId: string): Promise<PreRunCheckResult>;
  runBudget(runId: string): Promise<PreRunCheckResult>;
}

/** One failed precondition, tagged with the check that produced it. */
export interface PreRunFailure {
  check: PreRunCheckName;
  code: string;
  message: string;
  recovery: 'retry' | 'reconfigure' | 'takeover';
}

export type PreRunVerdict = { ok: true } | { ok: false; failures: PreRunFailure[] };

/**
 * Run every check (no short-circuit): a task that cannot start should report
 * ALL failed preconditions at once, so the model/operator fixes everything in
 * one round instead of discovering them one refusal at a time.
 */
export async function verifyBrowserPreRun(
  facts: BrowserPreRunFacts,
  input: { nodeId: string; runId: string }
): Promise<PreRunVerdict> {
  const failures: PreRunFailure[] = [];
  const [node, authority, budget] = await Promise.all([
    facts.nodeOnline(input.nodeId).catch(() => ({
      ok: false as const,
      code: 'precondition_node_offline',
      message: 'node liveness check failed',
      recovery: 'retry' as const
    })),
    facts.runAuthority(input.runId).catch(() => ({
      ok: false as const,
      code: 'precondition_authorization_revoked',
      message: 'run authority check failed',
      recovery: 'reconfigure' as const
    })),
    facts.runBudget(input.runId).catch(() => ({
      ok: false as const,
      code: 'precondition_budget_exhausted',
      message: 'run budget check failed',
      recovery: 'reconfigure' as const
    }))
  ]);
  if (!node.ok) failures.push({ check: 'node_online', ...node });
  if (!authority.ok) failures.push({ check: 'run_authority', ...authority });
  if (!budget.ok) failures.push({ check: 'run_budget', ...budget });
  return failures.length === 0 ? { ok: true } : { ok: false, failures };
}

/** The browser.open refusal for a failed verdict — the service's open-error
 *  shape, so the model sees one vocabulary from entry to driver. */
export function preRunOpenError(verdict: Extract<PreRunVerdict, { ok: false }>): {
  opened: false;
  error: { code: string; message: string; recovery: string };
} {
  const [first, ...rest] = verdict.failures;
  if (!first) throw new Error('preRunOpenError: verdict has no failures');
  const detail = rest.length > 0 ? ` (同时: ${rest.map((f) => f.message).join('; ')})` : '';
  return {
    opened: false,
    error: {
      code: first.code,
      message: `${first.message}${detail}`,
      recovery: first.recovery
    }
  };
}
