import type { RunStore } from '@keeco/agent-runtime';
import type { OpenDelivery, DeliveryCheck } from '@keeco/plugins/composition/session-delivery';
export {
  sessionDeliveryChecks,
  type OpenDelivery,
  type DeliveryCheck
} from '@keeco/plugins/composition/session-delivery';

const REMEMBERED_RUNS = 256;
const REMINDERS_PER_SUBJECT = 2;

/**
 * Raises what a Run saved but left open before the Run ends. Both endings, a
 * plain reply and `agent.finish`, share one instance: a saved state is raised
 * once, and what the model does about it is the model's decision.
 */
export class DeliveryReminder {
  private readonly raised = new Map<string, Map<string, Set<string>>>();

  constructor(
    private readonly runs: Pick<RunStore, 'getRun'>,
    private readonly checks: readonly DeliveryCheck[],
    /** A failed check must be visible to the operator, and never fails finished work. */
    private readonly failed: (error: unknown, runId: string) => void
  ) {}

  async next(runId: string): Promise<string | undefined> {
    const open: OpenDelivery[] = [];
    try {
      const run = await this.runs.getRun(runId);
      if (run?.status !== 'running') return;
      for (const check of this.checks) open.push(...(await check(run)));
    } catch (error) {
      this.failed(error, runId);
      return;
    }
    if (!open.length) return;
    const raised = this.raised.get(runId) ?? new Map<string, Set<string>>();
    this.raised.delete(runId);
    this.raised.set(runId, raised);
    if (this.raised.size > REMEMBERED_RUNS) this.raised.delete(this.raised.keys().next().value!);
    const fresh = open.filter(({ subject, revision }) => {
      const revisions = raised.get(subject) ?? new Set<string>();
      if (revisions.has(revision) || revisions.size >= REMINDERS_PER_SUBJECT) return false;
      raised.set(subject, revisions.add(revision));
      return true;
    });
    if (!fresh.length) return;
    return [
      '结束前核对（依据本次任务的保存记录，不是用户的新要求）：',
      ...fresh.map(({ text }) => `- ${text}`),
      '能继续就先完成或核对这些内容，再给出答复。正在等用户决定，或确实无法继续时，在答复里说明哪些没有完成、哪些没有核对。答复只写结果，不提这次核对。'
    ].join('\n');
  }
}
