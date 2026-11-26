import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { decodeCallValue, record } from './callPresentation';
import { orderedItems, type SessionViewState } from './sessionReducer';
import type { SessionItemView } from './types';
import { timeOf, type PresentationEntry, type TimelineEntry } from './timelinePresentation';

export interface SessionAgentMember {
  item: SessionItemView;
  name: string;
  task: string;
  state: string;
  runId?: string;
  parentRunId?: string;
  participantKey?: string;
}

type Arrival = { at: number; entry: Extract<TimelineEntry, { kind: 'item' }> };
function entryTime(entry: TimelineEntry) {
  if (entry.kind === 'preview') return Infinity;
  return timeOf(entry.item) ?? Date.parse(entry.item.process?.startedAt ?? '');
}

function insertArrivals(steps: TimelineEntry[], arrivals: Arrival[]): TimelineEntry[] {
  const result: TimelineEntry[] = [];
  let index = 0;
  for (const step of steps) {
    const time = entryTime(step);
    while (index < arrivals.length && arrivals[index]!.at <= time)
      result.push(arrivals[index++]!.entry);
    result.push(step);
  }
  return result.concat(arrivals.slice(index).map((a) => a.entry));
}

/** Splice each immutable admission into the coordinating turn's existing process order.
 * Presentation rows carry the original member identity and never enter the event ledger. */
export function withMemberArrivals(
  entries: PresentationEntry[],
  members: readonly SessionAgentMember[],
  state: SessionViewState
): PresentationEntry[] {
  if (!members.length) return entries;
  const parents = new Map(members.map((m) => [m.runId, m.parentRunId]));
  const runInputs = new Map(
    state.inputs.map((input) => [record(input.claim)?.claimedByRun, input.inputSeq])
  );
  const byRun = new Map<string, number[]>();
  const byInput = new Map<number, number>();
  entries.forEach((entry, index) => {
    if (entry.kind === 'turn') {
      for (const run of entry.runIds ?? []) {
        const indices = byRun.get(run) ?? [];
        indices.push(index);
        byRun.set(run, indices);
      }
    } else if (entry.kind === 'item' && entry.item.kind === 'user_message') {
      const seq = entry.item.process?.inputSeq ?? record(entry.item.payload)?.inputSeq;
      if (typeof seq === 'number') byInput.set(seq, index);
    }
  });
  const buckets = new Map<number, Arrival[]>();
  function add(item: SessionItemView, key: string, root: string, at: number, seq?: number) {
    if (!Number.isFinite(at)) return false;
    const turns = byRun.get(root) ?? [];
    const turnIndex =
      turns.findLast((index) => {
        const turn = entries[index]!;
        return turn.kind === 'turn' && (turn.startedAt ?? -Infinity) <= at;
      }) ?? turns[0];
    const index = turnIndex ?? byInput.get(seq ?? runInputs.get(root) ?? -1);
    if (index === undefined) return false;
    const bucket = buckets.get(index) ?? [];
    bucket.push({
      at,
      entry: {
        kind: 'item',
        memberArrival: key,
        item: {
          ...item,
          itemId: item.itemId + '/joined',
          kind: 'notice',
          parentItemId: null,
          payload: { timelineAt: new Date(at).toISOString() }
        }
      }
    });
    buckets.set(index, bucket);
    return true;
  }
  const joined = new Set<string>();
  for (const member of members) {
    let root = member.parentRunId;
    const seen = new Set<string>();
    while (root && parents.has(root) && !seen.has(root)) {
      seen.add(root);
      root = parents.get(root);
    }
    if (!root) continue;
    const p = record(member.item.payload);
    // A request can fail or be cancelled before it ever admits a worker.
    if (
      !member.runId &&
      record(p?.participation)?.kind !== 'self' &&
      ['pending', 'failed', 'canceled', 'cancelled'].includes(member.state)
    )
      continue;
    const key = member.participantKey ?? member.item.itemId;
    const at = Date.parse(String(p?.createdAt ?? member.item.process?.startedAt));
    if (joined.has(key)) continue;
    const visible = add(
      member.item,
      key,
      root,
      at,
      typeof p?.answeringInputSeq === 'number' ? p.answeringInputSeq : undefined
    );
    if (visible) joined.add(key);
  }
  return entries.flatMap((entry, index): PresentationEntry[] => {
    const arrivals = buckets.get(index);
    if (!arrivals) return [entry];
    arrivals.sort((a, b) => a.at - b.at || a.entry.item.itemId.localeCompare(b.entry.item.itemId));
    if (entry.kind !== 'turn') return [entry, ...arrivals.map((a) => a.entry)];
    const end = entry.answer ? entryTime(entry.answer) : Infinity;
    const earlier: Arrival[] = [];
    const later: TimelineEntry[] = [];
    for (const arrival of arrivals) {
      if (arrival.at > end) later.push(arrival.entry);
      else earlier.push(arrival);
    }
    const turn = { ...entry };
    if (entry.incomplete) {
      turn.incomplete = {
        ...entry.incomplete,
        steps: insertArrivals(entry.incomplete.steps, earlier)
      };
    } else if (entry.process) {
      turn.process = { ...entry.process, entries: insertArrivals(entry.process.entries, earlier) };
    } else {
      turn.inline = insertArrivals(entry.inline, earlier);
    }
    return [turn, ...later];
  });
}

