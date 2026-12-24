/**
 * WP13 step 5 — owner notifications for long interaction tasks: "通知只在
 * 完成、失败、授权/接管需求和重要变化时发送；是否发送消息遵循明确用户委托."
 *
 * The delegated wiring (minimum-noise reading of that rule):
 * - 授权/接管需求: a pre-run refusal whose recovery is `takeover` (a dead
 *   login) notifies the task owner ONCE per run — it needs a human action;
 * - 重要变化: a reaped resource that landed in QUARANTINE (provider cleanup
 *   left leftovers — A20) notifies the owner; a clean reap is routine
 *   hygiene, not signal, and stays silent.
 *
 * Every send is best-effort AFTER the primary outcome (same discipline as
 * recordDeliveries): a notification failure must never turn a working path
 * into a reported failure, and an unresolvable owner simply has no
 * notification face. The delegation gate itself is composition-level
 * (config browserUse.ownerNotifications); a per-account preference plane is
 * a product decision deliberately left out of this module.
 */

import type { RunStore } from '@keeco/agent-runtime';
import type { BrowserPreRunFacts, PreRunCheckResult } from '@keeco/browser-use';
import { ledgerAuthorityFacts, type InteractionIdentityDirectory } from './interaction-compose.js';

/** The notification face this module needs (NotificationService satisfies it). */
export interface NotificationSink {
  create(input: {
    tenantId: string;
    userId: string;
    title: string;
    body: string;
    level: string;
    actionLabel: string;
    actionRoute: string;
  }): Promise<unknown>;
}

export interface InteractionNotifierDeps {
  sink: NotificationSink;
  directory: InteractionIdentityDirectory;
  /** Resolves the owning account for a takeover refusal (the facts port only
   *  carries the runId — the notifier re-reads the ledger, never trusts a
   *  caller-supplied account). */
  runStore: Pick<RunStore, 'getRun'>;
}

/** Bounded once-per-run debounce (the takeover refusal repeats every open). */
const TAKEOVER_NOTIFIED_MAX = 1024;

export interface InteractionNotifier {
  /** 授权/接管需求 — the owner must act (temporary login expiry). */
  notifyTakeoverNeeded(input: {
    runId: string;
    failure: Extract<PreRunCheckResult, { ok: false }>;
  }): Promise<void>;
  /** 重要变化 — a reaped resource landed in quarantine with leftovers. */
  notifyQuarantined(input: {
    ownerSubjectId: string;
    resourceId: string;
    leftovers: ReadonlyArray<{ kind: string; ref: string }>;
  }): Promise<void>;
}

async function ownerOf(
  directory: InteractionIdentityDirectory,
  subjectId: string
): Promise<{ userId: string; tenantId: string } | null> {
  try {
    return await directory.ownerContextOfSubject(subjectId);
  } catch {
    return null;
  }
}

export function createInteractionNotifier(deps: InteractionNotifierDeps): InteractionNotifier {
  const { sink, directory, runStore } = deps;
  const notifiedRuns = new Map<string, number>();

  const send = async (input: {
    tenantId: string;
    userId: string;
    title: string;
    body: string;
    level: 'warning' | 'error';
    actionRoute: string;
  }): Promise<void> => {
    try {
      await sink.create({ ...input, actionLabel: '查看' });
    } catch {
      // Best-effort only — see the module doc.
    }
  };

  return {
    async notifyTakeoverNeeded({ runId, failure }) {
      if (notifiedRuns.has(runId)) return;
      notifiedRuns.set(runId, Date.now());
      while (notifiedRuns.size > TAKEOVER_NOTIFIED_MAX) {
        const oldest = notifiedRuns.keys().next().value;
        if (oldest === undefined) break;
        notifiedRuns.delete(oldest);
      }
      try {
        const run = await runStore.getRun(runId);
        if (!run) return;
        const facts = await ledgerAuthorityFacts(run, directory);
        if (!facts) return; // No resolvable owner → no notification face.
        const owner = await ownerOf(directory, facts.subjectId);
        if (!owner) return;
        await send({
          tenantId: owner.tenantId,
          userId: owner.userId,
          title: '浏览器任务需要接管',
          body: `任务 ${runId} 的登录已失效，无法继续执行（${failure.message}）。请重新登录后接管该任务。`,
          level: 'warning',
          actionRoute: `/session/${run.input.sessionContext?.sessionId ?? runId}`
        });
      } catch {
        // Best-effort only.
      }
    },
    async notifyQuarantined({ ownerSubjectId, resourceId, leftovers }) {
      const owner = await ownerOf(directory, ownerSubjectId);
      if (!owner) return;
      await send({
        tenantId: owner.tenantId,
        userId: owner.userId,
        title: '浏览器资源已隔离',
        body: `资源 ${resourceId} 回收时驱动清理未完成（遗留 ${leftovers.length} 项：${leftovers
          .map((leftover) => leftover.ref)
          .join(', ')}），已进入隔离状态，需要人工检查。`,
        level: 'error',
        actionRoute: `/session`
      });
    }
  };
}

/**
 * Wrap a facts port so a takeover-grade authority failure notifies the task
 * owner exactly once per run, then returns the verdict unchanged — the gate's
 * synchronous refusal stays the primary outcome either way (不伪报后台执行).
 */
export function withTakeoverNotification(
  facts: BrowserPreRunFacts,
  notifier: InteractionNotifier
): BrowserPreRunFacts {
  const runAuthority = async (runId: string): Promise<PreRunCheckResult> => {
    const verdict = await facts.runAuthority(runId);
    if (!verdict.ok && verdict.recovery === 'takeover') {
      try {
        await notifier.notifyTakeoverNeeded({ runId, failure: verdict });
      } catch {
        // Best-effort only — the refusal verdict stays the primary outcome.
      }
    }
    return verdict;
  };
  return { ...facts, runAuthority };
}
