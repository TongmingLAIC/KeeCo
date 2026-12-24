import { createHash } from 'node:crypto';
import {
  ownerItemCreateSchema,
  ownerItemDue,
  ownerItemResponseSchema,
  ownerItemLiveStates,
  ownerItemProposalSchema,
  ownerItemRemindSchema,
  ownerItemUpdateSchema,
  type ContentTrust,
  type OwnerItem,
  type OwnerItemDetail,
  type OwnerItemEvent,
  type OwnerItemEvidence,
  type OwnerItemPage,
  type OwnerItemState,
  type OwnerSignalSource
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';

export const ownerItemsTable = defineTable({
  name: 'owner_items',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    kind: { type: 'text' },
    title: { type: 'text' },
    outcome: { type: 'text', nullable: true },
    state: { type: 'text' },
    next_actor: { type: 'text' },
    counterpart_contact_id: { type: 'text', nullable: true },
    review_at: { type: 'timestamp', nullable: true },
    due_at: { type: 'timestamp', nullable: true },
    trust: { type: 'text' },
    created_by: { type: 'text' },
    dedupe_key: { type: 'text' },
    ignored: { type: 'integer' },
    reminded_at: { type: 'timestamp', nullable: true },
    remind_reason: { type: 'text', nullable: true },
    revision: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    closed_at: { type: 'timestamp', nullable: true }
  },
  indexes: [
    { name: 'owner_items_owner_state_idx', columns: ['tenant_id', 'owner_id', 'state', 'id'] },
    { name: 'owner_items_owner_dedupe_idx', columns: ['tenant_id', 'owner_id', 'dedupe_key'] }
  ]
});

export const ownerItemEventsTable = defineTable({
  name: 'owner_item_events',
  columns: {
    item_id: { type: 'text' },
    seq: { type: 'integer' },
    at: { type: 'timestamp' },
    actor: { type: 'text' },
    kind: { type: 'text' },
    run_id: { type: 'text', nullable: true },
    detail: { type: 'json' }
  },
  unique: [['item_id', 'seq']]
});

export const ownerItemLinksTable = defineTable({
  name: 'owner_item_links',
  columns: {
    item_id: { type: 'text' },
    target_kind: { type: 'text' },
    target_id: { type: 'text' },
    role: { type: 'text' }
  },
  unique: [['item_id', 'target_kind', 'target_id', 'role']]
});

export const ownerItemTables = [ownerItemsTable, ownerItemEventsTable, ownerItemLinksTable];

export interface OwnerItemScope {
  tenantId: string;
  ownerId: string;
}

/**
 * Who is changing an item. The owner acts in the interface; an attended run
 * acts while the owner is in the conversation; an unattended run was started
 * by a signal or a schedule and nobody is watching it.
 */
export type OwnerItemActor =
  { kind: 'owner' } | { kind: 'attended'; runId: string } | { kind: 'unattended'; runId: string };

export class OwnerItemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code);
  }
}

const CANDIDATE_TTL_MS = 7 * 86_400_000;
const IGNORE_SNOOZE_MS = 86_400_000;
const live: readonly OwnerItemState[] = ownerItemLiveStates;

type Row = Record<string, EngineValue>;
const text = (value: EngineValue | undefined) => (value == null ? null : String(value));

const itemOf = (row: Row): OwnerItem => ({
  id: String(row['id']),
  kind: String(row['kind']) as OwnerItem['kind'],
  title: String(row['title']),
  outcome: text(row['outcome']),
  state: String(row['state']) as OwnerItemState,
  nextActor: String(row['next_actor']) as OwnerItem['nextActor'],
  counterpartContactId: text(row['counterpart_contact_id']),
  reviewAt: text(row['review_at']),
  dueAt: text(row['due_at']),
  trust: String(row['trust']) as ContentTrust,
  createdBy: String(row['created_by']) as OwnerItem['createdBy'],
  ignored: Number(row['ignored']),
  remindedAt: text(row['reminded_at']),
  remindReason: text(row['remind_reason']),
  revision: Number(row['revision']),
  createdAt: String(row['created_at']),
  updatedAt: String(row['updated_at']),
  closedAt: text(row['closed_at'])
});

const iso = (value: string | null | undefined) =>
  value == null ? null : new Date(value).toISOString();

