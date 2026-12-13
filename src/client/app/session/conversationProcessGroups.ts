import { DshProcessState, DshGroupStore, type DshProcessData } from '@keeco/session/conversation';
import { callClause, hasPendingApproval, presentCall, record } from './callPresentation';
import type { TimelineEntry } from './timelinePresentation';

export interface ConversationProcessGroup {
  kind: 'group';
  key: string;
  entries: TimelineEntry[];
  closed: boolean;
  turnClosed: boolean;
  summary: DshProcessData['summary'];
}
export type ConversationFlowSeat =
  ConversationProcessGroup | { kind: 'node'; key: string; entry: TimelineEntry };
export const conversationEntryKey = (entry: TimelineEntry) =>
  entry.kind === 'item' ? entry.item.itemId : entry.itemId;

const categoryTools: Record<string, string> = {
  read: 'read',
  search: 'grep',
  edit: 'edit',
  command: 'exec_command',
  question: 'ask_user_question',
  team: 'subagent',
  web: 'web_fetch'
};
function dshToolName(call: ReturnType<typeof presentCall>): string {
  if (call.identity === 'read_image' || call.identity === 'view_image') return 'read_image';
  if (call.activityAction === 'search' || (!call.activityAction && call.identity === 'web.search'))
    return 'web_search';
  if (call.identity === 'agent.plan') return 'todo_write';
  const clause = callClause(call);
  return (
    categoryTools[call.category] ??
    (clause?.generic
      ? { explore: 'read', change: 'edit', run: 'exec_command' }[clause.clause]
      : call.identity)
  );
}

/** Host input adapter only. DSH owns segmentation, stable group identity,
 * incremental summaries, root ordering and unique member placement. */
export class ConversationProcessGroups {
  private readonly state = new DshProcessState();
  private readonly store = new DshGroupStore();
  // DSH numeric view coordinates index real run identities; never event seqs.
  private readonly turns = new Map<string, number>();
  replace(
    entries: readonly TimelineEntry[],
    settled: boolean,
    toolPreviews: ReadonlySet<string> = new Set(),
    foldReplies = false,
    runStates: ReadonlyMap<string, boolean> = new Map(),
    actionable: (entry: TimelineEntry) => boolean = () => false
  ): ConversationFlowSeat[] {
    const order = entries.map(conversationEntryKey);
    const byId = new Map(entries.map((entry) => [conversationEntryKey(entry), entry]));
    const runOf = (entry: TimelineEntry) =>
      entry.kind === 'item' ? entry.item.process?.runId : entry.runId;
    const currentRun = entries.map(runOf).findLast(Boolean);
    const turnOf = new Map<string, number>();
    const turnOrders = new Map<number, string[]>();
    const timelineTurns = new Map<number, { turn: number; status: 'closed' | 'open' }>();
    for (const entry of entries) {
      const run = runOf(entry) ?? currentRun ?? '';
      if (!this.turns.has(run)) this.turns.set(run, this.turns.size);
      const turn = this.turns.get(run)!;
      const key = conversationEntryKey(entry);
      turnOf.set(key, turn);
      const members = turnOrders.get(turn) ?? [];
      members.push(key);
      turnOrders.set(turn, members);
      timelineTurns.set(turn, {
        turn,
        status: settled || runStates.get(run) === true ? 'closed' : 'open'
      });
    }
    const nodes = new Map(
      entries.map((entry, index) => {
        const key = conversationEntryKey(entry);
        const item = entry.kind === 'item' ? entry.item : undefined;
        const call = item?.kind === 'call' ? presentCall(item.payload) : undefined;
        const message = item?.kind === 'agent_message' ? record(item.payload) : undefined;
        const discoveryNote =
          message?.accompaniesToolDiscovery === true &&
          message.phase !== 'final_answer' &&
          message.status === 'succeeded';
        const standalone =
          actionable(entry) ||
          (!discoveryNote &&
            (entry.kind === 'preview'
              ? !toolPreviews.has(key)
              : (entry.item.kind === 'agent_message'
                  ? !foldReplies
                  : ['user_message', 'question'].includes(entry.item.kind) ||
                    (entry.item.kind === 'plan' && !foldReplies)) ||
                (item?.kind === 'call' && hasPendingApproval(item.payload)) ||
                (item?.process?.kind === 'decision' && item.process.role === 'control') ||
                ['model', 'plugin', 'skill', 'context'].includes(item?.process?.kind ?? '') ||
                (item?.process?.role === 'result' && item.process.kind !== 'decision')));
        const args = record(call?.input) ?? {};
        const invocation = call
          ? {
              callId: key,
              // Translate the host's existing semantic category to DSH's
              // vocabulary; DSH still owns counting, ordering and titles.
              name: dshToolName(call),
              time: index,
              phase: 'start',
              subCalls: [],
              args: {
                isSealed: true,
                has: (key: string) => key in args,
                value: (key: string) => args[key],
                closed: () => true,
                complete: () => true,
                textPrefix: (key: string, limit: number) =>
                  typeof args[key] === 'string' ? args[key].slice(0, limit) : undefined,
                stringExceeds: (key: string, limit: number) =>
                  typeof args[key] === 'string' && args[key].length > limit
              }
            }
          : undefined;
        const root =
          invocation &&
          call &&
          ['succeeded', 'completed', 'failed', 'cancelled', 'superseded'].includes(call.status)
            ? { kind: 'tool-result', callId: key, call: invocation, subCalls: [] }
            : invocation;
        return [
          key,
          {
            key,
            id: key,
            target: 'chat',
            kind: call ? 'tool-call' : 'keeco-item',
            data: root ? { root } : entry,
            visibility: 'visible',
            location: { kind: 'turn', turn: timelineTurns.get(turnOf.get(key)!)! },
            ...(standalone ? { groupTree: 'process' } : {})
          }
        ] as const;
      })
    );
    const positions = new Map(
      order.map((key, index) => [
        key,
        { turn: turnOf.get(key)!, previous: order[index - 1], next: order[index + 1] }
      ])
    );
    this.state.accept({
      kind: 'replace',
      order,
      readNode: (key) => nodes.get(key),
      readTurn: (turn) => turnOrders.get(turn) ?? [],
      readPosition: (key) => positions.get(key),
      timeline: { turnOrder: [...turnOrders.keys()], turns: timelineTurns }
    });
    const update = this.state.output();
    if (update) this.store.prepareAndInstall(update, (key) => nodes.get(key));
    return this.store.entries.map((seat) => {
      if (seat.kind === 'node') return { kind: 'node', key: seat.key, entry: byId.get(seat.key)! };
      const group = this.store.groupSource(seat.key).getSnapshot()!;
      return {
        kind: 'group',
        key: seat.key,
        entries: group.members.map((member) => byId.get(member.key)!),
        closed: group.data.closed,
        turnClosed: timelineTurns.get(group.data.turn)?.status !== 'open',
        summary: group.data.summary
      };
    });
  }
}
