import { mergeAssetLocalization } from '@keeco/contracts';
import { localizedAssetField } from '@keeco/contracts';

import { randomBytes } from 'node:crypto';
import type {
  CreateCommand,
  ListQuery,
  ListResult,
  TagStore,
  TagsAuditEntry,
  TagsAuditWriter,
  TagsTransactor,
  TagsTx,
  UpdateCommand
} from './ports.js';
import { TagsError, newTagId, type Tag } from './types.js';

/**
 * In-memory global tag persistence for tests and the no-database profile.
 * Mirrors the PostgreSQL semantics: label_key (lower(trim(label))) uniqueness,
 * create as merge-upsert, partial updates with label re-keying, hard delete
 * that leaves model history strings untouched. Writes passed a transaction
 * handle are staged and applied only at commit — a failing audit record
 * rolls the mutation back, same boundary as PostgreSQL.
 */

const clone = (tag: Tag): Tag => structuredClone(tag);

const tagNotFound = (): TagsError =>
  new TagsError('not_found', 'tag_not_found', 'Tag does not exist.');

/** Staged transaction mirroring BEGIN/COMMIT/ROLLBACK for the tag maps. */
export class MemoryTagsTx implements TagsTx {
  readonly tagsTx = 'tags-tx';
  private readonly ops: (() => void)[] = [];
  private settled = false;

  stage(op: () => void): void {
    if (this.settled) throw new Error('memory tags transaction already settled');
    this.ops.push(op);
  }

  commit(): void {
    if (this.settled) throw new Error('memory tags transaction already settled');
    this.settled = true;
    for (const op of this.ops) op();
  }

  discard(): void {
    if (this.settled) throw new Error('memory tags transaction already settled');
    this.settled = true;
    this.ops.length = 0;
  }
}

function requireMemoryTx(tx: TagsTx): MemoryTagsTx {
  if (!(tx instanceof MemoryTagsTx)) {
    throw new Error('foreign transaction handle passed to the in-memory tag store');
  }
  return tx;
}

export class InMemoryTagStore implements TagStore {
  private readonly tags = new Map<string, Tag>();
  private readonly now: () => Date;
  private readonly randomBytes: (length: number) => Uint8Array;

  constructor(
    seed: readonly Tag[] = [],
    now: () => Date = () => new Date(),
    randomBytesFn: (length: number) => Uint8Array = randomBytes
  ) {
    this.now = now;
    this.randomBytes = randomBytesFn;
    for (const tag of seed) {
      this.tags.set(tag.id, clone(tag));
    }
  }

  async list(query: ListQuery): Promise<ListResult> {
    const needle = query.search.toLowerCase();
    const filtered = [...this.tags.values()].filter((tag) => {
      if (query.id && tag.id !== query.id) return false;
      if (query.type !== '' && tag.type !== query.type) return false;
      if (query.status !== '' && tag.status !== query.status) return false;
      if (needle === '') return true;
      return (
        tag.label.toLowerCase().includes(needle) ||
        tag.badge.toLowerCase().includes(needle) ||
        tag.type.toLowerCase().includes(needle) ||
        tag.description.toLowerCase().includes(needle) ||
        Object.values(tag.i18n?.translations ?? {}).some((messages) =>
          Object.values(messages).some((text) => text.toLowerCase().includes(needle))
        )
      );
    });
    filtered.sort((a, b) => compareTags(a, b, query));
    const total = filtered.length;
    const items = filtered.slice(query.offset, query.offset + query.pageSize).map(clone);
    return { items, total };
  }

  async listByIds(keys: readonly string[]): Promise<Tag[]> {
    const wanted = new Set(keys);
    return [...this.tags.values()]
      .filter((tag) => tag.status === 'active' && wanted.has(tag.id))
      .sort(
        (a, b) =>
          a.sortOrder - b.sortOrder ||
          localizedAssetField(a, 'label').localeCompare(localizedAssetField(b, 'label'))
      )
      .map(clone);
  }

