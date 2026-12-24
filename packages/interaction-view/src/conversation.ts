/** KeeCo host adapter over the pinned DSH Conversation assembler.
 * Domain projection and authorization remain host-owned; DSH owns incremental
 * Context/Node materialization and view publication. */
import {
  ConversationNodeAssembler,
  type EventEntry,
  type ViewNode
} from '@keeco/dsh-conversation-core';
import type { SessionItemView, SessionProcess, SessionConversationEvent } from '@keeco/contracts';

export interface ConversationDefinition {
  readonly kind: string;
  /** Presentation only. Cannot change identity, ownership, status or grouping. */
  readonly present: (process: Readonly<SessionProcess>) => {
    title: string;
    summary?: string | undefined;
  };
}

/** Exact-kind ownership, reversible registration; a missing owner uses the
 * durable checkpoint. A disposer may be attached to a Cordis ctx.effect. */
export class ConversationRegistry {
  private readonly definitions = new Map<string, ConversationDefinition>();
  private readonly revisions = new Map<string, number>();
  register(definition: ConversationDefinition): () => void {
    if (!definition.kind || this.definitions.has(definition.kind))
      throw new Error('conversation_definition_conflict');
    this.definitions.set(definition.kind, Object.freeze({ ...definition }));
    this.bump(definition.kind);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.definitions.delete(definition.kind);
      this.bump(definition.kind);
    };
  }
  private bump(kind: string) {
    this.revisions.set(kind, this.revision(kind) + 1);
  }
  revision(kind: string): number {
    return this.revisions.get(kind) ?? 0;
  }
  present(process: SessionProcess): { title: string; summary?: string | undefined } {
    return this.definitions.get(process.kind)?.present(Object.freeze({ ...process })) ?? process;
  }
}

export interface ConversationPreview {
  readonly itemId: string;
  readonly runId?: string | undefined;
  readonly anchorItemId?: string | undefined;
  readonly title: string;
  readonly summary?: string | undefined;
}
export interface ConversationNode {
  readonly key: string;
  readonly item?: SessionItemView;
  readonly process: SessionProcess;
  readonly transient: boolean;
  readonly eventId?: string;
  readonly eventSeq?: string;
  readonly projectionError?: boolean;
}
export interface ConversationSnapshot {
  readonly nodes: readonly ConversationNode[];
  readonly byId: ReadonlyMap<string, ConversationNode>;
  readonly byRun: ReadonlyMap<string, readonly ConversationNode[]>;
}

/** A window of already-authorized semantic snapshots, not a second event log.
 * Unchanged nodes retain identity. Updates rebuild only their own node;
 * registry changes invalidate only the corresponding kind. Full replacement
 * removes revoked/absent data. No state survives a session/policy boundary. */
export class ConversationAssembler {
  private readonly projection = new DshSessionProjection();
  private cache = new Map<
    string,
    { item: SessionItemView; revision: number; node: ConversationNode }
  >();
  constructor(readonly registry = new ConversationRegistry()) {}

  replace(
    items: readonly SessionItemView[],
    previews: readonly ConversationPreview[] = [],
    events?: readonly SessionConversationEvent[]
  ): ConversationSnapshot {
    const next = new Map<
      string,
      { item: SessionItemView; revision: number; node: ConversationNode }
    >();
    const nodes: ConversationNode[] = [];
    for (const item of items) {
      if (next.has(item.itemId)) throw new Error('conversation_duplicate_item');
      const process = item.process;
      // No client-side reconstruction of domain semantics. An absent contract
      // is visible as unavailable until the host supplies its new projection.
      const fact: SessionProcess = process ?? {
        version: 1,
        kind: 'unavailable',
        role: 'progress',
        status: 'unknown',
        title: '过程记录暂不可用'
      };
      const revision = this.registry.revision(fact.kind);
      const prior = this.cache.get(item.itemId);
      let node = prior?.item === item && prior.revision === revision ? prior.node : undefined;
      if (!node) {
        let presentation: { title: string; summary?: string | undefined } = fact;
        let projectionError = false;
        try {
          const view = this.registry.present(fact);
          if (
            !view ||
            typeof view.title !== 'string' ||
            !view.title.trim() ||
            (view.summary !== undefined && typeof view.summary !== 'string')
          )
            throw new Error('conversation_invalid_presentation');
          presentation = view;
        } catch {
          projectionError = true;
        }
        node = {
          key: item.itemId,
          item,
          process: {
            ...fact,
            title: presentation.title,
            ...(presentation.summary !== undefined ? { summary: presentation.summary } : {})
          },
          transient: false,
          ...(projectionError ? { projectionError: true } : {})
        };
      }
      next.set(item.itemId, { item, revision, node });
      nodes.push(node);
    }
    const admitted = new Map(nodes.map((node) => [node.key, node]));
    // Fixtures and imported snapshots can remain pure snapshots; the live path
    // always supplies persisted records. Never manufacture DSH event identities.
    const durable =
      events === undefined
        ? nodes
        : this.projection.replace(events).flatMap((event) => {
            const node = admitted.get(event.itemId);
            if (!node) return [];
            if (node.eventId === event.eventId) return [node];
            const located = { ...node, eventId: event.eventId, eventSeq: event.seq };
            next.get(event.itemId)!.node = located;
            return [located];
          });
    // A persisted item always replaces its preview under the same identity.
    const afterAnchor = new Map<string, ConversationNode[]>();
    const tail: ConversationNode[] = [];
    const previewKeys = new Set<string>();
    for (const preview of previews) {
      if (next.has(preview.itemId) || previewKeys.has(preview.itemId)) continue;
      previewKeys.add(preview.itemId);
      const node: ConversationNode = {
        key: preview.itemId,
        transient: true,
        process: {
          version: 1,
          kind: 'stream',
          role: 'progress',
          status: 'running',
          title: preview.title,
          ...(preview.runId ? { runId: preview.runId } : {}),
          ...(preview.summary ? { summary: preview.summary } : {})
        }
      };
      if (preview.anchorItemId && durable.some((node) => node.key === preview.anchorItemId)) {
        const group = afterAnchor.get(preview.anchorItemId) ?? [];
        group.push(node);
        afterAnchor.set(preview.anchorItemId, group);
      } else tail.push(node);
    }
    const ordered = durable
      .flatMap((node) => [node, ...(afterAnchor.get(node.key) ?? [])])
      .concat(tail);
    const byRun = new Map<string, ConversationNode[]>();
    for (const node of ordered)
      if (node.process.runId) {
        const group = byRun.get(node.process.runId) ?? [];
        group.push(node);
        byRun.set(node.process.runId, group);
      }
    this.cache = next;
    return { nodes: ordered, byId: new Map(ordered.map((node) => [node.key, node])), byRun };
  }
}