/** One thing in the world yields one item; a conversation line may yield several. */
function dedupeKey(kind: string, title: string, evidence: readonly OwnerItemEvidence[]): string {
  const source = evidence.find((entry) => entry.kind !== 'session_item');
  if (source) return `${source.kind}:${source.id}`;
  const refs = evidence.map((entry) => entry.id).sort();
  return (
    'text:' +
    createHash('sha256')
      .update(JSON.stringify([kind, title.normalize('NFKC').toLowerCase(), refs]))
      .digest('hex')
  );
}

/** The owner's tracked items: one ledger for commitments, waits, decisions and follow-ups. */
export class OwnerItems {
  constructor(
    private readonly engine: Pick<StorageEngine, 'query' | 'transact'>,
    private readonly now: () => Date = () => new Date()
  ) {}

  private async read(
    reader: Pick<StorageTransaction, 'query'>,
    scope: OwnerItemScope,
    id: string
  ): Promise<OwnerItem | null> {
    const row = (
      await reader.query('SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=? AND id=?', [
        scope.tenantId,
        scope.ownerId,
        id
      ])
    ).rows[0];
    return row ? itemOf(row) : null;
  }

  private async record(
    tx: StorageTransaction,
    itemId: string,
    actor: OwnerItemActor | { kind: 'host' },
    kind: OwnerItemEvent['kind'],
    at: string,
    detail: Record<string, unknown> = {}
  ) {
    const next =
      Number(
        (await tx.query('SELECT MAX(seq) AS seq FROM owner_item_events WHERE item_id=?', [itemId]))
          .rows[0]?.['seq'] ?? 0
      ) + 1;
    await tx.query(
      'INSERT INTO owner_item_events(item_id,seq,at,actor,kind,run_id,detail) VALUES(?,?,?,?,?,?,?)',
      [
        itemId,
        next,
        at,
        actor.kind === 'owner' || actor.kind === 'host' ? actor.kind : 'keebot',
        kind,
        'runId' in actor ? actor.runId : null,
        JSON.stringify(detail)
      ]
    );
  }

  private exclusive<T>(scope: OwnerItemScope, work: (tx: StorageTransaction) => Promise<T>) {
    return this.engine.transact(async (tx) => {
      await tx.lock(`owner-items:${scope.tenantId}:${scope.ownerId}`);
      return work(tx);
    });
  }

  private async insert(
    tx: StorageTransaction,
    scope: OwnerItemScope,
    input: {
      kind: string;
      title: string;
      outcome?: string | undefined;
      nextActor: string;
      counterpartContactId?: string | undefined;
      reviewAt?: string | undefined;
      dueAt?: string | undefined;
    },
    facts: {
      state: OwnerItemState;
      trust: ContentTrust;
      createdBy: OwnerItem['createdBy'];
      key: string;
    },
    at: string
  ): Promise<OwnerItem> {
    const row = (
      await tx.query(
        `INSERT INTO owner_items(id,tenant_id,owner_id,kind,title,outcome,state,next_actor,
           counterpart_contact_id,review_at,due_at,trust,created_by,dedupe_key,ignored,revision,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,1,?,?) RETURNING *`,
        [
          newEntityId(),
          scope.tenantId,
          scope.ownerId,
          input.kind,
          input.title,
          input.outcome || null,
          facts.state,
          input.nextActor,
          input.nextActor === 'other' ? (input.counterpartContactId ?? null) : null,
          iso(input.reviewAt),
          iso(input.dueAt),
          facts.trust,
          facts.createdBy,
          facts.key,
          at,
          at
        ]
      )
    ).rows[0]!;
    return itemOf(row);
  }

  /** Candidates nobody confirmed stop asking for attention on their own. */
  private async expireCandidates(scope: OwnerItemScope) {
    const now = this.now();
    const stale = (
      await this.engine.query(
        "SELECT id FROM owner_items WHERE tenant_id=? AND owner_id=? AND state='candidate' AND created_at<?",
        [scope.tenantId, scope.ownerId, new Date(now.getTime() - CANDIDATE_TTL_MS).toISOString()]
      )
    ).rows;
    if (!stale.length) return;
    await this.exclusive(scope, async (tx) => {
      for (const { id } of stale) {
        const changed = await tx.query(
          "UPDATE owner_items SET state='expired',closed_at=?,updated_at=?,revision=revision+1 WHERE id=? AND state='candidate'",
          [now.toISOString(), now.toISOString(), String(id)]
        );
        if (changed.changes)
          await this.record(tx, String(id), { kind: 'host' }, 'expired', now.toISOString());
      }
    });
  }

