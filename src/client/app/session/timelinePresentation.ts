/** Presentation groups retain the store's order and use settlement facts, never a timer, to finish. */
import type { LocalDocumentSave, TimelineFile } from './sessionTimelineFiles';
import { externalAgentProfile } from '../../shared/assets/logos/coding-agents';
import type { ConnectionInteractionView, SessionModelRetry } from '@keeco/contracts';
import { record } from './callPresentation';
import { savedProjectFile, type SavedProjectFile } from './callFilePresentation';
import {
  previewText,
  openQuestions,
  visibleConversationPreviews,
  type SessionViewState
} from './sessionReducer';
import type { SessionInputView, SessionItemView } from './types';
import { isOlderArtifactVersion } from '../../shared/domain/artifactPayload';
import {
  ConversationAssembler,
  type ConversationPreview,
  type ConversationSnapshot,
  type ConversationNode
} from '@keeco/interaction-view/conversation';
import { orderedItems } from './sessionReducer';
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
  | { kind: 'model-retry'; progress: SessionModelRetry }
  | { kind: 'model'; thinking: boolean }
  | { kind: 'approval'; item: SessionItemView }
  | { kind: 'question'; item: SessionItemView }
  | { kind: 'tool'; itemId: string }
  | { kind: 'starting' }
  | { kind: 'running' };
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
  linkedFiles?: readonly TimelineFile[];
  projectFiles?: readonly SavedProjectFile[];
  localDocuments?: readonly LocalDocumentSave[];
  notices: TimelineEntry[];
  /** Public work already performed, in recorded order, with its settlement. */
  incomplete?: { notice: SessionItemView; steps: TimelineEntry[] };
  running: boolean;
  /** The active checklist is also retained in its chronological step position. */
  plan?: TimelineEntry;
  /** Present while running. */
  live?: LiveActivity;
  /** When the user asked, else the earliest recorded time of the turn, in epoch ms. */
  startedAt?: number;
  /** The clock of a run that spans more than one visible exchange. */
  runStartedAt?: number;
  /** The input this turn answers, when its runs recorded one. */
  inputSeq?: number;
  /** Last admitted input in this reply, including answered-question continuations. */
  throughInputSeq?: number;
  runIds?: string[];
  /** Runs whose total usage is displayed here. */
  usageRunIds?: string[];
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

function recordRunStart(starts: Map<string, number>, runId: string, at: number) {
  if (Number.isFinite(at)) starts.set(runId, Math.min(starts.get(runId) ?? at, at));
}

function runInputClaimStart(input: SessionInputView, runId: string): number | undefined {
  const claim = record(input.claim);
  if (
    (input.kind !== 'advance' && input.kind !== 'queue') ||
    claim?.claimedByRun !== runId ||
    claim.requestRef !== `session-input:${input.id}`
  )
    return undefined;
  const claimedAt = claim.claimedAt;
  const start = typeof claimedAt === 'string' ? Date.parse(claimedAt) : NaN;
  return Number.isFinite(start) ? start : undefined;
}

