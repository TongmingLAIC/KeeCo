/** Presentation groups retain the store's order and use settlement facts, never a timer, to finish. */
import { externalAgentProfile } from '../../shared/assets/logos/coding-agents';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { record } from './callPresentation';
import {
  previewText,
  openQuestions,
  visibleConversationPreviews,
  type SessionViewState
} from './sessionReducer';
import type { SessionItemView } from './types';
import { isOlderArtifactVersion } from '../../shared/domain/artifactPayload';
import {
  ConversationAssembler,
  type ConversationSnapshot,
  type ConversationNode
} from '@keeco/session/conversation';
import { orderedItems } from './sessionReducer';
export type ReplyFailureKind = 'model' | 'blocked' | 'incomplete';
export type TimelineEntry =
  | { kind: 'item'; item: SessionItemView; retainedStep?: true; memberArrival?: string }
  | { kind: 'preview'; itemId: string; runId?: string | undefined };
export interface ProcessEntry {
  kind: 'process';
  key: string;
  entries: TimelineEntry[];
  settled: boolean;
  running: boolean;
  attention: boolean;
  outcome?: string | undefined;
  observation?: 'partial' | 'unavailable' | undefined;
  duration?: string | undefined;
  /** For background continuations, historical failures do not reopen the process. */
  currentRunId?: string | undefined;
  runStates?: ReadonlyMap<string, boolean>;
}
/** What a running turn is doing at this moment, latest step first. */
export type LiveActivity =
  | { kind: 'connection' }
  | { kind: 'approval'; item: SessionItemView }
  | { kind: 'decision'; item: SessionItemView }
  | { kind: 'question'; item: SessionItemView }
  /** A tool call whose arguments (often a whole file) are still being written. */
  | { kind: 'draft'; itemId: string }
  | { kind: 'call'; item: SessionItemView }
  | { kind: 'reply'; itemId: string }
  | { kind: 'continuing' }
  | { kind: 'starting' }
  | { kind: 'thinking' };
/**
 * Everything the agent did in answer to one input: one author, one process,
 * one answer. Files and interactive surfaces follow the answer; settlement
 * failures stay visible after them.
 */
export interface TurnEntry {
  kind: 'turn';
  key: string;
  /** Trusted background service work, kept in the shared process disclosure. */
  background?: boolean;
  /** A visible human input adopted by an already-running background run. */
  foregroundContinuation?: boolean;
  /** Recorded tool work or the steps of a background operation. */
  process?: ProcessEntry;
  /** Intermediate prose, plans and notes of a turn without tools. */
  inline: TimelineEntry[];
  answer?: TimelineEntry;
  /** Interactive surfaces and delivery manifests. */
  surfaces: TimelineEntry[];
  /** Latest version of each file produced in the turn, then file notices. */
  files: TimelineEntry[];
  notices: TimelineEntry[];
  /** Public work already performed, in recorded order, before the final failure card. */
  incomplete?: { kind: ReplyFailureKind; steps: TimelineEntry[] };
  running: boolean;
  /** The active checklist is also retained in its chronological step position. */
  plan?: TimelineEntry;
  /** Present while running. */
  live?: LiveActivity;
  /** When the user asked, else the earliest recorded time of the turn, in epoch ms. */
  startedAt?: number;
  /** The input this turn answers, when its runs recorded one. */
  inputSeq?: number;
  /** Last admitted input in this reply, including answered-question continuations. */
  throughInputSeq?: number;
  runIds?: string[];
}
export type PresentationEntry = TimelineEntry | TurnEntry;

function hasVisibleTurnContent(turn: TurnEntry): boolean {
  return !!(
    turn.running ||
    turn.incomplete ||
    turn.answer ||
    turn.inline.length ||
    turn.surfaces.length ||
    turn.files.length ||
    turn.notices.length ||
    turn.plan ||
    turn.process?.entries.length ||
    turn.process?.observation ||
    ['failed', 'cancelled', 'canceled'].includes(turn.process?.outcome ?? '')
  );
}

function externalActivityProfile(payload: unknown): { name: string; avatarUrl?: string } {
  return externalAgentProfile(record(record(payload)?.externalActivity)?.provider);
}

const runAgentProfileCache = new WeakMap<
  readonly SessionItemView[],
  Map<string, { name: string; avatarUrl?: string } | null>