  async create(command: CreateCommand, tx?: TagsTx): Promise<Tag> {
    const now = this.now();
    const tag: Tag = {
      id: newTagId(this.randomBytes),
      label: command.label,
      i18n: command.i18n,
      iconKey: command.iconKey,
      avatarUrl: command.avatarUrl,
      badge: command.badge,
      colorTheme: command.colorTheme,
      colorHex: command.colorHex,
      type: command.type,
      description: command.description,
      status: command.status as Tag['status'],
      sortOrder: command.sortOrder,
      usageCount: 0,
      createdAt: now,
      updatedAt: now
    };
    const apply = () => {
      this.tags.set(tag.id, tag);
    };
    if (tx === undefined) {
      apply();
    } else {
      requireMemoryTx(tx).stage(apply);
    }
    return clone(tag);
  }

  async update(id: string, command: UpdateCommand, tx?: TagsTx): Promise<Tag> {
    const existing = this.tags.get(id);
    if (!existing) throw tagNotFound();

    const updated: Tag = {
      ...existing,
      ...mergeAssetLocalization(existing, command),
      label: command.label ?? existing.label,
      description: command.description ?? existing.description,
      ...(command.iconKey !== undefined ? { iconKey: command.iconKey } : {}),
      ...(command.avatarUrl !== undefined ? { avatarUrl: command.avatarUrl } : {}),
      ...(command.badge !== undefined ? { badge: command.badge } : {}),
      ...(command.colorTheme !== undefined ? { colorTheme: command.colorTheme } : {}),
      ...(command.colorHex !== undefined ? { colorHex: command.colorHex } : {}),
      ...(command.type !== undefined ? { type: command.type } : {}),
      ...(command.description !== undefined ? { description: command.description } : {}),
      ...(command.status !== undefined ? { status: command.status as Tag['status'] } : {}),
      ...(command.sortOrder !== undefined ? { sortOrder: command.sortOrder } : {}),
      updatedAt: this.now()
    };
    const apply = () => {
      this.tags.set(id, updated);
    };
    if (tx === undefined) {
      apply();
    } else {
      requireMemoryTx(tx).stage(apply);
    }
    return clone(updated);
  }

  async delete(id: string, tx?: TagsTx): Promise<void> {
    const existing = this.tags.get(id);
    if (!existing) throw tagNotFound();
    const apply = () => {
      this.tags.delete(id);
    };
    if (tx === undefined) {
      apply();
    } else {
      requireMemoryTx(tx).stage(apply);
    }
  }
}

/** Label-first ordering exactly like the legacy order fragments: primary key
 * ascending or descending, label always ascending as the tiebreak. */
function compareTags(a: Tag, b: Tag, query: ListQuery): number {
  const direction = query.order === 'desc' ? -1 : 1;
  let primary: number;
  switch (query.sort) {
    case 'label':
      primary = localizedAssetField(a, 'label').localeCompare(localizedAssetField(b, 'label'));
      break;
    case 'type':
      primary = a.type.localeCompare(b.type);
      break;
    case 'status':
      primary = a.status.localeCompare(b.status);
      break;
    case 'usage_count':
      primary = a.usageCount - b.usageCount;
      break;
    case 'updated_at':
      primary = a.updatedAt.getTime() - b.updatedAt.getTime();
      break;
    default:
      primary = a.sortOrder - b.sortOrder;
  }
  if (primary !== 0) return primary * direction;
  return localizedAssetField(a, 'label').localeCompare(localizedAssetField(b, 'label'));
}

/**
 * In-memory transaction: serialized work, staged writes applied at commit and
 * discarded on rejection — the same commit/rollback boundary as PostgreSQL.
 */
export class MemoryTagsTransactor implements TagsTransactor {
  private tail: Promise<unknown> = Promise.resolve();

  within<T>(work: (tx: TagsTx) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const scope = new MemoryTagsTx();
      try {
        const result = await work(scope);
        scope.commit();
        return result;
      } catch (error) {
        scope.discard();
        throw error;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

/** In-memory audit sink; staged on a transaction, applied at commit. */
export class InMemoryTagsAuditLog implements TagsAuditWriter {
  readonly entries: TagsAuditEntry[] = [];

  async record(entry: TagsAuditEntry, tx?: TagsTx): Promise<void> {
    const copy: TagsAuditEntry = { ...entry, payload: { ...entry.payload } };
    if (tx === undefined) {
      this.entries.push(copy);
      return;
    }
    requireMemoryTx(tx).stage(() => {
      this.entries.push(copy);
    });
  }
}