export function runInputStartTimes(
  inputs: SessionViewState['inputs'],
  observedStarts?: ReadonlyMap<string, number>
): Map<string, number> {
  const starts = new Map(observedStarts);
  for (const input of inputs) {
    const runId = record(input.claim)?.claimedByRun;
    if (
      (input.kind !== 'advance' && input.kind !== 'queue') ||
      input.status === 'attached' ||
      typeof runId !== 'string' ||
      !runId
    )
      continue;
    const claimStart = runInputClaimStart(input, runId);
    if (claimStart !== undefined) starts.set(runId, claimStart);
    else recordRunStart(starts, runId, Date.parse(input.createdAt));
  }
  return starts;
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

export function liveModelActivity(
  state: SessionViewState,
  runId: string | undefined,
  live?: ConversationNode
): LiveActivity {
  if (state.connection === 'live' && runId && !live?.transient) {
    const model = live?.process.kind === 'model' ? live.key : undefined;
    const thinking = Object.values(state.previews).some((preview) => {
      if (!preview.modelThinking?.active || preview.runId !== runId || !preview.anchorItemId)
        return false;
      const anchor = state.items[preview.anchorItemId];
      return model ? model === preview.anchorItemId : !anchor;
    });
    if (model || thinking) return { kind: 'model', thinking };
  }
  return { kind: 'running' };
}

export function liveModelRetries(state: SessionViewState, snapshot?: ConversationSnapshot) {
  const retries = new Map<string, { attemptId: string; progress: SessionModelRetry }>();
  if (state.connection !== 'live') return retries;
  for (const preview of Object.values(state.previews)) {
    if (!preview.modelRetry?.progress || !preview.runId) continue;
    const anchor = preview.anchorItemId
      ? (snapshot?.byId.get(preview.anchorItemId) ?? state.items[preview.anchorItemId])
      : undefined;
    const status = anchor?.process?.status;
    if (status && status !== 'failed' && (status === 'unknown' || TERMINAL.includes(status)))
      continue;
    retries.set(preview.runId, {
      attemptId: preview.attemptId,
      progress: preview.modelRetry.progress
    });
  }
  return retries;
}

export function timeOf(item: SessionItemView): number | undefined {
  const at = Date.parse(String(record(item.payload)?.timelineAt));
  return Number.isFinite(at) ? at : undefined;
}

// Recovery can append a batch of call receipts after the summaries they preceded.
// Only interleave adjacent work in one run. Questions, steers and live previews keep their seats.
function orderRecoveredWork(nodes: ConversationNode[]) {
  let start = 0;
  let latestSummary = -Infinity;
  let late = false;
  for (let i = 0; i <= nodes.length; i++) {
    const p = nodes[i]?.process;
    const at = p?.startedAt ? Date.parse(p.startedAt) : NaN;
    const work =
      p?.runId &&
      p.role === 'progress' &&
      (p.kind === 'assistant' || p.kind === 'tool' || p.kind === 'model') &&
      Number.isFinite(at);
    if (
      !work ||
      p.runId !== nodes[start]?.process.runId ||
      p.inputSeq !== nodes[start]?.process.inputSeq
    ) {
      if (late) {
        const ordered = nodes
          .slice(start, i)
          .sort((a, b) => Date.parse(a.process.startedAt!) - Date.parse(b.process.startedAt!));
        for (const [offset, node] of ordered.entries()) nodes[start + offset] = node;
      }
      start = work ? i : i + 1;
      latestSummary = -Infinity;
      late = false;
    }
    if (!work) continue;
    if (p.kind === 'assistant') latestSummary = Math.max(latestSummary, at);
    if (p.kind === 'tool' && at < latestSummary) late = true;
  }
}

export function newestFile(entries: TimelineEntry[], candidate: TimelineEntry): TimelineEntry[] {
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
function hasRetainedWork(
  node: ConversationNode,
  plan: ConversationNode | undefined,
  keepProcessHistory: boolean
): boolean {
  const { item, process } = node;
  if (
    !item ||
    process.visibility === 'trajectory' ||
    process.role === 'control' ||
    process.kind === 'model'
  )
    return false;
  const payload = record(item.payload);
  if (item.kind === 'call' && payload?.status === 'external-unknown') return true;
  if (keepProcessHistory && process.kind === 'tool' && process.status === 'failed') return true;
  if (payload?.lastEventType === 'process.updated') return process.status === 'succeeded';
  if (item.kind === 'agent_message')
    return !!(
      payload?.text ||
      payload?.summary ||
      ((keepProcessHistory || payload?.interrupted === true) && payload?.reasoningSummary) ||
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

export function conversationPreviewLayout(state: SessionViewState) {
  return visibleConversationPreviews(state).map(([itemId, preview]) => ({
    itemId,
    runId: preview.runId,
    anchorItemId: preview.anchorItemId,
    title: preview.tool ? '正在准备操作' : '正在生成回复'
  }));
}

export function assembleSessionConversation(
  state: SessionViewState,
  assembler = new ConversationAssembler(),
  ordered?: readonly SessionItemView[],
  previews: readonly ConversationPreview[] = conversationPreviewLayout(state).map((preview) => ({
    ...preview,
    summary: previewText(state, preview.itemId)
  }))
): ConversationSnapshot {
  return assembler.replace(ordered ?? orderedItems(state), previews, state.conversationEvents);
}

/** Chat is one projection of the same nodes used by Trajectory. Domain
 * interpretation lives on the host. This layer only groups explicit lineage
 * and chooses placement; it never compares reply text or recognizes tool names. */
export function presentationEntries(
  state: SessionViewState,
  snapshot = assembleSessionConversation(state),
  retainedFailures?: ReadonlySet<string>,
  connectionRequests: readonly ConnectionInteractionView[] = [],
  ordered?: readonly SessionItemView[],
  taskReports?: ReadonlyMap<string, 'delivered' | 'missing'>,
  keepProcessHistory = false
): PresentationEntry[] {
  const liveRunId = liveRootRunId(state);
  const inputOfRun = new Map<string, number>();
  const answeringInputOf = (node: ConversationNode) => {
    const seq = record(node.item?.payload)?.answeringInputSeq;
    return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
  };
  const continuation = new Map<number, string>();
  const operationOfInput = new Map<number, { key: string; background: boolean }>();
  const receiptsShownByAnswer = new Set<string>();
  for (const input of state.inputs) {
    const runId = record(input.claim)?.claimedByRun;
    if (typeof runId === 'string') inputOfRun.set(runId, input.inputSeq);
    if (input.questionContinuation?.responseMode === 'continue')
      continuation.set(input.inputSeq, input.questionContinuation.runId);
  }
  for (const node of snapshot.nodes) {
    const p = node.process;
    const prefix = record(node.item?.payload)?.continuedFromItemId;
    if (
      typeof prefix === 'string' &&
      p.runId &&
      p.visibility !== 'trajectory' &&
      node.item?.kind === 'agent_message' &&
      node.key !== prefix
    ) {
      const prior = snapshot.byId.get(prefix);
      if (prior?.process.runId === p.runId && prior.item?.kind === 'agent_message')
        receiptsShownByAnswer.add(prefix);
    }
    // Historical answers retain their original feedback and permalink; the same
    // dispatch also has a receipt that remains available in the trajectory.
    if (
      p.role === 'answer' &&
      p.visibility !== 'trajectory' &&
      p.runId &&
      p.resultItemId &&
      record(node.item?.payload)?.lastEventType === 'run.settled'
    ) {
      const receipt = snapshot.byId.get(p.resultItemId);
      if (
        receipt?.process.runId === p.runId &&
        record(receipt.item?.payload)?.lastEventType === 'agent.message.committed'
      )
        receiptsShownByAnswer.add(receipt.key);
    }
    // Older question records carry the visibility floor, not the input being answered.
    if (p.runId && p.kind === 'plugin') {
      // A lifecycle snapshot can predate adoption and carry the source visibility floor.
      const seq = answeringInputOf(node) ?? p.inputSeq;
      if (seq && !inputOfRun.has(p.runId)) inputOfRun.set(p.runId, seq);
    } else if (p.runId && p.inputSeq && p.kind !== 'question') {
      inputOfRun.set(p.runId, p.inputSeq);
    }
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
    const answeringInput = answeringInputOf(node);
    let seq =
      p.kind === 'plugin'
        ? (answeringInput ?? runInput ?? p.inputSeq)
        : p.kind === 'question' && p.runId
          ? (answeringInput ?? runInput)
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
  type Group = {
    turn: TurnEntry;
    nodes: ConversationNode[];
    exchange: number;
    humanInputSeq?: number | undefined;
  };
  const groups: Group[] = [];
  const latestGroup = new Map<string, Group>();
  // Inputs separate visible exchanges even if a run continues after a steer.
  let exchange = 0;
  let exchangeInputSeq: number | undefined;
  let askedAt: number | undefined;
  for (const node of snapshot.nodes) {
    if (receiptsShownByAnswer.has(node.key)) continue;
    if (node.process.role === 'input') {
      if (node.process.visibility !== 'trajectory') result.push(entryOf(node));
      exchange++;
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
    let group = latestGroup.get(key);
    if (node.process.role !== 'result' && group?.exchange !== exchange) group = undefined;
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
      group = { turn, nodes: [], exchange, humanInputSeq: exchangeInputSeq };
      groups.push(group);
      latestGroup.set(key, group);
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
  const retriesByRun = liveModelRetries(state, snapshot);
  const latestTurnOfRun = new Map<string, TurnEntry>();
  const observedStarts = new Map<string, number>();
  for (const { turn, nodes } of groups) {
    turn.runIds = [
      ...new Set(nodes.flatMap((node) => (node.process.runId ? [node.process.runId] : [])))
    ];
    for (const runId of turn.runIds) latestTurnOfRun.set(runId, turn);
    // A question continuation can include two runs in one exchange. Only the
    // first run can inherit the time of the exchange's original message.
    const firstRunId = turn.runIds[0];
    if (firstRunId && turn.startedAt !== undefined)
      recordRunStart(observedStarts, firstRunId, turn.startedAt);
    for (const { process } of nodes)
      if (process.runId && process.kind !== 'run' && process.startedAt)
        recordRunStart(observedStarts, process.runId, Date.parse(process.startedAt));
  }
  const startOfRun = runInputStartTimes(state.inputs, observedStarts);
  for (const { turn, nodes, exchange, humanInputSeq } of groups) {
    const human = exchange > 0;
    const runIds = turn.runIds ?? [];
    // A steer can cut a visible exchange while the same run is still executing.
    const ownsRun = (runId: string) => latestTurnOfRun.get(runId) === turn;
    const ownsActivity = (node: ConversationNode) =>
      !node.process.runId || ownsRun(node.process.runId);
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
    const settledRuns = new Set(
      controls.flatMap(({ process }) =>
        process.runId && TERMINAL.includes(process.status) ? [process.runId] : []
      )
    );
    const isActive = (node: ConversationNode) =>
      ownsActivity(node) && !settledRuns.has(node.process.runId ?? '');
    // An answered blocking question can settle its first run before the next
    // run publishes a step. Keep that same reply active across the hand-off.
    const resuming = nodes
      .flatMap((node) => {
        if (node.item?.kind !== 'question' || !ownsActivity(node)) return [];
        const pending = pendingAnswers.get(String(record(node.item.payload)?.questionId));
        return pending &&
          pending.questionContinuation?.runId === node.process.runId &&
          !runIds.includes(String(record(pending.claim)?.claimedByRun))
          ? [pending]
          : [];
      })
      .at(-1);
    // A question continuation shares the visible turn, but its predecessor's
    // result is historical prose, not the current run's final answer.
    const currentRunId = runIds.at(-1);
    const precedingFailures = new Set<string>();
    const continuedRuns = new Set(sequences.map((seq) => continuation.get(seq)));
    if (resuming?.questionContinuation) continuedRuns.add(resuming.questionContinuation.runId);
    const retry =
      currentRunId && ownsRun(currentRunId) && !settledRuns.has(currentRunId)
        ? retriesByRun.get(currentRunId)?.progress
        : undefined;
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
            (!currentRunId || node.process.runId === currentRunId) &&
            (node.process.role === 'answer' ||
              // A legacy settlement carries the answer until its referenced receipt is loaded.
              (node.process.kind === 'run' &&
                node.process.status === 'succeeded' &&
                node.item?.kind === 'agent_message' &&
                !!record(node.item.payload)?.text &&
                !!node.process.resultItemId &&
                !snapshot.byId.has(node.process.resultItemId)))
        ));
    if (answer) turn.answer = entryOf(answer);
    if (keepProcessHistory) orderRecoveredWork(nodes);
    const steps: TimelineEntry[] = [];
    const plans = nodes.filter(
      (node) => node.item?.kind === 'plan' && !record(node.item.payload)?.goalId
    );
    const plan = plans.at(-1);
    const projectFiles = new Map<string, SavedProjectFile>();
    for (const node of nodes) {
      if (node === answer) continue;
      const entry = entryOf(node);
      const item = node.item;
      const p = node.process;
      if (p.kind === 'run') {
        if (taskReports?.get(node.key) === 'delivered') continue;
        if (['failed', 'cancelled', 'unknown'].includes(p.status)) {
          if (
            p.runId &&
            (continuedRuns.has(p.runId) ||
              (background && p.runId !== currentRunId && p.status !== 'unknown'))
          ) {
            steps.push(entry);
            precedingFailures.add(node.key);
          } else if (!background || node === latestControl) turn.notices.push(entry);
        }
        continue;
      }
      if (p.visibility === 'trajectory') continue;
      if (retry && p.kind === 'model' && p.runId === currentRunId) continue;
      if (item?.kind === 'call') {
        const file = savedProjectFile(item);
        if (file && file.version >= (projectFiles.get(file.path)?.version ?? 0))
          projectFiles.set(file.path, file);
      }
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
    if (projectFiles.size) turn.projectFiles = [...projectFiles.values()];
    turn.files.sort(
      (a, b) =>
        Number(a.kind === 'item' && a.item.kind === 'resource_notice') -
        Number(b.kind === 'item' && b.item.kind === 'resource_notice')
    );
    // A blocker can still belong to this run even when its action is shown
    // above the steer. Keep its status with the active exchange.
    const blockerNodes = runIds.length
      ? [...runNodes, ...nodes.filter((node) => !node.process.runId)]
      : nodes;
    const pendingQuestion = blockerNodes.findLast(
      (node) =>
        ownsActivity(node) &&
        node.item &&
        questions.has(node.key) &&
        record(node.item.payload)?.blocking === 'run'
    );
    // A stop ends the questions its runs asked. The fence is the session's stop
    // epoch, so a question the record still calls open cannot outlive the stop.
    const stoppedEpoch = state.session?.stopEpoch ?? 0;
    const endedByStop = (node: ConversationNode) => {
      const payload = record(node.item?.payload);
      const epoch = payload?.stopEpoch;
      return typeof epoch === 'number' && epoch < stoppedEpoch;
    };
    const waiting = blockerNodes.findLast(
      (node) =>
        isActive(node) &&
        node.process.status === 'waiting' &&
        node.process.kind !== 'question' &&
        !endedByStop(node)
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
      runIds.length > 0 ? runIds.every((id) => settledRuns.has(id)) : operationSettled;
    const liveNodes = nodes.filter(
      (node) =>
        isActive(node) &&
        node.process.observation !== 'unavailable' &&
        (node.process.status === 'running' || node.transient)
    );
    turn.running =
      !!pendingQuestion ||
      !!resuming ||
      (!settled &&
        (!!retry ||
          !!waiting ||
          liveNodes.length > 0 ||
          (!!liveRunId && ownsRun(liveRunId) && !settledRuns.has(liveRunId))));
    const failureNotice =
      !turn.running &&
      retainedFailures?.size &&
      [...turn.notices, ...(turn.answer ? [turn.answer] : [])].findLast(
        (entry) =>
          entry.kind === 'item' &&
          retainedFailures.has(entry.item.itemId) &&
          record(entry.item.payload)?.runId === currentRunId
      );
    if (failureNotice && failureNotice.kind === 'item') {
      // Files and result surfaces already have their own seats. Read call nodes
      // individually so a failed parent cannot hide its successful children.
      turn.incomplete = {
        notice: failureNotice.item,
        steps: nodes.flatMap((node): TimelineEntry[] => {
          if (!node.item) return [];
          if (precedingFailures.has(node.key)) return [{ kind: 'item', item: node.item }];
          if (retainedFailures.has(node.key)) return [];
          if (
            node !== answer &&
            (node.process.role === 'result' ||
              ['resource_notice', 'artifact_version'].includes(node.item.kind))
          )
            return [];
          return hasRetainedWork(node, plan, keepProcessHistory)
            ? [{ kind: 'item', item: node.item, retainedStep: true }]
            : [];
        })
      };
      turn.notices = turn.notices.filter(
        (entry) => entry.kind !== 'item' || !retainedFailures.has(entry.item.itemId)
      );
    }
    if (turn.running) {
      const live = liveNodes.at(-1);
      const activeTool =
        live &&
        (live.transient
          ? state.previews[live.key]?.tool
          : live.item?.kind === 'call' && live.process.kind !== 'model');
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
            ? { kind: 'running' }
            : waiting?.item
              ? {
                  kind: 'approval',
                  item: waiting.item
                }
              : retry
                ? { kind: 'model-retry', progress: retry }
                : activeTool
                  ? { kind: 'tool', itemId: live.key }
                  : liveModelActivity(state, currentRunId, live);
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
      const claimStart = input && runInputClaimStart(input, activeRunId);
      if (claimStart !== undefined) turn.startedAt = claimStart;
      else {
        if (input) active.push(Date.parse(input.createdAt));
        if (active.length) turn.startedAt = Math.min(...active.filter(Number.isFinite));
      }
    }
    if (resuming && Number.isFinite(Date.parse(resuming.createdAt)))
      turn.startedAt = Date.parse(resuming.createdAt);
    if (turn.running && runIds.length === 1 && currentRunId && !resuming) {
      const start = startOfRun.get(currentRunId);
      if (start !== undefined) turn.runStartedAt = start;
    }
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
        outcome:
          latestControl && taskReports?.has(latestControl.key)
            ? 'blocked'
            : (latestControl?.process.status ?? operationOutcome),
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
  const visible = result.filter((entry) => entry.kind !== 'turn' || hasVisibleTurnContent(entry));
  const accountedRuns = new Set<string>();
  for (const entry of visible.toReversed()) {
    if (entry.kind !== 'turn') continue;
    entry.usageRunIds =
      entry.runIds?.filter((runId) => {
        if (accountedRuns.has(runId)) return false;
        accountedRuns.add(runId);
        return true;
      }) ?? [];
  }
  return visible;
}