export function sessionAgentMembers(items: readonly SessionItemView[]): SessionAgentMember[] {
  const executions = new Map<string, { name?: string; id?: string }>();
  const active = new Set<string>();
  for (const item of items) {
    const p = record(item.payload);
    if (item.kind === 'call' && p?.status === 'running' && typeof p.runId === 'string')
      active.add(p.runId);
    if (p?.kind === 'model' && typeof p.runId === 'string') {
      const profile = record(p.agentProfile);
      const known = executions.get(p.runId);
      executions.set(p.runId, {
        ...known,
        ...(typeof profile?.name === 'string' ? { name: profile.name } : {}),
        ...(typeof profile?.agentId === 'string' ? { id: profile.agentId } : {})
      });
    }
  }
  const members = new Map<string, SessionAgentMember>();
  for (const item of items) {
    const p = record(item.payload);
    if (
      item.kind !== 'call' ||
      p?.lastEventType !== 'delegation.updated' ||
      typeof p.delegationId !== 'string' ||
      p.participantKind === 'graph'
    )
      continue;
    const runId = typeof p.childRunId === 'string' ? p.childRunId : undefined;
    // Older hosts lack participantKind. A child model call is positive evidence of a member.
    if (p.participantKind !== 'agent' && !(runId && executions.has(runId))) continue;
    const name = runId && executions.get(runId)?.name;
    members.set(p.delegationId, {
      item,
      name:
        name ||
        (typeof p.memberRole === 'string' && p.memberRole.trim()) ||
        interfaceCopy('协作成员'),
      task: typeof p.title === 'string' ? p.title : '',
      state:
        p.resultValid === false
          ? 'invalid'
          : p.delegationState === 'dispatched' && runId && active.has(runId)
            ? 'running'
            : String(p.delegationState),
      ...(runId ? { runId } : {}),
      ...(typeof p.parentRunId === 'string' ? { parentRunId: p.parentRunId } : {})
    });
  }
  const created = (m: SessionAgentMember) =>
    Date.parse(String(record(m.item.payload)?.createdAt ?? m.item.process?.startedAt)) || 0;
  const attempts = [...members.values()].sort(
    (a, b) => created(a) - created(b) || a.item.itemId.localeCompare(b.item.itemId)
  );
  const participantByRun = new Map<string, string>();
  const priorRole = new Map<string, SessionAgentMember>();
  for (const member of attempts) {
    const p = record(member.item.payload)!;
    const id = p.memberAgentId ?? (member.runId && executions.get(member.runId)?.id);
    if (typeof id === 'string' && id) {
      member.participantKey = 'agent:' + id;
      continue;
    }
    const role =
      typeof p.memberRole === 'string' && p.memberRole.trim() && member.parentRunId
        ? JSON.stringify([member.parentRunId, p.memberRole.trim()])
        : undefined;
    const previous = role ? priorRole.get(role) : undefined;
    // Unbound workers have no catalog identity. Only link a role to a failed, already
    // finished attempt of the same delegator; simultaneous same-role workers stay distinct.
    const isRetry =
      previous &&
      ['failed', 'canceled', 'cancelled', 'invalid'].includes(previous.state) &&
      Date.parse(String(record(previous.item.payload)?.updatedAt)) <= created(member);
    member.participantKey =
      (member.runId && participantByRun.get(member.runId)) ||
      (isRetry && previous.participantKey) ||
      member.item.itemId;
    if (member.runId) participantByRun.set(member.runId, member.participantKey);
    if (role) priorRole.set(role, member);
  }
  return attempts;
}

function itemRun(item: SessionItemView) {
  return record(item.payload)?.runId ?? item.process?.runId;
}

interface CoordinatorDurableCache {
  membersLength: number;
  stateItems: SessionViewState['items'];
  stateOrder: SessionViewState['itemOrder'];
  stateEvents: SessionViewState['conversationEvents'];
  childIds: Set<string | undefined>;
  items: SessionViewState['items'];
  itemOrder: SessionViewState['itemOrder'];
  conversationEvents: SessionViewState['conversationEvents'];
}

const coordinatorDurableCache = new WeakMap<
  readonly SessionAgentMember[],
  CoordinatorDurableCache
>();