>();

function runAgentProfileMap(items: readonly SessionItemView[]) {
  let map = runAgentProfileCache.get(items);
  if (map) return map;
  map = new Map<string, { name: string; avatarUrl?: string } | null>();
  for (const item of items) {
    const payload = record(item.payload);
    const runId = payload?.runId;
    if (typeof runId !== 'string' || map.has(runId)) continue;
    if (record(payload?.externalActivity)) {
      map.set(runId, externalActivityProfile(payload));
      continue;
    }
    const profile = record(payload?.agentProfile);
    if (
      typeof profile?.agentId === 'string' &&
      typeof profile.name === 'string' &&
      profile.name.trim()
    ) {
      map.set(runId, { name: profile.name });
    }
  }
  runAgentProfileCache.set(items, map);
  return map;
}

/** Attribution comes from this run's server-verified binding, never @ text or
 * the agent currently selected for a future message. */
export function turnAgentProfile(
  turn: TurnEntry,
  items: readonly SessionItemView[]
): { name: string; avatarUrl?: string } | undefined {
  const answer = turn.answer?.kind === 'item' ? turn.answer.item : undefined;
  const answerPayload = record(answer?.payload);
  const runId = answer?.process?.runId ?? turn.runIds?.at(-1);
  if (record(answerPayload?.externalActivity) && (!runId || answerPayload?.runId === runId))
    return externalActivityProfile(answerPayload);
  if (!runId) return undefined;
  return runAgentProfileMap(items).get(runId) ?? undefined;
}

/** Live detail uses runId; earlier projections carried id or only mainRunId. */
export function liveRootRunId(state: SessionViewState): string | undefined {
  if (!state.liveRun) return undefined;
  const live = record(state.liveRun);
  const id = live?.runId ?? live?.id;
  return typeof id === 'string' ? id : (state.session?.mainRunId ?? undefined);
}

export function durationLabel(start: number, end: number): string | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 1) return '不到 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分钟${seconds % 60 ? ` ${seconds % 60} 秒` : ''}`;
}

const TERMINAL = ['succeeded', 'failed', 'canceled', 'cancelled'];
export function timeOf(item: SessionItemView): number | undefined {
  const at = Date.parse(String(record(item.payload)?.timelineAt));
  return Number.isFinite(at) ? at : undefined;
}

function newestFile(entries: TimelineEntry[], candidate: TimelineEntry): TimelineEntry[] {
  if (candidate.kind !== 'item') return entries;
  const payload = record(candidate.item.payload);
  const same = entries.findIndex(
    (entry) =>
      entry.kind === 'item' &&
      entry.item.kind === 'artifact_version' &&
      record(entry.item.payload)?.resourceId === payload?.resourceId
  );
  if (same < 0 || typeof payload?.resourceId !== 'string') return [...entries, candidate];
  const current = entries[same]!;
  if (
    current.kind === 'item' &&
    isOlderArtifactVersion(payload.versionRef, record(current.item.payload)?.versionRef)
  )
    return entries;
  return entries.map((entry, index) => (index === same ? candidate : entry));
}

/** A stopped turn may have produced public text or completed part of a
 * checklist even if the enclosing item never reached a successful status. */
function hasRetainedWork(node: ConversationNode, plan: ConversationNode | undefined): boolean {
  const { item, process } = node;
  if (
    !item ||
    process.visibility === 'trajectory' ||
    process.role === 'control' ||
    process.kind === 'model'
  )
    return false;
  const payload = record(item.payload);
  if (payload?.lastEventType === 'process.updated') return process.status === 'succeeded';
  if (item.kind === 'agent_message')
    return !!(
      payload?.text ||
      payload?.summary ||
      payload?.pluginDelivery ||
      payload?.applicationDelivery
    );
  if (item.kind === 'plan') {
    if (payload?.goalId) return payload.status === 'complete';
    return (
      node === plan &&
      Array.isArray(payload?.steps) &&
      payload.steps.some((step) => record(step)?.status === 'completed')
    );
  }
  return process.status === 'succeeded';
}