// Chat adapters consume the same pinned grouping engine; no second implementation.
export {
  DEFAULT_TRANSCRIPT_VIEW_MODE as dshDefaultTranscriptMode,
  presentationPolicyFor as dshPresentationPolicyFor,
  processTitle as dshProcessTitle,
  ProcessState as DshProcessState,
  ConversationGroupStore as DshGroupStore,
  type ProcessData as DshProcessData
} from '@keeco/dsh-conversation-core';

interface Match {
  readonly event: { readonly data: { readonly record: SessionConversationEvent } };
}
interface Context {
  readonly key: string;
  readonly id: string;
  readonly state?: SessionConversationEvent;
  readonly start?: { event: { seq: number } };
}

/** DSH consumes the real, authorized durable window. Only event vocabulary is
 * adapted; event ids, seqs, causal turn coordinates and checkpoints come from storage. */
class DshSessionProjection {
  private readonly engine: ConversationNodeAssembler;
  private previous: readonly SessionConversationEvent[] = [];
  constructor() {
    const definition = {
      kind: 'session-event',
      target: 'chat',
      match: (event: EventEntry['event']) => {
        const record = (event.data as { record: SessionConversationEvent }).record;
        // Like DSH question-reply, a submitted answer starts its own view
        // context. It must not appear retroactively at the question's ask seat.
        return record
          ? {
              id: record.type === 'question.answered' ? `${record.itemId}:reply` : record.itemId,
              role: 'start'
            }
          : null;
      },
      start: (_context: Context, match: Match) => match.event.data.record,
      update: (_context: Context, match: Match) => match.event.data.record,
      buildViewNode: (context: Context): ViewNode | null =>
        context.state
          ? {
              key: context.key,
              id: context.id,
              kind: 'session-event',
              target: 'chat',
              data: {
                record: context.state,
                position: context.start?.event.seq ?? Number(context.state.seq)
              }
            }
          : null
    };
    const view = {
      target: 'chat',
      create: () => {
        type Seat = { record: SessionConversationEvent; position: number };
        let nodes = new Map<string, Seat>();
        const snapshot = () => {
          const replies = new Set(
            [...nodes.values()]
              .filter((seat) => seat.record.type === 'question.answered')
              .map((seat) => seat.record.itemId)
          );
          return [...nodes.values()]
            .filter(
              (seat) => !replies.has(seat.record.itemId) || seat.record.type === 'question.answered'
            )
            .sort((a, b) => a.position - b.position)
            .map((seat) => seat.record);
        };
        return {
          empty: [] as readonly SessionConversationEvent[],
          replace: (input: { nodes: readonly ViewNode[] }) => {
            nodes = new Map(input.nodes.map((node) => [node.key, node.data as Seat]));
            return snapshot();
          },
          apply: (input: { upserts: readonly ViewNode[] }) => {
            for (const node of input.upserts) nodes.set(node.key, node.data as Seat);
            return snapshot();
          }
        };
      }
    };
    this.engine = new ConversationNodeAssembler(
      { entries: () => [definition], fallbackEntry: () => undefined },
      { entries: () => [view] }
    );
    this.engine.activateTarget('chat');
  }
  replace(events: readonly SessionConversationEvent[]): readonly SessionConversationEvent[] {
    const entry = (record: SessionConversationEvent): EventEntry => {
      const seq = Number(record.seq);
      if (!Number.isSafeInteger(seq)) throw new Error('conversation_event_sequence_out_of_range');
      return {
        type: 'event',
        event: {
          seq,
          type:
            record.type === 'input.accepted'
              ? 'turn/start'
              : record.type === 'run.settled' && !record.process.parentItemId
                ? 'turn/end'
                : record.type,
          data: { record, turn: record.process.inputSeq ?? null }
        }
      };
    };
    const known = new Set(this.previous.map((event) => event.eventId));
    const current = new Set(events.map((event) => event.eventId));
    if (!this.previous.length || this.previous.some((event) => !current.has(event.eventId))) {
      this.engine.replaceWindow(events.map(entry), false);
    } else {
      const tail = Number(this.previous.at(-1)!.seq);
      const fresh = events.filter((event) => !known.has(event.eventId));
      const earlier = fresh.filter((event) => Number(event.seq) < tail);
      if (earlier.length) this.engine.prepend(earlier.map(entry), false);
      for (const event of fresh) if (Number(event.seq) > tail) this.engine.append(entry(event));
    }
    this.engine.flush();
    this.previous = events;
    return this.engine.snapshot('chat') as readonly SessionConversationEvent[];
  }
}