/** Scope both durable items and transient frames when switching between agents. */
export function coordinatorView(
  state: SessionViewState,
  members: readonly SessionAgentMember[]
): SessionViewState {
  if (!members.length) return state;
  let durable = coordinatorDurableCache.get(members);
  if (
    !durable ||
    durable.membersLength !== members.length ||
    durable.stateItems !== state.items ||
    durable.stateOrder !== state.itemOrder ||
    durable.stateEvents !== state.conversationEvents
  ) {
    const childIds = new Set(members.map((member) => member.runId).filter(Boolean));
    const memberItems = new Set(members.map((member) => member.item.itemId));
    const items = Object.fromEntries(
      Object.entries(state.items).filter(
        ([id, item]) =>
          !memberItems.has(id) &&
          !memberItems.has(item.parentItemId ?? '') &&
          !childIds.has(String(itemRun(item)))
      )
    );
    durable = {
      membersLength: members.length,
      stateItems: state.items,
      stateOrder: state.itemOrder,
      stateEvents: state.conversationEvents,
      childIds,
      items,
      itemOrder: state.itemOrder.filter((id) => items[id]),
      conversationEvents: state.conversationEvents?.filter(
        (event) => !memberItems.has(event.itemId) && !childIds.has(event.process.runId)
      )
    };
    coordinatorDurableCache.set(members, durable);
  }
  const hasChildPreview = Object.values(state.previews).some(
    (preview) => Boolean(preview.runId) && durable.childIds.has(preview.runId)
  );
  return {
    ...state,
    conversationEvents: durable.conversationEvents,
    items: durable.items,
    itemOrder: durable.itemOrder,
    previews: hasChildPreview
      ? Object.fromEntries(
          Object.entries(state.previews).filter(
            ([, preview]) => !preview.runId || !durable.childIds.has(preview.runId)
          )
        )
      : state.previews
  };
}

/** Present the authorized assignment, calls and settled receipt in the standard Session timeline.
 * View keys refer to the original delegation or call. This projection never submits a second input. */
export function memberConversation(
  state: SessionViewState,
  member: SessionAgentMember
): SessionViewState {
  const { item, runId } = member;
  const facts = record(item.payload)!;
  const inputSeq =
    item.process?.inputSeq ??
    (typeof facts.answeringInputSeq === 'number' ? facts.answeringInputSeq : undefined) ??
    (typeof facts.sourceInputSeq === 'number' ? facts.sourceInputSeq : undefined);
  const rows: SessionItemView[] = [];
  function message(
    source: SessionItemView,
    input: boolean,
    text: string,
    phase?: 'commentary' | 'final_answer'
  ) {
    const key = source.itemId + (input ? '/assignment' : '/reply');
    const at = input
      ? facts.createdAt
      : source === item
        ? facts.updatedAt
        : record(source.payload)?.timelineAt;
    rows.push({
      ...source,
      itemId: key,
      parentItemId: null,
      kind: input ? 'user_message' : 'agent_message',
      process: {
        version: 1,
        kind: input ? 'user_message' : 'assistant',
        role: input ? 'input' : phase === 'final_answer' ? 'answer' : 'progress',
        title: input ? interfaceCopy('分配的任务') : member.name,
        status: 'succeeded',
        ...(inputSeq === undefined ? {} : { inputSeq }),
        ...(runId ? { runId } : {}),
        ...(typeof at === 'string' ? { startedAt: at } : {})
      },
      payload: { text, inputSeq, answeringInputSeq: inputSeq, runId, phase, timelineAt: at }
    });
  }
  message(item, true, member.task);
  const encoded = record(decodeCallValue(facts.detail))?.result;
  let result: string | undefined;
  if (typeof encoded === 'string') {
    try {
      const value: unknown = JSON.parse(encoded);
      if (value != null)
        result = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    } catch {
      result = encoded;
    }
  }
  const settled = member.state === 'settled' && result !== undefined;
  const calls = orderedItems(state).filter(
    (row) => runId && itemRun(row) === runId && row.itemId !== item.itemId
  );
  for (const row of calls) {
    const p = record(row.payload);
    const process = row.process && { ...row.process };
    if (process?.parentItemId === item.itemId) delete process.parentItemId;
    rows.push({
      ...row,
      parentItemId: row.parentItemId === item.itemId ? null : row.parentItemId,
      ...(process ? { process } : {})
    });
    // Only the settled delegation publishes its final answer. Keep other calls as progress,
    // even if a member repeated the same words during its investigation.
    if (
      typeof p?.memberMessage === 'string' &&
      facts.memberResultItemId !== `message:${runId}:${p.callId}` &&
      !(
        settled &&
        !facts.memberResultItemId &&
        p.tool === 'agent.finish' &&
        p.memberMessage === result
      )
    )
      message(row, false, p.memberMessage, 'commentary');
  }
  if (settled && result !== undefined) message(item, false, result, 'final_answer');
  const live = [
    'pending',
    'dispatched',
    'running',
    'waiting_question',
    'awaiting_resolution'
  ].includes(member.state);
  return {
    ...state,
    conversationEvents: undefined,
    inputs: [],
    liveRun: live && runId ? { runId } : null,
    session: state.session && { ...state.session, mainRunId: runId ?? null },
    previews: Object.fromEntries(
      Object.entries(state.previews).filter(
        ([, preview]) => !!runId && preview.runId === runId && live
      )
    ),
    items: Object.fromEntries(rows.map((row) => [row.itemId, row])),
    itemOrder: rows.map((row) => row.itemId)
  };
}