export function assembleSessionConversation(
  state: SessionViewState,
  assembler = new ConversationAssembler(),
  ordered?: readonly SessionItemView[]
): ConversationSnapshot {
  return assembler.replace(
    ordered ?? orderedItems(state),
    visibleConversationPreviews(state).flatMap(([itemId, preview]) => {
      return [
        {
          itemId,
          runId: preview.runId,
          anchorItemId: preview.anchorItemId,
          title: preview.tool ? '正在准备操作' : '正在生成回复',
          summary: previewText(state, itemId)
        }
      ];
    }),
    state.conversationEvents
  );
}

/** Chat is one projection of the same nodes used by Trajectory. Domain
 * interpretation lives on the host. This layer only groups explicit lineage
 * and chooses placement; it never compares reply text or recognizes tool names. */
export function presentationEntries(
  state: SessionViewState,
  snapshot = assembleSessionConversation(state),
  failureKinds?: ReadonlyMap<string, ReplyFailureKind>,
  connectionRequests: readonly ConnectionInteractionView[] = [],
  ordered?: readonly SessionItemView[]
): PresentationEntry[] {
  const liveRunId = liveRootRunId(state);
  const inputOfRun = new Map<string, number>();
  const continuation = new Map<number, string>();
  const operationOfInput = new Map<number, { key: string; background: boolean }>();
  for (const input of state.inputs) {
    const runId = record(input.claim)?.claimedByRun;
    if (typeof runId === 'string') inputOfRun.set(runId, input.inputSeq);
    if (input.questionContinuation?.responseMode === 'continue')
      continuation.set(input.inputSeq, input.questionContinuation.runId);
  }
  for (const node of snapshot.nodes) {
    const p = node.process;
    // Older question records carry the visibility floor, not the input being answered.
    if (p.runId && p.inputSeq && p.kind !== 'question') inputOfRun.set(p.runId, p.inputSeq);
    if (p.inputSeq && p.continuationRunId) continuation.set(p.inputSeq, p.continuationRunId);
    if (p.groupId && p.inputSeq)
      operationOfInput.set(p.inputSeq, { key: p.groupId, background: !!p.background });
  }
  const groupOf = (node: ConversationNode): string | undefined => {
    const parents = new Set<string>([node.key]);
    while (node.process.parentItemId) {
      const parent = snapshot.byId.get(node.process.parentItemId);
      if (!parent || parents.has(parent.key)) break;
      parents.add(parent.key);
      node = parent;
    }
    const p = node.process;
    if (p.groupId) return `operation:${p.groupId}`;
    const runInput = p.runId ? inputOfRun.get(p.runId) : undefined;
    const answeringInput = record(node.item?.payload)?.answeringInputSeq;
    let seq =
      p.kind === 'question' && p.runId
        ? typeof answeringInput === 'number'
          ? answeringInput
          : runInput
        : (p.inputSeq ?? runInput);
    const seen = new Set<number>();
    while (seq !== undefined && !seen.has(seq)) {
      seen.add(seq);
      const operation = operationOfInput.get(seq);
      if (operation) return `operation:${operation.key}`;
      const priorRun = continuation.get(seq);
      if (!priorRun) return `input:${seq}`;
      const prior = inputOfRun.get(priorRun);
      if (prior === undefined) return `run:${priorRun}`;
      if (prior >= seq) return `input:${seq}`;
      seq = prior;
    }
    return p.runId ? `run:${p.runId}` : p.role === 'answer' ? `item:${node.key}` : undefined;
  };
  const entryOf = (node: ConversationNode): TimelineEntry =>
    node.item
      ? { kind: 'item', item: node.item }
      : {
          kind: 'preview',
          itemId: node.key,
          ...(node.process.runId ? { runId: node.process.runId } : {})
        };
  const result: PresentationEntry[] = [];
  const groups = new Map<
    string,
    {
      turn: TurnEntry;
      nodes: ConversationNode[];
      human: boolean;
      humanInputSeq?: number | undefined;
    }
  >();
  // Inputs separate visible exchanges even if a run continues after a steer.
  let exchange = '';
  let exchangeInputSeq: number | undefined;
  let askedAt: number | undefined;
  for (const node of snapshot.nodes) {
    if (node.process.role === 'input') {
      if (node.process.visibility !== 'trajectory') result.push(entryOf(node));
      exchange = node.key;
      const sequence = node.process.inputSeq ?? record(node.item?.payload)?.inputSeq;
      exchangeInputSeq = typeof sequence === 'number' ? sequence : undefined;
      askedAt = node.item ? timeOf(node.item) : undefined;
      continue;
    }
    const key = groupOf(node);
    if (!key) {
      if (node.process.visibility !== 'trajectory') result.push(entryOf(node));
      continue;
    }
    // Results with stable producer lineage join the producer's existing turn,
    // even when their projection arrives after a later input.
    const existing =
      node.process.role === 'result'
        ? [...groups.values()].findLast((group) => group.turn.key.startsWith(`${key}:`))
        : undefined;
    const groupKey = `${key}:${exchange}`;
    let group = existing ?? groups.get(groupKey);
    if (!group && node.item?.kind === 'resource_notice') {
      if (node.process.visibility !== 'trajectory') result.push(entryOf(node));
      continue;
    }
    if (!group) {
      const turn: TurnEntry = {
        kind: 'turn',
        key: `${key}:${node.key}`,
        inline: [],
        surfaces: [],
        files: [],
        notices: [],
        running: false,
        ...(askedAt !== undefined ? { startedAt: askedAt } : {})
      };
      group = { turn, nodes: [], human: !!exchange, humanInputSeq: exchangeInputSeq };
      groups.set(groupKey, group);
      result.push(turn);
    }
    group.nodes.push(node);
  }
  const pendingAnswers = new Map(
    (state.session?.dispatchPaused ? [] : state.inputs).flatMap((input) =>
      input.questionContinuation?.responseMode === 'continue' &&
      ['queued', 'accepted', 'attached', 'claimed', 'runtime_received', 'applied'].includes(
        input.status
      )
        ? [[input.questionContinuation.questionId, input] as const]
        : []
    )
  );
  const questions = new Set(openQuestions(state, ordered).map((item) => item.itemId));
  for (const { turn, nodes, human, humanInputSeq } of groups.values()) {
    const runIds = [
      ...new Set(nodes.flatMap((node) => (node.process.runId ? [node.process.runId] : [])))
    ];
    turn.runIds = runIds;
    const sequences = runIds.flatMap((id) => (inputOfRun.has(id) ? [inputOfRun.get(id)!] : []));
    if (sequences.length) {
      turn.inputSeq = Math.min(...sequences);
      turn.throughInputSeq = Math.max(...sequences);
    }
    // One Run may adopt a later human input. A plugin's background Run ID
    // must not fold the visible exchange answering that input after reload.
    turn.foregroundContinuation =
      human &&
      humanInputSeq !== undefined &&
      sequences.length > 0 &&
      sequences.every((seq) => seq < humanInputSeq);
    const background =
      !human &&
      (nodes.some((node) => node.process.background) ||
        sequences.some((seq) => operationOfInput.get(seq)?.background));
    if (background) turn.background = true;
    const runNodes = runIds.length ? runIds.flatMap((id) => snapshot.byRun.get(id) ?? []) : nodes;
    const controls = runNodes.filter((node) => node.process.kind === 'run');
    const latestControl = controls.at(-1);
    // A question continuation shares the visible turn, but its predecessor's
    // result is historical prose, not the current run's final answer.
    const currentRunId = runIds.at(-1);
    const finalIds = new Set(
      controls.flatMap((node) =>
        node.process.runId === currentRunId && node.process.resultItemId
          ? [node.process.resultItemId]
          : []
      )
    );
    const answer = background
      ? undefined
      : (nodes.findLast(
          (node) => node.process.visibility !== 'trajectory' && finalIds.has(node.key)
        ) ??
        nodes.findLast(
          (node) =>
            node.process.visibility !== 'trajectory' &&
            node.process.role === 'answer' &&
            (!currentRunId || node.process.runId === currentRunId)
        ));
    if (answer) turn.answer = entryOf(answer);
    const steps: TimelineEntry[] = [];
    const plans = nodes.filter(
      (node) => node.item?.kind === 'plan' && !record(node.item.payload)?.goalId
    );
    const plan = plans.at(-1);
    for (const node of nodes) {
      if (node === answer) continue;
      const entry = entryOf(node);
      const item = node.item;
      const p = node.process;
      if (p.kind === 'run') {
        if (background && p.runId !== runIds.at(-1) && ['failed', 'cancelled'].includes(p.status)) {
          steps.push(entry);
          continue;
        }
        if (
          ['failed', 'cancelled', 'unknown'].includes(p.status) &&
          (!background || node === latestControl)
        )
          turn.notices.push(entry);
        continue;
      }
      if (p.visibility === 'trajectory') continue;
      if (
        item?.kind === 'call' &&
        p.parentItemId &&
        snapshot.byId.get(p.parentItemId)?.item?.kind === 'call'
      )
        continue;
      if (plans.includes(node) && node !== plan) continue;
      if (item?.kind === 'artifact_version') {
        turn.files = newestFile(turn.files, entry);
        continue;
      }
      if (item?.kind === 'resource_notice') {
        turn.files.push(entry);
        continue;
      }
      if (p.role === 'result') {
        turn.surfaces.push(entry);
        continue;
      }
      steps.push(entry);
    }
    turn.files.sort(
      (a, b) =>
        Number(a.kind === 'item' && a.item.kind === 'resource_notice') -
        Number(b.kind === 'item' && b.item.kind === 'resource_notice')
    );
    const pendingQuestion = nodes.findLast(
      (node) =>
        node.item && questions.has(node.key) && record(node.item.payload)?.blocking === 'run'
    );
    const waiting = nodes.findLast(
      (node) => node.process.status === 'waiting' && node.process.kind !== 'question'
    );
    const operationSettled =
      runIds.length === 0 && nodes.every((node) => TERMINAL.includes(node.process.status));
    const operationOutcome = operationSettled
      ? nodes.some((node) => node.process.status === 'failed')
        ? 'failed'
        : nodes.some((node) => node.process.status === 'cancelled')
          ? 'cancelled'
          : 'succeeded'
      : undefined;
    const settled =
      runIds.length > 0
        ? runIds.every((id) =>
            (snapshot.byRun.get(id) ?? []).some(
              (node) => node.process.kind === 'run' && TERMINAL.includes(node.process.status)
            )
          )
        : operationSettled;
    // An answered blocking question can settle its first run before the next
    // run publishes a step. Keep that same reply active across the hand-off.
    const resuming = nodes
      .flatMap((node) => {
        if (node.item?.kind !== 'question') return [];
        const pending = pendingAnswers.get(String(record(node.item.payload)?.questionId));
        return pending &&
          pending.questionContinuation?.runId === node.process.runId &&
          !runIds.includes(String(record(pending.claim)?.claimedByRun))
          ? [pending]
          : [];
      })
      .at(-1);
    const liveNodes = nodes.filter(
      (node) =>
        node.process.observation !== 'unavailable' &&
        (node.process.status === 'running' || node.transient)
    );
    turn.running =
      !!pendingQuestion ||
      !!resuming ||
      (!settled &&
        (!!waiting || liveNodes.length > 0 || (!!liveRunId && runIds.includes(liveRunId))));
    const failureNotice =
      !turn.running &&
      failureKinds?.size &&
      [...turn.notices, ...(turn.answer ? [turn.answer] : [])].findLast(
        (entry) =>
          entry.kind === 'item' &&
          failureKinds.has(entry.item.itemId) &&
          record(entry.item.payload)?.runId === currentRunId
      );
    if (failureNotice && failureNotice.kind === 'item') {
      // Files and result surfaces already have their own seats. Read call nodes
      // individually so a failed parent cannot hide its successful children.
      turn.incomplete = {
        kind: failureKinds.get(failureNotice.item.itemId)!,
        steps: nodes.flatMap((node): TimelineEntry[] => {
          if (!node.item || failureKinds.has(node.key)) return [];
          if (
            node !== answer &&
            (node.process.role === 'result' ||
              ['resource_notice', 'artifact_version'].includes(node.item.kind))
          )
            return [];
          return hasRetainedWork(node, plan)
            ? [{ kind: 'item', item: node.item, retainedStep: true }]
            : [];
        })
      };
      turn.notices = turn.notices.filter(
        (entry) => entry.kind !== 'item' || !failureKinds.has(entry.item.itemId)
      );
    }
    if (turn.running) {
      const live = liveNodes.at(-1);
      const waitingConnection = connectionRequests.some(
        (request) =>
          request.runId === currentRunId &&
          Date.parse(request.expiresAt) > Date.now() &&
          (request.status === 'pending' || (request.status === 'selected' && !request.ready))
      );
      turn.live = pendingQuestion?.item
        ? { kind: 'question', item: pendingQuestion.item }
        : waitingConnection
          ? { kind: 'connection' }
          : resuming
            ? { kind: 'continuing' }
            : waiting?.item
              ? {
                  kind: waiting.process.kind === 'decision' ? 'decision' : 'approval',
                  item: waiting.item
                }
              : live?.transient
                ? state.previews[live.key]?.tool
                  ? { kind: 'draft', itemId: live.key }
                  : live.process.summary
                    ? { kind: 'reply', itemId: live.key }
                    : { kind: 'thinking' }
                : live?.item?.kind === 'call' && live.process.kind !== 'model'
                  ? { kind: 'call', item: live.item }
                  : { kind: 'thinking' };
    }
    const activeRunId =
      state.session?.mainRunId && runIds.includes(state.session.mainRunId)
        ? state.session.mainRunId
        : runIds.findLast(
            (id) =>
              !(snapshot.byRun.get(id) ?? []).some(
                (node) => node.process.kind === 'run' && TERMINAL.includes(node.process.status)
              )
          );
    if (turn.running && plan && (!activeRunId || plan.process.runId === activeRunId)) {
      const activePlan = steps.find(
        (entry) => entry.kind === 'item' && entry.item.itemId === plan.key
      );
      if (activePlan) turn.plan = activePlan;
    }
    const starts = runNodes
      .flatMap((node) => (node.process.startedAt ? [Date.parse(node.process.startedAt)] : []))
      .filter(Number.isFinite);
    const endedAt =
      latestControl?.process.endedAt ??
      (operationSettled
        ? nodes
            .map((node) => node.process.endedAt)
            .filter((at): at is string => !!at)
            .sort()
            .at(-1)
        : undefined);
    const end = endedAt ? Date.parse(endedAt) : NaN;
    if (turn.startedAt === undefined && starts.length) turn.startedAt = Math.min(...starts);
    if (turn.running && activeRunId && runIds.length > 1) {
      const active = runNodes
        .filter((node) => node.process.runId === activeRunId)
        .flatMap((node) => (node.process.startedAt ? [Date.parse(node.process.startedAt)] : []));
      const input = state.inputs.find((input) => input.inputSeq === inputOfRun.get(activeRunId));
      if (input) active.push(Date.parse(input.createdAt));
      if (active.length) turn.startedAt = Math.min(...active.filter(Number.isFinite));
    }
    if (resuming && Number.isFinite(Date.parse(resuming.createdAt)))
      turn.startedAt = Date.parse(resuming.createdAt);
    const elapsed = runIds.reduce((total, id) => {
      const records = snapshot.byRun.get(id) ?? [];
      const from = records.flatMap((node) =>
        node.process.startedAt && node.process.kind !== 'run'
          ? [Date.parse(node.process.startedAt)]
          : []
      );
      const finish = records.findLast((node) => node.process.kind === 'run')?.process.endedAt;
      return (
        total + (from.length && finish ? Math.max(0, Date.parse(finish) - Math.min(...from)) : 0)
      );
    }, 0);
    if (steps.length || turn.running || latestControl)
      turn.process = {
        kind: 'process',
        key: turn.key,
        runStates: new Map(
          runIds.map((id) => [
            id,
            controls.some(
              (node) =>
                node.process.runId === id &&
                (TERMINAL.includes(node.process.status) || !!node.process.endedAt)
            )
          ])
        ),
        entries: steps,
        settled,
        running: turn.running,
        attention:
          !!pendingQuestion ||
          !!waiting ||
          steps.some((entry) => entry.kind === 'item' && entry.item.process?.status === 'failed'),
        outcome: latestControl?.process.status ?? operationOutcome,
        duration:
          settled && starts.length
            ? runIds.length > 1
              ? durationLabel(0, elapsed)
              : durationLabel(Math.min(...starts), end)
            : undefined,
        ...(latestControl?.process.observation && latestControl.process.observation !== 'current'
          ? { observation: latestControl.process.observation }
          : nodes.some((node) => node.process.observation === 'unavailable')
            ? { observation: 'unavailable' as const }
            : {}),
        ...(background ? { currentRunId: runIds.at(-1) } : {})
      };
  }
  return result.filter((entry) => entry.kind !== 'turn' || hasVisibleTurnContent(entry));
}