  async list(
    scope: OwnerItemScope,
    filter: { states?: readonly OwnerItemState[] | undefined; cursor?: string | undefined } = {}
  ): Promise<OwnerItemPage> {
    await this.expireCandidates(scope);
    const states = filter.states?.length ? filter.states : live;
    const rows = (
      await this.engine.query(
        `SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=?
           AND state IN (${states.map(() => '?').join(',')})
           AND (CAST(? AS TEXT) IS NULL OR id<?) ORDER BY id DESC LIMIT 51`,
        [scope.tenantId, scope.ownerId, ...states, filter.cursor ?? null, filter.cursor ?? null]
      )
    ).rows;
    return {
      items: rows.slice(0, 50).map(itemOf),
      ...(rows.length > 50 ? { nextCursor: String(rows[49]!['id']) } : {})
    };
  }

  async byIds(scope: OwnerItemScope, ids: readonly string[]) {
    const items = new Map<string, OwnerItem>();
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const { rows } = await this.engine.query(
        'SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=? AND id IN (' +
          chunk.map(() => '?').join(',') +
          ')',
        [scope.tenantId, scope.ownerId, ...chunk]
      );
      for (const row of rows) {
        const item = itemOf(row);
        items.set(item.id, item);
      }
    }
    return items;
  }

  async get(scope: OwnerItemScope, id: string): Promise<OwnerItemDetail | null> {
    const item = await this.read(this.engine, scope, id);
    if (!item) return null;
    const [events, links] = await Promise.all([
      this.engine.query(
        'SELECT seq,at,actor,kind,run_id,detail FROM owner_item_events WHERE item_id=? ORDER BY seq DESC LIMIT 200',
        [id]
      ),
      this.engine.query(
        'SELECT target_kind,target_id,role FROM owner_item_links WHERE item_id=? ORDER BY target_kind,target_id',
        [id]
      )
    ]);
    return {
      ...item,
      events: events.rows.map((row) => ({
        seq: Number(row['seq']),
        at: String(row['at']),
        actor: String(row['actor']) as OwnerItemEvent['actor'],
        kind: String(row['kind']) as OwnerItemEvent['kind'],
        runId: text(row['run_id']),
        detail: JSON.parse(String(row['detail'])) as Record<string, unknown>
      })),
      links: links.rows.map((row) => ({
        targetKind: String(row['target_kind']) as OwnerItemEvidence['kind'],
        targetId: String(row['target_id']),
        role: 'evidence' as const
      }))
    };
  }

  /** Items that ask for attention now, as `ownerItemDue` defines it. */
  async due(
    scope: OwnerItemScope,
    now = this.now(),
    excluded: readonly string[] = []
  ): Promise<OwnerItem[]> {
    const rows = (
      await this.engine.query(
        `SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=? AND state IN ('open','waiting')
           AND (review_at IS NOT NULL OR due_at IS NOT NULL)
           ${excluded.length ? 'AND id NOT IN (' + excluded.map(() => '?').join(',') + ')' : ''}
           ORDER BY id LIMIT 500`,
        [scope.tenantId, scope.ownerId, ...excluded]
      )
    ).rows;
    return rows
      .map(itemOf)
      .filter((item) => ownerItemDue(item, now.getTime()))
      .slice(0, 200);
  }

  /** The owner answers a reminder without changing the item itself. */
  async respond(scope: OwnerItemScope, id: string, raw: unknown): Promise<OwnerItem> {
    const answer = ownerItemResponseSchema.parse(raw);
    const now = this.now();
    const until =
      answer.response === 'later'
        ? new Date(answer.until)
        : new Date(now.getTime() + IGNORE_SNOOZE_MS);
    if (until.getTime() <= now.getTime()) throw new OwnerItemError(400, 'owner_item_invalid');
    return this.exclusive(scope, async (tx) => {
      const row = (
        await tx.query(
          `UPDATE owner_items SET review_at=?,ignored=CASE WHEN ?=1 THEN ignored+1 ELSE 0 END,
             reminded_at=NULL,remind_reason=NULL,revision=revision+1,updated_at=?
           WHERE tenant_id=? AND owner_id=? AND id=? AND revision=? AND state IN ('open','waiting')
           RETURNING *`,
          [
            until.toISOString(),
            answer.response === 'ignore' ? 1 : 0,
            now.toISOString(),
            scope.tenantId,
            scope.ownerId,
            id,
            answer.expectedRevision
          ]
        )
      ).rows[0];
      if (!row) {
        const current = await this.read(tx, scope, id);
        throw current
          ? new OwnerItemError(
              409,
              current.revision === answer.expectedRevision
                ? 'owner_item_closed'
                : 'owner_item_revision_conflict'
            )
          : new OwnerItemError(404, 'owner_item_not_found');
      }
      await this.record(tx, id, { kind: 'owner' }, 'responded', now.toISOString(), {
        response: answer.response,
        until: until.toISOString()
      });
      return itemOf(row);
    });
  }

  /** A run with nobody present puts a due item in front of the owner; the reminder stands until the owner answers. */
  async remind(
    scope: OwnerItemScope,
    id: string,
    raw: unknown,
    actor: Extract<OwnerItemActor, { kind: 'unattended' }>
  ): Promise<OwnerItem> {
    const { expectedRevision, reason } = ownerItemRemindSchema.parse(raw);
    const at = this.now().toISOString();
    return this.exclusive(scope, async (tx) => {
      const row = (
        await tx.query(
          `UPDATE owner_items SET reminded_at=?,remind_reason=?,revision=revision+1,updated_at=?
           WHERE tenant_id=? AND owner_id=? AND id=? AND revision=? AND state IN ('open','waiting')
           RETURNING *`,
          [at, reason, at, scope.tenantId, scope.ownerId, id, expectedRevision]
        )
      ).rows[0];
      if (!row) {
        const current = await this.read(tx, scope, id);
        throw current
          ? new OwnerItemError(
              409,
              current.revision === expectedRevision
                ? 'owner_item_closed'
                : 'owner_item_revision_conflict'
            )
          : new OwnerItemError(404, 'owner_item_not_found');
      }
      await this.record(tx, id, actor, 'reminded', at, { reason });
      return itemOf(row);
    });
  }

  /** The owner adds an item directly; it needs no confirmation. */
  async create(scope: OwnerItemScope, raw: unknown): Promise<OwnerItem> {
    const { commandKey, ...input } = ownerItemCreateSchema.parse(raw);
    const key = 'command:' + commandKey;
    const at = this.now().toISOString();
    return this.exclusive(scope, async (tx) => {
      const replay = (
        await tx.query(
          'SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=? AND dedupe_key=? ORDER BY id LIMIT 1',
          [scope.tenantId, scope.ownerId, key]
        )
      ).rows[0];
      if (replay) return itemOf(replay);
      const item = await this.insert(
        tx,
        scope,
        input,
        {
          state: input.nextActor === 'other' ? 'waiting' : 'open',
          trust: 'owner',
          createdBy: 'owner',
          key
        },
        at
      );
      await this.record(tx, item.id, { kind: 'owner' }, 'created', at);
      return item;
    });
  }

  /**
   * A run puts an item forward. It is always a candidate: only the owner, or
   * a run the owner is present in, turns it into a tracked item. `trust` is
   * the least trusted evidence as the host resolved it, never a model input.
   */
  async propose(
    scope: OwnerItemScope,
    raw: unknown,
    origin: {
      actor: Exclude<OwnerItemActor, { kind: 'owner' }>;
      trust: ContentTrust;
      createdBy: Exclude<OwnerItem['createdBy'], 'owner'>;
    }
  ): Promise<{ item: OwnerItem; created: boolean }> {
    const { evidence, ...input } = ownerItemProposalSchema.parse(raw);
    const key = dedupeKey(input.kind, input.title, evidence);
    const at = this.now().toISOString();
    return this.exclusive(scope, async (tx) => {
      // A dismissed proposal keeps its key so the same source is not put forward again.
      const existing = (
        await tx.query(
          `SELECT * FROM owner_items WHERE tenant_id=? AND owner_id=? AND dedupe_key=?
             AND state IN ('candidate','open','waiting','dismissed') ORDER BY id DESC LIMIT 1`,
          [scope.tenantId, scope.ownerId, key]
        )
      ).rows[0];
      if (existing) return { item: itemOf(existing), created: false };
      const item = await this.insert(
        tx,
        scope,
        input,
        { state: 'candidate', trust: origin.trust, createdBy: origin.createdBy, key },
        at
      );
      for (const entry of evidence)
        await tx.query(
          "INSERT INTO owner_item_links(item_id,target_kind,target_id,role) VALUES(?,?,?,'evidence') ON CONFLICT DO NOTHING",
          [item.id, entry.kind, entry.id]
        );
      await this.record(tx, item.id, origin.actor, 'proposed', at);
      return { item, created: true };
    });
  }

  async update(
    scope: OwnerItemScope,
    id: string,
    raw: unknown,
    actor: OwnerItemActor
  ): Promise<OwnerItem> {
    const { expectedRevision, ...patch } = ownerItemUpdateSchema.parse(raw);
    const at = this.now().toISOString();
    return this.exclusive(scope, async (tx) => {
      const current = await this.read(tx, scope, id);
      if (!current) throw new OwnerItemError(404, 'owner_item_not_found');
      if (current.revision !== expectedRevision)
        throw new OwnerItemError(409, 'owner_item_revision_conflict');
      // Nobody is watching an unattended run: it may only move when and by whom an item is next looked at.
      if (
        actor.kind === 'unattended' &&
        Object.keys(patch).some(
          (field) => !['reviewAt', 'nextActor', 'counterpartContactId'].includes(field)
        )
      )
        throw new OwnerItemError(403, 'owner_item_change_requires_owner');
      const wasLive = live.includes(current.state);
      let state = current.state;
      let event: OwnerItemEvent['kind'] = 'updated';
      if (patch.state && patch.state !== current.state) {
        const allowed: Partial<Record<OwnerItemState, readonly OwnerItemState[]>> = {
          candidate: ['open', 'dismissed'],
          open: ['done', 'dropped'],
          waiting: ['done', 'dropped'],
          done: ['open'],
          dropped: ['open']
        };
        if (!allowed[current.state]?.includes(patch.state))
          throw new OwnerItemError(409, 'owner_item_transition_refused');
        state = patch.state;
        event =
          current.state === 'candidate' && state === 'open'
            ? 'confirmed'
            : state === 'open'
              ? 'reopened'
              : 'closed';
      } else if (!wasLive) {
        throw new OwnerItemError(409, 'owner_item_closed');
      }
      const nextActor = patch.nextActor ?? current.nextActor;
      if (state === 'open' || state === 'waiting')
        state = nextActor === 'other' ? 'waiting' : 'open';
      const pick = <T>(value: T | undefined, fallback: T) =>
        value === undefined ? fallback : value;
      const closed = !live.includes(state);
      const row = (
        await tx.query(
          `UPDATE owner_items SET title=?,outcome=?,state=?,next_actor=?,counterpart_contact_id=?,
             review_at=?,due_at=?,ignored=CASE WHEN ?=1 THEN ignored ELSE 0 END,
             reminded_at=NULL,remind_reason=NULL,
             revision=revision+1,updated_at=?,closed_at=?
           WHERE id=? AND revision=? RETURNING *`,
          [
            patch.title ?? current.title,
            pick(patch.outcome, current.outcome) || null,
            state,
            nextActor,
            nextActor === 'other'
              ? pick(patch.counterpartContactId, current.counterpartContactId)
              : null,
            iso(pick(patch.reviewAt, current.reviewAt)),
            iso(pick(patch.dueAt, current.dueAt)),
            actor.kind === 'unattended' ? 1 : 0,
            at,
            closed ? (current.closedAt ?? at) : null,
            id,
            expectedRevision
          ]
        )
      ).rows[0];
      if (!row) throw new OwnerItemError(409, 'owner_item_revision_conflict');
      await this.record(tx, id, actor, event, at, {
        fields: Object.keys(patch),
        ...(state !== current.state ? { from: current.state, to: state } : {})
      });
      return itemOf(row);
    });
  }
}

export const ownerItemsDueSignal = 'items.due@1';

/** Items the owner wrote are the owner's word; one built on other people's content says so per record. */
export function ownerItemSignals(
  items: OwnerItems,
  managed?: (scope: OwnerItemScope) => Promise<readonly string[]>
): Record<string, OwnerSignalSource> {
  return {
    [ownerItemsDueSignal]: {
      trust: 'owner',
      read: async ({ tenantId, ownerId }, now) =>
        // A reminder already waiting for the owner's answer is not a change to review again.
        (await items.due({ tenantId, ownerId }, now, await managed?.({ tenantId, ownerId })))
          .filter((item) => !item.remindedAt)
          .map((item) => ({
            id: item.id,
            kind: item.kind,
            title: item.title,
            nextActor: item.nextActor,
            dueAt: item.dueAt,
            reviewAt: item.reviewAt,
            ...(item.trust === 'owner' ? {} : { trust: item.trust }),
            link: '/kee?view=items&item=' + encodeURIComponent(item.id)
          }))
    }
  };
}
